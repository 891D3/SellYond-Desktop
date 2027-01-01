import { fileURLToPath } from 'node:url'
import path from 'node:path'
import os from 'node:os'
import { createGitHubAppApi } from './github-app-api.mjs'
import { createGitHubInstallationToken, loadGitHubAppPrivateKey } from './github-app-auth.mjs'
import { GITHUB_APP_CONTRACTS } from './github-app-contract.mjs'
import { parseExactTargetArgs, matchesExactPullRequest } from './github-pr-ci-policy.mjs'
import { evaluateSourceArchive } from './github-qa-checks.mjs'
import { createQaReport } from './github-qa-report.mjs'

const CHECK_NAME = 'SellYond LAN QA'
const CI_CHECK_NAME = 'SellYond LAN CI'
const QA_EXTERNAL_ID_PREFIX = 'sellyond-200-qa:pr:'
const QA_PRIVATE_KEY_PATH = path.join(os.homedir(), '.config/sellyond/github-apps/qa.pem')
const QA_CHECKS_TOTAL = 4

export function qaExternalId(number, sha) {
  if (!Number.isSafeInteger(number) || number <= 0 || !/^[a-f0-9]{40}$/.test(sha ?? '')) throw new Error('QA 绑定参数无效')
  return `${QA_EXTERNAL_ID_PREFIX}${number}:sha:${sha}`
}

function marker(number) { return `<!-- sellyond-200-qa:pr:${number} -->` }
function findingMarker(findingId) { return `<!-- sellyond-200-qa:finding:${findingId} -->` }
const MANAGED_START = '<!-- sellyond-200-qa:managed:start -->'
const MANAGED_END = '<!-- sellyond-200-qa:managed:end -->'

function validatePullRequest(pullRequest, target) { return matchesExactPullRequest(pullRequest, target) }

function ciQualification(checkRuns, sha) {
  const sameShaNamed = checkRuns.filter((run) => run?.name === CI_CHECK_NAME &&
    typeof run.head_sha === 'string' && run.head_sha.toLowerCase() === sha)
  const candidates = sameShaNamed.filter((run) => run.app?.id === GITHUB_APP_CONTRACTS.ci.appId)
  if (candidates.length > 0 && candidates.every((run) => run.status === 'completed' && run.conclusion === 'success')) {
    return { ok: true, status: 'success' }
  }
  if (candidates.some((run) => run.status === 'in_progress' || run.status === 'queued' ||
      run.status !== 'completed' || run.conclusion !== 'success')) {
    return { ok: false, status: 'failure', reason: 'ci_conflict' }
  }
  if (sameShaNamed.length > 0) return { ok: false, status: 'untrusted', reason: 'ci_untrusted' }
  return { ok: false, status: 'missing', reason: 'ci_missing' }
}

function qaCheckBinding(checkRuns, number, sha) {
  const externalId = qaExternalId(number, sha)
  // 同一 commit 可被多个 PR 引用；只按本 PR/SHA 的稳定 external_id 去重。
  const bound = checkRuns.filter((run) => run?.name === CHECK_NAME && run.external_id === externalId)
  if (bound.length > 1) return { error: 'check_drift' }
  if (bound.length === 1) {
    const run = bound[0]
    if (run.head_sha?.toLowerCase() !== sha || run.app?.slug !== GITHUB_APP_CONTRACTS.qa.slug ||
        !Number.isSafeInteger(run.id) || run.id <= 0) return { error: 'check_drift' }
    return { run, externalId }
  }
  return { externalId }
}

function categoryCount(findings) {
  const categoryForRule = new Map([
    ['DOC_LINK', 'documentation'], ['DOC_ANCHOR', 'documentation'],
    ['HARDCODED_SECRET', 'security'], ['DATABASE_URL', 'security'], ['PRIVATE_KEY', 'security'],
    ['LEGACY_PRODUCTION_TARGET', 'security'], ['MIGRATION_IDEMPOTENCY', 'migration'],
    ['CORE_DOC_MISSING', 'contract'], ['AUTOMATION_CONTRACT', 'contract'], ['PROTECTED_DOC_CONTRACT', 'contract'],
  ])
  const failed = new Set(findings.map((item) => categoryForRule.get(item.rule_id)).filter(Boolean))
  return { total: QA_CHECKS_TOTAL, passed: QA_CHECKS_TOTAL - failed.size }
}

