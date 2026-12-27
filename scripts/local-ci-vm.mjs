import { execFileSync, spawn } from 'node:child_process'
import { lstat } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadLocalDevelopmentEnvironment } from './local-dev-config.mjs'
import { canPromoteCiCache } from './local-ci-cache-policy.mjs'

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/** 在宿主机确认分支和私有数据库边界后，委托专用 QEMU runner 启动一次性 VM。 */
async function main() {
  const { mainCheckout } = loadLocalDevelopmentEnvironment(repositoryRoot)
  const branch = execFileSync('git', ['branch', '--show-current'], {
    cwd: repositoryRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
  if (!branch || branch === 'HEAD') throw new Error('本地 CI 必须在有名称的本地分支中运行')

  const sourceArchive = process.env.SELLYOND_CI_SOURCE_ARCHIVE?.trim()
  const headSha = process.env.SELLYOND_CI_HEAD_SHA?.trim()
  if (sourceArchive || headSha) {
    if (!sourceArchive || !/^[a-f0-9]{40}$/i.test(headSha ?? '')) {
      throw new Error('PR CI 必须同时提供源码归档路径和完整 40 位 head SHA')
    }
    let metadata
    try {
      metadata = await lstat(sourceArchive)
    } catch {
      throw new Error('PR CI 源码归档文件不可用')
    }
    if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size <= 0 || metadata.size > 500 * 1024 * 1024) {
      throw new Error('PR CI 源码归档必须是非空、非链接且不超过 500 MiB 的常规文件')
    }
  }

  // 只有完整同步且无工作树改动的 origin/main CI 才能刷新后续 PR 读取的可信缓存。
  let promoteCache = false
  if (branch === 'main' && !sourceArchive && !headSha) {
    try {
      const upstreamRef = execFileSync('git', ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'], {
        cwd: repositoryRoot,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim()
      const currentSha = execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: repositoryRoot,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim()
      const upstreamSha = upstreamRef === 'origin/main'
        ? execFileSync('git', ['rev-parse', 'refs/remotes/origin/main'], {
          cwd: repositoryRoot,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        }).trim()
        : ''
      const worktreeClean = execFileSync('git', ['status', '--porcelain', '--untracked-files=normal'], {
        cwd: repositoryRoot,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim() === ''
      promoteCache = canPromoteCiCache({
        branch,
        isPrCi: false,
        headSha,
        upstreamRef,
        currentSha,
        upstreamSha,
        worktreeClean,
      })
    } catch {
      // 没有 upstream、远端引用或 Git 元数据时继续普通隔离 CI，但不预热基盘。
      promoteCache = false
    }
  }

  console.log(sourceArchive ? `PR CI 目标 SHA：${headSha}` : `本地 CI 分支：${branch}`)
  console.log(`私有数据库配置来源：${mainCheckout}/.env.local（内容不输出）`)
  console.log('CI 执行位置：一次性 KVM VM；资源默认 8 vCPU、8192 MiB、16 GiB 临时盘')
  if (promoteCache) console.log('缓存基盘：仅在本轮 CI 完整通过后刷新')
  const environment = {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: process.env.HOME ?? '',
    USER: process.env.USER ?? 'developer',
    LANG: process.env.LANG ?? 'C.UTF-8',
    TERM: process.env.TERM ?? 'dumb',
    DATABASE_URL: process.env.DATABASE_URL,
    SELLYOND_CI_BRANCH: sourceArchive ? `pr-${headSha.slice(0, 12)}` : branch,
  }
  if (sourceArchive) {
    environment.SELLYOND_CI_SOURCE_ARCHIVE = sourceArchive
    environment.SELLYOND_CI_HEAD_SHA = headSha
  }
  if (promoteCache) environment.SELLYOND_CI_CACHE_PROMOTE = '1'
  for (const name of ['SELLYOND_CI_VM_CPUS', 'SELLYOND_CI_VM_MEMORY_MIB']) {
    if (process.env[name]) environment[name] = process.env[name]
  }
  await new Promise((resolve, reject) => {
    const child = spawn('bash', ['ops/ci/run-local-ci-vm.sh'], {
      cwd: repositoryRoot,
      env: environment,
      stdio: 'inherit',
    })
    child.once('error', (error) => reject(new Error(`本地 CI VM runner 启动失败：${error.message}`)))
    child.once('exit', (code, signal) => {
      if (signal) reject(new Error(`本地 CI VM 被信号 ${signal} 中止`))
      else if (code !== 0) reject(new Error(`本地 CI VM 失败，退出码 ${code ?? 1}`))
      else resolve()
    })
  })
  console.log(sourceArchive
    ? `\nPR SHA ${headSha} 的一次性 CI VM 全部步骤通过。`
    : '\n本地分支 CI VM 全部步骤通过。')
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : '本地 CI VM 启动失败')
  process.exitCode = 1
})
