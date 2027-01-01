import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { renderAgentMessage } from './agent-protocol.mjs'

const readyLabel = 'status:ready-for-agent'
const blockingLabels = new Set([
  'status:needs-triage',
  'status:agent-working',
  'status:agent-blocked',
  'status:pr-opened',
  'status:verification-pending',
  'status:verified',
])
const severityOrder = new Map([
  ['severity:p0', 0],
  ['severity:p1', 1],
  ['severity:p2', 2],
  ['severity:p3', 3],
])

function labelNames(issue) {
  return new Set((issue.labels ?? []).map((label) => (
    typeof label === 'string' ? label : label?.name
  )).filter(Boolean))
}

/** 按严重级别和创建时间排序，确保本地 Agent 优先处理 P0/P1 及更早问题。 */
function issuePriority(issue) {
  const labels = labelNames(issue)
  const severity = [...severityOrder.entries()]
    .find(([label]) => labels.has(label))?.[1] ?? Number.MAX_SAFE_INTEGER
  const createdAt = Date.parse(issue.createdAt ?? '')
  return {
    severity,
    createdAt: Number.isFinite(createdAt) ? createdAt : Number.MAX_SAFE_INTEGER,
    number: issue.number,
  }
}

/**
 * 本地轮询消费所有已放入修复队列（带 `status:ready-for-agent`）的开放 Issue，
 * 包括 DSH 报告的缺陷和维护者直接创建的需求；`source:dsh` 只用于标识来源，不再作为领取条件。
 * Pull Request 以及修复中、阻塞、已开 PR、验证中、已验证状态的 Issue 不能被领取。
 */
export function selectReadyIssues(issues) {
  return [...new Map(issues
    .filter((issue) => issue
      && Number.isInteger(issue.number)
      && issue.number > 0
      && !issue.pull_request)
    .map((issue) => [issue.number, issue]))
    .values()]
    .filter((issue) => {
      const labels = labelNames(issue)
      // 只看 ready 标签与阻塞标签；设置 ready 的权限由 GitHub 仓库权限保证（DSH App 或维护者）。
      return labels.has(readyLabel)
        && ![...labels].some((label) => blockingLabels.has(label))
    })
    .sort((left, right) => {
      const leftPriority = issuePriority(left)
      const rightPriority = issuePriority(right)
      return leftPriority.severity - rightPriority.severity
        || leftPriority.createdAt - rightPriority.createdAt
        || leftPriority.number - rightPriority.number
    })
}

/** 统一调用 gh CLI，避免本地脚本自行保存或打印 GitHub token。 */
function gh(args, input) {
  return execFileSync('gh', args, {
    encoding: 'utf8',
    input,
    stdio: ['pipe', 'pipe', 'pipe'],
  }).trim()
}

/**
 * 回读 Issue 当前标签名列表；读取失败时抛错（fail closed），不猜测状态。
 * 用于“编辑命令报错但服务端可能已应用”的兑底确认。
 */
function readIssueLabels(repository, issueNumber) {
  const current = JSON.parse(gh([
    'issue', 'view', String(issueNumber),
    '--repo', repository,
    '--json', 'state,labels',
  ]))
  return {
    state: current.state,
    labels: (current.labels ?? []).map((label) => (
      typeof label === 'string' ? label : label?.name
    )).filter(Boolean),
  }
}

function issueBranch(issueNumber) {
  return `agent/issue-${issueNumber}`
}

function openPullRequest(repository, branch) {
  const result = JSON.parse(gh([
    'pr', 'list',
    '--repo', repository,
    '--head', branch,
    '--state', 'open',
    '--json', 'number,url',
    '--limit', '1',
  ]))
  return result[0] ?? null
}

/**
 * 判断主工作区状态是否会阻塞领取。
 *
 * 领取后的实际修复在从最新 origin/main 创建的独立 worktree 中进行，
 * 主工作区的未跟踪文件不会进入修复分支，也不会影响
 * `git worktree add -b <branch> <path> origin/main`，因此不再阻塞领取；
 * 项目主工作区允许存在用户自己的未跟踪文件，且不得被清理、提交或修改。
 * 只有已跟踪文件出现改动（修改/暂存/删除）时仍然阻塞：这通常说明
 * 主工作区正被人工操作占用，保守起见暂停自动领取。
 *
 * @param {string} porcelain `git status --porcelain` 的原始输出
 * @returns {string|null} 阻塞原因；未阻塞时返回 null
 */
