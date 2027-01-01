#!/usr/bin/env node
// SellYond LAN CI Dispatcher：服务器每 5 分钟自治运行。
//
// 职责（只做派发与状态回写，不重复实现部署与 DSH 交接链路）：
//   1. 发现需要验证的开放 PR head 与 main（默认分支）head。
//   2. 按完整 SHA 去重，通过 GitHub API workflow dispatch 触发现有 LAN-only CI（ci.yml）。
//   3. dispatch 前后用同分支 run ID 集合差集关联新 run（不用时间窗口，
//      避免误关联同窗口的手工 dispatch）；run 列表滞后时有界退避重试；必须恰好一个候选且
//      repository/workflow path/head_branch/head_sha 完全一致才写状态；
//      0 个候选 fail closed，多个候选不猜测、不取消、不写状态；
//      不一致时取消该 run 且不写成功状态。
//   4. 为 PR 当前 headRefOid 幂等回写 commit status（context 默认 ci/lan-runner）：
//      只有最新同 context 状态与目标不一致时才 POST；active run 回读 binding 后
//      补写 pending（崩溃恢复）；旧 SHA 的结果永不写回新 head。
//
// 安全边界：
//   - GitHub token 只从权限 0600/0400 的 GITHUB_TOKEN_FILE 读取；不进入 argv、日志、
//     状态文件或任何输出。错误信息统一经 redactSecret 脱敏。
//   - PR 资格 fail closed：同仓库、开放、headRefOid 为完整 40 位 SHA，且 SHA 精确
//     存在于默认分支 .github/lan-ci-allowlist.txt。allowlist 不可读/非法行/API 故障
//     都终止本轮，不创建任何 LAN job，也不取消已排队 run、不回退 hosted。
//   - 本地 allowlist 同步：每轮先严格解析仓库 PR allowlist，再从真实 default_branch API
//     校验完整 main head SHA；Scheduler 本地文件由两者组成并原子同步（临时文件 + fsync + rename，权限 0600）
//     到 LAN_CI_DISPATCHER_LOCAL_ALLOWLIST_FILE，供 JIT Scheduler 读取；同步失败 fail closed，
//     本轮不派发任何 job，旧文件保持字节不变。配置 branch 覆盖若不等于仓库 default_branch 则拒绝运行。
//   - 自身用 BASE_DIR/dispatcher.lock 防重入（原子发布：完整 owner 身份先写
//     入唯一临时文件再 link 发布；stale 接管先 quarantine 后删除；release 只删
//     本实例的锁）；状态写入 BASE_DIR/dispatcher-state.json
//     （原子写入，权限 0600）。
import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { randomBytes } from 'node:crypto'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

/** Dispatcher 默认参数；全部可用环境变量覆盖。 */
export const DEFAULTS = Object.freeze({
  repository: '891D3/SellYond',
  branch: 'main',
  workflowFile: 'ci.yml',
  statusContext: 'ci/lan-runner',
  maxAttempts: 3,
  maxDispatchesPerCycle: 1,
  allowlistPath: '.github/lan-ci-allowlist.txt',
  localAllowlistFile: 'lan-ci-allowlist.txt',
})

/** 派发后 run 列表的有界退避间隔；总等待最多 7.75 秒（首次查询立即执行）。 */
export const RUN_DISCOVERY_BACKOFF_MS = Object.freeze([250, 500, 1000, 2000, 4000])

/** 线上轮询间隔使用真实计时器；测试可注入无等待或可记录的 sleeper。 */
const sleepFor = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds))

/** fail closed 用的显式错误类型：任何此类错误都终止本轮且不派发。 */
export class FailClosedError extends Error {}

/** GitHub API / gh 调用失败。 */
export class TransportError extends Error {
  constructor(httpStatus, message) {
    super(message)
    this.name = 'TransportError'
    this.httpStatus = httpStatus
  }
}

/** dispatch 后新 run 与目标不一致（repository/path/branch/sha）。 */
export class RunMismatchError extends Error {
  constructor(message) {
    super(message)
    this.name = 'RunMismatchError'
  }
}

/** 完整 40 位十六进制 commit SHA。 */
export function isFullSha(value) {
  return typeof value === 'string' && /^[0-9a-f]{40}$/.test(value)
}

/** 从任意输出文本中抹去 token；所有日志、错误与状态写入前都必须经过这里。 */
export function redactSecret(text, secret) {
  const raw = String(text ?? '')
  if (!secret) return raw
  return raw.split(String(secret)).join('[REDACTED]')
}

/**
 * 读取 GitHub token 文件。权限必须是 0600 或 0400，否则 fail closed。
 * 返回值只存在于内存中，绝不写入日志、状态或子进程 argv。
 */
export function readTokenFile(tokenFile) {
  let stat
  try {
    stat = statSync(tokenFile)
  } catch {
    throw new FailClosedError(`GitHub token 文件不可读：${tokenFile}`)
  }
  const mode = stat.mode & 0o777
  if (mode !== 0o600 && mode !== 0o400) {
    throw new FailClosedError(
      `GitHub token 文件权限必须是 0600 或 0400，当前为 ${mode.toString(8).padStart(4, '0')}：${tokenFile}`,
    )
  }
  const token = readFileSync(tokenFile, 'utf8').trim()
  if (!token) throw new FailClosedError(`GitHub token 文件为空：${tokenFile}`)
  return token
}

/**
 * 解析默认分支 allowlist 内容。规则与仓库门禁一致：
 * 空行与 # 注释忽略；其余每行必须恰好是一个 40 位十六进制 SHA；
 * 任何非法行都 fail closed（不忽略后继续）。
 */
export function parseAllowlist(content) {
  const shas = new Set()
  const lines = String(content ?? '').split(/\r?\n/)
  for (const [index, line] of lines.entries()) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    if (!/^[0-9a-fA-F]{40}$/.test(trimmed)) {
      throw new FailClosedError(`allowlist 第 ${index + 1} 行不是合法的 40 位 commit SHA：${trimmed.slice(0, 80)}`)
    }
    shas.add(trimmed.toLowerCase())
  }
  return shas
}

/** 解码 GitHub contents API 返回的 Base64 文件内容。 */
export function decodeAllowlistResponse(response) {
  if (!response || response.encoding !== 'base64' || typeof response.content !== 'string') {
    throw new FailClosedError('allowlist 内容响应格式非法或文件过大')
  }
  return Buffer.from(response.content, 'base64').toString('utf8')
}

