import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'node:test'

import { resumeFailedPullRequest } from './local-agent-resume.mjs'
import { BlockedError, blockedLabel, prOpenedLabel, workingLabel } from './local-agent-shared.mjs'

/**
 * 失败续修的领取后善后回归测试：
 *
 * 模块约定是“任何首次副作用成功后的失败都必须 reportBlocked”。这些测试固定
 * 三个曾在历史上损坏状态的路径——claim 评论失败、worktree 准备失败、claim
 * 回读确认失败——断言 Issue 最终都不停留在 `status:agent-working`，blocked
 * 善后已发布，且错误原样以 BlockedError 向上传播（进程非零退出，不被吞掉）。
 *
 * 全部使用假 `gh`/`git`（PATH 覆盖 + 环境变量开关），不领取真实 Issue、
 * 不启动真实客户端、不访问网络。
 */

// 与真实仓库一致的假 SHA：PR head 与远端修复分支 head 相同（绑定可证明）。
const failedSha = 'b'.repeat(40)

const failingRollup = [
  {
    __typename: 'StatusContext',
    context: 'ci/lan-runner',
    state: 'FAILURE',
    targetUrl: 'https://github.com/891D3/SellYond/actions/runs/999',
  },
]

/** 每个测试独立的临时环境：bin（假工具）、logs、worktreeRoot 与 fixture 文件。 */
function makeEnvironment({
  commentFails = false,
  fetchFails = false,
  viewFailsAfterEdit = false,
  isDraft = true,
  clientExit = 0,
  remoteSha = failedSha,
  remoteShaAfter,
  prHeadSha = failedSha,
  headRefName = 'agent/issue-7',
} = {}) {
  remoteShaAfter = remoteShaAfter ?? remoteSha
  const root = mkdtempSync(join(tmpdir(), 'agent-resume-test-'))
  const binDir = join(root, 'bin')
  const logsDir = join(root, 'logs')
  const worktreeRoot = join(root, 'worktrees')
  mkdirSync(binDir, { recursive: true })
  mkdirSync(logsDir, { recursive: true })
  mkdirSync(worktreeRoot, { recursive: true })

  const ghLog = join(logsDir, 'gh.log')
  const ghBodyLog = join(logsDir, 'gh-body.log')
  const gitLog = join(logsDir, 'git.log')
  const labelsFile = join(root, 'labels.json')
  const issueFile = join(root, 'issue.json')
  const prFile = join(root, 'prs.json')
  const prViewFile = join(root, 'pr-view.json')
  const clientLog = join(logsDir, 'client.log')
  const markerFile = join(root, 'view-fails.marker')
  const editCallsFile = join(logsDir, 'edit-calls')

  writeFileSync(labelsFile, JSON.stringify({ labels: [{ name: prOpenedLabel }] }), 'utf8')
  writeFileSync(issueFile, JSON.stringify({
    state: 'OPEN',
    title: '修复 LAN CI 失败',
    body: '验收标准：真实 E2E 通过并推送到同一分支。',
    url: 'https://github.com/891D3/SellYond/issues/7',
  }), 'utf8')
  writeFileSync(prFile, JSON.stringify([
    {
      number: 77,
      headRefName,
      headRefOid: failedSha,
      isDraft,
      url: 'https://github.com/891D3/SellYond/pull/77',
      statusCheckRollup: failingRollup,
    },
  ]), 'utf8')
  // pr view fixture：闭环核验回读用；默认 PR 仍开放、Draft、绑定原 head。
  writeFileSync(prViewFile, JSON.stringify({
    state: 'OPEN',
    isDraft: true,
    headRefName,
    headRefOid: prHeadSha,
  }), 'utf8')

  // 假客户端：记录 argv 与 cwd 后按 FAKE_CLIENT_EXIT 退出，不启动任何模型。
  // 零退出时模拟真实续修客户端的交付动作：把 Issue 标签迁回 status:pr-opened
  //（真实流程中由客户端调用 gh 完成，这里直接改写 fixture，语义一致）。
  writeFileSync(join(binDir, 'fake-client'), [
    '#!/usr/bin/env node',
    `import { appendFileSync, writeFileSync } from 'node:fs'`,
    `appendFileSync(${JSON.stringify(clientLog)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }) + '\\n')`,
    `if (process.env.FAKE_CLIENT_EXIT === '0') { writeFileSync(${JSON.stringify(labelsFile)}, JSON.stringify({ labels: [{ name: 'status:pr-opened' }] })) }`,
    `process.exit(Number(process.env.FAKE_CLIENT_EXIT ?? '0'))`,
  ].join('\n'), 'utf8')
  chmodSync(join(binDir, 'fake-client'), 0o755)

  // 假 gh：记录参数与 stdin；issue edit 会真实改写 labels fixture，
  // 使后续 issue view 能看到迁移后的标签状态（与真实 gh 行为一致）。
  writeFileSync(join(binDir, 'gh'), [
    '#!/usr/bin/env node',
    "import { appendFileSync, readFileSync, writeFileSync, existsSync } from 'node:fs'",
    'const args = process.argv.slice(2)',
    'let stdin = ""',
    'process.stdin.on("data", (chunk) => { stdin += chunk })',
    'process.stdin.on("end", () => {',
    `  appendFileSync(${JSON.stringify(ghLog)}, JSON.stringify(args) + '\\n')`,
    `  if (stdin) appendFileSync(${JSON.stringify(ghBodyLog)}, stdin + '\\n')`,
    '  if (args[0] === "pr" && args[1] === "list") {',
    `    process.stdout.write(readFileSync(${JSON.stringify(prFile)}, 'utf8')); process.exit(0)`,
    '  }',
    '  if (args[0] === "pr" && args[1] === "view") {',
    `    process.stdout.write(readFileSync(${JSON.stringify(prViewFile)}, 'utf8')); process.exit(0)`,
    '  }',
    '  if (args[0] === "issue" && args[1] === "view") {',
    '    if (process.env.GH_ISSUE_VIEW_FAILS === "1" || existsSync(' + JSON.stringify(markerFile) + ')) {',
    '      process.stderr.write("gh: issue view failed\\n"); process.exit(1)',
    '    }',
    '    if (args.includes("state,labels")) {',
    // 与真实 gh 一致：state,labels 响应必须带 state 字段，否则续修门禁
    // 会因 state=unknown 幂等跳过。state 固定 OPEN（测试只处理开放 Issue）。
    '      const labels = JSON.parse(readFileSync(' + JSON.stringify(labelsFile) + ", 'utf8')).labels",
    `      process.stdout.write(JSON.stringify({ state: 'OPEN', labels })); process.exit(0)`,
    '    }',
    `    process.stdout.write(readFileSync(${JSON.stringify(issueFile)}, 'utf8')); process.exit(0)`,
    '  }',
    '  if (args[0] === "issue" && args[1] === "edit") {',
    '    const n = Number(existsSync(' + JSON.stringify(editCallsFile) + ") ? readFileSync(" + JSON.stringify(editCallsFile) + ", 'utf8') : 0) + 1",
    '    writeFileSync(' + JSON.stringify(editCallsFile) + ", String(n))",
    '    if (process.env.GH_CLAIM_EDIT_FAILS_BUT_APPLIES === "1" && n === 1) {',
    // 场景：claim 标签迁移命令报错但服务端已应用——先改写 fixture 标签再 exit 1。
    `      const applied = JSON.parse(readFileSync(${JSON.stringify(labelsFile)}, 'utf8')).labels.map((l) => l.name)`,
    `      const next = applied.filter((name) => name !== ${JSON.stringify(prOpenedLabel)})`,
    `      if (!next.includes(${JSON.stringify(workingLabel)})) next.push(${JSON.stringify(workingLabel)})`,
    '      writeFileSync(' + JSON.stringify(labelsFile) + ', JSON.stringify({ labels: next.map((name) => ({ name })) }))',
    '      process.stderr.write("gh: edit failed (server may have applied)\\n"); process.exit(1)',
    '    }',
    '    if (process.env.GH_CLAIM_EDIT_PARTIAL_APPLIES === "1" && n === 1) {',
    // 场景：编辑的两个 API 步骤部分成功——working 已加上但 pr-opened 未移除，
    // 两标签并存后命令报错退出。回读兑底必须把这种状态视为已产生副作用。
    `      const partial = JSON.parse(readFileSync(${JSON.stringify(labelsFile)}, 'utf8')).labels.map((l) => l.name)`,
    `      if (!partial.includes(${JSON.stringify(workingLabel)})) partial.push(${JSON.stringify(workingLabel)})`,
    `      writeFileSync(${JSON.stringify(labelsFile)}, JSON.stringify({ labels: partial.map((name) => ({ name })) }))`,
    '      process.stderr.write("gh: edit failed (partially applied)\\n"); process.exit(1)',
    '    }',
    '    if (process.env.GH_EDIT_FAILS === "1") { process.stderr.write("gh: edit failed\\n"); process.exit(1) }',
    `    const labels = JSON.parse(readFileSync(${JSON.stringify(labelsFile)}, 'utf8')).labels.map((l) => l.name)`,
    '    for (let i = 0; i < args.length; i++) {',
    '      if (args[i] === "--remove-label") { const idx = labels.indexOf(args[i + 1]); if (idx >= 0) labels.splice(idx, 1) }',
    '      if (args[i] === "--add-label" && !labels.includes(args[i + 1])) labels.push(args[i + 1])',
    '    }',
    `    writeFileSync(${JSON.stringify(labelsFile)}, JSON.stringify({ labels: labels.map((name) => ({ name })) }))`,
    '    if (process.env.GH_VIEW_FAILS_AFTER_EDIT === "1") writeFileSync(' + JSON.stringify(markerFile) + ', "1")',
    '    process.exit(0)',
    '  }',
    '  if (args[0] === "issue" && args[1] === "comment") {',
    '    if (process.env.GH_COMMENT_FAILS === "1") { process.stderr.write("gh: comment failed\\n"); process.exit(1) }',
    '    process.exit(0)',
    '  }',
    '  process.exit(0)',
    '})',
  ].join('\n'), 'utf8')
  chmodSync(join(binDir, 'gh'), 0o755)

  // 假 git：记录参数；fetch/ls-remote/worktree add 可按场景失败。
  writeFileSync(join(binDir, 'git'), [
    '#!/bin/sh',
    `printf '%s\\n' "$*" >> ${JSON.stringify(gitLog)}`,
    'if [ "$1" = "fetch" ]; then',
    '  if [ "$FAKE_GIT_FETCH_FAILS" = "1" ]; then echo "fetch failed" >&2; exit 1; fi',
    '  exit 0',
    'fi',
    'if [ "$1" = "ls-remote" ]; then',
    // 客户端运行后（client.log 已存在）远端分支可能已被推送新提交：
    // 用 FAKE_REMOTE_SHA_AFTER 模拟“客户端推送后的远端状态”。
    `  if [ -f ${JSON.stringify(clientLog)} ]; then`,
    '    printf \'%s\\t%s\\n\' "$FAKE_REMOTE_SHA_AFTER" "$3"',
    '  else',
    '    printf \'%s\\t%s\\n\' "$FAKE_REMOTE_SHA" "$3"',
    '  fi',
    '  exit 0',
    'fi',
    'if [ "$1" = "worktree" ] && [ "$2" = "add" ]; then',
    '  if [ "$FAKE_GIT_WORKTREE_FAIL" = "1" ]; then echo "worktree add failed" >&2; exit 128; fi',
    '  mkdir -p "$3"',
    '  exit 0',
    'fi',
    'exit 0',
  ].join('\n'), 'utf8')
  chmodSync(join(binDir, 'git'), 0o755)

  const envSetup = {
    GH_COMMENT_FAILS: commentFails ? '1' : '',
    FAKE_GIT_FETCH_FAILS: fetchFails ? '1' : '',
    GH_VIEW_FAILS_AFTER_EDIT: viewFailsAfterEdit ? '1' : '',
    FAKE_REMOTE_SHA: remoteSha,
    FAKE_REMOTE_SHA_AFTER: remoteShaAfter,
    FAKE_CLIENT_EXIT: String(clientExit),
  }
  return { root, binDir, logsDir, worktreeRoot, ghLog, ghBodyLog, gitLog, labelsFile, markerFile, clientLog, envSetup }
}

