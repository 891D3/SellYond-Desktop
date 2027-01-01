import assert from 'node:assert/strict'
import test from 'node:test'
import { runPoller } from './github-pr-ci-poll.mjs'

const sha = 'c'.repeat(40)
const target = Object.freeze({ number: 211, headSha: sha })
const pr = (overrides = {}) => ({
  number: 211,
  state: 'open',
  base: { ref: 'main' },
  head: { sha },
  ...overrides,
})

function createHarness({ driftAt = 0, drift = () => ({ head: { sha: 'd'.repeat(40) } }) } = {}) {
  const calls = []
  let pullRequestReads = 0
  const api = {
    async listOpenPullRequests() {
      calls.push('list-open')
      throw new Error('精确模式不应读取开放 PR 列表')
    },
    async getPullRequest(number) {
      calls.push(`get-pr:${number}`)
      pullRequestReads += 1
      return pullRequestReads === driftAt ? pr(drift()) : pr()
    },
    async listCheckRuns(headSha) {
      calls.push(`checks:${headSha}`)
      return []
    },
    async createCheckRun(input) {
      calls.push(`create:${input.headSha}`)
      return { id: 42 }
    },
    async completeCheckRun(input) {
      calls.push(`complete:${input.conclusion}`)
    },
    async downloadSourceArchive(headSha) {
      calls.push(`download:${headSha}`)
      return {}
    },
  }
  return { api, calls }
}

test('精确轮询只读取指定 PR，不调用开放 PR 列表，并只对精确 SHA 去重和执行', async () => {
  const { api, calls } = createHarness()
  await runPoller({
    api,
    exactTarget: target,
    databaseUrl: ['postgresql:', '//', 'test-only'].join(''),
    saveArchive: async (_api, headSha) => {
      calls.push(`save-archive:${headSha}`)
      return { archivePath: '/private/test.tar.gz' }
    },
    runVm: async (_databaseUrl, archivePath, headSha) => calls.push(`vm:${archivePath}:${headSha}`),
  })
  assert.equal(calls.includes('list-open'), false)
  assert.equal(calls.filter((call) => call === 'get-pr:211').length, 5)
  assert.ok(calls.includes(`checks:${sha}`))
  assert.ok(calls.includes(`create:${sha}`))
  assert.ok(calls.includes(`vm:/private/test.tar.gz:${sha}`))
  assert.ok(calls.includes('complete:success'))
})

test('Check 创建前的 SHA 漂移或 base 变化会拒绝创建 Check', async () => {
  for (const change of [
    () => ({ head: { sha: 'e'.repeat(40) } }),
    () => ({ base: { ref: 'release' } }),
    () => ({ state: 'closed' }),
  ]) {
    const { api, calls } = createHarness({ driftAt: 2, drift: change })
    await runPoller({ api, exactTarget: target, saveArchive: async () => { throw new Error('不可下载') } })
    assert.equal(calls.some((call) => call.startsWith('create:')), false)
    assert.equal(calls.includes('list-open'), false)
  }
})

test('Check 创建后、归档下载前的漂移会取消且不下载归档', async () => {
  const { api, calls } = createHarness({ driftAt: 3 })
  await runPoller({ api, exactTarget: target, saveArchive: async () => { calls.push('save-archive'); throw new Error('不可下载') } })
  assert.ok(calls.includes(`create:${sha}`))
  assert.equal(calls.includes('save-archive'), false)
  assert.ok(calls.includes('complete:cancelled'))
  assert.equal(calls.includes('list-open'), false)
})

test('归档下载后、guest 执行前发现 SHA 漂移会取消并禁止启动 VM', async () => {
  const { api, calls } = createHarness({ driftAt: 4 })
  await runPoller({
    api,
    exactTarget: target,
    saveArchive: async () => ({ archivePath: '/private/test.tar.gz' }),
    runVm: async () => calls.push('vm'),
  })
  assert.ok(calls.includes('complete:cancelled'))
  assert.equal(calls.includes('vm'), false)
  assert.equal(calls.includes('list-open'), false)
})

test('VM 完成后发现 PR 关闭或 SHA 漂移会将旧 Check 取消', async () => {
  const { api, calls } = createHarness({ driftAt: 5, drift: () => ({ state: 'closed' }) })
  await runPoller({
    api,
    exactTarget: target,
    saveArchive: async () => ({ archivePath: '/private/test.tar.gz' }),
    runVm: async () => calls.push('vm'),
  })
  assert.ok(calls.includes('vm'))
  assert.ok(calls.includes('complete:cancelled'))
  assert.equal(calls.includes('complete:success'), false)
  assert.equal(calls.includes('list-open'), false)
})
