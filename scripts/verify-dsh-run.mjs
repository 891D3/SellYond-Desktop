// 校验 DSH 部署后测试的运行结果：
// 1. 事件流（events.jsonl）必须包含 session 事件和 completed 的 final 事件；
// 2. 机器可读结论（result.json）必须符合 automation/dsh/post-deploy-test.md 约定的格式。
// 只有 blocked 或格式错误才以非零退出，触发自动化故障登记。
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'

// 第一个参数为事件流路径，第二个参数为结论文件路径；缺省时使用工作流中的默认输出位置。
const eventPath = resolve(process.argv[2] ?? 'test-results/dsh/events.jsonl')
const resultPath = resolve(process.argv[3] ?? 'test-results/dsh/result.json')
const lines = (await readFile(eventPath, 'utf8'))
  .split('\n')
  .map((line) => line.trim())
  .filter(Boolean)

let session
let final
for (const [index, line] of lines.entries()) {
  let event
  try {
    event = JSON.parse(line)
  } catch {
    throw new Error(`DSH 事件流第 ${index + 1} 行不是有效 JSON`)
  }
  if (event.type === 'session') session = event
  if (event.type === 'final') final = event
}

if (!session?.sessionId) throw new Error('DSH 事件流缺少 session 事件')
if (!final) throw new Error('DSH 事件流缺少 final 事件')
if (final.reason?.kind !== 'completed') {
  throw new Error(`DSH 未正常完成：${JSON.stringify(final.reason ?? null)}`)
}

const result = JSON.parse(await readFile(resultPath, 'utf8'))
if (result.schemaVersion !== 1) throw new Error('DSH result.json schemaVersion 必须为 1')
if (!['passed', 'failed', 'blocked'].includes(result.result)) {
  throw new Error('DSH result.json result 必须是 passed、failed 或 blocked')
}
if (!Array.isArray(result.issues)) throw new Error('DSH result.json 缺少 issues 数组')

// Issue 编号只能是正整数，避免把字符串、链接或 0 等非法值写进机器可读结论。
const isIssueNumber = (issue) => Number.isInteger(issue) && issue > 0

// issues 只列出本轮确认仍然存在的产品问题。
if (!result.issues.every(isIssueNumber)) {
  throw new Error('DSH result.json issues 必须只包含正整数 Issue 编号')
}

// verifiedIssues 为可选字段，列出本轮复测通过并关闭的 Issue。
// 旧格式没有该字段时按空数组处理，保持向后兼容。
const verifiedIssues = result.verifiedIssues ?? []
if (!Array.isArray(verifiedIssues)) {
  throw new Error('DSH result.json verifiedIssues 必须是数组')
}
if (!verifiedIssues.every(isIssueNumber)) {
  throw new Error('DSH result.json verifiedIssues 必须只包含正整数 Issue 编号')
}

// 同一个 Issue 不能既“仍存在”又“已复测通过”，出现重叠说明结论自相矛盾。
const overlapping = verifiedIssues.filter((issue) => result.issues.includes(issue))
if (overlapping.length > 0) {
  throw new Error(`DSH result.json issues 与 verifiedIssues 重叠：${overlapping.join(', ')}`)
}

// 通过表示没有仍存在的产品问题；失败必须至少指向一个产品 Issue。
// 复测通过的 Issue 写在 verifiedIssues，不影响这两条规则。
if (result.result === 'passed' && result.issues.length > 0) {
  throw new Error('DSH result.json 已标记通过，但仍包含产品 Issue')
}
if (result.result === 'failed' && result.issues.length === 0) {
  throw new Error('DSH result.json 已标记失败，但没有产品 Issue')
}

console.log(JSON.stringify({
  sessionId: final.sessionId,
  result: result.result,
  issues: result.issues,
  verifiedIssues,
}, null, 2))

// failed 表示 DSH 已正常完成并确认产品问题；Issue 本身承载修复队列。
// 只有 blocked 或格式错误代表自动化无法形成有效结论，才应触发故障登记。
if (result.result === 'blocked') process.exitCode = 1
