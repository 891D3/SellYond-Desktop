import assert from 'node:assert/strict'
import test from 'node:test'
import { selectReadyIssues } from './local-agent-next.mjs'

function issue(number, labels, overrides = {}) {
  return {
    number,
    title: `Issue ${number}`,
    body: '',
    url: `https://github.com/891D3/SellYond/issues/${number}`,
    createdAt: '2026-11-21T00:00:00Z',
    labels: labels.map((name) => ({ name })),
    ...overrides,
  }
}

test('本地轮询只选择可修复的 ready Issue', () => {
  const issues = [
    issue(1, ['source:dsh', 'severity:p2', 'status:ready-for-agent']),
    issue(2, ['source:dsh', 'severity:p0', 'status:ready-for-agent']),
    issue(3, ['source:dsh', 'severity:p1', 'status:ready-for-agent', 'status:agent-working']),
    issue(4, ['source:dsh', 'severity:p1', 'status:ready-for-agent'], {
      pull_request: { url: 'https://github.com/891D3/SellYond/pull/4' },
    }),
    // 维护者创建的需求 Issue 没有 source:dsh，按新规则同样可以领取，并按严重级别与编号排序。
    issue(5, ['severity:p0', 'status:ready-for-agent']),
    // 缺少 ready 标签的 Issue 不进入队列。
    issue(6, ['source:dsh', 'severity:p0']),
  ]

  assert.deepEqual(selectReadyIssues(issues).map((entry) => entry.number), [2, 5, 1])
})

test('维护者创建的 ready Issue 可被领取，阻塞状态仍被跳过', () => {
  const issues = [
    issue(50, ['enhancement', 'severity:p2', 'status:ready-for-agent']),
    issue(51, ['enhancement', 'severity:p2', 'status:ready-for-agent', 'status:agent-blocked']),
    issue(52, ['enhancement', 'severity:p2', 'status:ready-for-agent', 'status:pr-opened']),
    issue(53, ['enhancement', 'severity:p2', 'status:ready-for-agent', 'status:verification-pending']),
    issue(54, ['enhancement', 'severity:p2', 'status:ready-for-agent', 'status:needs-triage']),
    issue(55, ['enhancement', 'severity:p2', 'status:ready-for-agent', 'status:verified']),
  ]

  assert.deepEqual(selectReadyIssues(issues).map((entry) => entry.number), [50])
})

test('同级 Issue 按创建时间和编号稳定排序并去重', () => {
  const issues = [
    issue(8, ['source:dsh', 'severity:p1', 'status:ready-for-agent'], {
      createdAt: '2026-11-21T02:00:00Z',
    }),
    issue(7, ['source:dsh', 'severity:p1', 'status:ready-for-agent'], {
      createdAt: '2026-11-21T01:00:00Z',
    }),
    issue(7, ['source:dsh', 'severity:p0', 'status:ready-for-agent']),
  ]

  assert.deepEqual(selectReadyIssues(issues).map((entry) => entry.number), [7, 8])
})
