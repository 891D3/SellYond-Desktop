#!/usr/bin/env node
/**
 * SellYond 本机开发 Agent 计划任务（macOS LaunchAgent）安装/卸载/状态脚本。
 *
 * 用法：
 *   node scripts/local-agent-launchd.mjs install    # 安装并加载（每 5 分钟一次）
 *   node scripts/local-agent-launchd.mjs uninstall  # 卸载并删除 plist
 *   node scripts/local-agent-launchd.mjs status     # 查看安装与加载状态
 *   node scripts/local-agent-launchd.mjs print      # 只渲染 plist 到 stdout，不安装（测试/预览用）
 *
 * 安全边界：
 * - 模板与安装产物都不内嵌 token 或模型凭证；凭证由本机 gh 登录管理；
 * - 仓库路径、pnpm 路径、日志路径必须是绝对路径且不含引号/换行，
 *   防止注入 shell；不合法时 fail closed 拒绝安装；
 * - 卸载只删除本脚本安装的 plist（按 Label 校验），不触碰其他 LaunchAgent；
 * - 日志写到用户级目录（默认 ~/.sellyond-agent/launchd），脚本本身不打印
 *   任何密钥；[阻塞] 类输出只包含 Issue/分支/PR 与错误信息。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const scriptDir = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(scriptDir, '..')
const templatePath = join(scriptDir, 'launchd', 'com.sellyond.agent-run.plist.template')
const label = 'com.sellyond.agent-run'
const plistDir = join(homedir(), 'Library', 'LaunchAgents')
const plistPath = join(plistDir, `${label}.plist`)
const defaultLogDir = join(homedir(), '.sellyond-agent', 'launchd')

/** 运行外部命令并返回 {status, stdout, stderr}；不经过 shell。 */
function run(command, args) {
  const result = spawnSync(command, args, { encoding: 'utf8' })
  return { status: result.status ?? 1, stdout: (result.stdout ?? '').trim(), stderr: (result.stderr ?? '').trim() }
}

/** 校验路径：绝对路径、不含引号/换行/空 shell 字符，防注入。 */
function assertSafePath(value, name) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${name} 不能为空`)
  }
  if (!isAbsolute(value)) {
    throw new Error(`${name} 必须是绝对路径：${value}`)
  }
  if (/['"\n\r$`&;|]/.test(value)) {
    throw new Error(`${name} 含有引号或 shell 特殊字符，拒绝安装（fail closed）：${value}`)
  }
  return value
}

/** 用 which 定位可执行文件的绝对路径；找不到时报错（launchd 环境不继承交互 PATH）。 */
function resolveDependencyBin(name) {
  const which = run('/usr/bin/which', [name])
  if (which.status !== 0 || !which.stdout) {
    throw new Error(`未找到 ${name}（which ${name} 失败）；LaunchAgent 需要其绝对路径，请先在本机安装并确保登录 shell 可用`)
  }
  return assertSafePath(which.stdout.split('\n')[0], `${name} 路径`)
}

/**
 * 解析 LaunchAgent 运行所需的全部依赖可执行文件。
 *
 * launchd 默认环境没有 nvm/用户 PATH，`pnpm agent:run` 这类 package script
 * 无法定位 node（已实测：env -i PATH=/usr/bin:... 下 pnpm exec node 报
 * ERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL）。因此改为：
 * - node 用当前正在运行的解释器（process.execPath，绝对路径，最可靠）；
 * - pnpm/gh/pi 在安装时用 /usr/bin/which 解析绝对路径，缺失即 fail closed；
 * - ProgramArguments 直接 `node scripts/local-agent-runner.mjs`，不经过
 *   shell，也不加载用户 zsh/profile 启动文件。
 *
 * 可用 SELLYOND_AGENT_PNPM_BIN / SELLYOND_AGENT_GH_BIN / SELLYOND_AGENT_PI_BIN
 * 覆盖（测试或非标准安装）；未设置时一律 which 解析。
 *
 * @returns {{node: string, pnpm: string, gh: string, pi: string}} 绝对路径
 */
export function resolveLaunchdDependencies() {
  const node = assertSafePath(process.execPath, 'node 路径')
  const override = (envName, name) => {
    const raw = process.env[envName]?.trim()
    return raw ? assertSafePath(raw, `${name} 路径`) : resolveDependencyBin(name)
  }
  return {
    node,
    pnpm: override('SELLYOND_AGENT_PNPM_BIN', 'pnpm'),
    gh: override('SELLYOND_AGENT_GH_BIN', 'gh'),
    pi: override('SELLYOND_AGENT_PI_BIN', 'pi'),
  }
}

/**
 * 计算注入 launchd 环境的最小 PATH：依赖工具所在目录（node/pnpm/gh/pi，
 * 去重保序）+ 系统基础目录（git 在 /usr/bin）。显式注入而不是依赖
 * launchd 默认 PATH，也不加载用户 shell 启动文件（避免任意代码执行）。
 */
export function buildLaunchdPath(dependencies) {
  const dirs = [dependencies.node, dependencies.pnpm, dependencies.gh, dependencies.pi]
    .map((bin) => dirname(bin))
  const base = ['/usr/bin', '/bin', '/usr/sbin', '/sbin']
  const seen = new Set()
  return [...dirs, ...base]
    .filter((dir) => (seen.has(dir) ? false : (seen.add(dir), true)))
    .map((dir) => assertSafePath(dir, 'PATH 目录'))
    .join(':')
}

