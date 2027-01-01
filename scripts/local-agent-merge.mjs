import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { findLanCiSuccess } from './lan-ci-status.mjs'

const successfulCheckStates = new Set(['SUCCESS', 'SKIPPED', 'NEUTRAL'])

/**
 * 自动合并只接受开发 Agent 自己创建的 Issue 修复 PR。
 * 函数只校验 GitHub 已经确认的黄金状态，任何失败或待定检查都要阻止合并。
 *
 * options.allowDraft：扫描流程会先 `gh pr ready` 把 Draft 转正后再合并，
 * 校验时允许 Draft；直接合并路径（CLI 逐 PR 模式）仍拒绝 Draft。
 */
export function validateMergeCandidate(pullRequest, options = {}) {
  if (pullRequest.state !== 'OPEN') throw new Error('PR 不是开放状态')
  if (!options.allowDraft && pullRequest.isDraft) throw new Error('PR 仍为 Draft，必须先标记为 Ready')
  if (pullRequest.baseRefName !== 'main') throw new Error('PR 的目标分支不是 main')
  if (!/^agent\/issue-\d+$/.test(pullRequest.headRefName ?? '')) {
    throw new Error('PR 不来自 agent/issue-<number> 修复分支')
  }
  if (pullRequest.mergeable !== 'MERGEABLE') throw new Error('PR 存在合并冲突或合并状态未知')
  if (pullRequest.mergeStateStatus !== 'CLEAN') {
    throw new Error(`PR 的 mergeStateStatus 不是 CLEAN：${pullRequest.mergeStateStatus ?? 'unknown'}`)
  }
  if (pullRequest.reviewDecision === 'CHANGES_REQUESTED') {
    throw new Error('PR 仍有待处理的修改意见')
  }

  const checks = pullRequest.statusCheckRollup ?? []
  const hasSuccessfulCheck = checks.some((check) => (
    check.conclusion === 'SUCCESS' || check.state === 'SUCCESS'
  ))
  if (!hasSuccessfulCheck) throw new Error('PR 没有成功的检查结果')

  const incompleteCheck = checks.find((check) => {
    if (check.__typename === 'CheckRun') {
      return check.status !== 'COMPLETED'
        || !successfulCheckStates.has(check.conclusion)
    }
    if (check.__typename === 'StatusContext') {
      return !successfulCheckStates.has(check.state)
    }
    return true
  })
  if (incompleteCheck) {
    throw new Error(`PR 检查尚未成功：${incompleteCheck.name ?? incompleteCheck.context ?? 'unknown'}`)
  }

  if (!pullRequest.headRefOid) throw new Error('PR 缺少 headRefOid，无法锁定待合并提交')
  return {
    number: pullRequest.number,
    headRefName: pullRequest.headRefName,
    headRefOid: pullRequest.headRefOid,
  }
}

/**
 * 扫描模式额外要求：当前 head 的 `ci/lan-runner` 检查必须是明确成功。
 * 没有该项、仍在进行中或失败时都不进入自动合并（fail closed）。
 */
export function requireLanCiSuccess(pullRequest) {
  const success = findLanCiSuccess(pullRequest.statusCheckRollup ?? [])
  if (!success) {
    throw new Error(`PR #${pullRequest.number} 当前 head 的 ci/lan-runner 检查不是明确成功，不进入自动合并`)
  }
  return success
}

