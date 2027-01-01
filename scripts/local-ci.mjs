import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { validateGuestDatabaseUrl } from '../ops/ci/local-test-database.mjs'

const runnerRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
// PR archive may predate the CI runner; the trusted host runner can point at the exact SHA source tree.
const repositoryRoot = process.env.SELLYOND_CI_SOURCE_ROOT
  ? path.resolve(process.env.SELLYOND_CI_SOURCE_ROOT)
  : runnerRoot
const packageManager = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm'

/** 顺序执行 VM 内的本地 CI 步骤，任何失败都立即终止本轮任务。 */
function runStep(name, command, arguments_, environment = process.env) {
  return new Promise((resolve, reject) => {
    console.log(`\n=== ${name} ===`)
    const child = spawn(command, arguments_, {
      cwd: repositoryRoot,
      env: environment,
      stdio: 'inherit',
    })
    child.once('error', (error) => reject(new Error(`${name} 启动失败：${error.message}`)))
    child.once('exit', (code, signal) => {
      if (signal) reject(new Error(`${name} 被信号 ${signal} 中止`))
      else if (code !== 0) reject(new Error(`${name} 失败，退出码 ${code ?? 1}`))
      else resolve()
    })
  })
}

async function main() {
  if (process.argv[2] !== '--guest' || process.env.SELLYOND_LOCAL_CI_VM_GUEST !== '1') {
    throw new Error('CI 步骤只能由受控的一次性本地 CI VM 启动')
  }
  validateGuestDatabaseUrl(process.env.DATABASE_URL ?? '')
  const branch = process.env.SELLYOND_CI_BRANCH?.trim()
  if (!branch) throw new Error('VM 缺少本地 CI 分支标识')
  const headSha = process.env.SELLYOND_CI_HEAD_SHA?.trim() ?? ''
  if (headSha && !/^[a-f0-9]{40}$/i.test(headSha)) throw new Error('VM 缺少有效的完整 head SHA')
  for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) {
    process.env[name] = ''
  }

  console.log(headSha ? `VM 内 PR CI 目标 SHA：${headSha}` : `VM 内本地 CI 分支：${branch}`)
  console.log(`数据库目标：guestfwd ${process.env.SELLYOND_GUEST_DB_HOST || "127.0.0.1"}:5432/sellyond_dev_test`)
  await runStep('安装锁定依赖（国内 npm 镜像直连）', packageManager, [
    'install', '--frozen-lockfile', '--registry=https://registry.npmmirror.com',
  ])
  await runStep('自动化契约测试', packageManager, ['test:automation'])
  await runStep('Server 单元测试', packageManager, ['--filter', '@sellyond/server', 'test:unit'])
  await runStep('TypeScript 类型检查', packageManager, ['typecheck'])
  await runStep('Lint', packageManager, ['lint'])
  await runStep('Web/API 构建', packageManager, ['build'])
  await runStep('本机 PostgreSQL 请求级连接检查', packageManager, ['check:ephemeral-api'])
  const browserEnvironment = {
    ...process.env,
    PLAYWRIGHT_DOWNLOAD_HOST: 'https://cdn.npmmirror.com/binaries/playwright',
    HTTP_PROXY: '',
    HTTPS_PROXY: '',
    ALL_PROXY: '',
    NO_PROXY: '*',
    http_proxy: '',
    https_proxy: '',
    all_proxy: '',
    no_proxy: '*',
  }
  await runStep('Chromium（国内镜像直连）', packageManager, [
    'exec', 'playwright', 'install', 'chromium',
  ], browserEnvironment)

  const e2eEnvironment = {
    ...process.env,
    SELLYOND_E2E_ASSERTION_TIMEOUT_MS: process.env.SELLYOND_E2E_ASSERTION_TIMEOUT_MS || '15000',
    SELLYOND_E2E_MEDIA_TIMEOUT_MS: process.env.SELLYOND_E2E_MEDIA_TIMEOUT_MS || '60000',
  }
  await runStep('真实 E2E（共享端口锁）', packageManager, ['test:e2e:locked'], e2eEnvironment)
  console.log('\nVM 内本地 CI 全部步骤通过。')
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : 'VM 内本地 CI 失败')
  process.exitCode = 1
})
