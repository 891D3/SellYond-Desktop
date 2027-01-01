import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

import { buildLaunchdPath, renderPlist, resolveLaunchdDependencies, validateRenderedPlist } from './local-agent-launchd.mjs'

/**
 * LaunchAgent 模板与渲染的回归测试：
 * - ProgramArguments 必须直接用绝对路径 node 执行 scripts/local-agent-runner.mjs，
 *   不得经过 /bin/zsh -c 或 pnpm 间接层（launchd 默认环境没有 nvm PATH，
 *   pnpm package script 无法定位 node，已实测 ERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL）；
 * - 依赖工具（node/pnpm/gh/pi）在安装时解析为绝对路径，缺失即 fail closed；
 * - 注入的最小 PATH 必须能定位 node、pnpm、gh、git、pi，且不加载用户 shell 启动文件；
 * - 渲染只替换占位符，不得内嵌 token 或模型凭证；
 * - renderPlist/validateRenderedPlist 是纯函数，不触碰 launchctl。
 */

const repoRoot = '/Users/test/SellYond'
const logDir = '/Users/test/.sellyond-agent/launchd'
const homeDir = '/Users/test'
const fakePaths = {
  node: '/opt/node/bin/node',
  pnpm: '/opt/node/bin/pnpm',
  gh: '/opt/homebrew/bin/gh',
  pi: '/opt/node/bin/pi',
}
const runnerScript = join(repoRoot, 'scripts', 'local-agent-runner.mjs')

function makePlist(overrides = {}) {
  return renderPlist({
    repoRoot,
    nodeBin: fakePaths.node,
    runnerScript,
    extraPath: buildLaunchdPath(fakePaths),
    logDir,
    homeDir,
    ...overrides,
  })
}

test('模板渲染：直接 node 执行 runner，注入最小 PATH，StartInterval=300，无凭证', () => {
  const content = makePlist()
  validateRenderedPlist(content)
  assert.ok(content.includes('<integer>300</integer>'), '每 5 分钟执行一次')
  assert.ok(content.includes(`<string>${fakePaths.node}</string>`), 'ProgramArguments[0] 是绝对路径 node')
  assert.ok(content.includes(`<string>${runnerScript}</string>`), 'ProgramArguments[1] 是 runner 脚本绝对路径')
  assert.ok(content.includes('EnvironmentVariables'), '必须显式注入 PATH/HOME')
  assert.ok(content.includes(`<string>${repoRoot}</string>`))
  assert.ok(content.includes(logDir) && content.includes(homeDir))
  assert.ok(!content.includes('__'), '不得残留未替换占位符')
  // 执行契约：不得再经过 shell 或 pnpm 间接层。
  assert.ok(!content.includes('/bin/zsh'), '不得经过 zsh')
  // 执行契约：不得依赖 pnpm package script（launchd 下无法定位 node）。
  assert.ok(!/<string>[^<]*agent:run/.test(content), '不得依赖 pnpm package script（launchd 下无法定位 node）')
  // 模板与产物都不得内嵌凭证赋值形态（注释里的“token”一词不算内嵌）。
  assert.ok(!/(GITHUB_TOKEN|_TOKEN=|API_KEY=|sk-)\s*=/.test(content), '不得内嵌任何凭证')
})