/** 用模板渲染 plist 内容；只替换占位符，其他内容原样保留。 */
export function renderPlist({ repoRoot: repo, nodeBin, runnerScript, extraPath, logDir, homeDir }) {
  for (const value of [repo, nodeBin, runnerScript, logDir, homeDir]) assertSafePath(value, '路径')
  if (typeof extraPath !== 'string' || extraPath.trim() === '') {
    throw new Error('PATH 不能为空')
  }
  for (const dir of extraPath.split(':')) assertSafePath(dir, 'PATH 目录')
  const template = readFileSync(templatePath, 'utf8')
  return template
    .replaceAll('__REPO_ROOT__', repo)
    .replaceAll('__NODE_BIN__', nodeBin)
    .replaceAll('__RUNNER_SCRIPT__', runnerScript)
    .replaceAll('__EXTRA_PATH__', extraPath)
    .replaceAll('__LOG_DIR__', logDir)
    .replaceAll('__HOME_DIR__', homeDir)
}

/** 校验渲染结果：占位符必须全部替换，且包含关键键。 */
export function validateRenderedPlist(content) {
  if (content.includes('__')) {
    throw new Error('plist 渲染后仍含未替换占位符，fail closed')
  }
  for (const required of ['StartInterval', '<integer>300</integer>', label, 'local-agent-runner.mjs', 'EnvironmentVariables']) {
    if (!content.includes(required)) {
      throw new Error(`plist 缺少关键内容：${required}`)
    }
  }
  // 执行契约：可执行元素不得再经过 shell（/bin/zsh）或 pnpm 间接层
  // （模板注释里的说明文字不算）。
  if (/<string>\s*\/bin\/zsh/.test(content) || /<string>[^<]*agent:run/.test(content)) {
    throw new Error('plist 必须直接用 node 执行 runner 脚本，不得经 shell/pnpm 间接层')
  }
  return true
}

/** plutil -lint 校验（仅 macOS 有 plutil；其他平台跳过并提示）。 */
function lintPlist(path) {
  const lint = run('/usr/bin/plutil', ['-lint', path])
  if (lint.status !== 0) {
    throw new Error(`plutil -lint 校验失败：${lint.stderr || lint.stdout}`)
  }
}

/** launchctl 是否可用（不可用时给出明确指引，不静默）。 */
function assertLaunchctlAvailable() {
  const check = run('/bin/launchctl', ['version'])
  if (check.status !== 0) {
    throw new Error('launchctl 不可用：本脚本仅支持 macOS；disabled 状态下计划任务不会运行，也不会有副作用')
  }
}

function install() {
  assertLaunchctlAvailable()
  const dependencies = resolveLaunchdDependencies()
  const extraPath = buildLaunchdPath(dependencies)
  const logDir = process.env.SELLYOND_AGENT_LOG_DIR?.trim() || defaultLogDir
  const content = renderPlist({
    repoRoot,
    nodeBin: dependencies.node,
    runnerScript: join(repoRoot, 'scripts', 'local-agent-runner.mjs'),
    extraPath,
    logDir,
    homeDir: homedir(),
  })
  validateRenderedPlist(content)
  mkdirSync(logDir, { recursive: true })
  // 已加载的旧定义先卸载，保证改动生效（幂等：不存在时跳过）。
  run('/bin/launchctl', ['unload', plistPath])
  mkdirSync(dirname(plistPath), { recursive: true })
  writeFileSync(plistPath, content, 'utf8')
  lintPlist(plistPath)
  const loaded = run('/bin/launchctl', ['load', plistPath])
  if (loaded.status !== 0) {
    throw new Error(`launchctl load 失败：${loaded.stderr || loaded.stdout}`)
  }
  console.log(`已安装并加载 ${label}`)
  console.log(`  plist：${plistPath}`)
  console.log(`  日志：${logDir}/agent-run.out.log 与 agent-run.err.log`)
  console.log('  验收：launchctl list | grep com.sellyond.agent-run；手工触发见协议文档')
}

function uninstall() {
  assertLaunchctlAvailable()
  if (existsSync(plistPath)) {
    // 只在确认是我们定义时才卸载删除（按 Label 校验）。
    const content = readFileSync(plistPath, 'utf8')
    if (!content.includes(`<string>${label}</string>`)) {
      throw new Error(`plist Label 不是 ${label}，拒绝删除他人配置`)
    }
    run('/bin/launchctl', ['unload', plistPath])
    rmSync(plistPath)
    console.log(`已卸载并删除 ${plistPath}；日志目录保留供排查`)
  } else {
    console.log(`${plistPath} 不存在：无需卸载（幂等）`)
  }
}

function status() {
  const installed = existsSync(plistPath)
  console.log(`plist：${plistPath} ${installed ? '已安装' : '未安装'}`)
  const list = run('/bin/launchctl', ['list', label])
  if (list.status === 0) {
    console.log('launchctl：已加载')
    console.log(list.stdout)
  } else {
    console.log('launchctl：未加载（disabled 或未安装时都不会运行，无副作用）')
  }
}

// 仅在直接执行时进入命令分发；被测试导入时不触碰 launchctl。
const entryUrl = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : ''
if (import.meta.url === entryUrl) {
  const command = process.argv[2]
  if (command === 'install') install()
  else if (command === 'uninstall') uninstall()
  else if (command === 'status') status()
  else if (command === 'print') {
    const dependencies = resolveLaunchdDependencies()
    const logDir = process.env.SELLYOND_AGENT_LOG_DIR?.trim() || defaultLogDir
    const content = renderPlist({
      repoRoot,
      nodeBin: dependencies.node,
      runnerScript: join(repoRoot, 'scripts', 'local-agent-runner.mjs'),
      extraPath: buildLaunchdPath(dependencies),
      logDir,
      homeDir: homedir(),
    })
    validateRenderedPlist(content)
    console.log(content)
  } else {
    console.error('用法：node scripts/local-agent-launchd.mjs <install|uninstall|status|print>')
    process.exit(1)
  }
}
