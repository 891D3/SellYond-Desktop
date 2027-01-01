import { fileURLToPath } from 'node:url'
import path from 'node:path'
import os from 'node:os'
import { createGitHubAppApi } from './github-app-api.mjs'
import { createGitHubInstallationToken, loadGitHubAppPrivateKey } from './github-app-auth.mjs'
import { GITHUB_APP_CONTRACTS } from './github-app-contract.mjs'
import { evaluateSourceArchive } from './github-qa-checks.mjs'

const CHECK_NAME = 'SellYond Post-Merge QA'
const EXTERNAL_ID_PREFIX = 'sellyond-200-post-merge-qa:pr:'
const PRIVATE_KEY_PATH = path.join(os.homedir(), '.config/sellyond/github-apps/qa.pem')
const CHECKS_TOTAL = 4
const REASONS = new Set(['completed', 'findings', 'invalid_input', 'pr_mismatch', 'check_drift', 'archive_invalid', 'cleanup_failed', 'api_failure'])

export function parsePostMergeTargetArgs(args) {
  if (!Array.isArray(args) || args.length !== 4 || args[0] !== '--pr' || args[2] !== '--merge-sha' ||
      !/^[1-9][0-9]*$/.test(args[1]) || args[1].length > 15 || !/^[a-f0-9]{40}$/.test(args[3])) {
    throw new Error('参数必须严格使用 --pr <正整数> --merge-sha <40 位小写 SHA>')
  }
  const number = Number(args[1])
  if (!Number.isSafeInteger(number) || number <= 0) throw new Error('Post-Merge QA 目标无效')
  return Object.freeze({ number, mergeSha: args[3] })
}

export function postMergeExternalId(number, mergeSha) {
  if (!Number.isSafeInteger(number) || number <= 0 || !/^[a-f0-9]{40}$/.test(mergeSha ?? '')) {
    throw new Error('Post-Merge QA 绑定参数无效')
  }
  return `${EXTERNAL_ID_PREFIX}${number}:merge:${mergeSha}`
}

export function matchesMergedPullRequest(pullRequest, target) {
  return Boolean(target && pullRequest?.number === target.number && pullRequest?.state === 'closed' &&
    pullRequest?.merged === true && pullRequest?.base?.ref === 'main' &&
    /^[a-f0-9]{40}$/i.test(pullRequest?.merge_commit_sha ?? '') &&
    pullRequest.merge_commit_sha.toLowerCase() === target.mergeSha)
}

function reportFor(target, { result, reason, findingsCount = 0, checksPassed = 0, cleanupVerified = false }) {
  const report = {
    audit_scope: 'post_merge_static',
    pr: target.number,
    merge_sha: target.mergeSha,
    result,
    reason_code: reason,
    checks_passed: checksPassed,
    checks_total: CHECKS_TOTAL,
    findings_count: findingsCount,
    cleanup_verified: cleanupVerified,
  }
  if (!['success', 'failure', 'action_required'].includes(report.result) || !REASONS.has(report.reason_code) ||
      !/^[a-f0-9]{40}$/.test(report.merge_sha) || !Number.isSafeInteger(report.pr) || report.pr <= 0 ||
      !Number.isSafeInteger(report.findings_count) || report.findings_count < 0 || report.findings_count > 100_000 ||
      !Number.isSafeInteger(report.checks_passed) || report.checks_passed < 0 || report.checks_passed > CHECKS_TOTAL ||
      typeof report.cleanup_verified !== 'boolean') throw new Error('report_invalid')
  return JSON.stringify(report)
}

