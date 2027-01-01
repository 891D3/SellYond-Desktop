#!/usr/bin/env node

// 只接收巡检器生成的结构化摘要，不直接读取环境变量或 Runner 日志。
// 标准输入包含允许进入 Issue 的字段；任何额外字段都会被丢弃。
import { commentOnIssue, githubRequest } from '../../scripts/github-api.mjs'

const ISSUE_TITLE = '[LAN CI health] sellyond-lan-ci infrastructure failure'
const ISSUE_LABEL = 'automation:agent-failure'

// 恢复使用上一次异常 Issue 的编号，不再依赖标题搜索，避免竞态创建重复 Issue。
function recoveryIssueNumber() {
  if (!process.argv[2]) throw new Error('恢复巡检缺少 openIssueNumber')
  const number = Number(process.argv[2])
  if (!Number.isInteger(number) || number <= 0) throw new Error('openIssueNumber 必须是正整数')
  return number
}

function requiredText(value, name, maximumLength) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > maximumLength) {
    throw new Error(`${name} 必须是 1-${maximumLength} 字符的文本`)
  }
  return value.trim()
}

function validTimestamp(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > Date.now() + 60_000) {
    throw new Error('observedAt 必须是过去的 Unix 毫秒时间戳')
  }
  return new Date(value).toISOString()
}

function validSha(value) {
  if (typeof value !== 'string' || !/^[0-9a-f]{40}$/i.test(value)) {
    throw new Error('deployedSha 必须是 40 字符 commit SHA')
  }
  return value
}

function parseInput(text) {
  let value
  try {
    value = JSON.parse(text)
  } catch {
    throw new Error('GitHub 巡检输入不是有效 JSON')
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('GitHub 巡检输入必须是对象')
  }

  const schemaVersion = requiredText(value.schemaVersion, 'schemaVersion', 16)
  if (schemaVersion !== '1') throw new Error('不支持的 GitHub 巡检 schemaVersion')
  const repository = requiredText(value.repository, 'repository', 200)
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) {
    throw new Error('repository 必须是 owner/name')
  }
  const overall = requiredText(value.overall, 'overall', 16)
  if (!['degraded', 'critical'].includes(overall)) {
    throw new Error('overall 必须是 degraded 或 critical')
  }
  const observations = requiredText(value.observations, 'observations', 6_000)
  const failureKeys = value.failureKeys
  if (!Array.isArray(failureKeys) || failureKeys.length === 0 || failureKeys.length > 50) {
    throw new Error('failureKeys 必须是 1-50 项的数组')
  }
  const uniqueKeys = new Set()
  for (const key of failureKeys) {
    const normalized = requiredText(key, 'failureKey', 120)
    if (!/^[a-z][a-z0-9-]*$/.test(normalized)) {
      throw new Error('failureKey 只能包含小写字母、数字和连字符')
    }
    uniqueKeys.add(normalized)
  }

  const checks = value.checks
  if (!Array.isArray(checks) || checks.length === 0 || checks.length > 50) {
    throw new Error('checks 必须是 1-50 项的数组')
  }
  const normalizedChecks = []
  for (const check of checks) {
    if (!check || typeof check !== 'object' || Array.isArray(check)) {
      throw new Error('check 必须是对象')
    }
    const name = requiredText(check.name, 'check.name', 80)
    const status = requiredText(check.status, 'check.status', 16)
    if (!['ok', 'warn', 'fail', 'degraded'].includes(status)) {
      throw new Error('check.status 无效')
    }
    const summary = requiredText(check.summary, 'check.summary', 500)
    normalizedChecks.push({ name, status, summary })
  }

  const deployment = value.deployment
  if (!deployment || typeof deployment !== 'object' || Array.isArray(deployment)) {
    throw new Error('deployment 必须是对象')
  }
  const host = requiredText(deployment.host, 'deployment.host', 100)
  const deployedSha = validSha(deployment.deployedSha)
  const observedAt = validTimestamp(value.observedAt)

  return {
    schemaVersion,
    repository,
    overall,
    observations,
    failureKeys: [...uniqueKeys].sort(),
    checks: normalizedChecks,
    deployment: { host, deployedSha },
    observedAt,
  }
}

function validateIssue(issue) {
  if (!issue || !Number.isInteger(issue.number) || issue.number <= 0) {
    throw new Error('GitHub 返回的 Issue 编号无效')
  }
  if (typeof issue.title !== 'string' || issue.title !== ISSUE_TITLE) {
    throw new Error('搜索到的开放 Issue 标题与稳定标题不一致')
  }
  const labels = Array.isArray(issue.labels)
    ? issue.labels.map((label) => typeof label === 'string' ? label : label?.name)
    : []
  if (!labels.includes(ISSUE_LABEL)) {
    throw new Error('搜索到的开放 Issue 缺少基础设施标签')
  }
  if (issue.state !== undefined && issue.state !== 'open') {
    throw new Error('搜索到的问题已经关闭，不能复用')
  }
  const openBody = typeof issue.body === 'string' ? issue.body : ''
  const match = openBody.match(/<!-- sellyond-lan-ci-health-keys: ([a-z0-9,-]+) -->/)
  if (!match) throw new Error('开放 Issue 缺少可自动关闭标记，需人工检查')
  if (match[1] === 'health-recovered') throw new Error('恢复 Issue 已经处理，不能重复关闭')
  return issue
}

