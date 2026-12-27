import assert from 'node:assert/strict'
import test from 'node:test'
import { qaExternalId, runQaPoller } from './github-pr-qa-poll.mjs'

const number = 17
const sha = 'a'.repeat(40)
const nextSha = 'b'.repeat(40)
const target = { number, headSha: sha }
const pr = () => ({ number, state: 'open', base: { ref: 'main' }, head: { sha } })
const ciRun = (overrides = {}) => ({ id: 10, name: 'SellYond LAN CI', head_sha: sha, status: 'completed', conclusion: 'success', app: { id: 6090948 }, ...overrides })

function managedBody({ prNumber = number, findingId, firstSha = sha, lastSha = sha, text = 'managed detail' }) {
  return `<!-- sellyond-200-qa:managed:start -->\n` +
    `<!-- sellyond-200-qa:pr:${prNumber} -->\n` +
    `<!-- sellyond-200-qa:finding:${findingId} -->\n` +
    `<!-- sellyond-200-qa:first-seen-sha:${firstSha} -->\n` +
    `<!-- sellyond-200-qa:last-seen-sha:${lastSha} -->\n${text}\n` +
    '<!-- sellyond-200-qa:managed:end -->'
}

function apiFixture({ checks = [ciRun()], issues = [], driftOnCall = 0, failReadbackAfter = null, headSha = sha,
  failCreateCheckResponse = false, failCompleteCheck = false, failCheckReadbackAfterComplete = false } = {}) {
  const calls = []
  const checkRuns = [...checks]
  const checkById = new Map(checks.filter((check) => check.name === 'SellYond LAN QA').map((check) => [check.id, { ...check }]))
  const issueById = new Map(issues.map((issue) => [issue.number, { ...issue }]))
  let prReads = 0
  let lastIssueMutation = null
  let completeCalls = 0
  const api = {
    getPullRequest: async () => {
      prReads += 1
      const current = { ...pr(), head: { sha: headSha } }
      return driftOnCall && prReads >= driftOnCall ? { ...current, head: { sha: 'c'.repeat(40) } } : current
    },
    listAllCheckRuns: async () => checkRuns,
    createCheckRun: async (input) => {
      calls.push(['create-check', input])
      const check = { id: 20, name: input.name, head_sha: input.headSha, external_id: input.externalId, status: 'in_progress', app: { slug: 'sellyond-200-qa' } }
      checkById.set(check.id, check)
      checkRuns.push(check)
      if (failCreateCheckResponse) throw new Error('simulated lost create response')
      return check
    },
    getCheckRun: async (id) => {
      calls.push(['read-check', { id }])
      if (failCheckReadbackAfterComplete && completeCalls > 0) throw new Error('simulated terminal Check readback uncertainty')
      return { ...checkById.get(id) }
    },
    completeCheckRun: async (input) => {
      calls.push(['complete-check', input])
      if (failCompleteCheck && completeCalls === 0) throw new Error('simulated terminal Check write failure')
      const check = checkById.get(input.checkRunId)
      Object.assign(check, { status: 'completed', conclusion: input.conclusion, output: input.summary })
      completeCalls += 1
      return { ...check }
    },
    listIssuesForPullRequest: async () => [...issueById.values()],
    createManagedIssue: async (input) => {
      calls.push(['create-issue', input])
      const issue = { number: 30, state: 'open', title: input.title, body: input.body,
        labels: (input.labels ?? ['sellyond-200-qa']).map((name) => ({ name })) }
      issueById.set(issue.number, issue)
      lastIssueMutation = 'create'
      return { ...issue }
    },
    updateManagedIssue: async (input) => {
      calls.push(['update-issue', input])
      const issue = issueById.get(input.issueNumber)
      Object.assign(issue, { state: input.state, body: input.body, ...(input.labels ? { labels: input.labels.map((name) => ({ name })) } : {}) })
      lastIssueMutation = 'update'
      return { ...issue }
    },
    getManagedIssue: async (id) => {
      calls.push(['read-issue', { issueNumber: id }])
      if (failReadbackAfter === lastIssueMutation) throw new Error('simulated readback uncertainty')
      return { ...issueById.get(id) }
    },
  }
  return { api, calls }
}