function managedIssueInfo(issue) {
  const body = typeof issue.body === 'string' ? issue.body : ''
  const start = body.indexOf(MANAGED_START)
  const end = body.indexOf(MANAGED_END)
  if (start < 0 || end <= start || body.indexOf(MANAGED_START, start + MANAGED_START.length) !== -1 ||
      body.indexOf(MANAGED_END, end + MANAGED_END.length) !== -1) return null
  const managed = body.slice(start + MANAGED_START.length, end)
  const prMatches = [...managed.matchAll(/<!-- sellyond-200-qa:pr:([1-9][0-9]*) -->/g)]
  const findingMatches = [...managed.matchAll(/<!-- sellyond-200-qa:finding:([^\s<>]+) -->/g)]
  const firstSeenMatches = [...managed.matchAll(/<!-- sellyond-200-qa:first-seen-sha:([a-f0-9]{40}) -->/g)]
  const lastSeenMatches = [...managed.matchAll(/<!-- sellyond-200-qa:last-seen-sha:([a-f0-9]{40}) -->/g)]
  if (prMatches.length !== 1 || findingMatches.length !== 1 || firstSeenMatches.length !== 1 || lastSeenMatches.length !== 1) return null
  return {
    prMarker: `<!-- sellyond-200-qa:pr:${prMatches[0][1]} -->`,
    findingId: findingMatches[0][1],
    firstSeenSha: firstSeenMatches[0][1],
    lastSeenSha: lastSeenMatches[0][1],
  }
}

function issueLabels(issue) {
  const labels = Array.isArray(issue.labels) ? issue.labels.map((label) => typeof label === 'string' ? label : label?.name).filter(Boolean) : []
  if (!labels.includes('sellyond-200-qa')) throw new Error('issue_ambiguity')
  return labels
}

function issueContent(number, item, firstSeenSha, lastSeenSha) {
  // PR/finding 及首见/最近 SHA 全部位于唯一机器管理区，正文外内容视为人工维护文本。
  return `${MANAGED_START}\n${marker(number)}\n${findingMarker(item.finding_id)}\n` +
    `<!-- sellyond-200-qa:first-seen-sha:${firstSeenSha} -->\n` +
    `<!-- sellyond-200-qa:last-seen-sha:${lastSeenSha} -->\n` +
    `**${item.rule_id}**\n\n${item.summary}\n\nTarget: \`${item.target}\`\n${MANAGED_END}`
}

function replaceManagedContent(previousBody, number, item, firstSeenSha, lastSeenSha) {
  const next = issueContent(number, item, firstSeenSha, lastSeenSha)
  const start = previousBody.indexOf(MANAGED_START)
  const end = previousBody.indexOf(MANAGED_END)
  if (start >= 0 && end > start) {
    return `${previousBody.slice(0, start)}${next}${previousBody.slice(end + MANAGED_END.length)}`
  }
  return `${previousBody}${previousBody.endsWith('\n') || previousBody.length === 0 ? '' : '\n'}${next}`
}

function prepareIssuePlan(issues, findings, number, sha) {
  const current = new Map(findings.map((item) => [item.finding_id, item]))
  const managed = new Map()
  const legacy = []
  for (const issue of issues) {
    const info = managedIssueInfo(issue)
    if (!info) { legacy.push(issue); continue }
    if (info.prMarker !== marker(number)) { legacy.push(issue); continue }
    issueLabels(issue)
    const matches = managed.get(info.findingId) ?? []
    matches.push(issue)
    managed.set(info.findingId, matches)
  }
  if (legacy.length || [...managed.values()].some((matches) => matches.length !== 1)) return { error: 'issue_ambiguity' }
  const updates = []
  const creates = []
  const closes = []
  for (const [findingId, item] of current) {
    const existing = managed.get(findingId)?.[0]
    if (!existing) creates.push(item)
    else {
      const info = managedIssueInfo(existing)
      const body = replaceManagedContent(existing.body ?? '', number, item, info.firstSeenSha, sha)
      if (body !== existing.body || existing.state !== 'open') updates.push({ issue: existing, body, state: 'open' })
    }
  }
  for (const [findingId, matches] of managed) {
    if (current.has(findingId)) continue
    const issue = matches[0]
    if (issue.state === 'open') closes.push(issue)
  }
  return { creates, updates, closes }
}

