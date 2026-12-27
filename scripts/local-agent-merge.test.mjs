import assert from 'node:assert/strict'
import test from 'node:test'
import { mergeReadyPullRequestFromScan, scanMergeReadyPullRequests, validateMergeCandidate } from './local-agent-merge.mjs'

function pullRequest(overrides = {}) {
  return {
    number: 42,
    state: 'OPEN',
    isDraft: false,
    baseRefName: 'main',
    headRefName: 'agent/issue-9',
    headRefOid: 'a'.repeat(40),
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    reviewDecision: '',
    statusCheckRollup: [{
      __typename: 'CheckRun',
      name: 'Verify',
      status: 'COMPLETED',
      conclusion: 'SUCCESS',
    }],
    ...overrides,
  }
}

test('只允许合并 CI 全部通过且处于 CLEAN 状态的 Issue 修复 PR', () => {
  assert.deepEqual(validateMergeCandidate(pullRequest()), {
    number: 42,
    headRefName: 'agent/issue-9',
    headRefOid: 'a'.repeat(40),
  })
})

test('Draft、非修复分支、冲突和待处理修改意见都不能自动合并', () => {
  assert.throws(() => validateMergeCandidate(pullRequest({ isDraft: true })), /Draft/)
  assert.throws(
    () => validateMergeCandidate(pullRequest({ headRefName: 'feature/manual-fix' })),
    /agent\/issue/,
  )
  assert.throws(
    () => validateMergeCandidate(pullRequest({ mergeable: 'CONFLICTING' })),
    /冲突/,
  )
  assert.throws(
    () => validateMergeCandidate(pullRequest({ reviewDecision: 'CHANGES_REQUESTED' })),
    /修改意见/,
  )
})

test('检查待定、失败、缺失或 mergeStateStatus 非 CLEAN 时阻止合并', () => {
  assert.throws(
    () => validateMergeCandidate(pullRequest({
      statusCheckRollup: [{
        __typename: 'CheckRun',
        name: 'Verify',
        status: 'IN_PROGRESS',
        conclusion: '',
      }],
    })),
    /没有成功/,
  )
  assert.throws(
    () => validateMergeCandidate(pullRequest({
      statusCheckRollup: [{
        __typename: 'CheckRun',
        name: 'Verify',
        status: 'COMPLETED',
        conclusion: 'FAILURE',
      }],
    })),
    /没有成功/,
  )
  assert.throws(
    () => validateMergeCandidate(pullRequest({ statusCheckRollup: [] })),
    /没有成功/,
  )
  assert.throws(
    () => validateMergeCandidate(pullRequest({ mergeStateStatus: 'BLOCKED' })),
    /CLEAN/,
  )
})

// ---- 扫描 + Ready + 锁定 SHA 合并（mergeReadyPullRequestFromScan）----

const shaA = 'a'.repeat(40)
const shaB = 'b'.repeat(40)

/** 真实 gh pr view JSON 形状的候选：Draft、ci/lan-runner 成功、可合并。 */
function scanView(overrides = {}) {
  return {
    number: 7,
    state: 'OPEN',
    isDraft: true,
    baseRefName: 'main',
    headRefName: 'agent/issue-9',
    headRefOid: shaA,
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    reviewDecision: '',
    statusCheckRollup: [
      { __typename: 'CheckRun', name: 'ci/lan-runner', status: 'COMPLETED', conclusion: 'SUCCESS' },
      { __typename: 'CheckRun', name: 'Verify', status: 'COMPLETED', conclusion: 'SKIPPED' },
    ],
    ...overrides,
  }
}

/** 构造注入式假 gh：按 (args) 记录调用并返回登记的响应，模拟 ready 前后的状态变化。 */
function fakeGh(handlers) {
  const calls = []
  const fn = (args) => {
    calls.push(args.join(' '))
    for (const handler of handlers) {
      const response = handler(args, calls)
      if (response !== undefined) return response
    }
    throw new Error(`fake gh 未覆盖的调用：${args.join(' ')}`)
  }
  return { fn, calls }
}

const listResponse = (pullRequests) => JSON.stringify(pullRequests.map((pr) => ({
  number: pr.number, headRefName: pr.headRefName, headRefOid: pr.headRefOid,
  isDraft: pr.isDraft ?? true, statusCheckRollup: pr.statusCheckRollup ?? [],
})))

test('扫描：无开放 PR、非修复分支和检查未过时都不产生候选', () => {
  assert.deepEqual(scanMergeReadyPullRequests(() => JSON.stringify([]), 'o/r'), { candidate: null, wasDraft: false, skipped: [] })
  // 非 agent/issue-<n> 分支直接跳过，不消耗 pr view 调用。
  let viewCalls = 0
  const result = scanMergeReadyPullRequests((args) => {
    if (args[0] === 'pr' && args[1] === 'view') { viewCalls += 1; return JSON.stringify(scanView()) }
    return listResponse([{ number: 3, headRefName: 'feature/manual' }])
  }, 'o/r')
  assert.equal(result.candidate, null)
  assert.equal(viewCalls, 0)
  // ci/lan-runner 未成功的 PR 被跳过并记录原因。
  const failing = scanMergeReadyPullRequests((args) => {
    if (args[0] === 'pr' && args[1] === 'view') { return JSON.stringify(scanView({ statusCheckRollup: [{ __typename: 'CheckRun', name: 'ci/lan-runner', status: 'COMPLETED', conclusion: 'FAILURE' }] })) }
    return listResponse([{ number: 7, headRefName: 'agent/issue-9' }])
  }, 'o/r')
  assert.equal(failing.candidate, null)
  assert.match(failing.skipped[0].reason, /ci\/lan-runner/)
})