/** 记录原始 PATH，测试内覆盖 PATH 指向假工具目录，并应用场景环境变量开关。 */
const originalPath = process.env.PATH

function useFakePath(target) {
  // 兼容两种调用方式：传 env 对象时同时应用场景环境变量开关；
  // 传字符串时只覆盖 PATH（不触碰 process.env 其他变量）。
  const env = typeof target === 'string' ? null : target
  const binDir = typeof target === 'string' ? target : env.binDir
  process.env.PATH = `${binDir}:${originalPath}`
  if (!env) return
  for (const [key, value] of Object.entries(env.envSetup)) {
    if (value === '') delete process.env[key]
    else process.env[key] = value
  }
}

function cleanup(env) {
  process.env.PATH = originalPath
  delete process.env.GH_COMMENT_FAILS
  delete process.env.GH_CLAIM_EDIT_FAILS_BUT_APPLIES
  delete process.env.GH_CLAIM_EDIT_PARTIAL_APPLIES
  delete process.env.FAKE_GIT_FETCH_FAILS
  delete process.env.GH_VIEW_FAILS_AFTER_EDIT
  delete process.env.FAKE_REMOTE_SHA
  delete process.env.GH_ISSUE_VIEW_FAILS
  delete process.env.FAKE_CLIENT_EXIT
  rmSync(env.root, { recursive: true, force: true })
}

