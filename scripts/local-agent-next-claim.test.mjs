import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, test } from 'node:test'

/**
 * agent:next 领取后异常出口的回归测试（进程级，假 gh/git 沙箱）：
 *
 * 覆盖场景：
 * 1. claim 标签切换成功但 claim 评论失败、回滚 ready 失败：
 *    同一进程迁移 status:agent-blocked、发布 blocked 机器消息，
 *    错误携带 Issue 编号，绝不静默留在 working；
 * 2. claim 评论失败但回滚 ready 成功：Issue 回到 ready，无 blocked 标签；
 * 3. claim 标签编辑命令报错但服务端已应用（fixture 标签已变）：
 *    回读兜底后按“领取后失败”善后，不得按普通失败放过；
 * 4. 正常领取：标签切到 agent-working 并发布 task-claimed 评论（对照）。
 */

const nextScript = fileURLToPath(new URL('./local-agent-next.mjs', import.meta.url))
const originalPath = process.env.PATH

function makeEnvironment({ commentFails, rollbackFails, claimEditFailsButApplied }) {
  const root = mkdtempSync(join(tmpdir(), 'agent-next-claim-test-'))
  const binDir = join(root, 'bin')
  mkdirSync(binDir, { recursive: true })
  const logsDir = join(root, 'logs')
  mkdirSync(logsDir, { recursive: true })
  const labelsFile = join(root, 'labels.json')
  const issueFile = join(root, 'issue.json')
  const ghLog = join(logsDir, 'gh.log')
  const editCallsFile = join(logsDir, 'edit-calls')
  const commentCallsFile = join(logsDir, 'comment-calls')

  const setLabels = (names) => writeFileSync(
    labelsFile,
    JSON.stringify({ labels: names.map((name) => ({ name })) }),
    'utf8',
  )
  setLabels(['status:ready-for-agent'])
  writeFileSync(issueFile, JSON.stringify({
    number: 77,
    title: '回归测试',
    body: '',
    url: 'https://github.example/77',
    createdAt: '2026-11-21T00:00:00Z',
    updatedAt: '2026-11-21T00:00:00Z',
    labels: [{ name: 'status:ready-for-agent' }],
  }), 'utf8')

  // 假 gh：issue list/view 返回 ready Issue #77；issue edit 维护标签 fixture；
  // 各失败场景用标记文件控制（第 N 次调用失败）。
  writeFileSync(join(binDir, 'gh'), [
    '#!/usr/bin/env node',
    "import { appendFileSync, readFileSync, writeFileSync, existsSync } from 'node:fs'",
    'const args = process.argv.slice(2)',
    `appendFileSync(${JSON.stringify(ghLog)}, JSON.stringify(args) + '\\n')`,
    'const bump = (file) => {',
    `  const n = Number(existsSync(file) ? readFileSync(file, 'utf8') : 0) + 1`,
    '  writeFileSync(file, String(n))',
    '  return n',
    '}',
    'if (args[0] === "issue" && args[1] === "view") {',
    '  if (args.includes("state,labels")) {',
    `    const labels = JSON.parse(readFileSync(${JSON.stringify(labelsFile)}, 'utf8')).labels`,
    '    process.stdout.write(JSON.stringify({ state: "OPEN", labels })); process.exit(0)',
    '  }',
    `  process.stdout.write(readFileSync(${JSON.stringify(issueFile)}, 'utf8'))`,
    '  process.exit(0)',
    '}',
    'if (args[0] === "issue" && args[1] === "list") {',
    `  process.stdout.write(JSON.stringify([JSON.parse(readFileSync(${JSON.stringify(issueFile)}, 'utf8'))]))`,
    '  process.exit(0)',
    '}',
    'if (args[0] === "pr" && args[1] === "list") {',
    '  process.stdout.write("[]")',
    '  process.exit(0)',
    '}',
    'if (args[0] === "issue" && args[1] === "edit") {',
    `  const calls = bump(${JSON.stringify(editCallsFile)})`,
    // 场景 3：第 1 次（claim 切换）报错但服务端已应用标签。
    `  if (calls === 1 && existsSync(${JSON.stringify(editCallsFile + '.claim-fail')})) {`,
    `    const labels = JSON.parse(readFileSync(${JSON.stringify(labelsFile)}, 'utf8')).labels.map((l) => l.name)`,
    '    const next = labels.filter((n) => n !== "status:ready-for-agent")',
    '    if (!next.includes("status:agent-working")) next.push("status:agent-working")',
    '    writeFileSync(' + JSON.stringify(labelsFile) + ', JSON.stringify({ labels: next.map((name) => ({ name })) }))',
    '    process.stderr.write("gh: edit failed (server may have applied)\\n")',
    '    process.exit(1)',
    '  }',
    // 场景 2：第 2 次（回滚 ready）报错。
    `  if (calls === 2 && existsSync(${JSON.stringify(editCallsFile + '.fail')})) { process.stderr.write("gh: edit failed\\n"); process.exit(1) }`,
    '  const labels = JSON.parse(readFileSync(' + JSON.stringify(labelsFile) + ", 'utf8')).labels.map((l) => l.name)",
    '  for (let i = 0; i < args.length; i++) {',
    '    if (args[i] === "--remove-label") { const idx = labels.indexOf(args[i + 1]); if (idx >= 0) labels.splice(idx, 1) }',
    '    if (args[i] === "--add-label" && !labels.includes(args[i + 1])) labels.push(args[i + 1])',
    '  }',
    '  writeFileSync(' + JSON.stringify(labelsFile) + ', JSON.stringify({ labels: labels.map((name) => ({ name })) }))',
    '  process.exit(0)',
    '}',
    'if (args[0] === "issue" && args[1] === "comment") {',
    `  const calls = bump(${JSON.stringify(commentCallsFile)})`,
    // 场景 1：第 1 次（claim 评论）报错；后续 blocked 机器消息评论成功。
    `  if (calls === 1 && existsSync(${JSON.stringify(commentCallsFile + '.fail')})) { process.stderr.write("gh: comment failed\\n"); process.exit(1) }`,
    '  process.exit(0)',
    '}',
    'process.exit(0)',
  ].join('\n'), 'utf8')
  chmodSync(join(binDir, 'gh'), 0o755)

  // 场景开关。
  if (commentFails) writeFileSync(`${commentCallsFile}.fail`, '1')
  if (rollbackFails) writeFileSync(`${editCallsFile}.fail`, '1')
  if (claimEditFailsButApplied) writeFileSync(`${editCallsFile}.claim-fail`, '1')

  // 假 git：主工作区干净。
  writeFileSync(join(binDir, 'git'), '#!/bin/sh\nexit 0\n')
  chmodSync(join(binDir, 'git'), 0o755)

  return { root, binDir, labelsFile, ghLog }
}

