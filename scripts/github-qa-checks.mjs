import { chmod, mkdtemp, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { createWriteStream, readFileSync as readFileSyncUtf8, statSync } from 'node:fs'
import { pipeline } from 'node:stream/promises'
import { readdirSync as readdirSyncUtf8 } from 'node:fs'
import { fileURLToPath } from 'node:url'

const MAX_ARCHIVE_BYTES = 500 * 1024 * 1024
const SUMMARY_LIMIT = 240
const CORE_DOCS = ['AGENTS.md', 'README.md', 'docs/decisions/0053-github-pr-qa-repair-loop.md',
  'docs/project-memory/README.md', 'docs/project-memory/current-state.md', 'docs/runbooks/new-lan-ci-server.md']
const REPOSITORY_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/** 对一个 findings 目标做稳定、与机器路径无关的规范化。 */
export function normalizeFindingTarget(target) {
  return String(target).replaceAll('\\', '/').replace(/^\.\//, '').replace(/[^a-zA-Z0-9._/:-]+/g, '-')
}

function finding(ruleId, target, summary) {
  const normalizedTarget = normalizeFindingTarget(target).slice(0, 180) || 'repository'
  return Object.freeze({
    finding_id: `${ruleId}:${normalizedTarget}`,
    rule_id: ruleId,
    target: normalizedTarget,
    summary: String(summary).replace(/[\r\n\t]+/g, ' ').slice(0, SUMMARY_LIMIT),
  })
}

function markdownLinks(text) {
  return [...text.matchAll(/!?\[[^\]]*\]\(([^)\s]+)(?:\s+[^)]*)?\)/g)].map((match) => ({ target: match[1], offset: match.index }))
}