function readLabels(labelsFile) {
  return JSON.parse(readFileSync(labelsFile, 'utf8')).labels.map((label) => label.name)
}

function readLog(path) {
  return existsSync(path) ? readFileSync(path, 'utf8') : ''
}

function makeConfig(env, { clientCommand } = {}) {
  return {
    repository: '891D3/SellYond',
    toolTimeoutMs: 30_000,
    timeout: 30_000,
    // 默认用假客户端：只记录 argv 后退出，绝不拉起真实模型；
    // 启动失败场景由调用方显式传不存在的命令。
    clientCommand: clientCommand ?? join(env.binDir, 'fake-client'),
    clientArgs: ['--approve', '-p', '--'],
    worktreeRoot: env.worktreeRoot,
  }
}

afterEach(() => {
  // 防御：任何测试失败后也要恢复 PATH，避免污染后续测试。
  process.env.PATH = originalPath
})

test('非 Draft 的失败修复 PR：幂等跳过，不改标签、不发领取消息、不启动客户端', async () => {
  const env = makeEnvironment({ isDraft: false })
  useFakePath(env)
  try {
    const result = await resumeFailedPullRequest(makeConfig(env))
    assert.equal(result.status, 'skipped')
    assert.equal(result.pullRequest, 77)
    assert.match(result.reason, /Draft/)
    // 标签保持 status:pr-opened 不变。
    assert.deepEqual(readLabels(env.labelsFile), [prOpenedLabel])
    // 不产生任何副作用：无 issue edit / issue comment 调用，客户端未启动，无 worktree。
    const ghLog = readLog(env.ghLog)
    assert.ok(!ghLog.includes('"issue","edit"') && !ghLog.includes('"issue", "edit"'), '不得调用 issue edit')
    assert.ok(!ghLog.includes('"issue","comment"') && !ghLog.includes('"issue", "comment"'), '不得调用 issue comment')
    assert.ok(!readLog(env.ghBodyLog).includes('ci-failure-claimed'), '不得发布 ci-failure-claimed')
    assert.ok(!existsSync(join(env.worktreeRoot, 'issue-7')), '不得创建 worktree')
  } finally {
    cleanup(env)
  }
})

