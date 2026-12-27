import { spawn, spawnSync } from 'node:child_process'
import { renderAgentMessage } from './agent-protocol.mjs'

/**
 * 本机 Agent 脚本共享工具：统一 gh/git 调用、Issue 标签读取和 blocked 善后。
 * 被 local-agent-runner（首次领取）与 local-agent-resume（失败续修）复用，
 * 保证两个流程对标签语义、失败善后和网络调用的行为完全一致。
 *
 * 边界：
 * - 凭证由本机 gh 登录管理，脚本不读取也不打印 token；
 * - 所有命令以参数数组 spawn，绝不经过 shell；
 * - 标签读取/写回失败一律 fail closed，不猜测状态。
 */

export const readyLabel = 'status:ready-for-agent'
export const workingLabel = 'status:agent-working'
export const blockedLabel = 'status:agent-blocked'
export const prOpenedLabel = 'status:pr-opened'

/** 客户端默认参数：非交互模式。--approve 信任本仓库本地文件；-- 之后是任务提示。 */
export const defaultClientArgs = ['--approve', '-p', '--']

/**
 * 解析 argv 数组型环境变量：必须是合法 JSON、非空数组且元素全部是非空字符串。
 * 任何不合法输入都 fail closed（抛错拒绝执行），绝不回退成 shell 字符串解释。
 */
export function parseArgsJson(name, raw, fallback) {
  if (raw == null || raw.trim() === '') {
    if (fallback === undefined) {
      throw new Error(`${name} 未配置`)
    }
    return fallback
  }
  let value
  try {
    value = JSON.parse(raw)
  } catch {
    throw new Error(`${name} 必须是 JSON argv 数组（例如 ["--approve","-p","--"]），当前值不是合法 JSON`)
  }
  if (
    !Array.isArray(value)
    || value.length === 0
    || !value.every((item) => typeof item === 'string' && item.trim() !== '')
  ) {
    throw new Error(`${name} 必须是非空字符串数组，已 fail closed 拒绝执行`)
  }
  return value
}

/**
 * 启动本机客户端（非交互）：客户端参数与提示都通过 argv 数组传入，不经过 shell，
 * 因此 Issue 正文中的危险内容只会作为文本传递，不会被解释执行。
 * 运行参数（默认 `--approve -p --`）由 LOCAL_AGENT_ARGS_JSON 覆盖，仓库不写模型或密钥。
 *
 * onSpawn 在子进程成功创建（spawn 事件）后立即回调：调用方借此在“进程已存在”
 * 的那一刻切换到 post-client 失败语义，即使之后才收到 error 事件也不会误清理现场。
 */
export function launchClient(config, { prompt, cwd, onSpawn } = {}) {
  const argv = [...config.clientArgs, prompt]
  return new Promise((resolveExit, rejectStart) => {
    const child = spawn(config.clientCommand, argv, {
      cwd,
      env: process.env,
      stdio: ['ignore', 'inherit', 'inherit'],
    })
    child.on('spawn', () => onSpawn?.())
    child.on('error', (error) => rejectStart(new Error(
      `无法启动开发 Agent 客户端 ${config.clientCommand}：${error.message}`,
    )))
    child.on('exit', (code, signal) => {
      resolveExit(code === null ? 1 : code, signal)
    })
  })
}

/** 输出一行结构化结果 JSON，便于本机计划任务或人工排查消费。 */
export function printResult(result) {
  console.log(JSON.stringify(result))
}

/** 统一调用 gh CLI；凭证由本机 gh 登录管理，脚本不读取也不打印 token。 */
export function runGh(args, { timeout, input } = {}) {
  const result = spawnSync('gh', args, {
    encoding: 'utf8',
    timeout,
    input,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  if (result.error) throw new Error(`gh ${args.join(' ')} 运行失败：${result.error.message}`)
  if (result.status !== 0) {
    throw new Error(`gh ${args.join(' ')} 失败（exit ${result.status ?? 'unknown'}）：${(result.stderr || '').trim()}`)
  }
  return (result.stdout ?? '').trim()
}

/** 统一调用 git；所有命令都显式指定参数数组，不经过 shell。 */
export function runGit(args, { cwd, timeout } = {}) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (result.error) throw new Error(`git ${args.join(' ')} 运行失败：${result.error.message}`)
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} 失败（exit ${result.status ?? 'unknown'}）：${(result.stderr || '').trim()}`)
  }
  return (result.stdout ?? '').trim()
}

/** 读取 Issue 当前标签名列表；读取失败时抛错（fail closed），不猜测状态。 */
export function readIssueLabels(repository, issueNumber, options = {}) {
  const output = runGh([
    'issue', 'view', String(issueNumber),
    '--repo', repository,
    '--json', 'state,labels',
  ], options)
  let parsed
  try {
    parsed = JSON.parse(output)
  } catch {
    throw new Error(`gh issue view #${issueNumber} 返回的不是有效 JSON，fail closed`)
  }
  return {
    state: typeof parsed.state === 'string' ? parsed.state : null,
    labels: (parsed.labels ?? []).map((label) => label?.name).filter((name) => typeof name === 'string'),
  }
}