function markdownHeadingSlugs(text) {
  const slugs = new Set()
  const seen = new Map()
  for (const match of text.matchAll(/^#{1,6}\s+(.+?)\s*#*\s*$/gm)) {
    const base = match[1].trim().toLowerCase().replace(/[`*_]/g, '').replace(/[^\p{L}\p{N}\s-]/gu, '').replace(/\s+/g, '-')
    const ordinal = seen.get(base) ?? 0
    seen.set(base, ordinal + 1)
    slugs.add(ordinal ? `${base}-${ordinal}` : base)
  }
  return slugs
}

function scanDocumentationLinks(root, files, findings) {
  for (const file of files.filter((name) => name.endsWith('.md'))) {
    const text = readFileSyncUtf8(path.join(root, file), 'utf8')
    for (const { target: link, offset } of markdownLinks(text)) {
      const line = text.slice(0, offset).split('\n').length
      const safeLocation = `${file}:${line}`
      if (/^(?:https?:|mailto:|data:|#)/i.test(link)) continue
      const [filePart, anchor] = link.split('#', 2)
      let target
      try { target = decodeURIComponent(filePart) } catch { target = filePart }
      const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(file), target || '.'))
      if (resolved === '..' || resolved.startsWith('../') || path.posix.isAbsolute(resolved)) {
        findings.push(finding('DOC_LINK', safeLocation, '文档相对链接越出仓库根目录。'))
        continue
      }
      const absolute = path.join(root, resolved)
      let exists = false
      try {
        const metadata = statSync(absolute)
        exists = metadata.isFile() || metadata.isDirectory()
      } catch { exists = false }
      if (!exists) findings.push(finding('DOC_LINK', safeLocation, '文档中的相对链接目标不存在。'))
      else if (anchor && exists && resolved.endsWith('.md')) {
        const destination = readFileSyncUtf8(absolute, 'utf8')
        let slug = anchor
        try { slug = decodeURIComponent(anchor) } catch { /* 无效转义保留原值并按缺失锚点报告。 */ }
        if (slug && !markdownHeadingSlugs(destination).has(slug.toLowerCase())) findings.push(finding('DOC_ANCHOR', safeLocation, '文档链接中的标题锚点未找到。'))
      }
    }
  }
}

function scanSecretsAndTargets(files, contents, findings) {
  const secretPatterns = [
    { id: 'HARDCODED_SECRET', regex: /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{24,})\b/g },
    { id: 'DATABASE_URL', regex: /\bpostgres(?:ql)?:\/\/[^\s"'`<>]+/gi },
    { id: 'PRIVATE_KEY', regex: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g },
  ]
  const staleTarget = /(?:^|\n)\s*(?:DATABASE_URL|SUPABASE_[A-Z0-9_]*(?:URL|DATABASE)|HYPERDRIVE_[A-Z0-9_]*)\s*=\s*["']?[^\n]*(?:rds[ -]?supabase|supabase(?:\.co|\.com)?|hyperdrive|wrangler)/i
  for (const [file, content] of contents) {
    const activeContract = ['AGENTS.md', 'README.md', 'docs/project-memory/current-state.md'].includes(file)
    for (const pattern of secretPatterns) {
      pattern.regex.lastIndex = 0
      if (pattern.regex.test(content)) findings.push(finding(pattern.id, file, '发现受保护的凭证或敏感连接字符串；原文已省略。'))
    }
    if (activeContract && staleTarget.test(content)) findings.push(finding('LEGACY_PRODUCTION_TARGET', file, '当前项目契约包含已弃用的生产/运行目标标识。'))
  }
}

function scanMigrations(files, contents, findings) {
  for (const file of files.filter((name) => /^supabase\/manual\/\d.*\.sql$/i.test(name))) {
    const sql = contents.get(file)
    const checks = [
      [/\bcreate\s+table\s+(?!if\s+not\s+exists\b)/gi, 'CREATE TABLE 缺少 IF NOT EXISTS。'],
      [/\bcreate\s+(?:unique\s+)?index\s+(?!if\s+not\s+exists\b)/gi, 'CREATE INDEX 缺少 IF NOT EXISTS。'],
      [/\balter\s+table\b[^;]*?\badd\s+column\s+(?!if\s+not\s+exists\b)/gi, 'ADD COLUMN 缺少 IF NOT EXISTS。'],
    ]
    for (const [regex, summary] of checks) {
      let match
      while ((match = regex.exec(sql))) {
        const line = sql.slice(0, match.index).split('\n').length
        findings.push(finding('MIGRATION_IDEMPOTENCY', `${file}:${line}`, summary))
      }
    }
  }
}

function scanProtectedContract(files, contents, findings) {
  for (const required of CORE_DOCS) {
    if (!files.includes(required)) findings.push(finding('CORE_DOC_MISSING', required, '必需的系统/QA 契约文档缺失。'))
  }
  const packageJson = contents.get('package.json')
  if (!packageJson) {
    findings.push(finding('AUTOMATION_CONTRACT', 'package.json', '缺少自动化命令清单。'))
  } else {
    try {
      const scripts = JSON.parse(packageJson).scripts ?? {}
      if (!String(scripts['test:automation'] ?? '').includes('scripts/*.test.mjs')) {
        findings.push(finding('AUTOMATION_CONTRACT', 'package.json:test:automation', '自动化测试命令未包含 scripts/*.test.mjs。'))
      }
      if (!String(scripts['ci:github:qa'] ?? '').includes('run-github-pr-qa-poll.sh')) {
        findings.push(finding('AUTOMATION_CONTRACT', 'package.json:ci:github:qa', '手工 QA 命令未指向可信 QA wrapper。'))
      }
    } catch { findings.push(finding('AUTOMATION_CONTRACT', 'package.json', 'package.json 无法解析。')) }
  }
  const agents = contents.get('AGENTS.md') ?? ''
  for (const contract of ['多租户隔离', 'GitHub Actions 不启用', 'SystemManager']) {
    if (!agents.includes(contract)) findings.push(finding('PROTECTED_DOC_CONTRACT', `AGENTS.md:${contract}`, '受保护的项目安全/架构契约缺失。'))
  }
}

function scanExtractedRepository(root) {
  const files = walkSync(root)
  const contents = new Map()
  for (const file of files) {
    if (file.endsWith('.md') || file.endsWith('.sql') || file.endsWith('.json') || /\.(?:[cm]?[jt]sx?|sh|ya?ml|toml|env|pem)$/i.test(file)) {
      contents.set(file, readFileSyncUtf8(path.join(root, file), 'utf8'))
    }
  }
  const findings = []
  scanDocumentationLinks(root, files, findings)
  scanSecretsAndTargets(files, contents, findings)
  scanMigrations(files, contents, findings)
  scanProtectedContract(files, contents, findings)
  const unique = new Map(findings.map((item) => [item.finding_id, item]))
  return [...unique.values()].sort((left, right) => left.finding_id.localeCompare(right.finding_id))
}

function walkSync(root, relative = '') {
  const result = []
  for (const entry of readdirSyncUtf8(path.join(root, relative), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const child = relative ? `${relative}/${entry.name}` : entry.name
    if (entry.isDirectory()) result.push(...walkSync(root, child))
    else if (entry.isFile()) result.push(child)
  }
  return result
}

/** 用现有受限 scanner 校验归档后，仅解包文件；绝不执行归档中的程序或脚本。 */
export async function evaluateSourceArchive(archiveStream, { tempRoot = os.tmpdir(), spawn = spawnSync, removeTemp = rm } = {}) {
  const directory = await mkdtemp(path.join(tempRoot, 'sellyond-qa-'))
  const archivePath = path.join(directory, 'source.tar.gz')
  const extractionRoot = path.join(directory, 'source')
  let cleanupVerified = false
  let findings = []
  let failure = null
  try {
    await chmod(directory, 0o700)
    await import('node:fs/promises').then(({ mkdir }) => mkdir(extractionRoot, { mode: 0o700 }))
    await pipeline(archiveStream, createWriteStream(archivePath, { flags: 'wx', mode: 0o600 }))
    const archiveMetadata = await stat(archivePath)
    if (archiveMetadata.size <= 0 || archiveMetadata.size > MAX_ARCHIVE_BYTES) throw new Error('archive_invalid')
    const scanned = spawn('python3', [path.join(REPOSITORY_ROOT, 'ops/ci/scan-local-ci-archive.py'), archivePath], {
      cwd: REPOSITORY_ROOT, encoding: 'utf8', timeout: 30_000, maxBuffer: 1024 * 1024,
    })
    if (scanned.error || scanned.status !== 0) throw new Error('archive_invalid')
    const extracted = spawn('tar', ['-xzf', archivePath, '-C', extractionRoot, '--no-same-owner', '--no-same-permissions', '--strip-components=1'], {
      cwd: REPOSITORY_ROOT, encoding: 'utf8', timeout: 60_000, maxBuffer: 1024 * 1024,
    })
    if (extracted.error || extracted.status !== 0) throw new Error('archive_invalid')
    findings = scanExtractedRepository(extractionRoot)
  } catch (error) {
    failure = error instanceof Error ? error.message : 'archive_invalid'
  } finally {
    await Promise.resolve().then(() => removeTemp(directory, { recursive: true, force: false, maxRetries: 2, retryDelay: 50 })).catch(() => {})
    try { await stat(directory) } catch (error) { cleanupVerified = error.code === 'ENOENT' }
  }
  return Object.freeze({ findings, cleanupVerified, failure: cleanupVerified ? failure : 'cleanup_failed' })
}