test('claim 标签成功但 claim 评论失败：reportBlocked 兜底，Issue 迁移到 agent-blocked，错误原样传播', async () => {
  const env = makeEnvironment({ commentFails: true })
  useFakePath(env)
  try {
    await assert.rejects(
      resumeFailedPullRequest(makeConfig(env)),
      (error) => {
        assert.ok(error instanceof BlockedError, `应抛出 BlockedError，实际：${error?.constructor?.name}`)
        assert.match(error.message, /领取后失败/)
        return true
      },
    )
    // 最终标签不是 status:agent-working：已迁移到 status:agent-blocked。
    const labels = readLabels(env.labelsFile)
    assert.ok(!labels.includes(workingLabel), `不得遗留 ${workingLabel}，实际：${labels.join(', ')}`)
    assert.ok(labels.includes(blockedLabel), `应有 ${blockedLabel}，实际：${labels.join(', ')}`)
    // blocked 善后：blocked 机器消息已尝试发布（claim 评论与 blocked 评论都被记录）。
    const bodies = readLog(env.ghBodyLog)
    assert.ok(bodies.includes('ci-failure-claimed'), 'claim 评论应已尝试发布')
    assert.ok(bodies.includes('"event":"blocked"'), 'blocked 善后消息应已发布')
    // 错误原因保留原样：原始 gh 评论失败信息进入 blocked 报告。
    assert.ok(bodies.includes('gh: comment failed') || readLog(env.ghLog).includes('"issue","comment"'), 'claim 评论失败记录在案')
    // 现场核验：客户端未启动、worktree 未创建。
    const clientLog = join(env.logsDir, 'client.log')
    assert.ok(!existsSync(clientLog), '客户端不应被启动')
    assert.ok(!existsSync(join(env.worktreeRoot, 'issue-7')), 'worktree 不应被创建')
  } finally {
    cleanup(env)
  }
})