test('扫描并合并：Draft 先 ready，回读非 Draft 且 head 未变后用 match-head-commit 锁定合并', () => {
  const { fn, calls } = fakeGh([
    // pr list：候选为 Draft 修复 PR。
    (args) => (args[0] === 'pr' && args[1] === 'list' ? listResponse([{ number: 7, headRefName: 'agent/issue-9', headRefOid: shaA }]) : undefined),
    // pr ready / pr merge：成功（返回空输出）。
    (args) => (args[0] === 'pr' && (args[1] === 'ready' || args[1] === 'merge') ? '' : undefined),
    // ready 之前的 pr view：Draft；ready 之后的 pr view：非 Draft（模拟 ready 生效）。
    (args, allCalls) => {
      if (args[0] === 'pr' && args[1] === 'view' && !args.some((a) => a === 'state,mergeCommit')) {
        const readyDone = allCalls.some((call) => call.startsWith('pr ready'))
        return JSON.stringify(scanView({ isDraft: !readyDone }))
      }
      return undefined
    },
    // 合并后的回读：返回 merge commit。
    (args) => (args.some((a) => a === 'state,mergeCommit') ? JSON.stringify({ state: 'MERGED', mergeCommit: { oid: shaB } }) : undefined),
  ])
  const result = mergeReadyPullRequestFromScan(fn, 'o/r')
  assert.equal(result.status, 'merged')
  assert.equal(result.sourceSha, shaA)
  assert.equal(result.mergeCommitSha, shaB)
  // 先 ready 再合并；合并命令锁定扫描时的 head SHA，防止 ready 与合并之间被推入新提交。
  assert.ok(calls.some((call) => call === `pr ready 7 --repo o/r`))
  const mergeCall = calls.find((call) => call.includes('pr merge'))
  assert.ok(mergeCall.includes('--match-head-commit') && mergeCall.includes(shaA))
  assert.ok(mergeCall.includes('--squash') && mergeCall.includes('--delete-branch'))
})

test('扫描：ready 后回读仍是 Draft 或 head 变化时放弃合并，不执行 merge', () => {
  // 回读仍是 Draft：不合并。
  const stillDraft = fakeGh([
    (args) => (args[0] === 'pr' && args[1] === 'list' ? listResponse([{ number: 7, headRefName: 'agent/issue-9', headRefOid: shaA }]) : undefined),
    (args) => (args[0] === 'pr' && args[1] === 'ready' ? '' : undefined),
    (args) => (args[0] === 'pr' && args[1] === 'view' ? JSON.stringify(scanView()) : undefined),
  ])
  const draftResult = mergeReadyPullRequestFromScan(stillDraft.fn, 'o/r')
  assert.equal(draftResult.status, 'skipped')
  assert.match(draftResult.reason, /Draft/)
  assert.ok(!stillDraft.calls.some((call) => call.includes('pr merge')))

  // ready 后 head 变化：不合并、不使用旧 SHA。
  const headMoved = fakeGh([
    (args) => (args[0] === 'pr' && args[1] === 'list' ? listResponse([{ number: 7, headRefName: 'agent/issue-9', headRefOid: shaA }]) : undefined),
    (args) => (args[0] === 'pr' && args[1] === 'ready' ? '' : undefined),
    (args, allCalls) => {
      if (args[0] === 'pr' && args[1] === 'view' && !args.some((a) => a === 'state,mergeCommit')) {
        const readyDone = allCalls.some((call) => call.startsWith('pr ready'))
        return JSON.stringify(scanView({ isDraft: !readyDone, headRefOid: readyDone ? shaB : shaA }))
      }
      return undefined
    },
  ])
  const movedResult = mergeReadyPullRequestFromScan(headMoved.fn, 'o/r')
  assert.equal(movedResult.status, 'skipped')
  assert.match(movedResult.reason, /head 变化/)
  assert.ok(!headMoved.calls.some((call) => call.includes('pr merge')))
})

test('扫描：mergeStateStatus 非 CLEAN 或存在修改意见时不合并', () => {
  for (const overrides of [{ mergeStateStatus: 'BLOCKED' }, { reviewDecision: 'CHANGES_REQUESTED' }]) {
    const { fn, calls } = fakeGh([
      (args) => (args[0] === 'pr' && args[1] === 'list' ? listResponse([{ number: 7, headRefName: 'agent/issue-9', headRefOid: shaA }]) : undefined),
      (args) => (args[0] === 'pr' && args[1] === 'view' ? JSON.stringify(scanView(overrides)) : undefined),
    ])
    const result = mergeReadyPullRequestFromScan(fn, 'o/r')
    assert.equal(result.status, 'none')
    assert.ok(!calls.some((call) => call.includes('pr ready') || call.includes('pr merge')))
  }
})

test('扫描是只读幂等操作：重复轮询没有候选时输出稳定且无副作用', () => {
  const { fn, calls } = fakeGh([
    (args) => (args[0] === 'pr' && args[1] === 'list' ? listResponse([]) : undefined),
  ])
  for (let round = 0; round < 3; round++) {
    const result = mergeReadyPullRequestFromScan(fn, 'o/r')
    assert.equal(result.status, 'none')
  }
  // 每轮只有 pr list 调用，绝无 ready/merge 副作用。
  assert.ok(calls.every((call) => call.startsWith('pr list')))
})
