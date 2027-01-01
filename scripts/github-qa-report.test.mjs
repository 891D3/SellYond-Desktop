import assert from 'node:assert/strict'
import test from 'node:test'
import { createQaReport, validateQaReport } from './github-qa-report.mjs'

const report = () => ({ pr: 12, sha: 'a'.repeat(40), result: 'success', reason_code: 'completed', ci_status: 'success',
  checks_passed: 4, checks_total: 4, findings_count: 0, issues_created: 0, issues_updated: 0, issues_closed: 0, cleanup_verified: true })

test('QA 报告只序列化有界的 allowlist 字段', () => {
  const encoded = createQaReport(report())
  assert.deepEqual(Object.keys(JSON.parse(encoded)).sort(), Object.keys(report()).sort())
  assert.throws(() => validateQaReport({ ...report(), stack: 'Error at foo' }), /allowlist/)
  for (const field of ['raw_log', 'token', 'database_url', 'environment']) {
    assert.throws(() => validateQaReport({ ...report(), [field]: 'secret value' }), /allowlist/)
  }
})

test('QA 报告拒绝敏感内容、未知枚举和不一致计数', () => {
  assert.throws(() => validateQaReport({ ...report(), reason_code: 'exception stack' }), /枚举值/)
  assert.throws(() => validateQaReport({ ...report(), checks_passed: 5 }), /计数值|状态不一致/)
  const rawDatabaseUrl = ['postgresql:', '//', 'user:password@localhost/db'].join('')
  assert.throws(() => validateQaReport({ ...report(), reason_code: 'completed', result: 'action_required', ci_status: 'success' , findings_count: 0, issues_created: 0, issues_updated: 0, issues_closed: 0, cleanup_verified: true, checks_passed: 4, checks_total: 4, pr: 12, sha: 'a'.repeat(40), raw: rawDatabaseUrl }), /allowlist/)
})
