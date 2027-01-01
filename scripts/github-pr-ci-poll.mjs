import { createWriteStream } from 'node:fs'
import { chmod, mkdtemp } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { pipeline } from 'node:stream/promises'
import { spawn } from 'node:child_process'
import { createGitHubAppApi } from './github-app-api.mjs'
import { createGitHubInstallationToken, loadGitHubAppPrivateKey } from './github-app-auth.mjs'
import { GITHUB_APP_CONTRACTS } from './github-app-contract.mjs'
import { loadLocalDevelopmentEnvironment } from './local-dev-config.mjs'
import { buildCiEnvironment, ciExternalId, eligiblePullRequests, matchesExactPullRequest, parseExactTargetArgs, planCiAttempt } from './github-pr-ci-policy.mjs'
import { createSourceArchiveCleanup } from './source-archive-cleanup.mjs'

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const ciCheckName = 'SellYond LAN CI'
const ciClientId = GITHUB_APP_CONTRACTS.ci.clientId
const sourceArchiveCleanup = createSourceArchiveCleanup()
const defaultPrivateKeyPath = path.join(os.homedir(), '.config/sellyond/github-apps/ci.pem')

/** 在现有一次性 KVM runner 中运行唯一被领取的 PR head。 */
function runVmCi(databaseUrl, archivePath, headSha) {
  return new Promise((resolve, reject) => {
    console.log(`启动一次性 VM：PR CI SHA ${headSha}`)
    const child = spawn(process.execPath, [path.join(repositoryRoot, 'scripts/local-ci-vm.mjs')], {
      cwd: repositoryRoot,
      env: buildCiEnvironment({
        databaseUrl,
        archivePath,
        headSha,
        hostEnvironment: process.env,
        homeDirectory: os.homedir(),
      }),
      stdio: 'inherit',
    })
    child.once('error', () => reject(new Error('一次性 VM CI 进程启动失败')))
    child.once('exit', (code, signal) => {
      if (signal) reject(new Error(`一次性 VM CI 被信号 ${signal} 中止`))
      else if (code !== 0) reject(new Error(`一次性 VM CI 失败，退出码 ${code ?? 1}`))
      else resolve()
    })
  })
}

/** 把受大小限制的归档流写进本轮私有临时目录，成功或失败后均由调用者清理。 */
async function saveSourceArchive(api, headSha) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'sellyond-pr-ci-'))
  const archivePath = path.join(directory, 'source.tar.gz')
  sourceArchiveCleanup.track(directory, archivePath)
  try {
    await chmod(directory, 0o700)
    await pipeline(await api.downloadSourceArchive(headSha), createWriteStream(archivePath, {
      flags: 'wx',
      mode: 0o600,
    }))
    return { directory, archivePath }
  } catch (error) {
    await sourceArchiveCleanup.cleanup(directory)
    throw error
  }
}

/** 刷新短期安装 token，避免长时间测试在结束回写时遇到一小时 token 过期。 */
async function createCiApi(privateKey) {
  const installation = await createGitHubInstallationToken({ role: 'ci', clientId: ciClientId, privateKey })
  return createGitHubAppApi({ token: installation.token })
}

