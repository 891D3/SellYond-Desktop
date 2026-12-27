import assert from 'node:assert/strict'
import test from 'node:test'
import {
  extractAgentMessage,
  normalizeFingerprintText,
  renderAgentMessage,
} from './agent-protocol.mjs'

test('解析和渲染 Agent 消息块', () => {
  const source = {
    from: 'developer-agent',
    to: 'dsh',
    event: 'fix-submitted',
    issue: 42,
    commitSha: 'a'.repeat(40),
  }
  assert.deepEqual(extractAgentMessage(renderAgentMessage(source)), source)
})

test('拒绝多个消息块和未知事件', () => {
  const first = renderAgentMessage({ from: 'developer-agent', to: 'dsh', event: 'task-claimed', issue: 1 })
  assert.throws(() => extractAgentMessage(`${first}\n${first}`), /数量必须为 1/)
  assert.throws(
    () => extractAgentMessage('<!-- sellyond-agent-message:v1\n{"from":"x","to":"y","event":"unknown","issue":1}\n-->'),
    /未知 Agent 事件/,
  )
})

test('fingerprint 归一化会消除提交 SHA 与空白差异', () => {
  assert.equal(
    normalizeFingerprintText(`失败提交 ${'A'.repeat(40)}\n等待 超时`),
    '失败提交 <sha> 等待 超时',
  )
})
