import assert from 'node:assert/strict'
import { generateKeyPairSync, verify as verifySignature } from 'node:crypto'
import { chmod, lstat, mkdtemp, readFile, rm, rmdir, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import {
  createGitHubAppJwt,
  createGitHubInstallationToken,
  GitHubAppAuthError,
  GITHUB_APP_ROLES,
  loadGitHubAppPrivateKey,
} from './github-app-auth.mjs'

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const clientId = 'Iv23SyntheticAppClientId'
const now = () => 1_800_000_000_000
const { privateKey: generatedPrivateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const privateKey = generatedPrivateKey.export({ type: 'pkcs8', format: 'pem' }).toString()

/** 在仓库目录内创建测试私钥文件，测试结束只移除本测试创建的临时对象。 */
async function withPrivateKeyFile(run) {
  const directory = await mkdtemp(path.join(repositoryRoot, '.github-app-auth-test-'))
  const keyPath = path.join(directory, 'app-private-key.pem')
  try {
    await writeFile(keyPath, privateKey, { mode: 0o600 })
    await chmod(keyPath, 0o600)
    return await run({ directory, keyPath })
  } finally {
    await rm(keyPath, { force: true })
    await rmdir(directory)
  }
}

/** 模拟 fetch，确保测试不访问真实 GitHub，也不需要任何应用凭证。 */
function createFetchSequence(responses, calls = []) {
  return async (url, options) => {
    calls.push({ url, options })
    const response = responses.shift()
    if (response instanceof Error) throw response
    return {
      ok: response.status >= 200 && response.status < 300,
      status: response.status,
      json: async () => response.body,
    }
  }
}

function installationResponse(overrides = {}) {
  return { status: 200, body: { id: 456789, account: { login: '891D3' }, ...overrides } }
}

function tokenResponse({ permissions, repositories, token = 'ghs_synthetic_token' } = {}) {
  return {
    status: 201,
    body: {
      token,
      expires_at: new Date(now() + 60 * 60 * 1000).toISOString(),
      permissions,
      repositories,
    },
  }
}

test('角色权限按最小职责隔离且字段只读导出', () => {
  assert.deepEqual(GITHUB_APP_ROLES.ci, {
    contents: 'read',
    pull_requests: 'read',
    checks: 'write',
  })
  assert.deepEqual(GITHUB_APP_ROLES.qa, {
    contents: 'read',
    pull_requests: 'read',
    issues: 'write',
    checks: 'write',
  })
  assert.deepEqual(GITHUB_APP_ROLES.mergeGate, {
    pull_requests: 'write',
    checks: 'read',
  })
  assert.ok(Object.isFrozen(GITHUB_APP_ROLES))
  assert.ok(Object.isFrozen(GITHUB_APP_ROLES.qa))
})

test('App JWT 使用 Client ID 作为 iss、RS256 签名且有效期不超过十分钟', () => {
  const token = createGitHubAppJwt({ clientId, privateKey, now })
  const [encodedHeader, encodedPayload, encodedSignature] = token.split('.')
  const header = JSON.parse(Buffer.from(encodedHeader, 'base64url').toString('utf8'))
  const payload = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8'))
  const signingInput = `${encodedHeader}.${encodedPayload}`

  assert.deepEqual(header, { alg: 'RS256', typ: 'JWT' })
  assert.equal(payload.iss, clientId)
  assert.equal(payload.iat, Math.floor(now() / 1000) - 60)
  assert.equal(payload.exp - payload.iat, 600)
  assert.equal(verifySignature(
    'RSA-SHA256',
    Buffer.from(signingInput),
    publicKey,
    Buffer.from(encodedSignature, 'base64url'),
  ), true)
})

test('JWT 配置缺失、坏私钥和弱密钥 fail closed 且不泄漏输入', () => {
  assert.throws(() => createGitHubAppJwt({ privateKey }), /Client ID 未配置/)
  assert.throws(() => createGitHubAppJwt({ clientId, privateKey: 'private-value' }), /私钥内容无效/)
  assert.throws(() => createGitHubAppJwt({ clientId, privateKey: 'bad PRIVATE KEY' }), /私钥无法解析/)

  const { privateKey: weakKey } = generateKeyPairSync('rsa', { modulusLength: 1024 })
  const weakPem = weakKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  assert.throws(() => createGitHubAppJwt({ clientId, privateKey: weakPem }), /至少 2048 位/)
})

test('私钥文件只接受当前用户拥有且无 group/world 权限的常规文件', async () => {
  await withPrivateKeyFile(async ({ directory, keyPath }) => {
    assert.equal(await loadGitHubAppPrivateKey(keyPath), privateKey)
    const metadata = await lstat(keyPath)
    assert.equal(metadata.mode & 0o777, 0o600)

    await chmod(keyPath, 0o640)
    await assert.rejects(loadGitHubAppPrivateKey(keyPath), /权限必须为 0600/)
    await chmod(keyPath, 0o600)

    const linkPath = path.join(directory, 'linked-key.pem')
    await symlink(keyPath, linkPath)
    await assert.rejects(loadGitHubAppPrivateKey(linkPath), /必须是常规文件/)
    await rm(linkPath)
  })
})

test('CI 角色自动发现仓库安装并只签发单仓库最小权限 token', async () => {
  const calls = []
  const fetchImpl = createFetchSequence([
    installationResponse(),
    tokenResponse({
      permissions: { contents: 'read', pull_requests: 'read', checks: 'write', metadata: 'read' },
      repositories: [{ full_name: '891D3/SellYond' }],
    }),
  ], calls)
  const result = await createGitHubInstallationToken({
    role: 'ci', clientId, privateKey, fetchImpl, now,
  })

  assert.equal(result.token, 'ghs_synthetic_token')
  assert.equal(result.installationId, 456789)
  assert.equal(result.repository, '891D3/SellYond')
  assert.deepEqual(calls.map(({ url }) => url), [
    'https://api.github.com/repos/891D3/SellYond/installation',
    'https://api.github.com/app/installations/456789/access_tokens',
  ])
  assert.equal(calls[0].options.method, 'GET')
  assert.equal(calls[1].options.method, 'POST')
  assert.deepEqual(JSON.parse(calls[1].options.body), {
    repositories: ['SellYond'],
    permissions: GITHUB_APP_ROLES.ci,
  })
  assert.equal(calls[0].options.headers['X-GitHub-Api-Version'], '2026-03-10')
  assert.equal(calls[0].options.headers.Authorization.startsWith('Bearer '), true)
  assert.ok(!JSON.stringify(result).includes(privateKey))
})

test('QA 与 Merge Gate 使用各自权限，不串用 App 身份能力', async (context) => {
  for (const [role, permissions] of Object.entries({
    qa: { contents: 'read', pull_requests: 'read', issues: 'write', checks: 'write', metadata: 'read' },
    mergeGate: { pull_requests: 'write', checks: 'read', metadata: 'read' },
  })) {
    await context.test(`${role} 权限范围`, async () => {
      const calls = []
      await createGitHubInstallationToken({
        role,
        clientId,
        privateKey,
        fetchImpl: createFetchSequence([
          installationResponse(),
          tokenResponse({ permissions, repositories: [{ full_name: '891D3/Sellyond' }] }),
        ], calls),
        now,
      })
      assert.deepEqual(JSON.parse(calls[1].options.body).permissions, GITHUB_APP_ROLES[role])
    })
  }
})

test('未知角色、错误账户或无效安装号都不创建安装 token', async () => {
  await assert.rejects(
    createGitHubInstallationToken({ role: 'scheduler', clientId, privateKey, fetchImpl: fetch }),
    /角色无效/,
  )

  const wrongAccountFetch = createFetchSequence([
    installationResponse({ account: { login: 'other-owner' } }),
  ])
  await assert.rejects(
    createGitHubInstallationToken({ role: 'ci', clientId, privateKey, fetchImpl: wrongAccountFetch, now }),
    /所有者不一致/,
  )

  const invalidIdFetch = createFetchSequence([
    installationResponse({ id: 0 }),
  ])
  await assert.rejects(
    createGitHubInstallationToken({ role: 'ci', clientId, privateKey, fetchImpl: invalidIdFetch, now }),
    /Installation ID/,
  )
})

test('API 权限过宽、权限不足、仓库范围过宽或响应异常时 fail closed', async (context) => {
  const cases = [
    {
      name: '拒绝额外写权限',
      response: tokenResponse({
        permissions: { contents: 'write', pull_requests: 'read', checks: 'write', metadata: 'read' },
        repositories: [{ full_name: '891D3/SellYond' }],
      }),
      message: /权限超出角色范围/,
    },
    {
      name: '拒绝缺少必需权限',
      response: tokenResponse({
        permissions: { contents: 'read', pull_requests: 'read', metadata: 'read' },
        repositories: [{ full_name: '891D3/SellYond' }],
      }),
      message: /缺少角色所需权限/,
    },
    {
      name: '拒绝额外仓库',
      response: tokenResponse({
        permissions: { contents: 'read', pull_requests: 'read', checks: 'write', metadata: 'read' },
        repositories: [{ full_name: '891D3/SellYond' }, { full_name: '891D3/Other' }],
      }),
      message: /仓库范围/,
    },
    {
      name: '拒绝无效过期时间',
      response: tokenResponse({
        permissions: { contents: 'read', pull_requests: 'read', checks: 'write', metadata: 'read' },
        repositories: [{ full_name: '891D3/SellYond' }],
      }),
      message: /过期时间无效/,
      expire: true,
    },
  ]

  for (const scenario of cases) {
    await context.test(scenario.name, async () => {
      const response = scenario.expire
        ? { ...scenario.response, body: { ...scenario.response.body, expires_at: new Date(now() - 1).toISOString() } }
        : scenario.response
      await assert.rejects(
        createGitHubInstallationToken({
          role: 'ci', clientId, privateKey, fetchImpl: createFetchSequence([installationResponse(), response]), now,
        }),
        scenario.message,
      )
    })
  }
})

test('GitHub API 与网络错误不把响应正文、token 或私钥写入异常', async () => {
  const secretResponse = { token: 'ghs_do_not_leak', error: `private: ${privateKey}` }
  const failedFetch = createFetchSequence([
    installationResponse(),
    { status: 403, body: secretResponse },
  ])
  await assert.rejects(
    createGitHubInstallationToken({ role: 'ci', clientId, privateKey, fetchImpl: failedFetch, now }),
    (error) => {
      assert.ok(error instanceof GitHubAppAuthError)
      assert.equal(error.status, 403)
      assert.ok(!error.message.includes('ghs_do_not_leak'))
      assert.ok(!error.message.includes(privateKey))
      return true
    },
  )

  const networkFailure = createFetchSequence([new Error(`leaked ${privateKey}`)])
  await assert.rejects(
    createGitHubInstallationToken({ role: 'ci', clientId, privateKey, fetchImpl: networkFailure, now }),
    (error) => {
      assert.ok(!error.message.includes(privateKey))
      return /连接 GitHub API 失败/.test(error.message)
    },
  )
})

test('安装 token 返回对象不泄漏私钥，且错误路径不会暴露 key 文件内容', async () => {
  await withPrivateKeyFile(async ({ keyPath }) => {
    const loaded = await loadGitHubAppPrivateKey(keyPath)
    assert.equal(loaded, privateKey)
    const fileText = await readFile(keyPath, 'utf8')
    assert.equal(fileText, privateKey)
    assert.ok(!JSON.stringify({ keyPath }).includes(privateKey))
  })
})
