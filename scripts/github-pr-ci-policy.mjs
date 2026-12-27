import { GITHUB_APP_CONTRACTS } from './github-app-contract.mjs'

const CI_CHECK_NAME = 'SellYond LAN CI'
const staleRunTimeoutMs = 120 * 60 * 1000
const maxAttemptsPerHead = 8

/** 只接受 timer 的无参数模式或唯一、完整的精确 PR/SHA 参数对。 */
export function parseExactTargetArgs(args) {
  if (!Array.isArray(args)) throw new Error('PR CI 参数无效')
  if (args.length === 0) return null
  if (args.length !== 4 || args[0] !== '--pr' || args[2] !== '--sha' ||
      !/^[1-9][0-9]*$/.test(args[1]) || !/^[a-f0-9]{40}$/i.test(args[3])) {
    throw new Error('参数必须为空，或严格使用 --pr <正整数> --sha <40 位 SHA>')
  }
  const number = Number(args[1])
  if (!Number.isSafeInteger(number) || number <= 0) throw new Error('PR CI 参数无效')
  return Object.freeze({ number, headSha: args[3].toLowerCase() })
}

/** 精确目标在每个副作用边界都重新检查开放状态、main base 与完整 head SHA。 */
export function matchesExactPullRequest(pullRequest, target) {
  return Boolean(target && pullRequest?.number === target.number && pullRequest?.state === 'open' &&
    pullRequest?.base?.ref === 'main' && /^[a-f0-9]{40}$/i.test(pullRequest?.head?.sha ?? '') &&
    pullRequest.head.sha.toLowerCase() === target.headSha)
}

/** 构造同一 PR、同一 SHA 的幂等任务标识；不包含分支名或 PR 文本。 */
export function ciExternalId(pullRequestNumber, headSha, attempt) {
  if (!Number.isSafeInteger(pullRequestNumber) || pullRequestNumber <= 0 ||
      !/^[a-f0-9]{40}$/i.test(headSha ?? '') || !Number.isInteger(attempt) || attempt < 1) {
    throw new Error('PR CI 任务标识参数无效')
  }
  return `sellyond-ci:pr-${pullRequestNumber}:${headSha}:attempt-${attempt}`
}

/** 按 PR 编号稳定排序，忽略非 main、关闭或 SHA 无效的 PR。 */
export function eligiblePullRequests(pullRequests) {
  if (!Array.isArray(pullRequests)) throw new Error('GitHub PR 列表格式无效')
  return pullRequests
    .filter((pullRequest) => pullRequest?.state === 'open' && pullRequest?.base?.ref === 'main' &&
      Number.isSafeInteger(pullRequest.number) && pullRequest.number > 0 &&
      /^[a-f0-9]{40}$/i.test(pullRequest.head?.sha ?? ''))
    .sort((left, right) => left.number - right.number)
}

/** 对同一 PR+SHA 去重；显式重试的失败和陈旧任务最多尝试八次。 */
export function planCiAttempt(pullRequestNumber, headSha, checkRuns, now = Date.now(), { retryFailed = false } = {}) {
  if (!Number.isSafeInteger(pullRequestNumber) || pullRequestNumber <= 0 ||
      !/^[a-f0-9]{40}$/i.test(headSha ?? '') || !Array.isArray(checkRuns)) {
    throw new Error('PR CI Check Run 输入无效')
  }
  const prefix = `sellyond-ci:pr-${pullRequestNumber}:${headSha}:attempt-`
  const existing = checkRuns
    .filter((run) => run?.app?.id === GITHUB_APP_CONTRACTS.ci.appId && run?.name === CI_CHECK_NAME &&
      typeof run?.head_sha === 'string' && run.head_sha.toLowerCase() === headSha.toLowerCase() &&
      typeof run.external_id === 'string' && run.external_id.startsWith(prefix))
    .map((run) => ({ ...run, attempt: Number(run.external_id.slice(prefix.length)) }))
    .filter((run) => Number.isInteger(run.attempt) && run.attempt >= 1)
    .sort((left, right) => right.attempt - left.attempt)
  const latest = existing[0]
  if (!latest) return Object.freeze({ action: 'run', attempt: 1 })
  if (latest.status === 'completed') {
    if (latest.conclusion === 'failure' && retryFailed && latest.attempt < maxAttemptsPerHead) {
      return Object.freeze({ action: 'run', attempt: latest.attempt + 1 })
    }
    if (latest.conclusion !== 'timed_out') return Object.freeze({ action: 'skip', reason: 'sha-already-completed' })
  } else if (latest.status === 'in_progress' || latest.status === 'queued') {
    const startedAt = Date.parse(latest.started_at ?? latest.created_at ?? '')
    if (!Number.isFinite(startedAt)) return Object.freeze({ action: 'skip', reason: 'run-time-unknown' })
    if (now - startedAt < staleRunTimeoutMs) return Object.freeze({ action: 'skip', reason: 'run-active' })
    return Object.freeze({ action: 'expire', checkRunId: latest.id, attempt: latest.attempt })
  } else {
    return Object.freeze({ action: 'skip', reason: 'run-state-unknown' })
  }
  if (latest.attempt >= maxAttemptsPerHead) return Object.freeze({ action: 'skip', reason: 'retry-limit' })
  return Object.freeze({ action: 'run', attempt: latest.attempt + 1 })
}

/** 只构造可信 runner 所需环境，禁止把 App token、代理或其他宿主变量继承给 VM 启动器。 */
export function buildCiEnvironment({ databaseUrl, archivePath, headSha, hostEnvironment = process.env, homeDirectory }) {
  if (typeof databaseUrl !== 'string' || !databaseUrl || typeof archivePath !== 'string' || !archivePath ||
      !/^[a-f0-9]{40}$/i.test(headSha ?? '')) {
    throw new Error('PR CI 子进程环境输入无效')
  }
  const environment = {
    PATH: hostEnvironment.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: homeDirectory,
    USER: hostEnvironment.USER ?? 'developer',
    LANG: hostEnvironment.LANG ?? 'C.UTF-8',
    TERM: hostEnvironment.TERM ?? 'dumb',
    DATABASE_URL: databaseUrl,
    SELLYOND_CI_SOURCE_ARCHIVE: archivePath,
    SELLYOND_CI_HEAD_SHA: headSha,
  }
  for (const name of ['SELLYOND_CI_VM_CPUS', 'SELLYOND_CI_VM_MEMORY_MIB']) {
    if (hostEnvironment[name]) environment[name] = hostEnvironment[name]
  }
  return Object.freeze(environment)
}
