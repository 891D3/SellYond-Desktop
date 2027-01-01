import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import test from 'node:test'
import { findAvailablePort, findMainCheckout, validateLocalDevelopmentDatabaseUrl } from './local-dev-config.mjs'

test('本地分支获取的临时端口不落入固定 main 或 E2E 端口', async () => {
  const reserved = new Set([5173, 8787, 4174, 8788, 8790, 8791])
  const port = await findAvailablePort(reserved)
  assert.ok(port > 0)
  assert.ok(!reserved.has(port))

  const server = createServer()
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', resolve)
  })
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
})

test('本地数据库校验拒绝空值、非法 URL 与非 PostgreSQL 协议', () => {
  for (const value of ['', 'not-a-url', 'https://example.invalid/']) {
    assert.throws(() => validateLocalDevelopmentDatabaseUrl(value))
  }
})

test('本地数据库校验拒绝远程 PostgreSQL 主机与非专用端口', () => {
  const remote = new URL('postgresql:')
  remote.username = 'sellyond_dev_test'
  remote.hostname = 'db.example.invalid'
  remote.port = '5432'
  remote.pathname = '/sellyond_dev_test'
  assert.throws(() => validateLocalDevelopmentDatabaseUrl(remote.toString()), /loopback/)

  const wrongPort = new URL(remote)
  wrongPort.hostname = '127.0.0.1'
  wrongPort.port = '6543'
  assert.throws(() => validateLocalDevelopmentDatabaseUrl(wrongPort.toString()), /loopback/)
})

test('本地数据库校验拒绝其他数据库名和角色', () => {
  const wrongRole = new URL('postgresql:')
  wrongRole.username = 'other_test_user'
  wrongRole.hostname = '127.0.0.1'
  wrongRole.port = '5432'
  wrongRole.pathname = '/sellyond_dev_test'
  assert.throws(() => validateLocalDevelopmentDatabaseUrl(wrongRole.toString()), /sellyond_dev_test/)

  const wrongDatabase = new URL(wrongRole)
  wrongDatabase.username = 'sellyond_dev_test'
  wrongDatabase.pathname = '/other_database'
  assert.throws(() => validateLocalDevelopmentDatabaseUrl(wrongDatabase.toString()), /sellyond_dev_test/)
})

test('当前仓库 Git 元数据能定位本地 main worktree', () => {
  assert.ok(findMainCheckout().endsWith('SellYond'))
})