const cleanEvaluation = async () => ({ findings: [], cleanupVerified: true, failure: null })

test('同 SHA 可信 CI 存在 failure + success 冲突时 fail closed', async () => {
  const stale = { number: 42, state: 'open', labels: [{ name: 'sellyond-200-qa' }], body: managedBody({ findingId: 'OLD_RULE:old.md' }) }
  const fixture = apiFixture({ checks: [ciRun({ id: 9, conclusion: 'failure' }), ciRun()], issues: [stale] })
  const result = await runQaPoller({ api: fixture.api, target, archiveProvider: async () => ({}), evaluate: cleanEvaluation })
  assert.equal(result.checkConclusion, 'action_required')
  assert.equal(JSON.parse(result.report).reason_code, 'ci_conflict')
  assert.equal(JSON.parse(result.report).ci_status, 'failure')
  assert.equal(fixture.calls[0][1].name, 'SellYond LAN QA')
  assert.equal(fixture.calls[0][1].externalId, qaExternalId(number, sha))
  assert.equal(fixture.calls.some(([kind, input]) => kind === 'update-issue' && input.state === 'closed'), false)
})

test('同 SHA 可信 CI 存在 in_progress + success 冲突时 fail closed', async () => {
  const stale = { number: 42, state: 'open', labels: [{ name: 'sellyond-200-qa' }], body: managedBody({ findingId: 'OLD_RULE:old.md' }) }
  const fixture = apiFixture({ checks: [ciRun({ id: 9, status: 'in_progress', conclusion: null }), ciRun()], issues: [stale] })
  const result = await runQaPoller({ api: fixture.api, target, archiveProvider: async () => ({}), evaluate: cleanEvaluation })
  assert.equal(result.checkConclusion, 'action_required')
  assert.equal(JSON.parse(result.report).reason_code, 'ci_conflict')
  assert.equal(JSON.parse(result.report).ci_status, 'failure')
  assert.equal(fixture.calls.some(([kind, input]) => kind === 'update-issue' && input.state === 'closed'), false)
})

test('仅有同 SHA 受信任 success CI 时绑定精确 PR/SHA 并输出成功 Check', async () => {
  const fixture = apiFixture({ checks: [ciRun()] })
  const result = await runQaPoller({ api: fixture.api, target, archiveProvider: async () => ({}), evaluate: cleanEvaluation })
  assert.equal(result.checkConclusion, 'success')
  assert.equal(JSON.parse(result.report).reason_code, 'completed')
  assert.equal(JSON.parse(result.report).ci_status, 'success')
  assert.equal(fixture.calls[0][1].name, 'SellYond LAN QA')
  assert.equal(fixture.calls[0][1].externalId, qaExternalId(number, sha))
  assert.equal(fixture.calls.some(([kind]) => kind === 'create-issue' || kind === 'update-issue'), false)
})

test('复用具有精确 external_id 的现有 QA Check，不创建第二个 Check', async () => {
  const existing = {
    id: 55, name: 'SellYond LAN QA', head_sha: sha, external_id: qaExternalId(number, sha),
    status: 'in_progress', app: { slug: 'sellyond-200-qa' },
  }
  const fixture = apiFixture({ checks: [ciRun(), existing] })
  const result = await runQaPoller({ api: fixture.api, target, archiveProvider: async () => ({}), evaluate: cleanEvaluation })
  assert.equal(result.checkConclusion, 'success')
  assert.equal(fixture.calls.some(([kind]) => kind === 'create-check'), false)
  assert.equal(fixture.calls.find(([kind]) => kind === 'complete-check')[1].checkRunId, 55)
})

