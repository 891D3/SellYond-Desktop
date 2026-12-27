import assert from 'node:assert/strict'
import test from 'node:test'
import { GITHUB_APP_CONTRACTS } from './github-app-contract.mjs'
import { buildCiEnvironment, ciExternalId, eligiblePullRequests, matchesExactPullRequest, parseExactTargetArgs, planCiAttempt } from './github-pr-ci-policy.mjs'

const sha = 'a'.repeat(40)
const checkRun = (attempt, overrides = {}) => ({
  id: attempt,
  app: { id: GITHUB_APP_CONTRACTS.ci.appId },
  name: 'SellYond LAN CI',
  head_sha: sha,
  external_id: ciExternalId(7, sha, attempt),
  ...overrides,
})

test('精确目标解析只接受唯一的 PR 与完整 SHA 参数对', () => {
  assert.equal(parseExactTargetArgs([]), null)
  assert.deepEqual(parseExactTargetArgs(['--pr', '211', '--sha', sha]), { number: 211, headSha: sha })
  for (const args of [
    ['--pr', '211'], ['--sha', sha], ['--pr', '211', '--sha', sha, '--pr', '3'],
    ['--pr', '0', '--sha', sha], ['--pr', '-1', '--sha', sha], ['--pr', '01', '--sha', sha],
    ['--pr', '9007199254740992', '--sha', sha], ['--pr', '211', '--sha', 'abc'],
    ['--pr', '211', '--sha', sha, '--unknown'], ['--sha', sha, '--pr', '211'],
  ]) assert.throws(() => parseExactTargetArgs(args), /参数/)
})

test('精确 PR 每次核验都要求相同编号、开放状态、main base 和完整 SHA', () => {
  const target = { number: 211, headSha: sha }
  assert.equal(matchesExactPullRequest({ number: 211, state: 'open', base: { ref: 'main' }, head: { sha } }, target), true)
  for (const pullRequest of [
    { number: 212, state: 'open', base: { ref: 'main' }, head: { sha } },
    { number: 211, state: 'closed', base: { ref: 'main' }, head: { sha } },
    { number: 211, state: 'open', base: { ref: 'release' }, head: { sha } },
    { number: 211, state: 'open', base: { ref: 'main' }, head: { sha: 'short' } },
    { number: 211, state: 'open', base: { ref: 'main' }, head: { sha: 'b'.repeat(40) } },
  ]) assert.equal(matchesExactPullRequest(pullRequest, target), false)
})

test('external id 绑定 PR、完整 SHA 与正整数尝试次数', () => {
  assert.equal(ciExternalId(7, sha, 2), `sellyond-ci:pr-7:${sha}:attempt-2`)
  assert.throws(() => ciExternalId(0, sha, 1), /无效/)
  assert.throws(() => ciExternalId(7, 'short', 1), /无效/)
  assert.throws(() => ciExternalId(7, sha, 0), /无效/)
})

test('PR 候选只选开放且目标为 main 的有效 SHA 并按编号稳定排序', () => {
  const pullRequests = eligiblePullRequests([
    { number: 9, state: 'open', base: { ref: 'main' }, head: { sha } },
    { number: 4, state: 'closed', base: { ref: 'main' }, head: { sha } },
    { number: 3, state: 'open', base: { ref: 'release' }, head: { sha } },
    { number: 2, state: 'open', base: { ref: 'main' }, head: { sha: 'short' } },
    { number: 7, state: 'open', base: { ref: 'main' }, head: { sha } },
  ])
  assert.deepEqual(pullRequests.map(({ number }) => number), [7, 9])
})

test('新的 head 创建一次任务，同一 SHA 完成状态会去重', () => {
  assert.deepEqual(planCiAttempt(7, sha, []), { action: 'run', attempt: 1 })
  assert.deepEqual(planCiAttempt(7, sha, [checkRun(1, { status: 'completed', conclusion: 'success' })]), {
    action: 'skip', reason: 'sha-already-completed',
  })
  assert.deepEqual(planCiAttempt(7, sha, [checkRun(1, { status: 'completed', conclusion: 'failure' })]), {
    action: 'skip', reason: 'sha-already-completed',
  })
  assert.deepEqual(planCiAttempt(7, sha, [checkRun(1, { status: 'completed', conclusion: 'failure' })], Date.now(), {
    retryFailed: true,
  }), { action: 'run', attempt: 2 })
})