async function validateCreatedCheck(api, check, externalId, sha) {
  if (!Number.isSafeInteger(check?.id) || check.id <= 0) throw new Error('check_drift')
  const readback = await api.getCheckRun(check.id)
  if (readback.id !== check.id || readback.name !== CHECK_NAME || readback.head_sha?.toLowerCase() !== sha ||
      readback.external_id !== externalId || readback.app?.slug !== GITHUB_APP_CONTRACTS.qa.slug ||
      readback.status !== 'in_progress') throw new Error('check_drift')
  return readback
}

async function assertCurrentPullRequest(api, target) {
  if (!validatePullRequest(await api.getPullRequest(target.number), target)) throw new Error('pr_mismatch')
}

async function reconcileFindingIssues(api, target, plan, onMutation = () => {}, counts = { created: 0, updated: 0, closed: 0 }) {
  // 只创建和更新当前 findings；stale Issue 必须等终态 Check 写入并读回成功后才能关闭。
  for (const item of plan.creates) {
    await assertCurrentPullRequest(api, target)
    onMutation()
    const created = await api.createManagedIssue({
      pullRequestNumber: target.number,
      title: `[QA ${item.rule_id}] ${item.target}`.slice(0, 240),
      body: issueContent(target.number, item, target.headSha, target.headSha),
    })
    if (!Number.isSafeInteger(created?.number) || created.state !== 'open' ||
        !created.body?.includes(findingMarker(item.finding_id)) || !created.body.includes(marker(target.number))) throw new Error('issue_ambiguity')
    const readback = await api.getManagedIssue(created.number, target.number)
    if (readback.number !== created.number || readback.state !== 'open' || !readback.body?.includes(findingMarker(item.finding_id))) throw new Error('issue_ambiguity')
    counts.created += 1
  }
  for (const update of plan.updates) {
    await assertCurrentPullRequest(api, target)
    onMutation()
    const updated = await api.updateManagedIssue({
      pullRequestNumber: target.number,
      issueNumber: update.issue.number,
      body: update.body,
      state: 'open',
      labels: issueLabels(update.issue),
    })
    if (updated.number !== update.issue.number || updated.state !== 'open' || !updated.body?.includes(marker(target.number))) throw new Error('issue_ambiguity')
    const readback = await api.getManagedIssue(update.issue.number, target.number)
    if (readback.number !== update.issue.number || readback.state !== 'open' ||
        !readback.body?.includes(findingMarker(managedIssueInfo(update.issue).findingId))) throw new Error('issue_ambiguity')
    counts.updated += 1
  }
  return counts
}

async function closeStaleIssues(api, target, issuesToClose, onMutation = () => {}, counts = { created: 0, updated: 0, closed: 0 }) {
  for (const issue of issuesToClose) {
    await assertCurrentPullRequest(api, target)
    onMutation()
    const closed = await api.updateManagedIssue({ pullRequestNumber: target.number, issueNumber: issue.number, body: issue.body, state: 'closed', labels: issueLabels(issue) })
    if (closed.number !== issue.number || closed.state !== 'closed' || !closed.body?.includes(marker(target.number))) throw new Error('issue_ambiguity')
    const readback = await api.getManagedIssue(issue.number, target.number)
    if (readback.number !== issue.number || readback.state !== 'closed' || !readback.body?.includes(marker(target.number))) throw new Error('issue_ambiguity')
    counts.closed += 1
  }
  return counts
}

async function writeTerminalCheck(api, { checkRun, target, externalId, conclusion, report, beforeWrite }) {
  await beforeWrite()
  await assertCurrentPullRequest(api, target)
  const completed = await api.completeCheckRun({ checkRunId: checkRun.id, conclusion,
    title: conclusion === 'success' ? '独立静态 QA 完成' : conclusion === 'failure' ? '独立静态 QA 发现问题' : '独立静态 QA 需要处理',
    summary: report })
  const readback = await api.getCheckRun(checkRun.id)
  if (completed?.id !== checkRun.id || readback.id !== checkRun.id || readback.name !== CHECK_NAME ||
      readback.head_sha?.toLowerCase() !== target.headSha || readback.external_id !== externalId ||
      readback.app?.slug !== GITHUB_APP_CONTRACTS.qa.slug || readback.status !== 'completed' || readback.conclusion !== conclusion) {
    throw new Error('check_drift')
  }
  return readback
}