/**
 * 客户端已启动后的统一失败出口：保留 worktree 供人工检查，
 * 在 Issue 中登记 blocked 说明并把标签迁移到 status:agent-blocked（fail closed），
 * 最后输出结构化失败结果并抛出 BlockedError（进程以非零码退出）。
 * config 需要提供 repository 与 toolTimeoutMs。
 */
export class BlockedError extends Error {}

export function reportBlocked(config, { issueNumber, branch, worktreePath, reason }) {
  const repository = config.repository
  // fail closed：先读当前标签；读不到就无法安全写回，但此时仍必须以
  // BlockedError 明确上报（进程非零退出），并把“标签未确认”写进原因，
  // 绝不盲目写标签，也绝不把善后失败吞成普通错误。
  let labels
  try {
    labels = readIssueLabels(repository, issueNumber, { timeout: config.toolTimeoutMs }).labels
  } catch (readError) {
    // 标签无法回读：不能证明当前状态，但 blocked 是比 working/pr-opened
    // 更安全的 fail-safe 方向（阻止后续自动化继续领取），因此仍尽力迁移：
    // 先尝试完整迁移（移除 working/pr-opened、加入 blocked）；失败时退化为
    // 只追加 blocked 标签；两次都失败才放弃写标签。无论哪种结果都以
    // BlockedError 明确上报“标签未确认”，绝不宣称已验证成功。
    let migrated = false
    try {
      runGh([
        'issue', 'edit', String(issueNumber), '--repo', repository,
        '--remove-label', workingLabel, '--remove-label', prOpenedLabel, '--add-label', blockedLabel,
      ], { timeout: config.toolTimeoutMs })
      migrated = true
    } catch {
      try {
        runGh([
          'issue', 'edit', String(issueNumber), '--repo', repository,
          '--add-label', blockedLabel,
        ], { timeout: config.toolTimeoutMs })
        migrated = true
      } catch { /* 两次都失败：保留现场，只上报 */ }
    }
    const unverifiable = `${reason}；另外，善后时无法回读 Issue 标签（${readError.message}），`
      + (migrated
        ? `已在未回读的情况下尽力迁移到 ${blockedLabel}（请人工复核最终标签）`
        : `标签可能停留在 status:agent-working 或 status:pr-opened，请人工检查`)
    if (!migrated) {
      console.error(`[阻塞] 无法把 Issue #${issueNumber} 标记为 ${blockedLabel}：请人工检查标签状态`)
    }
    printResult({ status: 'blocked', issue: issueNumber, branch, worktree: worktreePath, reason: unverifiable })
    throw new BlockedError(`Issue #${issueNumber} 已按 blocked 上报（标签未确认）：${unverifiable}`)
  }
  const humanLines = [
    `本机 Agent 维护流程报告：Issue #${issueNumber} 的自动处理未确认完成。`,
    '',
    `原因：${reason}`,
    '',
    worktreePath
      ? `worktree 已保留供人工检查：${worktreePath}（未删除任何文件或分支）`
      : '未创建 worktree，未改动任何文件。',
    '不会自动恢复 status:ready-for-agent，也不会自动重试；请人工确认后决定继续修复或回退标签。',
  ]
  try {
    const message = renderAgentMessage({
      from: 'developer-agent',
      to: 'dsh',
      event: 'blocked',
      issue: issueNumber,
      branch,
      summary: reason,
      nextAction: 'manual-review',
    })
    runGh([
      'issue', 'comment', String(issueNumber),
      '--repo', repository,
      '--body-file', '-',
    ], { timeout: config.toolTimeoutMs, input: `${humanLines.join('\n')}\n\n${message}\n` })
  } catch (error) {
    console.error(`[阻塞] 无法在 Issue #${issueNumber} 写入 blocked 说明：${error.message}`)
  }
  try {
    const editArgs = ['issue', 'edit', String(issueNumber), '--repo', repository]
    if (labels.includes(workingLabel)) editArgs.push('--remove-label', workingLabel)
    if (labels.includes(prOpenedLabel)) editArgs.push('--remove-label', prOpenedLabel)
    if (!labels.includes(blockedLabel)) editArgs.push('--add-label', blockedLabel)
    if (editArgs.length > 4) runGh(editArgs, { timeout: config.toolTimeoutMs })
  } catch (error) {
    console.error(`[阻塞] 无法把 Issue #${issueNumber} 标记为 ${blockedLabel}：${error.message}`)
    console.error(
      `Issue #${issueNumber} 可能停留在 ${workingLabel} 或 ${prOpenedLabel}；请人工检查标签状态，`
      + `并考虑按协议创建带 automation:agent-failure 标签的自动化故障 Issue 记录本次失败。`,
    )
  }
  printResult({
    status: 'blocked',
    issue: issueNumber,
    branch,
    worktree: worktreePath,
    reason,
  })
  throw new BlockedError(`Issue #${issueNumber} 已按 blocked 处理：${reason}`)
}