test('重跑时复用已有终态 Check，且忽略同 SHA 的其他 PR QA Check', async () => {
  const terminal = {
    id: 56, name: 'SellYond LAN QA', head_sha: sha, external_id: qaExternalId(number, sha),
    status: 'completed', conclusion: 'success', app: { slug: 'sellyond-200-qa' },
  }
  const otherPullRequest = {
    id: 57, name: 'SellYond LAN QA', head_sha: sha, external_id: qaExternalId(number + 1, sha),
    status: 'completed', conclusion: 'failure', app: { slug: 'sellyond-200-qa' },
  }
  const fixture = apiFixture({ checks: [ciRun(), terminal, otherPullRequest] })
  const result = await runQaPoller({ api: fixture.api, target, archiveProvider: async () => ({}), evaluate: cleanEvaluation })
  assert.equal(result.checkConclusion, 'success')
  assert.equal(fixture.calls.some(([kind]) => kind === 'create-check'), false)
  assert.equal(fixture.calls.find(([kind]) => kind === 'complete-check')[1].checkRunId, terminal.id)
})

test('Check 创建响应丢失后，下次运行按 external_id 找回并复用', async () => {
  const fixture = apiFixture({ failCreateCheckResponse: true })
  const first = await runQaPoller({ api: fixture.api, target, archiveProvider: async () => ({}), evaluate: cleanEvaluation })
  assert.equal(first.checkConclusion, 'action_required')
  assert.equal(fixture.calls.filter(([kind]) => kind === 'create-check').length, 1)

  const second = await runQaPoller({ api: fixture.api, target, archiveProvider: async () => ({}), evaluate: cleanEvaluation })
  assert.equal(second.checkConclusion, 'success')
  assert.equal(fixture.calls.filter(([kind]) => kind === 'create-check').length, 1)
  assert.equal(fixture.calls.filter(([kind]) => kind === 'complete-check').length, 1)
})

test('缺少 trusted CI 或临时清理失败时 action_required 且不变更 Issue', async () => {
  for (const [checks, evaluation, reason] of [
    [[], cleanEvaluation, 'ci_missing'],
    [[ciRun({ app: { id: 4 } })], cleanEvaluation, 'ci_untrusted'],
    [[ciRun()], async () => ({ findings: [], cleanupVerified: false, failure: 'cleanup_failed' }), 'cleanup_failed'],
  ]) {
    const fixture = apiFixture({ checks, issues: [] })
    const result = await runQaPoller({ api: fixture.api, target, archiveProvider: async () => ({}), evaluate: evaluation })
    assert.equal(result.checkConclusion, 'action_required')
    assert.equal(JSON.parse(result.report).reason_code, reason)
    assert.equal(fixture.calls.some(([kind]) => kind === 'create-issue' || kind === 'update-issue'), false)
  }
})

test('duplicate managed Issue ambiguity and PR drift cause no Issue mutation', async () => {
  const findingId = 'DOC_LINK:readme.md'
  const issue = { number: 31, state: 'open', body: `<!-- sellyond-200-qa:pr:${number} -->\n<!-- sellyond-200-qa:finding:${findingId} -->\n${'<!-- sellyond-200-qa:managed:start -->'}x${'<!-- sellyond-200-qa:managed:end -->'}`, labels: [{ name: 'sellyond-200-qa' }] }
  const finding = { finding_id: findingId, rule_id: 'DOC_LINK', target: 'readme.md', summary: 'Broken link.' }
  const duplicate = apiFixture({ issues: [issue, { ...issue, number: 32 }] })
  const duplicateResult = await runQaPoller({ api: duplicate.api, target, archiveProvider: async () => ({}), evaluate: async () => ({ findings: [finding], cleanupVerified: true }) })
  assert.equal(JSON.parse(duplicateResult.report).reason_code, 'issue_ambiguity')
  assert.equal(duplicate.calls.some(([kind]) => kind.includes('issue')), false)

  const drift = apiFixture({ driftOnCall: 2 })
  const driftResult = await runQaPoller({ api: drift.api, target, archiveProvider: async () => ({}), evaluate: async () => ({ findings: [finding], cleanupVerified: true }) })
  assert.equal(JSON.parse(driftResult.report).reason_code, 'pr_mismatch')
  assert.equal(drift.calls.some(([kind]) => kind.includes('issue')), false)
})

