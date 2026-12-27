import { execFileSync, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { findAvailablePort, loadLocalDevelopmentEnvironment } from './local-dev-config.mjs'

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const fixedMainPorts = { web: 5173, api: 8787 }
const reservedPorts = new Set([5173, 8787, 4174, 8788, 8790, 8791])
const webHost = '0.0.0.0'
const apiHost = '127.0.0.1'
const children = []
let stopping = false
let resolveStopped
const stopped = new Promise((resolve) => { resolveStopped = resolve })

// 无论启动阶段还是运行阶段收到终止信号，都只结束本脚本创建的两个服务。
process.once('SIGINT', () => void stopServices(0))
process.once('SIGTERM', () => void stopServices(0))

/** 从服务器现有网卡中列出可访问的 IPv4 地址，不将内网地址硬编码进源码。 */
function webAddresses(port) {
  const addresses = ['127.0.0.1']
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv4' && !entry.internal && !addresses.includes(entry.address)) {
        addresses.push(entry.address)
      }
    }
  }
  return addresses.map((address) => `http://${address}:${port}`)
}

/** 同步读取分支名称，避免把 Git 输出交给 shell 解释。 */
function getBranchName() {
  const branch = execFileSync('git', ['branch', '--show-current'], {
    cwd: repositoryRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
  if (!branch || branch === 'HEAD') throw new Error('当前 checkout 没有本地分支名')
  return branch
}

/** 启动一个子进程并为退出异常登记统一的停止处理。 */
function startService(name, command, arguments_, cwd, environment) {
  const child = spawn(command, arguments_, {
    cwd,
    env: environment,
    stdio: 'inherit',
  })
  children.push({ name, child })
  child.once('error', (error) => {
    console.error(`${name} 启动失败：${error.message}`)
    void stopServices(1)
  })
  child.once('exit', (code, signal) => {
    if (stopping) return
    const result = signal ? `signal ${signal}` : `exit ${code ?? 1}`
    console.error(`${name} 意外退出（${result}）`)
    void stopServices(code && code !== 0 ? code : 1)
  })
  return child
}

/** 等待本机 HTTP 健康检查成功，同时尽早发现服务进程提前退出。 */
async function waitForHttp(name, url, isReady, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs
  let lastStatus = 'no response'
  while (Date.now() < deadline) {
    if (stopping) throw new Error(`${name} 启动期间有其他服务退出`)
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1_500) })
      if (await isReady(response)) return
      lastStatus = `HTTP ${response.status}`
    } catch (error) {
      lastStatus = error instanceof Error ? error.name : 'request failed'
    }
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  throw new Error(`${name} 未在限定时间内就绪（${lastStatus}）`)
}

/** 逐个结束本命令创建的服务；超时后只终止本进程树的直接子进程。 */
async function stopServices(exitCode = 0) {
  if (stopping) return
  stopping = true
  const pending = children.map(({ child }) => new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve()
    child.once('exit', resolve)
    child.kill('SIGTERM')
  }))
  const forceTimer = setTimeout(() => {
    for (const { child } of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    }
  }, 8_000)
  forceTimer.unref()
  await Promise.all(pending)
  clearTimeout(forceTimer)
  process.exitCode = exitCode
  resolveStopped()
}

async function main() {
  const mode = process.argv[2]
  if (!['main', 'branch'].includes(mode)) {
    throw new Error('用法：node scripts/local-dev-stack.mjs <main|branch>')
  }

  const branch = getBranchName()
  if (stopping) return
  if (mode === 'main' && branch !== 'main') {
    throw new Error(`固定端口服务只允许在本地 main 启动；当前分支为 ${branch}`)
  }
  if (mode === 'branch' && branch === 'main') {
    throw new Error('分支临时端口服务不能从 main 启动；请在功能分支 checkout 中运行')
  }

  const { mainCheckout } = loadLocalDevelopmentEnvironment(repositoryRoot)
  const ports = mode === 'main'
    ? fixedMainPorts
    : {
      api: await findAvailablePort(reservedPorts),
      web: await findAvailablePort(reservedPorts),
    }
  const viteEntrypoint = path.join(repositoryRoot, 'apps/web/node_modules/vite/bin/vite.js')
  if (!existsSync(viteEntrypoint)) {
    throw new Error('当前 checkout 缺少依赖；先运行 pnpm install --frozen-lockfile')
  }

  const environment = {
    ...process.env,
    NODE_ENV: 'development',
    HOST: apiHost,
    PORT: String(ports.api),
    SELLYOND_E2E_API_PORT: String(ports.api),
  }
  startService(
    'SellYond API',
    process.execPath,
    ['--import', 'tsx', '--watch', 'src/index.ts'],
    path.join(repositoryRoot, 'apps/server'),
    environment,
  )

  try {
    await waitForHttp('SellYond API', `http://127.0.0.1:${ports.api}/health`, async (response) => {
      if (!response.ok) return false
      const body = await response.json()
      return body.status === 'ok' && body.database === 'ok'
    })

    const webEnvironment = { ...environment, PORT: String(ports.web) }
    startService(
      'SellYond Web',
      process.execPath,
      [viteEntrypoint, '--host', webHost, '--port', String(ports.web), '--strictPort'],
      path.join(repositoryRoot, 'apps/web'),
      webEnvironment,
    )
    await waitForHttp('SellYond Web', `http://127.0.0.1:${ports.web}/`, async (response) => response.ok)
  } catch (error) {
    await stopServices(1)
    throw error
  }

  console.log(`本地 ${mode === 'main' ? 'main' : `分支 ${branch}`} 服务已就绪`)
  console.log(`API: http://127.0.0.1:${ports.api}/health`)
  console.log(`Web: ${webAddresses(ports.web).join('  ')}`)
  if (mode === 'branch') console.log(`共享配置来源：${mainCheckout}/.env.local（内容不输出）`)
  console.log('按 Ctrl-C 停止本次启动的服务。')

  await stopped
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : '本地开发服务启动失败')
  process.exitCode = 1
});
