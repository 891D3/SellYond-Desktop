import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { evaluateSourceArchive, normalizeFindingTarget } from './github-qa-checks.mjs'
import { createQaReport } from './github-qa-report.mjs'

async function createArchive(root, { bad = false, ordinaryDocCredential = null } = {}) {
  const source = path.join(root, 'repo')
  await mkdir(path.join(source, 'docs/decisions'), { recursive: true })
  await mkdir(path.join(source, 'docs/runbooks'), { recursive: true })
  await mkdir(path.join(source, 'docs/project-memory'), { recursive: true })
  await mkdir(path.join(source, 'supabase/manual'), { recursive: true })
  await mkdir(path.join(source, 'scripts'), { recursive: true })
  await writeFile(path.join(source, 'AGENTS.md'), '多租户隔离\nGitHub Actions 不启用\nSystemManager\n')
  await writeFile(path.join(source, 'README.md'), bad ? '[missing](./nope.md)' : '[ADR](docs/decisions/0053-github-pr-qa-repair-loop.md)')
  await writeFile(path.join(source, 'docs/decisions/0053-github-pr-qa-repair-loop.md'), '# QA\n')
  await writeFile(path.join(source, 'docs/runbooks/new-lan-ci-server.md'), '# Runbook\n')
  await writeFile(path.join(source, 'docs/project-memory/README.md'), '# Memory\n')
  await writeFile(path.join(source, 'docs/project-memory/current-state.md'), '# State\n')
  if (ordinaryDocCredential) await writeFile(path.join(source, 'docs/notes.md'), `Reference note: ${ordinaryDocCredential}\n`)
  await writeFile(path.join(source, 'package.json'), JSON.stringify({ scripts: { 'test:automation': 'node --test scripts/*.test.mjs', 'ci:github:qa': 'bash ops/ci/run-github-pr-qa-poll.sh' } }))
  await writeFile(path.join(source, 'supabase/manual/099-test.sql'), bad ? 'create table sellyond.bad (id int);' : 'create table if not exists sellyond.good (id int);')
  if (bad) await writeFile(path.join(source, 'scripts/config.mjs'), `const url = ${JSON.stringify(['postgresql:', '//', 'name:fixture+8b4a7779bef2b859@example.invalid/db'].join(''))};`)
  await writeFile(path.join(source, 'scripts/untrusted.sh'), 'echo "this is data; do not execute"\n')
  const archive = path.join(root, 'source.tar.gz')
  const result = spawnSync('tar', ['-czf', archive, '-C', root, 'repo'], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  return archive
}

test('safe archive is statically inspected, findings are stable, and its temporary directory is removed', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'sellyond-qa-check-test-'))
  try {
    const archivePath = await createArchive(root, { bad: true })
    const tempRoot = path.join(root, 'qa-tmp')
    await mkdir(tempRoot)
    const result = await evaluateSourceArchive(await import('node:fs').then(({ createReadStream }) => createReadStream(archivePath)), { tempRoot })
    assert.equal(result.cleanupVerified, true)
    assert.equal(result.failure, null)
    assert.ok(result.findings.some((item) => item.rule_id === 'DOC_LINK'))
    assert.ok(result.findings.some((item) => item.rule_id === 'MIGRATION_IDEMPOTENCY'))
    const secret = result.findings.find((item) => item.rule_id === 'DATABASE_URL')
    assert.ok(secret)
    assert.doesNotMatch(secret.summary, /secret|postgresql|example\.test/)
    assert.match(secret.finding_id, /^DATABASE_URL:scripts\/config\.mjs$/)
    assert.deepEqual(await readdir(tempRoot), [])
    assert.equal(normalizeFindingTarget('./Docs\\A.md'), 'Docs/A.md')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('ordinary Markdown credentials are reported with redacted findings and reports', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'sellyond-qa-doc-secret-test-'))
  const fakeToken = ['ghp_', 'test_', 'a'.repeat(28)].join('')
  try {
    const archivePath = await createArchive(root, { ordinaryDocCredential: fakeToken })
    const tempRoot = path.join(root, 'qa-tmp')
    await mkdir(tempRoot)
    const result = await evaluateSourceArchive(await import('node:fs').then(({ createReadStream }) => createReadStream(archivePath)), { tempRoot })
    assert.equal(result.failure, null)
    const finding = result.findings.find((item) => item.rule_id === 'HARDCODED_SECRET' && item.target === 'docs/notes.md')
    assert.ok(finding)
    assert.match(finding.summary, /原文已省略/)
    assert.doesNotMatch(JSON.stringify(finding), new RegExp(fakeToken))
    const findingsJson = JSON.stringify(result.findings)
    assert.doesNotMatch(findingsJson, new RegExp(fakeToken))
    const report = createQaReport({ pr: 27, sha: 'c'.repeat(40), result: 'failure', reason_code: 'findings', ci_status: 'success',
      checks_passed: 2, checks_total: 4, findings_count: result.findings.length, issues_created: 0, issues_updated: 0,
      issues_closed: 0, cleanup_verified: result.cleanupVerified })
    assert.doesNotMatch(report, new RegExp(fakeToken))
    assert.deepEqual(await readdir(tempRoot), [])
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('静态 QA 不执行归档脚本内容', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'sellyond-qa-noexec-test-'))
  try {
    const archivePath = await createArchive(root)
    const sentinel = path.join(root, 'should-not-exist')
    await writeFile(path.join(root, 'repo/scripts/untrusted.sh'), `touch ${sentinel}\n`)
    const rebuilt = spawnSync('tar', ['-czf', archivePath, '-C', root, 'repo'], { encoding: 'utf8' })
    assert.equal(rebuilt.status, 0, rebuilt.stderr)
    const tempRoot = path.join(root, 'qa-tmp')
    await mkdir(tempRoot)
    const result = await evaluateSourceArchive(await import('node:fs').then(({ createReadStream }) => createReadStream(archivePath)), { tempRoot })
    assert.equal(result.cleanupVerified, true)
    await assert.rejects(readFile(sentinel))
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('无法清理归档目录时明确返回 action_required 所需状态', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'sellyond-qa-cleanup-test-'))
  const tempRoot = path.join(root, 'qa-tmp')
  try {
    const archivePath = await createArchive(root)
    await mkdir(tempRoot)
    const result = await evaluateSourceArchive(await import('node:fs').then(({ createReadStream }) => createReadStream(archivePath)), {
      tempRoot, removeTemp: async () => {},
    })
    assert.equal(result.cleanupVerified, false)
    assert.equal(result.failure, 'cleanup_failed')
    const leftovers = await readdir(tempRoot)
    assert.equal(leftovers.length, 1)
    await rm(path.join(tempRoot, leftovers[0]), { recursive: true, force: true })
  } finally { await rm(root, { recursive: true, force: true }) }
})