/** 统一调用 gh CLI，避免本地脚本保存、打印或转写 GitHub 凭证。 */
function gh(args) {
  return execFileSync('gh', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

function repositoryFromEnvironment() {
  return process.env.LOCAL_AGENT_REPOSITORY?.trim() || '891D3/SellYond'
}

function parseArguments(args) {
  const checkOnly = args.includes('--check')
  const scan = args.includes('--scan')
  const values = args.filter((argument) => argument !== '--check' && argument !== '--scan')
  // --scan 模式：不指定 PR，由扫描器挑选本轮唯一可合并的候选。
  if (scan) return { checkOnly, scan: true, number: null }
  const raw = values[0] === '--pr' ? values[1] : values[0]
  const number = Number(raw)
  if (!Number.isInteger(number) || number <= 0) {
    throw new Error('用法：pnpm agent:merge <pr-number> [--check]')
  }
  return { checkOnly, number }
}

const mergeViewFields = [
  'number',
  'state',
  'isDraft',
  'baseRefName',
  'headRefName',
  'headRefOid',
  'mergeable',
  'mergeStateStatus',
  'reviewDecision',
  'statusCheckRollup',
].join(',')

/**
 * 扫描开放修复 PR，返回本轮可以自动合并的第一个候选（每轮最多一个，避免并发副作用）。
 * 候选必须：base main、head 严格 `agent/issue-<n>`、当前 head 的 ci/lan-runner 明确成功、
 * 所有检查 success/skipped/neutral、无 CHANGES_REQUESTED、MERGEABLE 且 mergeStateStatus CLEAN。
 * 不满足条件的候选一律跳过（扫描是只读操作，跳过即幂等）；读取失败同样跳过并记录原因。
 */
export function scanMergeReadyPullRequests(ghFn = gh, repository = repositoryFromEnvironment()) {
  const list = JSON.parse(ghFn([
    'pr', 'list',
    '--repo', repository,
    '--state', 'open',
    '--base', 'main',
    '--limit', '50',
    '--json', 'number,headRefName,headRefOid,isDraft,statusCheckRollup',
  ]))
  const skipped = []
  for (const entry of Array.isArray(list) ? list : []) {
    if (!/^agent\/issue-\d+$/.test(entry?.headRefName ?? '')) continue // 非 Agent 修复分支不归本流程管。
    try {
      const view = JSON.parse(ghFn([
        'pr', 'view', String(entry.number),
        '--repo', repository,
        '--json', mergeViewFields,
      ]))
      requireLanCiSuccess(view)
      return {
        candidate: validateMergeCandidate(view, { allowDraft: true }),
        wasDraft: view.isDraft === true,
        skipped,
      }
    } catch (error) {
      skipped.push({ pullRequest: entry.number, reason: error.message })
    }
  }
  return { candidate: null, wasDraft: false, skipped }
}

/**
 * 同一维护入口的自动合并动作：扫描 → （Draft 时）gh pr ready → 立即回读确认非 Draft
 * 且 headRefOid 未变化 → 全量重新校验 → `--match-head-commit` 锁定 SHA 后 Squash 合并。
 * 不得用管理员绕过、force push 或修改分支保护；head 变化或回读异常时本轮放弃（不合并）。
 */
export function mergeReadyPullRequestFromScan(ghFn = gh, repository = repositoryFromEnvironment()) {
  const { candidate, wasDraft, skipped } = scanMergeReadyPullRequests(ghFn, repository)
  if (!candidate) {
    return { status: 'none', reason: '没有满足自动合并条件的开放修复 PR', skipped }
  }
  if (wasDraft) {
    ghFn(['pr', 'ready', String(candidate.number), '--repo', repository])
  }
  // 立即回读：只有确认非 Draft 且 head 没有变化，才允许带着锁定 SHA 进入合并。
  const reRead = JSON.parse(ghFn([
    'pr', 'view', String(candidate.number),
    '--repo', repository,
    '--json', mergeViewFields,
  ]))
  if (reRead.isDraft === true) {
    return {
      status: 'skipped',
      reason: `PR #${candidate.number} 标记 Ready 后回读仍是 Draft，本轮放弃合并`,
      skipped,
    }
  }
  if (reRead.headRefOid !== candidate.headRefOid) {
    return {
      status: 'skipped',
      reason: `PR #${candidate.number} 在标记 Ready 后 head 变化（${candidate.headRefOid} → ${reRead.headRefOid}），本轮放弃合并`,
      skipped,
    }
  }
  // 用回读后的最新状态重新全量校验；SHA 绑定以回读值为准。
  const finalCandidate = validateMergeCandidate(reRead)
  requireLanCiSuccess(reRead)
  ghFn([
    'pr', 'merge', String(finalCandidate.number),
    '--repo', repository,
    '--squash',
    '--delete-branch',
    '--match-head-commit', finalCandidate.headRefOid,
  ])

  // 尽力回读 merge commit（Squash 产生的新 main SHA）；失败只影响报告，不影响已完成的合并。
  let mergeCommitSha = null
  try {
    const merged = JSON.parse(ghFn([
      'pr', 'view', String(finalCandidate.number),
      '--repo', repository,
      '--json', 'state,mergeCommit',
    ]))
    if (merged.state === 'MERGED') mergeCommitSha = merged.mergeCommit?.oid ?? null
  } catch {
    mergeCommitSha = null
  }
  return {
    status: 'merged',
    pullRequest: finalCandidate.number,
    branch: finalCandidate.headRefName,
    sourceSha: finalCandidate.headRefOid,
    mergeCommitSha,
    skipped,
  }
}

function main() {
  const repository = repositoryFromEnvironment()
  const { checkOnly, scan, number: pullRequestNumber } = parseArguments(process.argv.slice(2))
  // 扫描模式：由维护入口（pnpm agent:run）或人工调用，自动挑选本轮唯一候选并合并。
  if (scan) {
    console.log(JSON.stringify(mergeReadyPullRequestFromScan(gh, repository)))
    return
  }
  const pullRequest = JSON.parse(gh([
    'pr', 'view', String(pullRequestNumber),
    '--repo', repository,
    '--json', [
      'number',
      'state',
      'isDraft',
      'baseRefName',
      'headRefName',
      'headRefOid',
      'mergeable',
      'mergeStateStatus',
      'reviewDecision',
      'statusCheckRollup',
    ].join(','),
  ]))
  const candidate = validateMergeCandidate(pullRequest)
  if (checkOnly) {
    console.log(JSON.stringify({
      status: 'ready',
      pullRequest: candidate.number,
      branch: candidate.headRefName,
      commitSha: candidate.headRefOid,
    }))
    return
  }

  // 锁定校验时的 head commit，避免检查完成后分支又被推入新提交。
  gh([
    'pr', 'merge', String(candidate.number),
    '--repo', repository,
    '--squash',
    '--delete-branch',
    '--match-head-commit', candidate.headRefOid,
  ])

  console.log(JSON.stringify({
    status: 'merged',
    pullRequest: candidate.number,
    branch: candidate.headRefName,
    commitSha: candidate.headRefOid,
    method: 'squash',
  }))
}

const entryUrl = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : ''
if (import.meta.url === entryUrl) {
  try {
    main()
  } catch (error) {
    console.error(error instanceof Error ? error.message : '自动合并检查失败')
    process.exitCode = 1
  }
}