test('相同名称、external_id 与 SHA 的其他 GitHub App Check 不得抑制 CI', () => {
  const forgedRun = checkRun(1, { app: { id: GITHUB_APP_CONTRACTS.ci.appId + 1 } })
  assert.deepEqual(planCiAttempt(7, sha, [forgedRun]), { action: 'run', attempt: 1 })
  assert.deepEqual(planCiAttempt(7, sha, [checkRun(1, { head_sha: 'b'.repeat(40) })]), {
    action: 'run', attempt: 1,
  })
})

test('活动和无法证明启动时间的任务均跳过，超时任务先被标记过期', () => {
  const now = Date.now()
  assert.deepEqual(planCiAttempt(7, sha, [checkRun(1, { status: 'in_progress', started_at: new Date(now - 1000).toISOString() })], now), {
    action: 'skip', reason: 'run-active',
  })
  assert.deepEqual(planCiAttempt(7, sha, [checkRun(1, { status: 'in_progress' })], now), {
    action: 'skip', reason: 'run-time-unknown',
  })
  assert.deepEqual(planCiAttempt(7, sha, [checkRun(1, { status: 'in_progress', started_at: new Date(now - 121 * 60_000).toISOString() })], now), {
    action: 'expire', checkRunId: 1, attempt: 1,
  })
})

test('只对 timed_out 自动重试且最多八次，未知状态 fail closed', () => {
  assert.deepEqual(planCiAttempt(7, sha, [checkRun(1, { status: 'completed', conclusion: 'timed_out' })]), {
    action: 'run', attempt: 2,
  })
  assert.deepEqual(planCiAttempt(7, sha, [checkRun(8, { status: 'completed', conclusion: 'timed_out' })]), {
    action: 'skip', reason: 'retry-limit',
  })
  assert.deepEqual(planCiAttempt(7, sha, [checkRun(2, { status: 'queued' })]), {
    action: 'skip', reason: 'run-time-unknown',
  })
  assert.deepEqual(planCiAttempt(7, sha, [checkRun(2, { status: 'action_required' })]), {
    action: 'skip', reason: 'run-state-unknown',
  })
})

test('VM runner 只继承显式允许的环境变量，不带 GitHub 凭证或代理', () => {
  const environment = buildCiEnvironment({
    databaseUrl: ['postgresql:', '//', 'test-only'].join(''),
    archivePath: '/tmp/pr.tar.gz',
    headSha: sha,
    homeDirectory: '/home/developer',
    hostEnvironment: {
      PATH: '/usr/bin',
      USER: 'developer',
      HOME: '/unsafe/host-home',
      GH_TOKEN: 'ghp_should-not-pass',
      GITHUB_TOKEN: 'ghs_should-not-pass',
      HTTPS_PROXY: 'http://proxy.invalid',
      SELLYOND_GITHUB_CI_PRIVATE_KEY_PATH: '/private/key.pem',
      SELLYOND_CI_VM_CPUS: '8',
    },
  })
  assert.deepEqual(Object.keys(environment).sort(), [
    'DATABASE_URL', 'HOME', 'LANG', 'PATH', 'SELLYOND_CI_HEAD_SHA',
    'SELLYOND_CI_SOURCE_ARCHIVE', 'SELLYOND_CI_VM_CPUS', 'TERM', 'USER',
  ])
  assert.equal(environment.HOME, '/home/developer')
  assert.equal(environment.SELLYOND_CI_VM_CPUS, '8')
  assert.equal(environment.GH_TOKEN, undefined)
  assert.equal(environment.GITHUB_TOKEN, undefined)
  assert.equal(environment.HTTPS_PROXY, undefined)
  assert.equal(environment.SELLYOND_GITHUB_CI_PRIVATE_KEY_PATH, undefined)
})