function reportFor(target, values) {
  const checks = values.checks ?? { total: QA_CHECKS_TOTAL, passed: 0 }
  return createQaReport({
    pr: target.number, sha: target.headSha, result: values.result ?? 'action_required',
    reason_code: values.reason ?? 'api_failure', ci_status: values.ciStatus ?? 'missing',
    checks_passed: checks.passed, checks_total: checks.total, findings_count: values.findingsCount ?? 0,
    issues_created: values.issueCounts?.created ?? 0, issues_updated: values.issueCounts?.updated ?? 0,
    issues_closed: values.issueCounts?.closed ?? 0, cleanup_verified: values.cleanupVerified ?? false,
  })
}

/** 对单一精确 PR/SHA 执行静态 QA；无 VM、无 E2E、无 PR 内容执行。 */
export async function runQaPoller({ api, target, evaluate = evaluateSourceArchive, archiveProvider, beforeWrite = async () => {}, logger = console } = {}) {
  if (!api || !target || !Number.isSafeInteger(target.number) || !/^[a-f0-9]{40}$/.test(target.headSha ?? '')) throw new Error('QA 目标参数无效')
  let checkRun = null
  let externalId = qaExternalId(target.number, target.headSha)
  let ciStatus = 'missing'
  let findings = []
  let cleanupVerified = false
  let issues = { created: 0, updated: 0, closed: 0 }
  let reason = 'api_failure'
  let result = 'action_required'
  let checkConclusion = 'action_required'
  let issueMutationStarted = false
  let staleIssuesToClose = []
  let checks = { total: QA_CHECKS_TOTAL, passed: 0 }
  try {
    await assertCurrentPullRequest(api, target)
    const runs = await api.listAllCheckRuns(target.headSha)
    const binding = qaCheckBinding(runs, target.number, target.headSha)
    if (binding.error) throw new Error(binding.error)
    externalId = binding.externalId
    checkRun = binding.run
    if (!checkRun) {
      checkRun = await api.createCheckRun({ name: CHECK_NAME, headSha: target.headSha, externalId })
      checkRun = await validateCreatedCheck(api, checkRun, externalId, target.headSha)
    } else {
      const readback = await api.getCheckRun(checkRun.id)
      if (readback.id !== checkRun.id || readback.name !== CHECK_NAME || readback.head_sha?.toLowerCase() !== target.headSha ||
          readback.external_id !== externalId || readback.app?.slug !== GITHUB_APP_CONTRACTS.qa.slug) throw new Error('check_drift')
      checkRun = readback
    }

    const ci = ciQualification(runs, target.headSha)
    ciStatus = ci.status
    if (!ci.ok) throw new Error(ci.reason)
    if (typeof archiveProvider !== 'function') throw new Error('archive_invalid')
    const evaluation = await evaluate(await archiveProvider(target.headSha))
    findings = evaluation.findings
    cleanupVerified = evaluation.cleanupVerified
    if (!cleanupVerified) throw new Error('cleanup_failed')
    if (evaluation.failure) throw new Error(evaluation.failure === 'cleanup_failed' ? 'cleanup_failed' : 'archive_invalid')
    checks = categoryCount(findings)

    // 只有完整可信评估、临时目录清理和当前 SHA 均通过后才进入 Issue 生命周期。
    await beforeWrite()
    await assertCurrentPullRequest(api, target)
    const scopedIssues = await api.listIssuesForPullRequest(target.number)
    const issuePlan = prepareIssuePlan(scopedIssues, findings, target.number, target.headSha)
    if (issuePlan.error) throw new Error(issuePlan.error)
    staleIssuesToClose = issuePlan.closes
    issues = await reconcileFindingIssues(api, target, issuePlan, () => { issueMutationStarted = true }, issues)
    result = findings.length ? 'failure' : 'success'
    reason = findings.length ? 'findings' : 'completed'
    checkConclusion = findings.length ? 'failure' : 'success'
  } catch (error) {
    const known = new Set(['pr_mismatch', 'ci_missing', 'ci_untrusted', 'ci_conflict', 'check_drift', 'issue_ambiguity', 'archive_invalid', 'cleanup_failed'])
    // 已开始 Issue 写入后，远端状态可能部分改变；统一报告 action_required，不宣称 QA 成败。
    reason = issueMutationStarted ? 'api_failure' : known.has(error?.message) ? error.message : 'api_failure'
    result = 'action_required'
    checkConclusion = 'action_required'
  }

  let report = reportFor(target, { result, reason, ciStatus, checks, findingsCount: findings.length, issueCounts: issues, cleanupVerified })
  if (checkRun) {
    try {
      await writeTerminalCheck(api, { checkRun, target, externalId, conclusion: checkConclusion, report, beforeWrite })
    } catch (error) {
      logger.error?.(`QA Check 写入或复核失败：${error?.message === 'pr_mismatch' ? 'pr_mismatch' : 'check_drift'}`)
      report = reportFor(target, { result: 'action_required', reason: error?.message === 'pr_mismatch' ? 'pr_mismatch' : 'check_drift', ciStatus, checks, findingsCount: findings.length, cleanupVerified })
      return { report, checkConclusion: 'action_required' }
    }

    // stale Issue 仅在终态 Check 成功写入且精确读回之后关闭，避免 Check 写回失败留下误关 Issue。
    if (staleIssuesToClose.length > 0 && (checkConclusion === 'success' || checkConclusion === 'failure')) {
      try {
        issues = await closeStaleIssues(api, target, staleIssuesToClose, () => { issueMutationStarted = true }, issues)
        report = reportFor(target, { result, reason, ciStatus, checks, findingsCount: findings.length, issueCounts: issues, cleanupVerified })
        // 闭 Issue 后刷新终态摘要，使 issues_closed 反映已读回确认的实际数量。
        await writeTerminalCheck(api, { checkRun, target, externalId, conclusion: checkConclusion, report, beforeWrite })
      } catch (error) {
        const closeReason = error?.message === 'pr_mismatch' ? 'pr_mismatch' : error?.message === 'check_drift' ? 'check_drift' : 'api_failure'
        result = 'action_required'
        reason = closeReason
        checkConclusion = 'action_required'
        report = reportFor(target, { result, reason, ciStatus, checks, findingsCount: findings.length, issueCounts: issues, cleanupVerified })
        // 关闭或摘要刷新不确定时，尽力把同一 Check 改成 action_required；不再继续任何 Issue 操作。
        try { await writeTerminalCheck(api, { checkRun, target, externalId, conclusion: checkConclusion, report, beforeWrite }) }
        catch { logger.error?.('QA Check 无法反映 Issue 关闭或摘要刷新不确定状态') }
        return { report, checkConclusion }
      }
    }
  }
  return { report, checkConclusion, findings, issueCounts: issues }
}

async function createQaApi(privateKey) {
  const installation = await createGitHubInstallationToken({ role: 'qa', clientId: GITHUB_APP_CONTRACTS.qa.clientId, privateKey })
  return createGitHubAppApi({ token: installation.token })
}

async function main() {
  const parsed = parseExactTargetArgs(process.argv.slice(2))
  if (!parsed) throw new Error('QA 轮询器必须指定精确 PR 和 SHA')
  const target = { number: parsed.number, headSha: parsed.headSha }
  const privateKeyPath = process.env.SELLYOND_GITHUB_QA_PRIVATE_KEY_PATH?.trim() || QA_PRIVATE_KEY_PATH
  const privateKey = await loadGitHubAppPrivateKey(privateKeyPath)
  const api = await createQaApi(privateKey)
  const result = await runQaPoller({ api, target, archiveProvider: async (sha) => api.downloadSourceArchive(sha), logger: console })
  if (result.checkConclusion !== 'success') process.exitCode = 1
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error(`PR QA 轮询失败：${error instanceof Error ? error.message : 'unknown'}`); process.exitCode = 1 })
}