test('同名 QA Check 只允许精确 external_id 与 QA App slug 绑定', async () => {
  const wrongBinding = apiFixture({ checks: [ciRun(), {
    id: 55, name: 'SellYond LAN QA', head_sha: sha, external_id: qaExternalId(number, sha),
    status: 'in_progress', app: { slug: 'untrusted-app' },
  }] })
  const result = await runQaPoller({ api: wrongBinding.api, target, archiveProvider: async () => ({}), evaluate: cleanEvaluation })
  assert.equal(result.checkConclusion, 'action_required')
  assert.equal(JSON.parse(result.report).reason_code, 'check_drift')
  assert.equal(wrongBinding.calls.some(([kind]) => kind.includes('issue')), false)
})

test('Issue update preserves text outside the managed region and closes only stale PR findings', async () => {
  const current = { finding_id: 'DOC_LINK:readme.md', rule_id: 'DOC_LINK', target: 'readme.md', summary: 'Updated safe summary.' }
  const staleId = 'OLD_RULE:old.md'
  const currentBody = `Human note before.\n${managedBody({ findingId: current.finding_id, text: 'old text' })}\nHuman note after.`
  const staleBody = managedBody({ findingId: staleId, text: 'old' })
  const fixture = apiFixture({ issues: [
    { number: 41, state: 'open', body: currentBody, labels: [{ name: 'sellyond-200-qa' }, { name: 'human-label' }] },
    { number: 42, state: 'open', body: staleBody, labels: [{ name: 'sellyond-200-qa' }] },
  ] })
  const result = await runQaPoller({ api: fixture.api, target, archiveProvider: async () => ({}), evaluate: async () => ({ findings: [current], cleanupVerified: true }) })
  assert.equal(result.checkConclusion, 'failure')
  assert.equal(JSON.parse(result.report).result, 'failure')
  const update = fixture.calls.find(([kind, input]) => kind === 'update-issue' && input.issueNumber === 41)[1]
  assert.match(update.body, /Human note before\./)
  assert.match(update.body, /Human note after\./)
  assert.match(update.body, /Updated safe summary\./)
  assert.deepEqual(update.labels, ['sellyond-200-qa', 'human-label'])
  const closeCall = fixture.calls.find(([kind, input]) => kind === 'update-issue' && input.issueNumber === 42)
  assert.ok(closeCall, JSON.stringify(fixture.calls))
  const close = closeCall[1]
  assert.equal(close.state, 'closed')
  const closeIndex = fixture.calls.indexOf(closeCall)
  const firstTerminalWrite = fixture.calls.findIndex(([kind]) => kind === 'complete-check')
  const terminalReadbackIndex = fixture.calls.findIndex(([kind], index) => kind === 'read-check' && index > firstTerminalWrite)
  assert.ok(firstTerminalWrite >= 0 && firstTerminalWrite < terminalReadbackIndex && terminalReadbackIndex < closeIndex)
  const terminalWrites = fixture.calls.filter(([kind]) => kind === 'complete-check')
  assert.equal(terminalWrites.length, 2)
  assert.equal(JSON.parse(terminalWrites[0][1].summary).issues_closed, 0)
  assert.equal(JSON.parse(terminalWrites[1][1].summary).issues_closed, 1)
})

test('终态 Check 写入或读回失败时不关闭 stale Issue', async () => {
  const stale = { number: 42, state: 'open', labels: [{ name: 'sellyond-200-qa' }], body: managedBody({ findingId: 'OLD_RULE:old.md' }) }
  for (const failure of [{ failCompleteCheck: true }, { failCheckReadbackAfterComplete: true }]) {
    const fixture = apiFixture({ issues: [stale], ...failure })
    const result = await runQaPoller({ api: fixture.api, target, archiveProvider: async () => ({}), evaluate: cleanEvaluation })
    assert.equal(result.checkConclusion, 'action_required')
    assert.equal(JSON.parse(result.report).result, 'action_required')
    assert.equal(fixture.calls.some(([kind, input]) => kind === 'update-issue' && input.state === 'closed'), false)
  }
})