function validateExistingReport(summary, target, conclusion) {
  if (typeof summary !== 'string' || summary.length > 2_000) throw new Error('check_drift')
  let report
  try { report = JSON.parse(summary) } catch { throw new Error('check_drift') }
  const expectedKeys = ['audit_scope', 'checks_passed', 'checks_total', 'cleanup_verified', 'findings_count',
    'merge_sha', 'pr', 'reason_code', 'result'].sort()
  if (!report || typeof report !== 'object' || Array.isArray(report) ||
      Object.keys(report).sort().some((key, index) => key !== expectedKeys[index]) || Object.keys(report).length !== expectedKeys.length ||
      report.audit_scope !== 'post_merge_static' || report.pr !== target.number || report.merge_sha !== target.mergeSha ||
      !REASONS.has(report.reason_code) || !['success', 'failure', 'action_required'].includes(report.result) ||
      !Number.isSafeInteger(report.checks_passed) || report.checks_passed < 0 || report.checks_passed > CHECKS_TOTAL ||
      report.checks_total !== CHECKS_TOTAL || !Number.isSafeInteger(report.findings_count) || report.findings_count < 0 ||
      report.findings_count > 100_000 || typeof report.cleanup_verified !== 'boolean' ||
      (report.result === 'success' ? 'success' : report.result === 'failure' ? 'failure' : 'action_required') !== conclusion) {
    throw new Error('check_drift')
  }
  return summary
}

function countPassedChecks(findings) {
  const categoryForRule = new Map([
    ['DOC_LINK', 'documentation'], ['DOC_ANCHOR', 'documentation'],
    ['HARDCODED_SECRET', 'security'], ['DATABASE_URL', 'security'], ['PRIVATE_KEY', 'security'],
    ['LEGACY_PRODUCTION_TARGET', 'security'], ['MIGRATION_IDEMPOTENCY', 'migration'],
    ['CORE_DOC_MISSING', 'contract'], ['AUTOMATION_CONTRACT', 'contract'], ['PROTECTED_DOC_CONTRACT', 'contract'],
  ])
  const failed = new Set(findings.map((item) => categoryForRule.get(item.rule_id)).filter(Boolean))
  return CHECKS_TOTAL - failed.size
}

function checkBinding(checkRuns, target) {
  const externalId = postMergeExternalId(target.number, target.mergeSha)
  const bound = checkRuns.filter((run) => run?.name === CHECK_NAME && run.external_id === externalId)
  if (bound.length > 1) return { error: 'check_drift' }
  if (bound.length === 1) {
    const run = bound[0]
    if (run.head_sha?.toLowerCase() !== target.mergeSha || run.app?.slug !== GITHUB_APP_CONTRACTS.qa.slug ||
        !Number.isSafeInteger(run.id) || run.id <= 0) return { error: 'check_drift' }
    return { run, externalId }
  }
  return { externalId }
}

async function assertMergedTarget(api, target) {
  if (!matchesMergedPullRequest(await api.getPullRequest(target.number), target)) throw new Error('pr_mismatch')
}

async function validateCheck(api, check, externalId, mergeSha) {
  if (!Number.isSafeInteger(check?.id) || check.id <= 0) throw new Error('check_drift')
  const readback = await api.getCheckRun(check.id)
  if (readback.id !== check.id || readback.name !== CHECK_NAME || readback.head_sha?.toLowerCase() !== mergeSha ||
      readback.external_id !== externalId || readback.app?.slug !== GITHUB_APP_CONTRACTS.qa.slug ||
      !['in_progress', 'completed'].includes(readback.status)) throw new Error('check_drift')
  return readback
}

async function writeTerminalCheck(api, { checkRun, externalId, target, conclusion, report }) {
  await assertMergedTarget(api, target)
  const title = conclusion === 'success' ? '合并后静态审计完成' :
    conclusion === 'failure' ? '合并后静态审计发现问题' : '合并后静态审计需要处理'
  const completed = await api.completeCheckRun({ checkRunId: checkRun.id, conclusion, title, summary: report })
  const readback = await api.getCheckRun(checkRun.id)
  if (completed?.id !== checkRun.id || readback.id !== checkRun.id || readback.name !== CHECK_NAME ||
      readback.head_sha?.toLowerCase() !== target.mergeSha || readback.external_id !== externalId ||
      readback.app?.slug !== GITHUB_APP_CONTRACTS.qa.slug || readback.status !== 'completed' ||
      readback.conclusion !== conclusion) throw new Error('check_drift')
  return readback
}

