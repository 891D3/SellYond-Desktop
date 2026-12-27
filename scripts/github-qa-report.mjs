const REPORT_KEYS = Object.freeze([
  'pr', 'sha', 'result', 'reason_code', 'ci_status', 'checks_passed', 'checks_total',
  'findings_count', 'issues_created', 'issues_updated', 'issues_closed', 'cleanup_verified',
])
const RESULTS = new Set(['success', 'failure', 'action_required'])
const REASONS = new Set([
  'completed', 'findings', 'invalid_input', 'pr_mismatch', 'ci_missing', 'ci_untrusted', 'ci_conflict',
  'check_drift', 'issue_ambiguity', 'archive_invalid', 'cleanup_failed', 'api_failure',
])
const CI_STATUSES = new Set(['success', 'missing', 'untrusted', 'failure'])
const FORBIDDEN_TEXT = /\b(?:gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,}|sk-[A-Za-z0-9_-]{16,})\b|postgres(?:ql)?:\/\/|-----BEGIN [^-]*PRIVATE KEY-----|\b(?:DATABASE_URL|GITHUB_TOKEN|[A-Z0-9_]*_TOKEN)\b|stack trace|\bat\s+\S+\s+\(/i

/** 检查 QA Check 输出只能携带有界的稳定摘要字段。 */
export function validateQaReport(report) {
  if (!report || typeof report !== 'object' || Array.isArray(report)) throw new Error('QA 报告必须是对象')
  const keys = Object.keys(report).sort()
  if (keys.length !== REPORT_KEYS.length || keys.some((key, index) => key !== [...REPORT_KEYS].sort()[index])) {
    throw new Error('QA 报告字段不在 allowlist 中')
  }
  if (!Number.isSafeInteger(report.pr) || report.pr <= 0 || !/^[a-f0-9]{40}$/.test(report.sha) ||
      !RESULTS.has(report.result) || !REASONS.has(report.reason_code) || !CI_STATUSES.has(report.ci_status)) {
    throw new Error('QA 报告标识或枚举值无效')
  }
  for (const field of ['checks_passed', 'checks_total', 'findings_count', 'issues_created', 'issues_updated', 'issues_closed']) {
    if (!Number.isSafeInteger(report[field]) || report[field] < 0 || report[field] > 100_000) throw new Error('QA 报告计数值无效')
  }
  if (report.checks_passed > report.checks_total || typeof report.cleanup_verified !== 'boolean') {
    throw new Error('QA 报告状态不一致')
  }
  const serialized = JSON.stringify(report)
  if (serialized.length > 2_000 || FORBIDDEN_TEXT.test(serialized)) throw new Error('QA 报告包含敏感或未脱敏内容')
  return serialized
}

export function createQaReport(values) {
  const report = Object.fromEntries(REPORT_KEYS.map((key) => [key, values[key]]))
  return validateQaReport(report)
}