test('Issue create writes both SHA fields; a later SHA updates last_seen only and preserves human text', async () => {
  const finding = { finding_id: 'DOC_LINK:readme.md', rule_id: 'DOC_LINK', target: 'readme.md', summary: 'Broken link.' }
  const first = apiFixture()
  const firstResult = await runQaPoller({ api: first.api, target, archiveProvider: async () => ({}), evaluate: async () => ({ findings: [finding], cleanupVerified: true }) })
  assert.equal(firstResult.checkConclusion, 'failure')
  assert.equal(JSON.parse(firstResult.report).result, 'failure')
  const created = first.calls.find(([kind]) => kind === 'create-issue')[1].body
  assert.match(created, new RegExp(`sellyond-200-qa:first-seen-sha:${sha}`))
  assert.match(created, new RegExp(`sellyond-200-qa:last-seen-sha:${sha}`))
  const issueWithHumanText = {
    number: 30, state: 'open', labels: [{ name: 'sellyond-200-qa' }],
    body: `Human context before.\n${created}\nHuman context after.`,
  }
  const secondTarget = { number, headSha: nextSha }
  const second = apiFixture({ checks: [ciRun({ head_sha: nextSha })], issues: [issueWithHumanText], headSha: nextSha })
  const secondResult = await runQaPoller({ api: second.api, target: secondTarget, archiveProvider: async () => ({}), evaluate: async () => ({ findings: [finding], cleanupVerified: true }) })
  assert.equal(secondResult.checkConclusion, 'failure')
  const updated = second.calls.find(([kind]) => kind === 'update-issue')[1].body
  assert.match(updated, new RegExp(`sellyond-200-qa:first-seen-sha:${sha}`))
  assert.match(updated, new RegExp(`sellyond-200-qa:last-seen-sha:${nextSha}`))
  assert.doesNotMatch(updated, new RegExp(`sellyond-200-qa:last-seen-sha:${sha}`))
  assert.match(updated, /Human context before\./)
  assert.match(updated, /Human context after\./)
})

test('创建 Issue 后 readback 不确定时停止，报告 action_required 且不进入 close phase', async () => {
  const current = { finding_id: 'DOC_LINK:new.md', rule_id: 'DOC_LINK', target: 'new.md', summary: 'New broken link.' }
  const stale = { number: 42, state: 'open', labels: [{ name: 'sellyond-200-qa' }], body: managedBody({ findingId: 'OLD_RULE:old.md' }) }
  const fixture = apiFixture({ issues: [stale], failReadbackAfter: 'create' })
  const result = await runQaPoller({ api: fixture.api, target, archiveProvider: async () => ({}), evaluate: async () => ({ findings: [current], cleanupVerified: true }) })
  const report = JSON.parse(result.report)
  assert.equal(report.result, 'action_required')
  assert.equal(report.reason_code, 'api_failure')
  assert.equal(result.checkConclusion, 'action_required')
  assert.equal(fixture.calls.some(([kind, input]) => kind === 'update-issue' && input.issueNumber === 42), false)
  assert.equal(fixture.calls.find(([kind]) => kind === 'complete-check')[1].conclusion, 'action_required')
})

test('Issue update readback 不确定时停止，报告 action_required 且不关闭后续 stale Issue', async () => {
  const current = { finding_id: 'DOC_LINK:readme.md', rule_id: 'DOC_LINK', target: 'readme.md', summary: 'Updated summary.' }
  const currentIssue = { number: 41, state: 'open', labels: [{ name: 'sellyond-200-qa' }],
    body: `Human note.\n${managedBody({ findingId: current.finding_id, text: 'old summary' })}` }
  const staleIssue = { number: 42, state: 'open', labels: [{ name: 'sellyond-200-qa' }], body: managedBody({ findingId: 'OLD_RULE:old.md' }) }
  const fixture = apiFixture({ issues: [currentIssue, staleIssue], failReadbackAfter: 'update' })
  const result = await runQaPoller({ api: fixture.api, target, archiveProvider: async () => ({}), evaluate: async () => ({ findings: [current], cleanupVerified: true }) })
  const report = JSON.parse(result.report)
  assert.equal(report.result, 'action_required')
  assert.equal(report.reason_code, 'api_failure')
  assert.equal(result.checkConclusion, 'action_required')
  assert.equal(fixture.calls.some(([kind, input]) => kind === 'update-issue' && input.issueNumber === 42), false)
  assert.equal(fixture.calls.find(([kind]) => kind === 'complete-check')[1].conclusion, 'action_required')
})