function runNext(env) {
  return spawnSync(process.execPath, [nextScript], {
    encoding: 'utf8',
    cwd: env.root,
    env: {
      ...process.env,
      PATH: `${env.binDir}:${originalPath}`,
      LOCAL_AGENT_REPOSITORY: '891D3/SellYond',
    },
  })
}

function readLabels(env) {
  return JSON.parse(readFileSync(env.labelsFile, 'utf8')).labels.map((label) => label.name)
}

afterEach(() => {
  process.env.PATH = originalPath
})

test('claim 评论失败且回滚 ready 失败：同一进程迁移 agent-blocked、发布 blocked 机器消息，错误携带 Issue 编号', () => {
  const env = makeEnvironment({ commentFails: true, rollbackFails: true })
  try {
    const result = runNext(env)
    assert.equal(result.status, 1, '必须以非零退出')
    // 错误信息必须携带 Issue 编号（launcher 只看得到 stderr）。
    const output = `${result.stderr ?? ''}${result.stdout ?? ''}`
    assert.match(output, /Issue #77/, `错误必须携带 Issue 编号：${output}`)
    // 同一进程内已明确迁移到 blocked，绝不留在 working。
    const labels = readLabels(env)
    assert.ok(!labels.includes('status:agent-working'), `不得遗留 status:agent-working，实际：${labels.join(', ')}`)
    assert.ok(labels.includes('status:agent-blocked'), `应迁移到 status:agent-blocked，实际：${labels.join(', ')}`)
    // 与 reportBlocked 语义一致：必须发布 blocked 机器消息评论。
    const ghCalls = readFileSync(env.ghLog, 'utf8')
    const commentCount = ghCalls.split('\n').filter((line) => line.includes('"issue","comment"')).length
    assert.ok(commentCount >= 2, `blocked 机器消息评论必须发布（claim 评论失败后仍需一次 blocked 评论），实际评论调用 ${commentCount} 次`)
  } finally {
    rmSync(env.root, { recursive: true, force: true })
  }
})

test('claim 评论失败但回滚 ready 成功：Issue 回到 ready，无 blocked 标签', () => {
  const env = makeEnvironment({ commentFails: true, rollbackFails: false })
  try {
    const result = runNext(env)
    assert.equal(result.status, 1, '评论失败仍须非零退出')
    assert.deepEqual(readLabels(env), ['status:ready-for-agent'])
  } finally {
    rmSync(env.root, { recursive: true, force: true })
  }
})

test('claim 标签编辑报错但服务端已应用：回读兜底后走善后，不得静默停留 working', () => {
  const env = makeEnvironment({ claimEditFailsButApplied: true })
  try {
    const result = runNext(env)
    assert.equal(result.status, 1, '标签编辑报错必须非零退出（即使服务端已应用）')
    const labels = readLabels(env)
    assert.ok(
      !labels.includes('status:agent-working'),
      `回读兜底后不得静默停留 working，实际：${labels.join(', ')}`,
    )
    assert.deepEqual(labels, ['status:ready-for-agent'], '编辑报错但已应用时回滚到 ready')
  } finally {
    rmSync(env.root, { recursive: true, force: true })
  }
})

test('正常领取：标签切到 agent-working 并发布 task-claimed 评论（对照）', () => {
  const env = makeEnvironment({})
  try {
    const result = runNext(env)
    assert.equal(result.status, 0, `正常领取应成功：${result.stderr}`)
    assert.match(result.stdout ?? '', /"status":"claimed"/)
    assert.match(result.stdout ?? '', /agent\/issue-77/)
    assert.deepEqual(readLabels(env), ['status:agent-working'])
    assert.ok(readFileSync(env.ghLog, 'utf8').includes('"issue","comment"'), 'claim 评论已发布')
  } finally {
    rmSync(env.root, { recursive: true, force: true })
  }
})