export function workspaceBlockingReason(porcelain) {
  const entries = porcelain.split('\n').map((line) => line.trimEnd()).filter(Boolean)
  const trackedChanges = entries.filter((line) => !line.startsWith('??'))
  if (trackedChanges.length === 0) return null
  return `主工作区存在已跟踪文件改动（${trackedChanges.length} 项）；为避免干扰人工操作，本轮不领取 Issue（未跟踪文件不受影响）`
}

/**
 * 领取动作先切换标签再发布机器消息。
 * 评论失败时恢复 ready 标签，避免留下的 working 状态无人接管。
 */
function claimIssue(repository, issue) {
  const branch = issueBranch(issue.number)
  const current = JSON.parse(gh([
    'issue', 'view', String(issue.number),
    '--repo', repository,
    '--json', 'number,title,body,labels,url,createdAt,updatedAt',
  ]))
  const eligible = selectReadyIssues([current])
  if (eligible.length !== 1) throw new Error(`Issue #${issue.number} 已不在可领取状态`)

  const pullRequest = openPullRequest(repository, branch)
  if (pullRequest) {
    return {
      status: 'skipped',
      issueNumber: issue.number,
      pullRequest,
    }
  }

  try {
    gh([
      'issue', 'edit', String(issue.number),
      '--repo', repository,
      '--remove-label', readyLabel,
      '--add-label', 'status:agent-working',
    ])
  } catch (editError) {
    // 编辑命令报错但服务端可能已应用标签：必须回读兑底，否则 Issue 可能
    // 静默停留在 status:agent-working。
    let after = null
    try {
      after = readIssueLabels(repository, issue.number)
    } catch {
      after = null
    }
    if (after === null) {
      // 连回读都失败：无法确认标签状态（unable-to-confirm），
      // 按 fail closed 直接走 blocked 善后。
      migrateToBlockedAfterClaimFailure(
        repository,
        issue.number,
        `claim 标签编辑失败且无法回读确认（${editError.message}）`,
      )
      throw new Error(
        `Issue #${issue.number} claim 标签编辑失败且无法回读确认：${editError.message}；`
        + `已按 blocked 善后，请人工检查标签状态，不要重新领取`,
      )
    }
    if (after.labels.includes('status:agent-working')) {
      // 服务端已应用：与“领取后评论失败”同样处理——回滚 ready，
      // 回滚也失败则迁移 blocked。
      return rollbackClaimAfterFailure(repository, issue.number, editError)
    }
    // 回读确认未切换：按原始失败处理，Issue 状态未被本进程改动。
    throw editError
  }
  const message = [
    '本地开发 Agent 已通过定时轮询领取该 Issue，开始复现和修复。',
    '',
    `- 修复分支：\`${branch}\``,
    '- 执行位置：项目所有者配置的本地 Agent 客户端',
    '',
    renderAgentMessage({
      from: 'developer-agent',
      to: 'dsh',
      event: 'task-claimed',
      issue: issue.number,
      branch,
      summary: '本地开发 Agent 定时轮询已领取 Issue',
      nextAction: 'verify-draft-pr',
    }),
  ].join('\n')
  try {
    gh([
      'issue', 'comment', String(issue.number),
      '--repo', repository,
      '--body-file', '-',
    ], message)
  } catch (error) {
    // 领取已发生（标签已切换）：回滚 ready；回滚失败则迁移 blocked。
    return rollbackClaimAfterFailure(repository, issue.number, error)
  }

  return {
    status: 'claimed',
    branch,
    issue: current,
  }
}

/**
 * 领取后失败（claim 评论/标签编辑报错但标签已切换）的统一善后：
 * 先尝试回滚到 ready；回滚失败时迁移 status:agent-blocked 并发布 blocked
 * 机器消息（与 reportBlocked 语义一致），绝不静默留在 working。
 *
 * @returns 永不正常返回：善后完成或失败后都会抛错（携带 Issue 编号）。
 */