test('claim 标签编辑报错但服务端已应用：回读兑底后按 blocked 善后，不静默停留 working', async () => {
  const env = makeEnvironment({})
  useFakePath(env)
  process.env.GH_CLAIM_EDIT_FAILS_BUT_APPLIES = '1'
  try {
    await assert.rejects(
      resumeFailedPullRequest(makeConfig(env)),
      (error) => {
        assert.ok(error instanceof BlockedError, `应抛出 BlockedError，实际：${error?.constructor?.name}`)
        assert.match(error.message, /回读显示已迁移|无法回读确认/)
        return true
      },
    )
    // fixture 标签已被假 gh 在报错前改写为 working：回读兑底必须把
    // 这次认领纳入善后，最终不得停留在 working。
    const labels = readLabels(env.labelsFile)
    assert.ok(!labels.includes(workingLabel), `不得遗留 ${workingLabel}，实际：${labels.join(', ')}`)
    assert.ok(labels.includes(blockedLabel), `应有 ${blockedLabel}，实际：${labels.join(', ')}`)
    // blocked 机器消息已发布；客户端未启动、worktree 未创建。
    assert.ok(readLog(env.ghBodyLog).includes('"event":"blocked"'), 'blocked 机器消息应已发布')
    assert.ok(!existsSync(join(env.logsDir, 'client.log')), '客户端不应被启动')
    assert.ok(!existsSync(join(env.worktreeRoot, 'issue-7')), 'worktree 不应被创建')
  } finally {
    cleanup(env)
  }
})

