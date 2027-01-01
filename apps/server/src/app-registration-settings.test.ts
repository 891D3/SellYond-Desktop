import assert from 'node:assert/strict'
import test from 'node:test'
import { SESSION_COOKIE } from './auth-service.js'
import { createApp } from './app.js'
import { runtimeConfigFromEnvironment } from './config.js'
import type { Database, Queryable } from './db.js'

/** 模拟系统管理员会话与设置事务，记录真实路由写入的值和审计详情，不连接数据库。 */
function registrationSettingsHarness() {
  const settings = new Map<string, unknown>([
    ['invite_codes_required', true],
    ['aliyun_captcha_enabled', false],
  ])
  const audits: Array<{ actorId: string; key: string; oldValue: unknown; newValue: unknown }> = []
  const transactionClient = {
    query: async (sql: string, values: readonly unknown[] = []) => {
      if (sql.includes('select value from sellyond.platform_settings')) {
        return { rows: [{ value: settings.get(String(values[0])) }], rowCount: 1 }
      }
      if (sql.includes('insert into sellyond.platform_settings')) {
        settings.set(String(values[0]), values[1])
        return { rows: [], rowCount: 1 }
      }
      if (sql.includes('insert into sellyond.platform_audit_events')) {
        assert.match(sql, /jsonb_build_object\('key',\s*\$2::text,\s*'oldValue',\s*\$3::jsonb,\s*'newValue',\s*\$4::jsonb\)/)
        audits.push({ actorId: String(values[0]), key: String(values[1]), oldValue: values[2], newValue: values[3] })
        return { rows: [], rowCount: 1 }
      }
      throw new Error(`Unexpected transaction query: ${sql.slice(0, 80)}`)
    },
  } as unknown as Queryable
  const database = {
    query: async (sql: string) => {
      if (sql.includes('from sellyond.sessions s')) {
        return {
          rows: [{ id: 'system-manager-id', email: 'fixture+efc4c38ccddedcbf@example.invalid', display_name: 'Manager', is_system_manager: true }],
          rowCount: 1,
        }
      }
      if (sql.includes('from sellyond.platform_system_managers')) return { rows: [{ '?column?': 1 }], rowCount: 1 }
      throw new Error(`Unexpected database query: ${sql.slice(0, 80)}`)
    },
    transaction: async <T>(callback: (client: Queryable) => Promise<T>) => callback(transactionClient),
  } as unknown as Database
  return { database, settings, audits }
}

test('system admin PUT persists registration settings and records typed audit details', async () => {
  const harness = registrationSettingsHarness()
  const runtime = runtimeConfigFromEnvironment({
    NODE_ENV: 'development',
    DATABASE_URL: 'postgresql://synthetic@127.0.0.1/sellyond_test',
    APP_ORIGIN: 'http://localhost:3000',
    ALIYUN_CAPTCHA_ACCESS_KEY_ID: 'synthetic-access-id',
    ALIYUN_CAPTCHA_ACCESS_KEY_SECRET: 'synthetic-access-secret',
    ALIYUN_CAPTCHA_SCENE_ID: 'synthetic-scene',
    ALIYUN_CAPTCHA_PREFIX: 'synthetic-prefix',
  })
  const app = createApp(runtime, { database: harness.database })
  const response = await app.fetch(new Request('http://localhost:3000/api/system/registration-settings', {
    method: 'PUT',
    headers: {
      origin: 'http://localhost:3000',
      cookie: `${SESSION_COOKIE}=synthetic-session`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ inviteCodesRequired: false, aliyunCaptchaEnabled: true }),
  }))

  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { saved: true })
  assert.equal(harness.settings.get('invite_codes_required'), false)
  assert.equal(harness.settings.get('aliyun_captcha_enabled'), true)
  assert.deepEqual(harness.audits, [
    { actorId: 'system-manager-id', key: 'invite_codes_required', oldValue: true, newValue: false },
    { actorId: 'system-manager-id', key: 'aliyun_captcha_enabled', oldValue: false, newValue: true },
  ])
})