/** 每轮最多执行一个 PR；精确模式不枚举开放 PR，保持单 VM 调度。 */
export async function runPoller({ api, exactTarget = null, databaseUrl, runVm = runVmCi,
  saveArchive = saveSourceArchive, refreshApi = async () => api,
  retryFailed = process.env.SELLYOND_CI_RETRY_FAILED === '1' } = {}) {
  let pullRequests
  if (exactTarget) {
    const exactPullRequest = await api.getPullRequest(exactTarget.number)
    if (!matchesExactPullRequest(exactPullRequest, exactTarget)) {
      console.log(`PR #${exactTarget.number} 不再匹配指定的开放 main head SHA。`)
      return
    }
    pullRequests = [exactPullRequest]
  } else {
    pullRequests = eligiblePullRequests(await api.listOpenPullRequests())
  }

  for (const listedPullRequest of pullRequests) {
    const number = listedPullRequest.number
    const initialHeadSha = (exactTarget?.headSha ?? listedPullRequest.head.sha).toLowerCase()
    const checks = await api.listCheckRuns(initialHeadSha)
    const attempt = planCiAttempt(number, initialHeadSha, checks, Date.now(), {
      retryFailed,
    })
    if (attempt.action === 'skip') continue

    if (attempt.action === 'expire') {
      await api.completeCheckRun({
        checkRunId: attempt.checkRunId,
        conclusion: 'timed_out',
        title: '本机 CI 协调任务超时',
        summary: '超过 120 分钟仍处于运行状态，已标记超时；轮询器可按重试上限重新领取。',
      })
      continue
    }

    const pullRequest = await api.getPullRequest(number)
    const target = exactTarget ?? { number, headSha: initialHeadSha }
    if (!matchesExactPullRequest(pullRequest, target)) {
      continue
    }

    const externalId = ciExternalId(number, initialHeadSha, attempt.attempt)
    const checkRun = await api.createCheckRun({ name: ciCheckName, headSha: initialHeadSha, externalId })
    if (!Number.isSafeInteger(checkRun.id) || checkRun.id <= 0) {
      throw new Error('GitHub 未返回有效 Check Run ID；VM 未启动')
    }

    let archive
    let ciError
    try {
      const archivePullRequest = await api.getPullRequest(number)
      if (!matchesExactPullRequest(archivePullRequest, target)) {
        await api.completeCheckRun({
          checkRunId: checkRun.id,
          conclusion: 'cancelled',
          title: 'PR head 已更新',
          summary: '源码归档下载前 PR 状态、base 或 head SHA 已变化，任务已取消。',
        })
        return
      }
      archive = await saveArchive(api, initialHeadSha)
      const confirmedPullRequest = await api.getPullRequest(number)
      if (!matchesExactPullRequest(confirmedPullRequest, target)) {
        await api.completeCheckRun({
          checkRunId: checkRun.id,
          conclusion: 'cancelled',
          title: 'PR head 已更新',
          summary: '源码下载期间 PR 状态、base 或 head SHA 已变化，本 SHA 未送入 VM。',
        })
        return
      }
      await runVm(databaseUrl, archive.archivePath, initialHeadSha)
    } catch (error) {
      ciError = error instanceof Error ? error : new Error('PR CI 发生未知错误')
    } finally {
      if (archive) {
        await sourceArchiveCleanup.cleanup(archive.directory)
      }
    }

    // CI 可能运行较久；回写前重新签发安装 token，并以最新 PR head 决定结论。
    api = await refreshApi()
    const latestPullRequest = await api.getPullRequest(number)
    if (!matchesExactPullRequest(latestPullRequest, target)) {
      await api.completeCheckRun({
        checkRunId: checkRun.id,
        conclusion: 'cancelled',
        title: 'PR head 已更新',
        summary: 'CI 期间 PR 状态、base 或 head SHA 已变化；当前 SHA 的 Check 不代表最新 head 通过。',
      })
      return
    }

    if (ciError) {
      await api.completeCheckRun({
        checkRunId: checkRun.id,
        conclusion: 'failure',
        title: '本机 CI 未通过',
        summary: '一次性 VM CI 未完成或有检查失败。详细日志保留在 200 本地运行终端，不写入 GitHub 输出。',
      })
      console.error(ciError.message)
      process.exitCode = 1
      return
    }

    await api.completeCheckRun({
      checkRunId: checkRun.id,
      conclusion: 'success',
      title: '本机 CI 通过',
      summary: `一次性 KVM VM 已对精确 SHA ${initialHeadSha} 完成 CI。`,
    })
    console.log(`PR #${number} 的 CI 已通过：${initialHeadSha}`)
    return
  }

  console.log('当前没有待运行的开放 PR head。')
}

async function main() {
  sourceArchiveCleanup.installTerminationHandlers()
  const exactTarget = parseExactTargetArgs(process.argv.slice(2))
  loadLocalDevelopmentEnvironment(repositoryRoot)
  const privateKeyPath = process.env.SELLYOND_GITHUB_CI_PRIVATE_KEY_PATH?.trim() || defaultPrivateKeyPath
  const privateKey = await loadGitHubAppPrivateKey(privateKeyPath)
  let api = await createCiApi(privateKey)
  await runPoller({
    api,
    exactTarget,
    databaseUrl: process.env.DATABASE_URL,
    refreshApi: async () => {
      api = await createCiApi(privateKey)
      return api
    },
  })
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : 'PR CI 轮询失败')
    process.exitCode = 1
  })
}