test('claim 编辑部分成功（working 与 pr-opened 并存）且回读确认：回读兑底后按 blocked 善后，不误判为未应用', async () => {
  const env = makeEnvironment({})
  useFakePath(env)
  // 两个 API 步骤部分成功：working 已加上但 pr-opened 未移除，两标签并存后
  // 命令报错。回读兑底只要确认 working 存在就必须视为 claim 已产生副作用，
  // 绝不能因 pr-opened 仍在而误判为未应用并原样上抛（否则 Issue 停留 working）。
  process.env.GH_CLAIM_EDIT_PARTIAL_APPLIES = '1'
  try {
    await assert.rejects(
      resumeFailedPullRequest(makeConfig(env)),
      (error) => {
        assert.ok(error instanceof BlockedError, `应抛出 BlockedError，实际：${error?.constructor?.name}`)
        assert.match(error.message, /回读显示已迁移|无法回读确认/)
        return true
      },
    )
    // blocked 善后同时清掉 working 与 pr-opened：并存状态被收敛，最终只有 blocked。
    const labels = readLabels(env.labelsFile)
    assert.ok(!labels.includes(workingLabel), `不得遗留 ${workingLabel}，实际：${labels.join(', ')}`)
    assert.ok(!labels.includes(prOpenedLabel), `不得遗留 ${prOpenedLabel}，实际：${labels.join(', ')}`)
    assert.ok(labels.includes(blockedLabel), `应有 ${blockedLabel}，实际：${labels.join(', ')}`)
    // blocked 机器消息已发布；客户端未启动、worktree 未创建。
    assert.ok(readLog(env.ghBodyLog).includes('"event":"blocked"'), 'blocked 机器消息应已发布')
    assert.ok(!existsSync(join(env.logsDir, 'client.log')), '客户端不应被启动')
    assert.ok(!existsSync(join(env.worktreeRoot, 'issue-7')), 'worktree 不应被创建')
  } finally {
    cleanup(env)
  }
})

test('claim 成功后、worktree 存在前 prepareResumeWorktree 失败：reportBlocked 兜底，不遗留 agent-working', async () => {
  const env = makeEnvironment({ fetchFails: true })
  useFakePath(env)
  try {
    await assert.rejects(
      resumeFailedPullRequest(makeConfig(env)),
      (error) => {
        assert.ok(error instanceof BlockedError, `应抛出 BlockedError，实际：${error?.constructor?.name}`)
        assert.match(error.message, /领取后失败/)
        return true
      },
    )
    // claim 评论已成功（评论失败场景由上一个测试覆盖）。
    assert.ok(readLog(env.ghBodyLog).includes('ci-failure-claimed'), 'claim 评论应已发布')
    // 最终标签不是 status:agent-working：已迁移到 status:agent-blocked。
    const labels = readLabels(env.labelsFile)
    assert.ok(!labels.includes(workingLabel), `不得遗留 ${workingLabel}，实际：${labels.join(', ')}`)
    assert.ok(labels.includes(blockedLabel), `应有 ${blockedLabel}，实际：${labels.join(', ')}`)
    // blocked 善后消息已发布；worktree 未被创建。
    assert.ok(readLog(env.ghBodyLog).includes('"event":"blocked"'), 'blocked 善后消息应已发布')
    assert.ok(!existsSync(join(env.worktreeRoot, 'issue-7')), 'worktree 不应被创建')
  } finally {
    cleanup(env)
  }
})

test('claim 回读确认失败（标签已迁移但无法证明）：同样 reportBlocked，不遗留 agent-working', async () => {
  const env = makeEnvironment({ viewFailsAfterEdit: true })
  useFakePath(env)
  try {
    await assert.rejects(
      resumeFailedPullRequest(makeConfig(env)),
      (error) => {
        assert.ok(error instanceof BlockedError, `应抛出 BlockedError，实际：${error?.constructor?.name}`)
        assert.match(error.message, /领取后失败/)
        return true
      },
    )
    const labels = readLabels(env.labelsFile)
    assert.ok(!labels.includes(workingLabel), `不得遗留 ${workingLabel}，实际：${labels.join(', ')}`)
    assert.ok(labels.includes(blockedLabel), `应有 ${blockedLabel}，实际：${labels.join(', ')}`)
  } finally {
    cleanup(env)
  }
})

