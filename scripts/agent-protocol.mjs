const messagePattern = /<!--\s*sellyond-agent-message:v1\s*\n([\s\S]*?)\n\s*-->/g

const allowedEvents = new Set([
  'task-claimed',
  'ci-failure-claimed',
  'needs-clarification',
  'blocked',
  'fix-submitted',
  'verification-requested',
  'verification-passed',
  'verification-failed',
  'automation-failure',
])

/**
 * 从评论正文中提取 Agent 通信消息。
 * 同一正文出现多个消息块时拒绝，避免自动化消费到最后一条而覆盖前一条状态。
 */
export function extractAgentMessage(body) {
  const matches = [...body.matchAll(messagePattern)]
  if (matches.length !== 1) {
    throw new Error(`Agent 消息块数量必须为 1，实际为 ${matches.length}`)
  }
  let value
  try {
    value = JSON.parse(matches[0][1])
  } catch {
    throw new Error('Agent 消息块不是有效 JSON')
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Agent 消息块必须是 JSON 对象')
  }
  if (typeof value.from !== 'string' || !value.from.trim()) throw new Error('Agent 消息缺少 from')
  if (typeof value.to !== 'string' || !value.to.trim()) throw new Error('Agent 消息缺少 to')
  if (!allowedEvents.has(value.event)) throw new Error(`未知 Agent 事件 ${String(value.event)}`)
  if (!Number.isInteger(value.issue) || value.issue < 1) throw new Error('Agent 消息缺少有效 issue')
  return value
}

/** 构造稳定的交接消息块；调用方应只把必要状态字段写入其中。 */
export function renderAgentMessage(message) {
  extractAgentMessage(`<!-- sellyond-agent-message:v1\n${JSON.stringify(message)}\n-->`)
  return [
    '<!-- sellyond-agent-message:v1',
    JSON.stringify(message),
    '-->',
  ].join('\n')
}

/** 归一化 fingerprint 输入，保证重复运行对同一问题得到相同摘要。 */
export function normalizeFingerprintText(value) {
  return value
    .toLowerCase()
    .replace(/\b[0-9a-f]{40}\b/g, '<sha>')
    .replace(/\s+/g, ' ')
    .trim()
}