function markdownFence(text) {
  let longest = 0
  for (const match of text.matchAll(/`+/g)) longest = Math.max(longest, match[0].length)
  const fence = '`'.repeat(Math.max(3, longest + 1))
  return `${fence}text\n${text}\n${fence}`
}

function issueBody(report) {
  return [
    '## 局域网 CI 基础设施故障',
    '',
    '该 Issue 由服务器巡检创建，不代表产品缺陷；不会设置 `status:ready-for-agent`。',
    '巡检器只读，不会修改代码、取消任务、合并 PR、部署、删除 VM 或修改安全策略。',
    '',
    `- 服务器：\`${report.deployment.host}\``,
    `- 仓库版本：\`${report.deployment.deployedSha}\``,
    `- 首次观测：${report.observedAt}`,
    '',
    '### 脱敏状态',
    '',
    markdownFence(report.observations),
    '',
    '### 检查项',
    '',
    '| 检查项 | 状态 | 摘要 |',
    '| --- | --- | --- |',
    ...report.checks.map((check) => {
      const summary = check.summary.replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ')
      return `| ${check.name} | ${check.status} | ${summary} |`
    }),
    '',
    '这是服务器侧只读巡检；排障前先核对仓库版本与当前宿主机状态。',
    `<!-- sellyond-lan-ci-health-keys: ${report.failureKeys.join(',')} -->`,
  ].join('\n')
}

async function run() {
  const recoveryNumber = process.argv[2] === undefined ? null : recoveryIssueNumber()
  const chunks = []
  let inputBytes = 0
  for await (const chunk of process.stdin) {
    inputBytes += chunk.length
    if (inputBytes > 32_768) throw new Error('GitHub 巡检输入超过 32 KiB')
    chunks.push(chunk)
  }
  const report = parseInput(Buffer.concat(chunks).toString('utf8'))
  if (recoveryNumber !== null && report.overall !== 'degraded') {
    throw new Error('恢复操作必须使用 degraded 状态')
  }
  const [owner, name] = report.repository.split('/')
  let issue
  if (recoveryNumber !== null) {
    issue = validateIssue(await githubRequest(`/repos/${owner}/${name}/issues/${recoveryNumber}`))
  } else {
    const search = await githubRequest(
      `/search/issues?q=${encodeURIComponent(`repo:${report.repository} is:issue is:open in:title "${ISSUE_TITLE}"`)}&per_page=100`,
    )
    const candidates = search.items ?? []
    if (candidates.length === 0) {
      issue = await githubRequest(`/repos/${owner}/${name}/issues`, {
        method: 'POST',
        body: { title: ISSUE_TITLE, labels: [ISSUE_LABEL], body: issueBody(report) },
      })
      // 新 Issue 可能没有回传 labels/body；编号和稳定标题仍是写操作的必要校验。
      if (!Number.isInteger(issue?.number) || issue.number <= 0 || issue.title !== ISSUE_TITLE) {
        throw new Error('GitHub 未返回有效的新建 Issue')
      }
    } else {
      // 同标题的重复 Issue 交给维护者合并；自动关闭任何一个都可能隐藏仍未恢复的故障。
      if (candidates.length !== 1) throw new Error('发现重复开放巡检 Issue，需人工去重')
      issue = validateIssue(candidates[0])
    }
  }

  const recovering = report.failureKeys.includes('health-recovered')
  const marker = `<!-- sellyond-lan-ci-health-keys: ${report.failureKeys.join(',')} -->`
  const existingBody = typeof issue.body === 'string' ? issue.body : ''
  if (report.overall === 'degraded' && !recovering && !existingBody.includes(marker)) {
    await githubRequest(`/repos/${owner}/${name}/issues/${issue.number}`, {
      method: 'PATCH',
      body: { body: issueBody(report) },
    })
  }

  const comment = [
    report.overall === 'critical' ? '## 巡检再次异常' : '## 巡检恢复',
    '',
    `- 观测时间：${report.observedAt}`,
    `- 仓库版本：\`${report.deployment.deployedSha}\``,
    '',
    markdownFence(report.observations),
    '',
    ...(!recovering
      ? ['这是本次巡检创建的基础设施 Issue。']
      : ['本次故障集合已恢复，巡检器自动关闭此 Issue。']),
  ].join('\n')
  await commentOnIssue(report.repository, issue.number, comment)

  if (!recovering) {
    await githubRequest(`/repos/${owner}/${name}/issues/${issue.number}/labels`, {
      method: 'POST',
      body: { labels: [ISSUE_LABEL] },
    })
  } else {
    await githubRequest(`/repos/${owner}/${name}/issues/${issue.number}`, {
      method: 'PATCH',
      body: { state: 'closed', state_reason: 'completed' },
    })
  }
  console.log(`lan_ci_issue_action=${report.overall} issue=${issue.number}`)
}

try {
  await run()
} catch (error) {
  const message = error instanceof Error ? error.message : '未知错误'
  console.error(`局域网 CI Issue 上报失败：${message}`)
  process.exitCode = 1
}