test('两种核心失败场景的共同断言：最终标签都不是 status:agent-working 且错误原样向上传播', async () => {
  const scenarios = [
    { name: 'claim 评论失败', make: () => makeEnvironment({ commentFails: true }) },
    { name: 'worktree 准备失败', make: () => makeEnvironment({ fetchFails: true }) },
  ]
  for (const scenario of scenarios) {
    const env = scenario.make()
    useFakePath(env)
    try {
      await assert.rejects(
        resumeFailedPullRequest(makeConfig(env)),
        (error) => error instanceof BlockedError,
        `${scenario.name}：错误应原样传播为 BlockedError`,
      )
      const labels = readLabels(env.labelsFile)
      assert.ok(!labels.includes(workingLabel), `${scenario.name}：不得遗留 ${workingLabel}`)
      assert.ok(labels.includes(blockedLabel), `${scenario.name}：应迁移到 ${blockedLabel}`)
      assert.ok(
        readLog(env.ghLog).includes('"issue","comment"') || readLog(env.ghLog).includes('"issue", "comment"'),
        `${scenario.name}：blocked 善后应产生 Issue 评论调用`,
      )
    } finally {
      cleanup(env)
    }
  }
})

// ---- 客户端阶段的领取后回归：启动失败、非零退出、SHA 未变化、PR 绑定异常、成功闭环 ----

test('客户端启动失败：worktree 保留，Issue 迁移 agent-blocked，BlockedError 传播', async () => {
  const env = makeEnvironment()
  useFakePath(env)
  try {
    await assert.rejects(
      resumeFailedPullRequest(makeConfig(env, { clientCommand: join(env.binDir, 'definitely-missing-client') })),
      (error) => {
        assert.ok(error instanceof BlockedError, `应抛出 BlockedError，实际：${error?.constructor?.name}`)
        assert.match(error.message, /领取后失败/)
        return true
      },
    )
    const labels = readLabels(env.labelsFile)
    assert.ok(!labels.includes(workingLabel), `不得遗留 ${workingLabel}`)
    assert.ok(labels.includes(blockedLabel), `应迁移到 ${blockedLabel}`)
    assert.ok(!existsSync(env.clientLog), '客户端未启动，不应有客户端日志')
    assert.ok(existsSync(join(env.worktreeRoot, 'issue-7')), 'worktree 保留现场供人工检查')
    assert.ok(readLog(env.ghBodyLog).includes('ci-failure-claimed'), 'claim 评论已发布')
    assert.ok(readLog(env.ghBodyLog).includes('"event":"blocked"'), 'blocked 机器消息已发布')
  } finally {
    cleanup(env)
  }
})

test('续修客户端非零退出：迁移 agent-blocked，不核验闭环，绝不自动重试', async () => {
  const env = makeEnvironment({ clientExit: 3 })
  useFakePath(env)
  try {
    await assert.rejects(
      resumeFailedPullRequest(makeConfig(env)),
      (error) => {
        assert.ok(error instanceof BlockedError, `应抛出 BlockedError，实际：${error?.constructor?.name}`)
        assert.match(error.message, /非零退出/)
        return true
      },
    )
    const labels = readLabels(env.labelsFile)
    assert.ok(!labels.includes(workingLabel), `不得遗留 ${workingLabel}`)
    assert.ok(labels.includes(blockedLabel), `应迁移到 ${blockedLabel}`)
    assert.ok(readLog(env.ghBodyLog).includes('"event":"blocked"'), 'blocked 机器消息已发布')
    // 非零退出：不进入闭环核验，直接 blocked，绝不重试。
    assert.ok(!readLog(env.ghLog).includes('"pr","view"'), '非零退出不得核验闭环')
    // 客户端确实收到非交互参数与任务提示（单参数传递）。
    const clientCalls = readLog(env.clientLog).trim().split('\n').map((line) => JSON.parse(line))
    assert.equal(clientCalls.length, 1)
    assert.deepEqual(clientCalls[0].argv.slice(0, 3), ['--approve', '-p', '--'])
    assert.ok(clientCalls[0].argv[3].includes('agent/issue-7'), '提示应包含续修分支')
    assert.ok(clientCalls[0].argv[3].includes('runs/999'), '提示应包含失败检查链接')
    // macOS 临时目录可能带 /private 前缀（realpath），用后缀断言避免路径形式差异。
    assert.ok(clientCalls[0].cwd.endsWith(join('worktrees', 'issue-7')), '客户端必须在续修 worktree 中运行')
  } finally {
    cleanup(env)
  }
})

