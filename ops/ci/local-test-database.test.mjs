import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { spawnSync } from 'node:child_process'
import { buildGuestDatabaseUrl, validateGuestDatabaseUrl } from './local-test-database.mjs'

const postgresUrl = (credentials, host, database, query = '') =>
  ['postgresql:', '//', credentials, '@', host, '/', database, query].join('')

test('只把本机专用测试库改写到 JIT guestfwd 地址', () => {
  const guestUrl = new URL(buildGuestDatabaseUrl(
    postgresUrl('sellyond_dev_test:synthetic-password', '127.0.0.1:5432', 'sellyond_dev_test', '?sslmode=disable'),
  ))
  assert.equal(guestUrl.hostname, '127.0.0.1')
  assert.equal(guestUrl.port, '5432')
  assert.equal(guestUrl.username, 'sellyond_dev_test')
  assert.equal(guestUrl.pathname, '/sellyond_dev_test')
  assert.equal(guestUrl.searchParams.get('sslmode'), 'disable')
})

test('拒绝非本机主机、非专用角色/数据库和空密码', () => {
  for (const url of [
    postgresUrl('sellyond_dev_test:synthetic-password', 'db.example.test:5432', 'sellyond_dev_test'),
    postgresUrl('other:synthetic-password', '127.0.0.1:5432', 'sellyond_dev_test'),
    postgresUrl('sellyond_dev_test:synthetic-password', '127.0.0.1:5432', 'production'),
    postgresUrl('sellyond_dev_test', '127.0.0.1:5432', 'sellyond_dev_test'),
  ]) {
    assert.throws(() => buildGuestDatabaseUrl(url), /CI 仅允许访问 200 本机 sellyond_dev_test 测试数据库/)
  }
})

test('VM 只接受 guestfwd 专用地址和本机测试数据库身份', () => {
  const valid = buildGuestDatabaseUrl(
    postgresUrl('sellyond_dev_test:synthetic-password', '127.0.0.1:5432', 'sellyond_dev_test'),
  )
  assert.equal(validateGuestDatabaseUrl(valid).hostname, '127.0.0.1')
  for (const url of [
    postgresUrl('sellyond_dev_test:synthetic-password', '127.0.2.100:5432', 'sellyond_dev_test'),
    postgresUrl('other:synthetic-password', '192.0.2.1:5432', 'sellyond_dev_test'),
    postgresUrl('sellyond_dev_test:synthetic-password', '192.0.2.1:5432', 'production'),
    postgresUrl('sellyond_dev_test', '192.0.2.1:5432', 'sellyond_dev_test'),
  ]) assert.throws(() => validateGuestDatabaseUrl(url), /VM 仅允许经 guestfwd/)
})

test('命令行只把转换后的连接配置写入 0600 文件，不向标准输出打印', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'sellyond-ci-db-test-'))
  const outputPath = join(directory, 'database-url')
  try {
    const result = spawnSync('node', ['ops/ci/local-test-database.mjs', outputPath], {
      cwd: process.cwd(),
      encoding: 'utf8',
      env: {
        ...process.env,
        DATABASE_URL: postgresUrl('sellyond_dev_test:synthetic-password', '127.0.0.1:5432', 'sellyond_dev_test'),
      },
    })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout, '')
    assert.equal((await stat(outputPath)).mode & 0o777, 0o600)
    assert.equal(new URL(await readFile(outputPath, 'utf8')).hostname, '127.0.0.1')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