function rollbackClaimAfterFailure(repository, issueNumber, originalError) {
  try {
    gh([
      'issue', 'edit', String(issueNumber),
      '--repo', repository,
      '--remove-label', 'status:agent-working',
      '--add-label', readyLabel,
    ])
  } catch (rollbackError) {
    // 回滚失败：无法证明领取状态已撤销，Issue 可能停留在 status:agent-working。
    // 必须在同一进程内把它明确迁移到 status:agent-blocked（fail closed），
    // 绝不能静默留在 working 等待永不到来的接管；即使迁移也失败，
    // 抛出的错误也必须携带 Issue 编号，让 launcher 的阻塞告警可定位。
    migrateToBlockedAfterClaimFailure(
      repository,
      issueNumber,
      `claim 后失败且恢复 ready 失败（claim 失败：${originalError.message}；回滚失败：${rollbackError.message}）`,
    )
    throw new Error(
      `Issue #${issueNumber} 领取后善后失败：claim 失败（${originalError.message}），`
      + `恢复 ready 失败（${rollbackError.message}）；`
      + `已尝试迁移 status:agent-blocked 并发布 blocked 机器消息，请人工检查标签状态，不要重新领取`,
    )
  }
  // 回滚成功：Issue 已回到 ready，本轮放弃但状态干净，原始错误照常上抛。
  throw originalError
}

/**
 * 把已领取但善后失败的 Issue 迁移到 status:agent-blocked，并尽力发布
 * blocked 机器消息（与 shared 的 reportBlocked 语义一致）。
 * 标签迁移失败、评论失败都只明确记录，不改变“必须停止”的结论；
 * 调用方在抛错时不得宣称告警交接已完成。
 */
function migrateToBlockedAfterClaimFailure(repository, issueNumber, reason) {
  let migrated = false
  try {
    gh([
      'issue', 'edit', String(issueNumber),
      '--repo', repository,
      '--remove-label', 'status:agent-working',
      '--add-label', 'status:agent-blocked',
    ])
    migrated = true
    console.error(
      `[阻塞] Issue #${issueNumber}：已迁移到 status:agent-blocked（${reason}），请人工检查。`,
    )
  } catch (blockedError) {
    console.error(
      `[阻塞] Issue #${issueNumber}：迁移 status:agent-blocked 失败；`
      + `请人工把该 Issue 从 status:agent-working 迁移到 status:agent-blocked。`
      + `原因：${blockedError.message}`,
    )
  }
  if (!migrated) return
  // 标签迁移成功后尽力发布 blocked 机器消息；评论失败只记录，
  // 不影响“已迁移 blocked”的结论，但调用方不得据此宣称告警交接完成。
  try {
    gh([
      'issue', 'comment', String(issueNumber),
      '--repo', repository,
      '--body-file', '-',
    ], [
      `本机开发 Agent 领取 Issue 后善后失败，已把该 Issue 迁移到 status:agent-blocked。`,
      '',
      `原因：${reason}`,
      '',
      '不会自动恢复 status:ready-for-agent，也不会自动重试；请人工确认后决定继续修复或回退标签。',
      '',
      renderAgentMessage({
        from: 'developer-agent',
        to: 'dsh',
        event: 'blocked',
        issue: issueNumber,
        summary: reason,
        nextAction: 'manual-review',
      }),
    ].join('\n'))
  } catch (commentError) {
    console.error(
      `[阻塞] Issue #${issueNumber}：已迁移 status:agent-blocked，但 blocked 机器消息发布失败；`
      + `DSH 可能收不到告警，请人工检查。原因：${commentError.message}`,
    )
  }
}

function repositoryFromEnvironment() {
  return process.env.LOCAL_AGENT_REPOSITORY?.trim() || '891D3/SellYond'
}

function main() {
  const repository = repositoryFromEnvironment()
  const dirty = execFileSync('git', ['status', '--porcelain'], {
    encoding: 'utf8',
    cwd: process.cwd(),
  }).trim()
  // 未跟踪文件（例如用户本地的临时文件）不影响在独立 worktree 中进行的修复，不再阻塞领取。
  const blockingReason = workspaceBlockingReason(dirty)
  if (blockingReason) {
    throw new Error(blockingReason)
  }

  const issues = JSON.parse(gh([
    'issue', 'list',
    '--repo', repository,
    '--state', 'open',
    '--label', readyLabel,
    '--limit', '100',
    '--json', 'number,title,body,labels,url,createdAt,updatedAt',
  ]))
  const ready = selectReadyIssues(issues)
  if (ready.length === 0) {
    console.log(JSON.stringify({ status: 'empty' }))
    return
  }

  for (const issue of ready) {
    const result = claimIssue(repository, issue)
    if (result.status === 'claimed') {
      console.log(JSON.stringify(result))
      return
    }
  }
  console.log(JSON.stringify({ status: 'empty', reason: '所有待修复 Issue 都已有开放 Draft PR' }))
}

const entryUrl = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : ''
if (import.meta.url === entryUrl) {
  try {
    main()
  } catch (error) {
    console.error(error instanceof Error ? error.message : '本地开发 Agent 轮询失败')
    process.exitCode = 1
  }
}