/** 仅对已合并 PR 的 merge commit 做只读静态审计；不运行代码/测试，不改 PR 或 QA Issues。 */
export async function runPostMergeQa({ api, target, evaluate = evaluateSourceArchive, archiveProvider, logger = console } = {}) {
  if (!api || !target || !Number.isSafeInteger(target.number) || target.number <= 0 ||
      !/^[a-f0-9]{40}$/.test(target.mergeSha ?? '')) throw new Error('Post-Merge QA 目标参数无效')
  let checkRun = null
  let externalId = postMergeExternalId(target.number, target.mergeSha)
  let result = 'action_required'
  let reason = 'api_failure'
  let findingsCount = 0
  let checksPassed = 0
  let cleanupVerified = false
  let conclusion = 'action_required'

  try {
    await assertMergedTarget(api, target)
    const runs = await api.listAllCheckRuns(target.mergeSha)
    const binding = checkBinding(runs, target)
    if (binding.error) throw new Error(binding.error)
    externalId = binding.externalId
    if (binding.run?.status === 'completed') {
      const existing = await validateCheck(api, binding.run, externalId, target.mergeSha)
      if (!['success', 'failure', 'action_required'].includes(existing.conclusion)) throw new Error('check_drift')
      return { report: validateExistingReport(existing.output?.summary, target, existing.conclusion), checkConclusion: existing.conclusion, reused: true }
    }
    checkRun = binding.run ? await validateCheck(api, binding.run, externalId, target.mergeSha) : null

    if (typeof archiveProvider !== 'function') throw new Error('archive_invalid')
    const evaluation = await evaluate(await archiveProvider(target.mergeSha))
    findingsCount = evaluation.findings.length
    cleanupVerified = evaluation.cleanupVerified === true
    if (evaluation.failure || !cleanupVerified) throw new Error(evaluation.failure === 'cleanup_failed' || !cleanupVerified ? 'cleanup_failed' : 'archive_invalid')
    checksPassed = countPassedChecks(evaluation.findings)
    result = findingsCount ? 'failure' : 'success'
    reason = findingsCount ? 'findings' : 'completed'
    conclusion = findingsCount ? 'failure' : 'success'
  } catch (error) {
    const known = new Set(['pr_mismatch', 'check_drift', 'archive_invalid', 'cleanup_failed'])
    reason = known.has(error?.message) ? error.message : 'api_failure'
  }

  const report = reportFor(target, { result, reason, findingsCount, checksPassed, cleanupVerified })
  if (!checkRun && ['pr_mismatch', 'check_drift'].includes(reason)) {
    return { report, checkConclusion: 'action_required', findingsCount, reused: false }
  }
  try {
    if (!checkRun) {
      await assertMergedTarget(api, target)
      const created = await api.createCheckRun({ name: CHECK_NAME, headSha: target.mergeSha, externalId })
      checkRun = await validateCheck(api, created, externalId, target.mergeSha)
    }
    await writeTerminalCheck(api, { checkRun, externalId, target, conclusion, report })
  } catch (error) {
    logger.error?.(`Post-Merge QA Check 写入或复核失败：${error?.message === 'pr_mismatch' ? 'pr_mismatch' : 'check_drift'}`)
    return { report: reportFor(target, { result: 'action_required', reason: error?.message === 'pr_mismatch' ? 'pr_mismatch' : 'check_drift', findingsCount, checksPassed, cleanupVerified }), checkConclusion: 'action_required' }
  }
  return { report, checkConclusion: conclusion, findingsCount, reused: false }
}

async function createQaApi(privateKey) {
  const installation = await createGitHubInstallationToken({ role: 'qa', clientId: GITHUB_APP_CONTRACTS.qa.clientId, privateKey })
  return createGitHubAppApi({ token: installation.token })
}

async function main() {
  const target = parsePostMergeTargetArgs(process.argv.slice(2))
  const privateKeyPath = process.env.SELLYOND_GITHUB_QA_PRIVATE_KEY_PATH?.trim() || PRIVATE_KEY_PATH
  const privateKey = await loadGitHubAppPrivateKey(privateKeyPath)
  const api = await createQaApi(privateKey)
  const result = await runPostMergeQa({ api, target, archiveProvider: async (sha) => api.downloadSourceArchive(sha), logger: console })
  if (result.checkConclusion !== 'success') process.exitCode = 1
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error(`Post-Merge QA 失败：${error instanceof Error ? error.message : 'unknown'}`); process.exitCode = 1 })
}