/**
 * 把默认分支 allowlist 内容原子同步到本地文件（供 JIT Scheduler 读取，消除
 * Dispatcher/Scheduler 的 allowlist 漂移）。
 *
 * 契约：
 * - 必须在 decode + parseAllowlist 严格成功之后调用；本函数不做语义校验，
 *   非法内容活不到这里。
 * - 原子发布：先写同目录唯一临时文件（0600）并 fsync，再 rename 到目标；
 *   目标目录下不会留下临时文件残留（失败时清理后抛出）。
 * - 拒绝非法目标路径：已存在目标若是 symlink 或非普通文件则 fail closed；
 *   rename 也不跟随目标 symlink（原子替换 symlink 本身而非穿透写入）。
 * - 幂等：内容一致且权限已是 0600 时跳过重写；多轮相同 allowlist 不产生 IO 报
 *   废，也不产生临时文件。
 * - token 不在 content 中：content 只来自 GitHub allowlist 文件。
 */
export function syncLocalAllowlist(targetPath, content) {
  const buffer = Buffer.from(String(content ?? ''), 'utf8')
  let existingStat = null
  try {
    existingStat = lstatSync(targetPath)
    if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
      throw new FailClosedError(`本地 allowlist 目标不是普通文件，拒绝同步：${targetPath}`)
    }
  } catch (error) {
    if (error instanceof FailClosedError) throw error
    // 目标不存在是首次同步的正常情况；其他 stat 错误（权限等）fail closed。
    if (error.code !== 'ENOENT') throw error
  }
  // 内容与权限都一致时跳过重写（多轮幂等）。
  if (existingStat && (existingStat.mode & 0o777) === 0o600) {
    try {
      if (readFileSync(targetPath).equals(buffer)) return { updated: false }
    } catch {
      // 读取失败则继续重写，不隐藏磁盘问题。
    }
  }
  // 临时文件必须与目标同目录（保证 rename 原子性），名称含 pid + 随机数防碰撞。
  const tempPath = path.join(
    path.dirname(targetPath),
    `.lan-ci-allowlist.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
  )
  let fd
  try {
    fd = openSync(tempPath, 'wx', 0o600)
    let written = 0
    while (written < buffer.length) {
      written += writeSync(fd, buffer, written, buffer.length - written)
    }
    fsyncSync(fd)
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
  try {
    // rename 不继承 umask 影响：显式确保 0600 后再原子发布。
    chmodSync(tempPath, 0o600)
    renameSync(tempPath, targetPath)
  } catch (error) {
    try {
      unlinkSync(tempPath)
    } catch {
      // 清理失败不掩盖原始错误。
    }
    throw error
  }
  return { updated: true }
}

function parsePositiveInt(raw, fallback, name) {
  if (raw === undefined || raw === null || raw.trim() === '') return fallback
  const value = Number(raw)
  if (!Number.isInteger(value) || value <= 0) {
    throw new FailClosedError(`环境变量 ${name} 必须是正整数，当前为 ${raw}`)
  }
  return value
}

/** 从环境变量装载运行参数；未设置时使用默认值。 */
export function loadDispatcherConfig(env = process.env) {
  const baseDir = env.BASE_DIR?.trim() || '/opt/sellyond-actions-runner'
  const workflowFile = env.LAN_CI_DISPATCHER_WORKFLOW?.trim() || DEFAULTS.workflowFile
  return {
    baseDir,
    repository: env.LAN_CI_DISPATCHER_REPOSITORY?.trim() || DEFAULTS.repository,
    // 空值表示跟随远端仓库的 default_branch（当前即 main）。
    branch: env.LAN_CI_DISPATCHER_BRANCH?.trim() || '',
    workflowFile,
    workflowPath: `.github/workflows/${workflowFile}`,
    statusContext: env.LAN_CI_DISPATCHER_STATUS_CONTEXT?.trim() || DEFAULTS.statusContext,
    maxAttempts: parsePositiveInt(env.LAN_CI_DISPATCHER_MAX_ATTEMPTS, DEFAULTS.maxAttempts, 'LAN_CI_DISPATCHER_MAX_ATTEMPTS'),
    maxDispatchesPerCycle: parsePositiveInt(env.LAN_CI_DISPATCHER_MAX_DISPATCHES, DEFAULTS.maxDispatchesPerCycle, 'LAN_CI_DISPATCHER_MAX_DISPATCHES'),
    includeDrafts: env.LAN_CI_DISPATCHER_INCLUDE_DRAFTS?.trim() !== 'false',
    // 可选：要求 PR 携带指定标签才派发（按协议与标签判断，不按分支名/标题猜测）。
    requiredLabel: env.LAN_CI_DISPATCHER_REQUIRED_LABEL?.trim() || '',
    allowlistPath: DEFAULTS.allowlistPath,
    // 本地 allowlist 同步目标：默认 BASE_DIR/lan-ci-allowlist.txt（与 JIT Scheduler
    // 读取路径一致），可显式覆盖。
    localAllowlistFile: env.LAN_CI_DISPATCHER_LOCAL_ALLOWLIST_FILE?.trim() || path.join(baseDir, DEFAULTS.localAllowlistFile),
    tokenFile: env.GITHUB_TOKEN_FILE?.trim() || path.join(baseDir, 'github-token'),
    lockFile: env.LAN_CI_DISPATCHER_LOCK_FILE?.trim() || path.join(baseDir, 'dispatcher.lock'),
    stateFile: env.LAN_CI_DISPATCHER_STATE_FILE?.trim() || path.join(baseDir, 'dispatcher-state.json'),
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  if (pid === process.pid) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM 表示进程存在但无权发信号；其他（ESRCH）表示不存在。
    return error.code === 'EPERM'
  }
}

/**
 * 解析 Linux /proc/<pid>/stat 的第 22 字段（starttime，进程启动时刻，单位 tick）。
 * 第 2 字段 comm 是括号包裹的进程名，可能含空格甚至括号字符串，
 * 因此从最后一个 ')' 之后切分：其后第一项是第 3 字段（state），
 * 第 22 字段即剩余部分的第 20 项（22 - 3 = 19，下标从 0 起）。
 * 解析失败或字段缺失时返回 null。
 */
export function parsePidStartTime(statContent) {
  const end = statContent.lastIndexOf(')')
  if (end === -1) return null
  const after = statContent.slice(end + 1).trim().split(/\s+/)
  const value = Number(after[22 - 3])
  return Number.isInteger(value) && value >= 0 ? value : null
}

/**
 * 读取进程启动时刻：Linux 下读 /proc/<pid>/stat 第 22 字段；
 * 非 Linux 平台或进程已消亡时返回 null（调用方退化为仅 PID 判断）。
 */
export function readPidStartTime(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null
  try {
    return parsePidStartTime(readFileSync(`/proc/${pid}/stat`, 'utf8'))
  } catch {
    return null
  }
}

/**
 * 判断锁 owner 是否存活：必须同时核对 PID 与进程启动时刻，
 * 不能只靠 PID——PID 可能被复用，复用者的 PID 存活但不是锁的真实持有者。
 * owner 未记录启动时刻（旧格式）或本机读不到启动时刻时，退化为仅 PID 判断。
 */
export function isOwnerAlive(owner, readStartTime = readPidStartTime) {
  if (!isPidAlive(owner?.pid)) return false
  const recorded = owner?.pid_start_time
  if (typeof recorded !== 'number') return true
  const current = readStartTime(owner.pid)
  if (current === null) return true
  return current === recorded
}

/** 读取锁文件里的 owner 身份；不可读或非法 JSON 一律返回 null（当作未知持有者）。 */
function readLockOwner(lockFile) {
  try {
    const parsed = JSON.parse(readFileSync(lockFile, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

/** 在锁目录内生成唯一的临时文件路径（owner 发布与 quarantine 都用它）。 */
function uniqueLockSidePath(lockFile, suffix) {
  return path.join(
    path.dirname(lockFile),
    `.${path.basename(lockFile)}.${suffix}-${process.pid}-${randomBytes(6).toString('hex')}`,
  )
}

/**
 * 释放锁：只能删除本实例发布的锁。
 * 校验锁文件里的 start_token 与 pid 都属于本实例后才 unlink，
 * 因此绝不会误删后续接管者的锁。
 */
function releaseLock(lockFile, startToken) {
  try {
    const owner = readLockOwner(lockFile)
    if (owner?.start_token !== startToken || owner?.pid !== process.pid) return
    unlinkSync(lockFile)
  } catch {
    // 锁文件已被清理时忽略。
  }
}

/**
 * 防重入锁（原子发布，无竞态窗口）：
 *   1. 在锁目录内创建唯一临时 owner 文件，完整写入并 fsync owner 身份
 *      （pid、start_token、pid_start_time、acquired_at），任何进程都不会读到空文件或半截 JSON。
 *   2. 用 linkSync 原子发布到锁路径：link 只在目标不存在时成功，
 *      因此同一时刻最多只有一个发布者，成功者才持有锁。
 *   3. 遇到陈旧锁（持有者 PID 或启动时刻已不匹配，含 PID 复用）时，先把锁文件原子 rename 到唯一
 *      quarantine 路径，再核验 quarantine 里的 owner 确已消亡后删除；
 *      绝不直接 unlink 可能已被替换的活动锁。若误抢了新发布的活跃锁，
 *      在锁位已空时原样恢复，绝不删除活跃锁。
 *   4. release 只删除 start_token 属于本实例的锁，不会误删接管者。
 */
export function acquireLock(lockFile, { now = () => new Date() } = {}) {
  mkdirSync(path.dirname(lockFile), { recursive: true })
  const startToken = randomBytes(16).toString('hex')
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const owner = {
    pid: process.pid,
    start_token: startToken,
    // 进程启动时刻：判断存活时与 PID 一起核对，防 PID 复用误判活跃。
    pid_start_time: readPidStartTime(process.pid),
    acquired_at: now().toISOString(),
  }
    const temporary = uniqueLockSidePath(lockFile, 'owner')
    const descriptor = openSync(temporary, 'wx', 0o600)
    try {
      writeSync(descriptor, JSON.stringify(owner))
      fsyncSync(descriptor)
    } finally {
      closeSync(descriptor)
    }
    try {
      // 原子发布：只有 link 成功的那个进程持有锁。
      linkSync(temporary, lockFile)
      unlinkSync(temporary)
      return {
        acquired: true,
        startToken,
        release() {
          releaseLock(lockFile, startToken)
        },
      }
    } catch (error) {
      try {
        unlinkSync(temporary)
      } catch {
        // 临时文件已被并发清理时忽略。
      }
      if (error.code !== 'EEXIST') throw error
      // 锁位已被占用：读取完整 owner 身份判断是否活跃。
      const holder = readLockOwner(lockFile)
      if (isOwnerAlive(holder)) {
        return { acquired: false, startToken: null, release() {} }
      }
      // 陈旧锁接管：先原子 rename 到唯一 quarantine，再核验后删除；
      // 不直接 unlink，避免误删在我们读取后被替换的新锁。
      const quarantine = uniqueLockSidePath(lockFile, 'quarantine')
      try {
        renameSync(lockFile, quarantine)
      } catch {
        // 锁位已被其他接管者移走或被新发布者替换：重新尝试发布。
        continue
      }
      const quarantined = readLockOwner(quarantine)
      if (isOwnerAlive(quarantined)) {
        // rename 抢到的是别的新发布活跃锁：锁位已空则原样恢复。
        if (!existsSync(lockFile)) {
          try {
            renameSync(quarantine, lockFile)
          } catch {
            // 恢复失败时保留 quarantine 文件，绝不删除活跃锁身份。
          }
        } else {
          try {
            unlinkSync(quarantine)
          } catch {
            // 当前锁位已被新持有者占用，quarantine 副本可安全清理
            //（其 release 有 start_token 校验，不会误删新锁）。
          }
        }
        continue
      }
      try {
        unlinkSync(quarantine)
      } catch {
        // quarantine 已被并发清理时忽略。
      }
      // 回到循环重新发布。
    }
  }
  return { acquired: false, startToken: null, release() {} }
}

/** 原子写状态文件：同目录临时文件（0600）+ rename，避免读到半截 JSON。 */
export function writeStateFile(stateFile, state, { now = () => new Date() } = {}) {
  validateStateFileBody(state)
  mkdirSync(path.dirname(stateFile), { recursive: true })
  // updated_at 每次写入都刷新，健康巡检据此判断新鲜度。
  const body = `${JSON.stringify({ ...state, updated_at: now().toISOString() }, null, 2)}\n`
  const temporary = path.join(path.dirname(stateFile), `.${path.basename(stateFile)}.tmp-${process.pid}`)
  const descriptor = openSync(temporary, 'w', 0o600)
  try {
    writeSync(descriptor, body)
    fsyncSync(descriptor)
  } finally {
    closeSync(descriptor)
  }
  renameSync(temporary, stateFile)
}

/**
 * 基于 gh CLI 的 GitHub API 传输层。
 * token 只通过子进程环境变量 GH_TOKEN 传递，绝不进入 argv；gh 自身会在输出中脱敏，
 * 这里再统一 redactSecret 一次。
 * repository 参数传 loadDispatcherConfig 的配置对象（使用 repository/workflowFile 字段）。
 */
export function createGhApiTransport({ repository: config, token, ghPath = process.env.GH_PATH?.trim() || 'gh' }) {
  const encodedRepository = config.repository.split('/').map(encodeURIComponent).join('/')
  const encodedWorkflow = encodeURIComponent(config.workflowFile)
  /**
   * 统一 gh api 调用。
   * - GET 与创建 commit status 预期 JSON 响应：严格解析，空体/非 JSON 都抛 TransportError。
   * - allowEmptyBody 的 POST（workflow dispatch 204、取消 run）：exit 0 且空 stdout
   *   返回 null，不把真实成功当成失败；但不放宽成“任何空体都成功”。
   */
  function call(method, apiPath, body, { allowEmptyBody = false } = {}) {
    const args = ['api', '--hostname', 'github.com', '--method', method, apiPath]
    let input
    if (body !== undefined) {
      args.push('--input', '-')
      input = JSON.stringify(body)
    }
    let stdout
    try {
      stdout = execFileSync(ghPath, args, {
        encoding: 'utf8',
        input,
        env: { ...process.env, GH_TOKEN: token },
        maxBuffer: 64 * 1024 * 1024,
      })
    } catch (error) {
      const status = typeof error.status === 'number' ? error.status : null
      const detail = redactSecret(String(error.stderr || error.message || ''), token).slice(0, 400)
      throw new TransportError(status, `gh api ${apiPath} 失败（HTTP ${status ?? 'n/a'}）：${detail}`)
    }
    // GitHub 的 dispatch/cancel 成功返回 204 且响应体为空：exit 0 + 空 stdout 视为成功。
    if (stdout.trim() === '') {
      if (allowEmptyBody) return null
      throw new TransportError(null, `gh api ${apiPath} 返回空响应体（预期 JSON）`)
    }
    try {
      return JSON.parse(stdout)
    } catch {
      throw new TransportError(null, `gh api ${apiPath} 返回非 JSON 输出`)
    }
  }

  return {
    /** 仓库元信息，用于确定 default_branch。 */
    repository: () => validateRepositoryResponse(call('GET', `repos/${encodedRepository}`)),
    /** 默认分支 allowlist 内容（Base64，由 decodeAllowlistResponse 校验契约）。 */
    allowlist: (ref) => call('GET', `repos/${encodedRepository}/contents/${DEFAULTS.allowlistPath}?ref=${encodeURIComponent(ref)}`),
    /** 开放 PR 列表（首页 100 条，足够当前规模；超过时按 updated 排序最活跃优先）。 */
    pulls: () => validatePullsResponse(call('GET', `repos/${encodedRepository}/pulls?state=open&per_page=100&sort=updated&direction=desc`)),
    /** 当前分支 head（每次实时读取，不使用缓存）。 */
    branch: (name) => validateBranchResponse(call('GET', `repos/${encodedRepository}/branches/${encodeURIComponent(name)}`)),
    /** 按 head SHA 查询本 workflow 的 run（幂等去重依据）。 */
    workflowRunsByHeadSha: (sha) => validateRunListing(call('GET', `repos/${encodedRepository}/actions/workflows/${encodedWorkflow}/runs?head_sha=${encodeURIComponent(sha)}&per_page=100`), 'head_sha runs 查询'),
    /** 按分支读取本 workflow 的 run（dispatch 前后差集，用于关联新 run）。 */
    recentRunsByBranch: (branch) => validateRunListing(call('GET', `repos/${encodedRepository}/actions/workflows/${encodedWorkflow}/runs?branch=${encodeURIComponent(branch)}&event=workflow_dispatch&per_page=100`), 'branch runs 查询'),
    run: (runId) => validateRunDetail(call('GET', `repos/${encodedRepository}/actions/runs/${runId}`)),
    // workflow dispatch 成功返回 204 空体：允许空响应，exit 0 即成功。
    dispatch: (ref) => call('POST', `repos/${encodedRepository}/actions/workflows/${encodedWorkflow}/dispatches`, { ref }, { allowEmptyBody: true }),
    // 取消 run 同样可能返回空体。
    cancelRun: (runId) => call('POST', `repos/${encodedRepository}/actions/runs/${runId}/cancel`, undefined, { allowEmptyBody: true }),
    createStatus: (sha, body) => call('POST', `repos/${encodedRepository}/statuses/${sha}`, body),
    /** 按完整 SHA 读取当前 commit statuses（最新在前），用于状态幂等。 */
    statuses: (sha) => validateStatusesResponse(call('GET', `repos/${encodedRepository}/commits/${sha}/statuses?per_page=100`)),
  }
}

// ---------------------------------------------------------------------------
// GitHub API 响应契约校验。
// 2xx + JSON 不等于契约有效：缺字段、类型错或非数组都必须抛 TransportError，
// 禁止把 `{}` 当成“没有 run”后继续派发。
// ---------------------------------------------------------------------------

function ensureObjectField(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TransportError(null, `GitHub 响应契约非法：${label} 应为对象`)
  }
}

function ensureStringField(value, label) {
  if (typeof value !== 'string' || value === '') {
    throw new TransportError(null, `GitHub 响应契约非法：${label} 应为非空字符串`)
  }
}

function ensureIntegerField(value, label) {
  if (!Number.isInteger(value)) {
    throw new TransportError(null, `GitHub 响应契约非法：${label} 应为整数`)
  }
}

/** repository 响应：需要 full_name 与 default_branch。 */
export function validateRepositoryResponse(response) {
  ensureObjectField(response, 'repository')
  ensureStringField(response.full_name, 'repository.full_name')
  ensureStringField(response.default_branch, 'repository.default_branch')
  return response
}

/** 开放 PR 列表：必须是数组，且每项都有 number/state/head.ref/head.sha。 */
export function validatePullsResponse(response) {
  if (!Array.isArray(response)) {
    throw new TransportError(null, 'GitHub 响应契约非法：pulls 应为数组')
  }
  for (const [index, pull] of response.entries()) {
    ensureObjectField(pull, `pulls[${index}]`)
    ensureIntegerField(pull.number, `pulls[${index}].number`)
    ensureStringField(pull.state, `pulls[${index}].state`)
    ensureObjectField(pull.head, `pulls[${index}].head`)
    ensureStringField(pull.head.ref, `pulls[${index}].head.ref`)
    if (typeof pull.head.sha !== 'string') {
      throw new TransportError(null, `GitHub 响应契约非法：pulls[${index}].head.sha 应为字符串`)
    }
  }
  return response
}

/** 分支响应：需要 commit.sha（完整 SHA 由调用方另行校验）。 */
export function validateBranchResponse(response) {
  ensureObjectField(response, 'branch')
  ensureObjectField(response.commit, 'branch.commit')
  ensureStringField(response.commit.sha, 'branch.commit.sha')
  return response
}

/**
 * workflow run 列表：接受 `{ workflow_runs: [...] }` 或直接的数组（依赖注入
 * transport 可能返回任一形状），逐项校验最小字段后返回 run 数组。
 */
export function validateRunListing(response, label = 'workflow runs') {
  const runs = response && typeof response === 'object' && !Array.isArray(response)
    ? response.workflow_runs
    : response
  if (!Array.isArray(runs)) {
    throw new TransportError(null, `GitHub 响应契约非法：${label} 缺少 workflow_runs 数组`)
  }
  for (const [index, run] of runs.entries()) {
    ensureObjectField(run, `${label}[${index}]`)
    ensureIntegerField(run.id, `${label}[${index}].id`)
    ensureStringField(run.status, `${label}[${index}].status`)
    ensureStringField(run.head_sha, `${label}[${index}].head_sha`)
    ensureStringField(run.head_branch, `${label}[${index}].head_branch`)
  }
  return runs
}

/** run 详情：在列表字段之上还需要 path/html_url/repository.full_name。 */
export function validateRunDetail(run) {
  ensureObjectField(run, 'run')
  ensureIntegerField(run.id, 'run.id')
  ensureStringField(run.status, 'run.status')
  ensureStringField(run.head_sha, 'run.head_sha')
  ensureStringField(run.head_branch, 'run.head_branch')
  ensureStringField(run.path, 'run.path')
  ensureStringField(run.html_url, 'run.html_url')
  ensureObjectField(run.repository, 'run.repository')
  ensureStringField(run.repository.full_name, 'run.repository.full_name')
  return run
}

/** commit statuses 响应：必须是数组，每项都有 state/context。 */
export function validateStatusesResponse(response) {
  if (!Array.isArray(response)) {
    throw new TransportError(null, 'GitHub 响应契约非法：statuses 应为数组')
  }
  for (const [index, status] of response.entries()) {
    ensureObjectField(status, `statuses[${index}]`)
    ensureStringField(status.state, `statuses[${index}].state`)
    ensureStringField(status.context, `statuses[${index}].context`)
  }
  return response
}

/** run 状态分类辅助。 */
function categorizeRuns(runs) {
  const active = runs.filter((run) => run.status !== 'completed')
  const succeeded = runs.filter((run) => run.status === 'completed' && run.conclusion === 'success')
  const failed = runs.filter((run) => run.status === 'completed' && run.conclusion !== 'success')
  return { active, succeeded, failed }
}

/** 校验 run 与派发目标完全一致；不一致时返回差异说明。 */
function verifyRunBinding(run, expected) {
  const mismatches = []
  if (run.repository?.full_name !== expected.repository) {
    mismatches.push(`repository=${run.repository?.full_name ?? 'unknown'} 期望 ${expected.repository}`)
  }
  if (run.path !== expected.workflowPath) {
    mismatches.push(`workflow path=${run.path ?? 'unknown'} 期望 ${expected.workflowPath}`)
  }
  if (run.head_branch !== expected.headBranch) {
    mismatches.push(`head_branch=${run.head_branch ?? 'unknown'} 期望 ${expected.headBranch}`)
  }
  if (run.head_sha !== expected.headSha) {
    mismatches.push(`head_sha=${run.head_sha ?? 'unknown'} 期望 ${expected.headSha}`)
  }
  return mismatches
}

/**
 * 状态幂等回写：只有最新同 context 状态与目标 state/target_url/description
 * 不一致时才创建新 status，避免每 5 分钟重复 POST 同一状态。
 * 返回是否实际创建了新 status。
 */
async function ensureCommitStatus({ transport, sha, context, state, targetUrl, description, log }) {
  const statuses = validateStatusesResponse(await transport.statuses(sha))
  // statuses 按最新在前返回；同 context 的第一条就是当前最新状态。
  const latest = statuses.find((item) => item.context === context) ?? null
  if (latest && latest.state === state && latest.target_url === targetUrl && latest.description === description) {
    log(JSON.stringify({ event: 'status-unchanged', context, head_sha: sha.slice(0, 12), state }))
    return false
  }
  await transport.createStatus(sha, { state, context, target_url: targetUrl, description })
  return true
}

function blankState() {
  return {
    schema_version: 1,
    status: 'idle',
    target: '',
    purpose: '',
    head_sha: '',
    run_id: null,
    first_run_id: null,
    attempt: 0,
    last_error: '',
  }
}

/** 状态文件固定契约：合法 status 集合（schema_version 1）。 */
const STATE_STATUSES = new Set(['idle', 'dispatching', 'success', 'failed'])
const FULL_SHA_PATTERN = /^[0-9a-f]{40}$/

/**
 * 校验状态文件内容符合固定契约；违规立即抛错（fail fast），
 * 避免健康巡检读到无法信任的状态快照。
 */
function validateStateFileBody(state) {
  if (!STATE_STATUSES.has(state.status)) {
    throw new Error(`状态文件契约非法：status=${JSON.stringify(state.status)}，合法值 idle|dispatching|success|failed`)
  }
  if (typeof state.last_error !== 'string') {
    throw new Error('状态文件契约非法：last_error 必须是字符串（成功/idle 时为空字符串）')
  }
  if (state.head_sha !== '' && !FULL_SHA_PATTERN.test(state.head_sha)) {
    throw new Error('状态文件契约非法：head_sha 必须是空字符串或完整 40 位小写 SHA')
  }
  for (const field of ['run_id', 'first_run_id']) {
    const value = state[field]
    if (value !== null && !(Number.isInteger(value) && value > 0)) {
      throw new Error(`状态文件契约非法：${field} 必须是 null 或正整数`)
    }
  }
  return state
}

/**
 * Dispatcher 主循环（调用方需已持有锁）。
 * 返回本轮结果摘要；错误统一抛出（fail closed），状态文件总是被写入。
 */
export async function runDispatcher({ config, transport, now = () => new Date(), logger = () => {}, secret = '', sleep = sleepFor } = {}) {
  const lock = acquireLock(config.lockFile, { now })
  if (!lock.acquired) {
    logger(`已有 Dispatcher 实例持有 ${config.lockFile}，本轮跳过`)
    return { status: 'locked', state: null }
  }
  const log = (line) => logger(redactSecret(line, secret))
  try {
    return await runLockedCycle({ config, transport, now, log, secret, sleep })
  } finally {
    lock.release()
  }
}

async function runLockedCycle({ config, transport, now, log, secret, sleep }) {
  const state = blankState()
  try {
    // 取得锁后、查询/派发前立即原子写一次 dispatching，
    // 让健康巡检能观察正在运行的轮次（含崩溃残留：只剩 dispatching 即本轮未完成）。
    writeStateFile(config.stateFile, { ...state, status: 'dispatching' }, { now })
    const repository = await transport.repository()
    if (repository.full_name !== config.repository) {
      throw new FailClosedError(`API 返回仓库 ${repository.full_name} 与配置 ${config.repository} 不一致`)
    }
    // 授权始终绑定 GitHub 返回的 default_branch；可选配置仅用于一致性检查，不能改指其他分支。
    const defaultBranch = repository.default_branch
    if (config.branch && config.branch !== defaultBranch) {
      throw new FailClosedError(`配置分支 ${config.branch} 与 GitHub default_branch ${defaultBranch} 不一致`)
    }
    // PR 授权仍只使用仓库 allowlist；Scheduler 本地文件额外包含从当前默认分支 API
    // 读取并校验的完整 main head SHA，以便它命中本地授权时无需调用权限不足的 branches API。
    const allowlistContent = decodeAllowlistResponse(await transport.allowlist(defaultBranch))
    const allowlist = parseAllowlist(allowlistContent)
    const defaultBranchInfo = validateBranchResponse(await transport.branch(defaultBranch))
    const defaultBranchSha = String(defaultBranchInfo.commit.sha).toLowerCase()
    if (!isFullSha(defaultBranchSha)) {
      throw new FailClosedError(`默认分支 ${defaultBranch} head SHA 非法：${defaultBranchSha.slice(0, 80)}`)
    }
    const schedulerAllowlistContent = allowlist.has(defaultBranchSha)
      ? allowlistContent
      : `${allowlistContent}${allowlistContent.endsWith('\n') || allowlistContent.length === 0 ? '' : '\n'}${defaultBranchSha}\n`
    const schedulerAllowlist = parseAllowlist(schedulerAllowlistContent)
    // 远端 allowlist 与 default branch SHA 都严格校验后再原子同步；任一 API 失败或值非法时，
    // 不改变旧文件，也不派发 job。
    const syncResult = syncLocalAllowlist(config.localAllowlistFile, schedulerAllowlistContent)
    log(JSON.stringify({
      event: 'allowlist-synced',
      path: config.localAllowlistFile,
      updated: syncResult.updated,
      allowlist_size: allowlist.size,
      scheduler_allowlist_size: schedulerAllowlist.size,
      default_branch_sha: defaultBranchSha,
    }))
    log(JSON.stringify({ event: 'cycle-start', repository: config.repository, default_branch: defaultBranch, allowlist_size: allowlist.size }))

    let dispatches = 0
    // 回写计数：本轮是否有 commit status 实际写入（用于区分 idle/success）。
    const writes = { status: 0 }

    // 1. PR：只处理同仓库、开放、完整 40 位 SHA 且 allowlist 命中的 head。
    // pulls 响应必须通过显式 shape 校验（非数组/缺字段时抛 TransportError）。
    const openPulls = validatePullsResponse(await transport.pulls())
    for (const pull of openPulls) {
      if (dispatches >= config.maxDispatchesPerCycle) break
      const result = await processPull({ config, transport, pull, allowlist, dispatches, writes, now, log, sleep })
      if (result.dispatched) dispatches += 1
      if (result.target) Object.assign(state, result.target)
    }

    // 2. main：PR 处理可能耗时，派发前再次读取默认分支并同步最新 SHA，避免旧 main head
    // 因本轮早先的本地 allowlist 快照继续命中 Scheduler 的本地授权。即使 PR 已耗尽派发预算，
    // 仍必须刷新授权；只有 main 的查询/派发受同一额度限制。
    const latestBranchInfo = validateBranchResponse(await transport.branch(defaultBranch))
    const latestDefaultBranchSha = String(latestBranchInfo.commit.sha).toLowerCase()
    if (!isFullSha(latestDefaultBranchSha)) {
      throw new FailClosedError(`默认分支 ${defaultBranch} head SHA 非法：${latestDefaultBranchSha.slice(0, 80)}`)
    }
    if (latestDefaultBranchSha !== defaultBranchSha) {
      // 默认分支在 PR 扫描期间前进时，立刻以新 tip 替换本地 main 授权；
      // 远端 PR allowlist 不变，旧 main SHA 不会被留在本地集合中。
      const latestSchedulerAllowlistContent = allowlist.has(latestDefaultBranchSha)
        ? allowlistContent
        : `${allowlistContent}${allowlistContent.endsWith('\n') || allowlistContent.length === 0 ? '' : '\n'}${latestDefaultBranchSha}\n`
      const latestSchedulerAllowlist = parseAllowlist(latestSchedulerAllowlistContent)
      const latestSyncResult = syncLocalAllowlist(config.localAllowlistFile, latestSchedulerAllowlistContent)
      log(JSON.stringify({
        event: 'allowlist-resynced-after-default-branch-advance',
        path: config.localAllowlistFile,
        updated: latestSyncResult.updated,
        allowlist_size: allowlist.size,
        scheduler_allowlist_size: latestSchedulerAllowlist.size,
        default_branch_sha: latestDefaultBranchSha,
      }))
    }
    if (dispatches < config.maxDispatchesPerCycle) {
      const result = await processMain({ config, transport, defaultBranch, headSha: latestDefaultBranchSha, dispatches, now, log, sleep })
      if (result.dispatched) dispatches += 1
      if (result.target) Object.assign(state, result.target)
    }

    // 正常结束：至少完成一次派发或状态回写记 success，否则记 idle；
    // 两种情况下 last_error 都必须是空字符串（不写 null）。
    state.status = dispatches > 0 || writes.status > 0 ? 'success' : 'idle'
    state.last_error = ''
  } catch (error) {
    state.status = 'failed'
    // fail closed：last_error 必须是脱敏、非空字符串。
    state.last_error = redactSecret(String(error.message ?? error), secret).slice(0, 500) || '未知错误'
  }
  writeStateFile(config.stateFile, state, { now })
  log(JSON.stringify({ event: 'cycle-end', status: state.status, last_error: state.last_error }))
  if (state.status === 'failed') {
    throw new FailClosedError(state.last_error || '未知错误')
  }
  return { status: state.status, state }
}

/** 组合状态片段，供状态文件记录本次派发/判断结果。 */
function targetState({ target, purpose, headSha, runId = null, firstRunId = null, attempt = 0 }) {
  return {
    target,
    purpose,
    head_sha: headSha,
    run_id: runId,
    first_run_id: firstRunId,
    attempt,
  }
}

/** PR 派发与状态回写。任何 throw 都会终止本轮（fail closed）。 */
async function processPull({ config, transport, pull, allowlist, dispatches, writes, now, log, sleep }) {
  const head = pull.head ?? {}
  // 同仓库校验：fork PR 一律不进入 LAN 队列。
  if (head.repo?.full_name !== config.repository) {
    return { dispatched: false }
  }
  // Draft PR 按协议与标签处理：开发 Agent 的 Draft PR 属正常流转；
  // 可选 LAN_CI_DISPATCHER_REQUIRED_LABEL 要求指定标签，绝不按分支名或标题猜测。
  if (!config.includeDrafts && pull.draft) return { dispatched: false }
  if (config.requiredLabel && !(pull.labels ?? []).some((label) => label?.name === config.requiredLabel)) {
    return { dispatched: false }
  }
  const headSha = String(head.sha ?? '').toLowerCase()
  if (!isFullSha(headSha)) return { dispatched: false }
  // allowlist 精确命中是唯一信任入口；未命中不派发、不写状态。
  if (!allowlist.has(headSha)) return { dispatched: false }

  const headBranch = String(head.ref ?? '')
  const purpose = 'pr-verify'
  const targetLabel = `pr-${pull.number}`
  const expected = { repository: config.repository, workflowPath: config.workflowPath, headBranch, headSha }

  // 幂等去重：repository + workflow + head_sha + purpose（同一 PR 分支）下的既有 run。
  const relevant = validateRunListing(await transport.workflowRunsByHeadSha(headSha), `PR ${pull.number} head_sha runs`)
    .filter((run) => run.head_branch === headBranch)
  const { active, succeeded, failed } = categorizeRuns(relevant)
  const firstRunId = relevant.length ? relevant.reduce((oldest, run) => (oldest === null || run.id < oldest ? run.id : oldest), null) : null

  if (active.length) {
    // 崩溃恢复：回读 active run 并校验 binding；若当前 context 不是绑定该 run
    // 的 pending，则补写 pending。这样 dispatch 成功但 pending 写失败/进程崩溃时，
    // 下一轮会自动补齐，而不是永远缺失。
    const run = await transport.run(active[0].id)
    const mismatches = verifyRunBinding(run, expected)
    if (mismatches.length) {
      log(JSON.stringify({ event: 'skip-mismatched-active', pull: pull.number, run_id: run.id, mismatches: mismatches.join('；') }))
      return { dispatched: false, target: targetState({ target: targetLabel, purpose, headSha, runId: run.id, firstRunId, attempt: relevant.length }) }
    }
    if (await ensureCommitStatus({
      transport,
      sha: headSha,
      context: config.statusContext,
      state: 'pending',
      targetUrl: run.html_url,
      description: 'LAN CI Verify 运行中',
      log,
    })) {
      writes.status += 1
    }
    log(JSON.stringify({ event: 'skip-active-run', pull: pull.number, head_sha: headSha, run_id: run.id }))
    return { dispatched: false, target: targetState({ target: targetLabel, purpose, headSha, runId: run.id, firstRunId, attempt: relevant.length }) }
  }

  if (succeeded.length) {
    // 成功结果回写：绑定当时返回的 headRefOid；run 校验不一致则不写。
    // 状态幂等：最新同 context 状态已一致时不重复 POST。
    const run = await transport.run(succeeded[0].id)
    if (verifyRunBinding(run, expected).length) {
      log(JSON.stringify({ event: 'skip-mismatched-success', pull: pull.number, run_id: run.id }))
      return { dispatched: false, target: targetState({ target: targetLabel, purpose, headSha, runId: run.id, firstRunId, attempt: relevant.length }) }
    }
    if (await ensureCommitStatus({
      transport,
      sha: headSha,
      context: config.statusContext,
      state: 'success',
      targetUrl: run.html_url,
      description: 'LAN CI Verify 通过',
      log,
    })) {
      writes.status += 1
    }
    log(JSON.stringify({ event: 'status-success', pull: pull.number, head_sha: headSha, run_id: run.id }))
    return { dispatched: false, target: targetState({ target: targetLabel, purpose, headSha, runId: run.id, firstRunId, attempt: relevant.length }) }
  }

  // 全部已完成 run 都失败：达到尝试上限后写终态失败状态，不再无限重试。
  if (failed.length >= config.maxAttempts) {
    const run = await transport.run(failed[0].id)
    if (!verifyRunBinding(run, expected).length) {
      if (await ensureCommitStatus({
        transport,
        sha: headSha,
        context: config.statusContext,
        state: 'failure',
        targetUrl: run.html_url,
        description: `LAN CI Verify 失败（${failed.length} 次尝试后停止重试）`,
        log,
      })) {
        writes.status += 1
      }
      log(JSON.stringify({ event: 'status-failure-max-attempts', pull: pull.number, head_sha: headSha, run_id: run.id }))
    }
    return { dispatched: false, target: targetState({ target: targetLabel, purpose, headSha, runId: run.id, firstRunId, attempt: failed.length }) }
  }

  if (dispatches >= config.maxDispatchesPerCycle) {
    return { dispatched: false, target: targetState({ target: targetLabel, purpose, headSha, firstRunId, attempt: failed.length }) }
  }

  const result = await dispatchAndConfirm({ config, transport, ref: headBranch, expected, purpose, targetLabel, firstRunId, attempt: failed.length, now, log, sleep })
  if (result.mismatch) throw result.error
  // PR 派发成功后立即写 pending 状态，绑定本次派发时的 headRefOid。
  // 状态幂等：最新状态已一致时不重复 POST。
  if (await ensureCommitStatus({
    transport,
    sha: headSha,
    context: config.statusContext,
    state: 'pending',
    targetUrl: result.runUrl,
    description: 'LAN CI Verify 运行中',
    log,
  })) {
    writes.status += 1
  }
  log(JSON.stringify({ event: 'dispatched-pr', pull: pull.number, head_sha: headSha, run_id: result.runId }))
  return { dispatched: true, target: targetState({ target: targetLabel, purpose, headSha, runId: result.runId, firstRunId, attempt: result.attempt }) }
}

/** main（默认分支）派发；结果回写依赖现有 workflow_run 部署链路，这里不写 commit status。 */
async function processMain({ config, transport, defaultBranch, headSha, dispatches, now, log, sleep }) {
  // 使用本轮从默认分支 API 读取并写入 Scheduler 精确 allowlist 的同一 SHA，
  // 避免 Dispatcher 派发 Scheduler 本地 allowlist 尚未授权的新 head。
  const purpose = 'main-verify'
  const expected = { repository: config.repository, workflowPath: config.workflowPath, headBranch: defaultBranch, headSha }

  const relevant = validateRunListing(await transport.workflowRunsByHeadSha(headSha), 'main head_sha runs')
    .filter((run) => run.head_branch === defaultBranch)
  const { active, succeeded, failed } = categorizeRuns(relevant)
  const firstRunId = relevant.length ? relevant.reduce((oldest, run) => (oldest === null || run.id < oldest ? run.id : oldest), null) : null

  if (active.length) {
    log(JSON.stringify({ event: 'skip-main-active-run', head_sha: headSha }))
    return { dispatched: false, target: targetState({ target: 'main', purpose, headSha, runId: active[0].id, firstRunId, attempt: relevant.length }) }
  }
  if (succeeded.length) {
    // main CI 成功后由现有 workflow_run 链路自动交接部署，这里只记录。
    log(JSON.stringify({ event: 'main-run-success', head_sha: headSha, run_id: succeeded[0].id }))
    return { dispatched: false, target: targetState({ target: 'main', purpose, headSha, runId: succeeded[0].id, firstRunId, attempt: relevant.length }) }
  }
  if (failed.length >= config.maxAttempts) {
    log(JSON.stringify({ event: 'main-max-attempts', head_sha: headSha, attempts: failed.length }))
    return { dispatched: false, target: targetState({ target: 'main', purpose, headSha, runId: failed[0]?.id ?? null, firstRunId, attempt: failed.length }) }
  }
  if (dispatches >= config.maxDispatchesPerCycle) {
    return { dispatched: false, target: targetState({ target: 'main', purpose, headSha, firstRunId, attempt: failed.length }) }
  }

  const result = await dispatchAndConfirm({ config, transport, ref: defaultBranch, expected, purpose, targetLabel: 'main', firstRunId, attempt: failed.length, now, log, sleep })
  if (result.mismatch) throw result.error
  log(JSON.stringify({ event: 'dispatched-main', head_sha: headSha, run_id: result.runId }))
  return { dispatched: true, target: targetState({ target: 'main', purpose, headSha, runId: result.runId, firstRunId, attempt: result.attempt }) }
}

/**
 * 派发 workflow_dispatch 并确认新 run 与目标完全一致；不一致时取消并返回错误。
 *
 * 关联策略（ID 集合差集，不用时间窗口）：
 *   - dispatch 前读取同分支已有 run ID 集合；dispatch 后重新读取，
 *     只把新出现的 ID 作为本次派发的候选。同窗口内的手工 workflow_dispatch
 *     不会进入候选，避免误关联。
 *   - dispatch 后列表可能有短暂传播延迟；立即查询后按有界退避完整观察 7.75 秒，
 *     即使先看到一个候选也继续轮询，以捕获窗口内分批出现的第二个候选。
 *   - 必须恰好一个候选且 binding 完全一致才继续；超过等待仍 0 个候选 fail closed；
 *     多个候选时不猜测、不取消任何 run、不写状态，歧义写入脱敏错误。窗口结束后才出现的
 *     run 无法由有限轮询提前发现；真实环境若观察到更长传播延迟，应延长观察窗口。
 */
async function dispatchAndConfirm({ config, transport, ref, expected, purpose, targetLabel, firstRunId, attempt, now, log, sleep }) {
  const dispatchStartedAt = now()
  // 派发前既有 run 集合：同样通过契约校验，非数组/缺字段直接 fail closed。
  const before = validateRunListing(await transport.recentRunsByBranch(ref), 'dispatch 前 branch runs')
  const beforeIds = new Set(before.map((run) => run.id))
  // 已批准的 ci.yml（PR #151）为 workflow_dispatch 无 inputs、runs-on 固定
  // sellyond-lan-ci：派发请求体只含 ref，不含未声明的 inputs（否则 422）。
  await transport.dispatch(ref)

  // GitHub 的 dispatch API 可能先返回 204、稍后才把新 run 放进列表；集合差集始终相对
  // 同一个派发前快照计算。完整观察窗口可发现窗口内分批可见的多候选，但不代表窗口后
  // 不会再出现 run；dispatch API 不返回 run ID，因此无法对无限期延迟提供绝对唯一性证明。
  const candidatesById = new Map()
  let waitedMs = 0
  for (let pollIndex = 0; ; pollIndex += 1) {
    const afterRuns = validateRunListing(await transport.recentRunsByBranch(ref), 'dispatch 后 branch runs')
    for (const run of afterRuns) {
      if (!beforeIds.has(run.id)) candidatesById.set(run.id, run)
    }

    const delayMs = RUN_DISCOVERY_BACKOFF_MS[pollIndex]
    if (delayMs === undefined) break
    waitedMs += delayMs
    log(JSON.stringify({
      event: 'waiting-for-dispatched-run',
      branch: ref,
      poll: pollIndex + 1,
      delay_ms: delayMs,
      observed_candidate_count: candidatesById.size,
    }))
    await sleep(delayMs)
  }
  const candidates = [...candidatesById.values()]
  if (!candidates.length) {
    throw new FailClosedError(`dispatch 后等待 ${waitedMs}ms 仍未发现 ${ref} 的新 workflow run（0 个候选，派发于 ${dispatchStartedAt.toISOString()}），拒绝写状态`)
  }
  if (candidates.length > 1) {
    // 结果歧义：不猜测、不取消其它 run、不写状态；把歧义写入脱敏状态/错误。
    const candidateIds = candidates.map((run) => run.id).join(',')
    throw new FailClosedError(
      `dispatch 后发现 ${candidates.length} 个新 workflow run（id ${candidateIds}），结果有歧义：不猜测关联、不取消任何 run、不写状态`,
    )
  }
  const run = await transport.run(candidates[0].id)
  const mismatches = verifyRunBinding(run, expected)
  if (mismatches.length) {
    // 不一致（例如分支在派发间隙前进）：取消该 run，不写成功状态。
    if (run.status !== 'completed') {
      try {
        await transport.cancelRun(run.id)
      } catch (cancelError) {
        log(`取消不一致 run ${run.id} 失败：${String(cancelError.message ?? cancelError)}`)
      }
    }
    return {
      mismatch: true,
      error: new RunMismatchError(`dispatch 校验不一致（${targetLabel}/${purpose}）：${mismatches.join('；')}`),
      runId: run.id,
    }
  }
  return { mismatch: false, runId: run.id, runUrl: run.html_url, attempt: attempt + 1 }
}

/** CLI 入口：读 token、建 gh 传输层、跑一轮并处理退出码。 */
async function main() {
  const config = loadDispatcherConfig(process.env)
  const token = readTokenFile(config.tokenFile)
  const transport = createGhApiTransport({ repository: config, token })
  try {
    await runDispatcher({ config, transport, secret: token, logger: (line) => console.log(line) })
  } catch (error) {
    // fail closed：任何错误都不创建未授权 job；已排队 run 保持原状。
    console.error(redactSecret(String(error.message ?? error), token))
    process.exitCode = 1
  }
}

const entryUrl = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : ''
if (import.meta.url === entryUrl) {
  await main()
}
