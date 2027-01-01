import assert from 'node:assert/strict'
import test from 'node:test'
import { matchesMergedPullRequest, parsePostMergeTargetArgs, postMergeExternalId, runPostMergeQa } from './github-post-merge-qa-poll.mjs'

const number = 220
const mergeSha = '6'.repeat(40)
const target = { number, mergeSha }
const pr = () => ({ number, state: 'closed', merged: true, base: { ref: 'main' }, merge_commit_sha: mergeSha })

function fixture({ pullRequest = pr(), checks = [], evaluation = { findings: [], cleanupVerified: true, failure: null } } = {}) {
  const calls = []
  const byId = new Map(checks.map((check) => [check.id, { ...check }]))
  const checkRuns = [...checks]
  const api = {
    getPullRequest: async (id) => { calls.push(['get-pr', id]); return pullRequest },
    listAllCheckRuns: async (sha) => { calls.push(['list-checks', sha]); return checkRuns },
    createCheckRun: async (input) => {
      calls.push(['create-check', input])
      const check = { id: 8, name: input.name, head_sha: input.headSha, external_id: input.externalId,
        status: 'in_progress', app: { slug: 'sellyond-200-qa' } }
      byId.set(check.id, check)
      checkRuns.push(check)
      return check
    },
    getCheckRun: async (id) => { calls.push(['read-check', id]); return { ...byId.get(id) } },
    completeCheckRun: async (input) => {
      calls.push(['complete-check', input])
      const check = byId.get(input.checkRunId)
      Object.assign(check, { status: 'completed', conclusion: input.conclusion, output: { summary: input.summary } })
      return { ...check }
    },
  }
  return { api, calls, evaluation }
}

test('只接受精确的 PR 与小写完整 merge SHA', () => {
  assert.deepEqual(parsePostMergeTargetArgs(['--pr', '220', '--merge-sha', mergeSha]), target)
  for (const args of [[], ['--pr', '0', '--merge-sha', mergeSha], ['--pr', '220', '--sha', mergeSha],
    ['--pr', '220', '--merge-sha', 'F'.repeat(40)], ['--pr', '220', '--merge-sha', 'short']]) {
    assert.throws(() => parsePostMergeTargetArgs(args), /参数必须严格/)
  }
  assert.equal(postMergeExternalId(number, mergeSha), `sellyond-200-post-merge-qa:pr:${number}:merge:${mergeSha}`)
})

test('只接受已关闭、已合并至 main 且 merge SHA 精确匹配的 PR', () => {
  assert.equal(matchesMergedPullRequest(pr(), target), true)
  assert.equal(matchesMergedPullRequest({ ...pr(), state: 'open' }, target), false)
  assert.equal(matchesMergedPullRequest({ ...pr(), merged: false }, target), false)
  assert.equal(matchesMergedPullRequest({ ...pr(), base: { ref: 'release' } }, target), false)
  assert.equal(matchesMergedPullRequest({ ...pr(), merge_commit_sha: '7'.repeat(40) }, target), false)
})

test('对精确 merge SHA 执行独立静态检查并写入专属 Check，不触碰 PR issue 或 CI 门禁', async () => {
  const state = fixture()
  let archivedSha
  const result = await runPostMergeQa({ api: state.api, target, archiveProvider: async (sha) => { archivedSha = sha; return {} },
    evaluate: async () => state.evaluation })
  assert.equal(archivedSha, mergeSha)
  assert.equal(result.checkConclusion, 'success')
  assert.equal(result.findingsCount, 0)
  const create = state.calls.find(([kind]) => kind === 'create-check')?.[1]
  assert.equal(create.name, 'SellYond Post-Merge QA')
  assert.equal(create.headSha, mergeSha)
  assert.equal(create.externalId, postMergeExternalId(number, mergeSha))
  const complete = state.calls.find(([kind]) => kind === 'complete-check')?.[1]
  assert.equal(complete.conclusion, 'success')
  const report = JSON.parse(complete.summary)
  assert.equal(report.audit_scope, 'post_merge_static')
  assert.equal(report.checks_passed, 4)
  assert.equal(report.cleanup_verified, true)
  assert.equal(state.calls.some(([kind]) => kind.includes('issue') || kind.includes('ci')), false)
})

test('拒绝未合并或 SHA 不匹配 PR 且不写 Check', async () => {
  const state = fixture({ pullRequest: { ...pr(), merge_commit_sha: '7'.repeat(40) } })
  const result = await runPostMergeQa({ api: state.api, target, archiveProvider: async () => ({}), evaluate: async () => state.evaluation })
  assert.equal(result.checkConclusion, 'action_required')
  assert.equal(JSON.parse(result.report).reason_code, 'pr_mismatch')
  assert.equal(state.calls.some(([kind]) => kind === 'create-check' || kind === 'complete-check'), false)
})

test('静态扫描发现问题时只在独立 Post-Merge QA Check 报 failure', async () => {
  const state = fixture({ evaluation: { findings: [{ rule_id: 'DOC_LINK' }], cleanupVerified: true, failure: null } })
  const result = await runPostMergeQa({ api: state.api, target, archiveProvider: async () => ({}), evaluate: async () => state.evaluation })
  assert.equal(result.checkConclusion, 'failure')
  assert.equal(JSON.parse(result.report).findings_count, 1)
  assert.equal(state.calls.some(([kind]) => kind === 'create-check'), true)
})

test('精确绑定的终态 Check 作为幂等结果复用', async () => {
  const report = JSON.stringify({ audit_scope: 'post_merge_static', pr: number, merge_sha: mergeSha,
    result: 'success', reason_code: 'completed', checks_passed: 4, checks_total: 4,
    findings_count: 0, cleanup_verified: true })
  const state = fixture({ checks: [{ id: 9, name: 'SellYond Post-Merge QA', head_sha: mergeSha,
    external_id: postMergeExternalId(number, mergeSha), status: 'completed', conclusion: 'success',
    output: { summary: report }, app: { slug: 'sellyond-200-qa' } }] })
  const result = await runPostMergeQa({ api: state.api, target, archiveProvider: async () => { throw new Error('must not download') } })
  assert.equal(result.reused, true)
  assert.equal(result.checkConclusion, 'success')
  assert.equal(result.report, report)
  assert.equal(state.calls.some(([kind]) => kind === 'create-check' || kind === 'complete-check'), false)
})

test('错误 App 或 SHA 的同 external_id Check fail closed', async () => {
  const state = fixture({ checks: [{ id: 9, name: 'SellYond Post-Merge QA', head_sha: '7'.repeat(40),
    external_id: postMergeExternalId(number, mergeSha), status: 'in_progress', app: { slug: 'other-app' } }] })
  const result = await runPostMergeQa({ api: state.api, target, archiveProvider: async () => ({}) })
  assert.equal(result.checkConclusion, 'action_required')
  assert.equal(JSON.parse(result.report).reason_code, 'check_drift')
})