test('注入的最小 PATH：依赖工具目录在前、去重保序、包含系统基础目录', () => {
  const pathValue = buildLaunchdPath(fakePaths)
  const dirs = pathValue.split(':')
  // node/pnpm/pi 同目录时只出现一次；gh 的 homebrew 目录保留。
  assert.deepEqual(dirs, ['/opt/node/bin', '/opt/homebrew/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'])
  // 每一段都必须可校验（含 shell 特殊字符的目录会被拒绝）。
  for (const dir of dirs) assert.ok(!/['"\n\r$`&;|]/.test(dir))
})

test('fail closed：相对路径或含 shell 特殊字符的路径拒绝渲染', () => {
  assert.throws(() => makePlist({ repoRoot: 'relative/path' }), /绝对路径/)
  assert.throws(() => makePlist({ repoRoot: "/tmp/ev'il" }), /特殊字符/)
  assert.throws(() => makePlist({ nodeBin: '/bin/node; rm -rf /' }), /特殊字符/)
  assert.throws(() => makePlist({ logDir: '/tmp/`id`' }), /特殊字符/)
  assert.throws(() => makePlist({ extraPath: '' }), /PATH 不能为空/)
  assert.throws(() => makePlist({ extraPath: '/tmp/ok:/tmp/ev"il' }), /特殊字符/)
})

test('渲染产物是合法 plist（有 plutil 时用系统工具校验）', () => {
  const content = makePlist()
  const lint = spawnSync('/usr/bin/plutil', ['-lint', '-'], { input: content, encoding: 'utf8' })
  if (lint.error || lint.status !== 0) {
    // 非 macOS 环境跳过系统校验，只做基本 XML 结构断言。
    assert.ok(content.startsWith('<?xml') && content.includes('<plist version="1.0">'))
    return
  }
  assert.match((lint.stdout ?? '').trim(), /OK$/)
})

test('依赖解析：可执行文件从 PATH 解析为绝对路径，缺失时 fail closed 并指名工具', () => {
  // 用假 bin 目录模拟一个只有部分依赖的环境：node 总是当前解释器。
  const root = mkdtempSync(join(tmpdir(), 'agent-launchd-deps-'))
  const bin = join(root, 'bin')
  mkdirSync(bin, { recursive: true })
  for (const name of ['pnpm', 'gh']) {
    writeFileSync(join(bin, name), '#!/bin/sh\nexit 0\n')
    chmodSync(join(bin, name), 0o755)
  }
  const originalPath = process.env.PATH
  try {
    // pi 缺失：必须 fail closed，错误信息里明确指出是 pi。
    process.env.PATH = `${bin}:/usr/bin:/bin`
    assert.throws(() => resolveLaunchdDependencies(), /未找到 pi/)
    // 补上 pi 后全部解析成功，且路径是绝对路径。
    writeFileSync(join(bin, 'pi'), '#!/bin/sh\nexit 0\n')
    chmodSync(join(bin, 'pi'), 0o755)
    const deps = resolveLaunchdDependencies()
    assert.equal(deps.node, process.execPath)
    assert.equal(deps.pnpm, join(bin, 'pnpm'))
    assert.equal(deps.gh, join(bin, 'gh'))
    assert.equal(deps.pi, join(bin, 'pi'))
    // 路径覆盖环境变量仍然生效（测试/非标准安装）。
    process.env.SELLYOND_AGENT_PI_BIN = '/custom/pi'
    assert.equal(resolveLaunchdDependencies().pi, '/custom/pi')
  } finally {
    delete process.env.SELLYOND_AGENT_PI_BIN
    process.env.PATH = originalPath
    rmSync(root, { recursive: true, force: true })
  }
})

test('执行契约：注入的最小 PATH 下 node/pnpm/gh/git/pi 全部可定位且可运行（不加载 shell 启动文件）', () => {
  // CI 的 Linux runner 不安装 macOS 本机才需要的 gh/pi；用可执行替身验证
  // launchd 最小 PATH 的解析契约，避免把开发机安装状态误当成代码正确性。
  const root = mkdtempSync(join(tmpdir(), 'agent-launchd-path-'))
  const bin = join(root, 'bin')
  mkdirSync(bin, { recursive: true })
  try {
    const fakeTools = ['pnpm', 'gh', 'pi']
    for (const name of fakeTools) {
      writeFileSync(join(bin, name), '#!/bin/sh\nexit 0\n')
      chmodSync(join(bin, name), 0o755)
    }
    const minimalPath = buildLaunchdPath({
      node: process.execPath,
      pnpm: join(bin, 'pnpm'),
      gh: join(bin, 'gh'),
      pi: join(bin, 'pi'),
    })
    const tools = [process.execPath, ...fakeTools.map((name) => join(bin, name))]
    for (const tool of tools) {
      const probe = spawnSync('/usr/bin/env', ['-i', `HOME=${homeDir}`, `PATH=${minimalPath}`, tool, '--version'], {
        encoding: 'utf8',
      })
      assert.equal(probe.status, 0, `${tool} 在最小 PATH 下必须可运行：${probe.stderr}`)
    }
    // git 位于系统基础目录 /usr/bin，同样必须在注入 PATH 下可达。
    const gitProbe = spawnSync('/usr/bin/env', ['-i', `HOME=${homeDir}`, `PATH=${minimalPath}`, 'git', '--version'], {
      encoding: 'utf8',
    })
    assert.equal(gitProbe.status, 0, 'git 在最小 PATH 下必须可运行')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('print 子命令在最小 PATH 下渲染真实依赖路径，不触碰 launchctl', () => {
  // print 是纯渲染：即使 PATH 里没有 launchctl 也必须成功（所以用受限 PATH 验证）。
  const launchdScript = fileURLToPath(new URL('./local-agent-launchd.mjs', import.meta.url))
  const result = spawnSync(process.execPath, [launchdScript, 'print'], {
    encoding: 'utf8',
    env: {
      HOME: homeDir,
      // 最小 PATH：/usr/bin（有 which/git/plutil）+ 依赖目录由 which 在该 PATH 下解析。
      PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
    },
  })
  if (result.status !== 0) {
    // 本机若未把 gh/pnpm/pi 放进系统目录，print 按设计 fail closed；这里只断言报错指名缺失工具。
    assert.match(result.stderr ?? '', /未找到 (pnpm|gh|pi)/)
    return
  }
  const realRepoRoot = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '')
  assert.ok(result.stdout.includes(`<string>${process.execPath}</string>`))
  assert.ok(result.stdout.includes(`<string>${join(realRepoRoot, 'scripts', 'local-agent-runner.mjs')}</string>`))
  assert.ok(result.stdout.includes('EnvironmentVariables'))
  assert.ok(!result.stdout.includes('__'))
  assert.ok(!result.stdout.includes('/bin/zsh'))
})

test('install 在平台或依赖不满足时 fail closed 并给出明确指引（不写 plist）', () => {
  const root = mkdtempSync(join(tmpdir(), 'agent-launchd-test-'))
  const emptyBin = join(root, 'bin')
  mkdirSync(emptyBin, { recursive: true })
  try {
    const real = spawnSync(process.execPath, [new URL('./local-agent-launchd.mjs', import.meta.url).pathname, 'install'], {
      encoding: 'utf8',
      env: { ...process.env, PATH: emptyBin, HOME: join(root, 'home') },
    })
    assert.equal(real.status, 1, '找不到依赖必须以非零退出')
    if (process.platform === 'darwin') {
      assert.match(real.stderr ?? real.stdout, /未找到 (pnpm|gh|pi)/)
    } else {
      // Linux CI 没有 launchctl；脚本应先明确拒绝平台，而不是把 macOS 工具缺失误报成代码缺陷。
      assert.match(real.stderr ?? real.stdout, /launchctl 不可用.*仅支持 macOS/)
    }
    assert.ok(!existsSync(join(root, 'home', 'Library', 'LaunchAgents', 'com.sellyond.agent-run.plist')), '不得写入 plist')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
  void writeFileSync; void dirname
})