test('客户端零退出但远端分支 SHA 未变化：未推送新提交，迁移 agent-blocked', async () => {
  // 远端分支 head 仍等于失败 SHA：客户端没有推送任何新提交。
  const env = makeEnvironment({ remoteSha: failedSha })
  useFakePath(env)
  try {
    await assert.rejects(
      resumeFailedPullRequest(makeConfig(env)),
      (error) => {
        assert.ok(error instanceof BlockedError, `应抛出 BlockedError，实际：${error?.constructor?.name}`)
        assert.match(error.message, /闭环未确认/)
        assert.match(error.message, /未变化：修复客户端没有推送新提交/)
        return true
      },
    )
    const labels = readLabels(env.labelsFile)
    assert.ok(!labels.includes(workingLabel), `不得遗留 ${workingLabel}`)
    assert.ok(labels.includes(blockedLabel), `应迁移到 ${blockedLabel}`)
    assert.ok(readLog(env.ghBodyLog).includes('"event":"blocked"'), 'blocked 机器消息已发布')
  } finally {
    cleanup(env)
  }
})

test('客户端推送了新 SHA 但 PR head 与远端分支不一致：迁移 agent-blocked', async () => {
  const newSha = 'c'.repeat(40)
  // 客户端运行后远端分支推进到 newSha，但 PR headRefOid 仍指向失败 SHA：绑定不可证明。
  const env = makeEnvironment({ remoteShaAfter: newSha })
  useFakePath(env)
  try {
    await assert.rejects(
      resumeFailedPullRequest(makeConfig(env)),
      (error) => {
        assert.ok(error instanceof BlockedError, `应抛出 BlockedError，实际：${error?.constructor?.name}`)
        assert.match(error.message, /闭环未确认/)
        assert.match(error.message, /PR head（\S+）与远端分支 head（\S+）不一致/)
        return true
      },
    )
    const labels = readLabels(env.labelsFile)
    assert.ok(!labels.includes(workingLabel), `不得遗留 ${workingLabel}`)
    assert.ok(labels.includes(blockedLabel), `应迁移到 ${blockedLabel}`)
    assert.ok(readLog(env.ghBodyLog).includes('"event":"blocked"'), 'blocked 机器消息已发布')
  } finally {
    cleanup(env)
  }
})

test('成功闭环：客户端零退出且新 SHA 已推送、PR 绑定、标签回到 pr-opened', async () => {
  const newSha = 'c'.repeat(40)
  const env = makeEnvironment({ remoteShaAfter: newSha, prHeadSha: newSha })
  useFakePath(env)
  try {
    const result = await resumeFailedPullRequest(makeConfig(env))
    assert.equal(result.status, 'resumed')
    assert.equal(result.issue, 7)
    assert.equal(result.pullRequest, 77)
    assert.equal(result.branch, 'agent/issue-7')
    assert.equal(result.newSha, newSha)
    const labels = readLabels(env.labelsFile)
    assert.ok(labels.includes(prOpenedLabel), `标签应回到 ${prOpenedLabel}`)
    assert.ok(!labels.includes(workingLabel) && !labels.includes(blockedLabel))
    // 客户端以非交互参数在 worktree 中运行，提示包含失败信息与验收标准。
    const clientCalls = readLog(env.clientLog).trim().split('\n').map((line) => JSON.parse(line))
    assert.equal(clientCalls.length, 1)
    assert.deepEqual(clientCalls[0].argv.slice(0, 3), ['--approve', '-p', '--'])
    assert.ok(clientCalls[0].argv[3].includes('验收标准'), '提示应包含 Issue 验收标准')
    assert.ok(!existsSync(join(env.root, 'marker-fails')), '无残留失败标记')
  } finally {
    cleanup(env)
  }
})
