import assert from 'node:assert/strict'
import test from 'node:test'
import { createGitHubAppApi } from './github-app-api.mjs'

const token = 'ghs_test-installation-token'
const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), { status })

test('GitHub App API 只允许固定仓库且拒绝重定向', async () => {
  const calls = []
  const api = createGitHubAppApi({
    token,
    fetchImpl: async (url, options) => {
      calls.push({ url, options })
      return jsonResponse({ ok: true })
    },
  })

  await assert.rejects(api.request('/user'), /固定仓库范围/)
  await assert.rejects(api.request('/repos/891D3/Other/pulls'), /固定仓库范围/)
  await assert.rejects(api.request('/repos/891D3/SellYond/../Other'), /固定仓库范围/)
  await api.request('/repos/891D3/SellYond/pulls')

  assert.equal(calls.length, 1)
  assert.equal(calls[0].options.redirect, 'error')
  assert.equal(calls[0].options.headers.Authorization, `Bearer ${token}`)
  assert.doesNotMatch(JSON.stringify(calls[0]), /https?:\/\/attacker/)
})

test('GitHub API 错误只包含状态，不泄漏响应正文和 token', async () => {
  const api = createGitHubAppApi({
    token,
    fetchImpl: async () => new Response(`sensitive ${token}`, { status: 403 }),
  })
  await assert.rejects(api.request('/repos/891D3/SellYond/pulls'), (error) => {
    assert.match(error.message, /HTTP 403/)
    assert.doesNotMatch(error.message, /sensitive|ghs_/)
    return true
  })
})

test('开放 PR 列表分页且仅使用固定查询格式', async () => {
  const requested = []
  const api = createGitHubAppApi({
    token,
    fetchImpl: async (url) => {
      requested.push(url)
      const page = new URL(url).searchParams.get('page')
      return jsonResponse(page === '1' ? Array.from({ length: 100 }, (_, index) => ({ number: index + 1 })) : [{ number: 101 }])
    },
  })
  const pullRequests = await api.listOpenPullRequests()
  assert.equal(pullRequests.length, 101)
  assert.equal(requested.length, 2)
  assert.match(requested[0], /page=1$/)
  assert.match(requested[1], /page=2$/)
})

test('PR head 必须是完整 SHA 且只允许 main base 进入候选', async () => {
  const makeApi = (pullRequest) => createGitHubAppApi({
    token,
    fetchImpl: async () => jsonResponse(pullRequest),
  })
  const eligible = await makeApi({ number: 7, head: { sha: 'a'.repeat(40) }, base: { ref: 'main' } }).getPullRequest(7)
  assert.equal(eligible.eligible, true)
  const otherBase = await makeApi({ number: 7, head: { sha: 'b'.repeat(40) }, base: { ref: 'release' } }).getPullRequest(7)
  assert.equal(otherBase.eligible, false)
  await assert.rejects(
    makeApi({ number: 7, head: { sha: 'short' }, base: { ref: 'main' } }).getPullRequest(7),
    /完整 head SHA/,
  )
})

test('按完整 SHA 读取 Check Runs 并拒绝不受控的查询参数', async () => {
  const sha = 'e'.repeat(40)
  const calls = []
  const api = createGitHubAppApi({
    token,
    fetchImpl: async (url) => {
      calls.push(url)
      return jsonResponse({ check_runs: [{ name: 'SellYond LAN CI', external_id: `sellyond-ci:pr-1:${sha}` }] })
    },
  })
  const runs = await api.listCheckRuns(sha)
  assert.equal(runs.length, 1)
  assert.match(calls[0], new RegExp(`/commits/${sha}/check-runs\\?per_page=100$`))
  await assert.rejects(api.listCheckRuns('short'), /完整 40 位 SHA/)
  await assert.rejects(api.request(`/repos/891D3/SellYond/commits/${sha}/check-runs?per_page=100&foo=bar`), /固定仓库范围/)
})

test('Check Run 始终绑定完整 SHA，并只写入受支持结论', async () => {
  const calls = []
  const api = createGitHubAppApi({
    token,
    fetchImpl: async (url, options) => {
      calls.push({ url, options, body: options.body && JSON.parse(options.body) })
      return jsonResponse({ id: 99 })
    },
  })
  await assert.rejects(api.createCheckRun({ name: 'custom', headSha: 'a'.repeat(40) }), /名称无效/)
  await assert.rejects(api.createCheckRun({ name: 'SellYond LAN CI', headSha: 'a'.repeat(8) }), /完整 40 位 SHA/)
  await assert.rejects(api.createCheckRun({ name: 'SellYond Post-Merge QA', headSha: 'a'.repeat(40), externalId: 'pr-7:sha-a' }), /固定 PR\/merge SHA/)
  await api.createCheckRun({ name: 'SellYond LAN CI', headSha: 'a'.repeat(40), externalId: 'pr-7:sha-a' })
  await api.createCheckRun({ name: 'SellYond Post-Merge QA', headSha: 'b'.repeat(40), externalId: `sellyond-200-post-merge-qa:pr:220:merge:${'b'.repeat(40)}` })
  await assert.rejects(api.completeCheckRun({ checkRunId: 99, conclusion: 'neutral', title: 'x', summary: 'y' }), /conclusion 无效/)
  await api.completeCheckRun({ checkRunId: 99, conclusion: 'success', title: 'CI 通过', summary: '精确 SHA 验证完成' })

  assert.equal(calls[0].body.head_sha, 'a'.repeat(40))
  assert.equal(calls[0].body.status, 'in_progress')
  assert.equal(calls[1].body.name, 'SellYond Post-Merge QA')
  assert.match(calls[1].body.output.summary, /不改变 PR 合并门禁/)
  assert.equal(calls[2].body.conclusion, 'success')
  assert.equal(calls[2].body.status, 'completed')
})

test('源码归档固定到完整 SHA，跨域 codeload 不接收安装 token', async () => {
  const sha = 'c'.repeat(40)
  const calls = []
  const api = createGitHubAppApi({
    token,
    fetchImpl: async (url, options) => {
      calls.push({ url: String(url), options })
      if (calls.length === 1) {
        return new Response(null, {
          status: 302,
          headers: { location: `https://codeload.github.com/891D3/SellYond/legacy.tar.gz/${sha}?token=temporary-download-token` },
        })
      }
      return new Response(Buffer.from('archive bytes'))
    },
  })
  const archive = await api.downloadSourceArchive(sha)
  const chunks = []
  for await (const chunk of archive) chunks.push(chunk)

  assert.equal(Buffer.concat(chunks).toString(), 'archive bytes')
  assert.match(calls[0].url, new RegExp(`/tarball/${sha}$`))
  assert.equal(calls[0].options.headers.Authorization, `Bearer ${token}`)
  assert.equal(calls[1].options.headers.Authorization, undefined)
  assert.equal(calls[1].options.redirect, 'error')
  assert.equal(new URL(calls[1].url).searchParams.get('token'), 'temporary-download-token')
})

test('源码归档拒绝非仓库重定向、短 SHA 与超大归档', async () => {
  const sha = 'd'.repeat(40)
  const maliciousRedirect = createGitHubAppApi({
    token,
    fetchImpl: async () => new Response(null, {
      status: 302,
      headers: { location: 'https://attacker.example/archive.tar.gz' },
    }),
  })
  await assert.rejects(maliciousRedirect.downloadSourceArchive(sha), /重定向超出/)

  const extraRedirectQuery = createGitHubAppApi({
    token,
    fetchImpl: async () => new Response(null, {
      status: 302,
      headers: { location: `https://codeload.github.com/891D3/SellYond/legacy.tar.gz/${sha}?token=temporary&next=https://attacker.example` },
    }),
  })
  await assert.rejects(extraRedirectQuery.downloadSourceArchive(sha), /重定向超出/)

  const oversized = createGitHubAppApi({
    token,
    fetchImpl: async () => new Response('ignored', {
      headers: { 'content-length': String(500 * 1024 * 1024 + 1) },
    }),
  })
  await assert.rejects(oversized.downloadSourceArchive(sha), /超过 500 MiB/)
  await assert.rejects(oversized.downloadSourceArchive('short'), /完整 40 位 SHA/)
})

test('QA API 只分页固定仓库的 SHA Check Runs 和 PR 范围 Issue', async () => {
  const sha = 'a'.repeat(40)
  const calls = []
  const api = createGitHubAppApi({ token, fetchImpl: async (url, options) => {
    calls.push({ url: String(url), options })
    const parsed = new URL(url)
    if (parsed.pathname.endsWith('/check-runs')) return jsonResponse({ check_runs: [{ id: 1 }] })
    if (options.method === 'POST') return jsonResponse({ number: 99, state: 'open', body: JSON.parse(options.body).body })
    if (parsed.pathname.endsWith('/issues')) return jsonResponse([
      { number: 2, body: '<!-- sellyond-200-qa:pr:17 -->', labels: [] },
      { number: 3, body: 'QA finding for PR #17', labels: [{ name: 'sellyond-200-qa' }] },
      { number: 4, body: '<!-- sellyond-200-qa:pr:18 -->', labels: [] },
    ])
    if (parsed.pathname.endsWith('/issues/99')) return jsonResponse({ number: 99, state: 'open', body: '<!-- sellyond-200-qa:pr:17 -->' })
    return jsonResponse({ number: 99, state: 'closed', body: JSON.parse(options.body).body })
  } })
  assert.deepEqual(await api.listAllCheckRuns(sha), [{ id: 1 }])
  assert.deepEqual((await api.listIssuesForPullRequest(17)).map((issue) => issue.number), [2, 3])
  await assert.rejects(api.createManagedIssue({ pullRequestNumber: 17, title: 'bad', body: 'unscoped' }), /PR 范围标记/)
  const created = await api.createManagedIssue({ pullRequestNumber: 17, title: 'QA', body: '<!-- sellyond-200-qa:pr:17 -->\nbody' })
  assert.equal(created.number, 99)
  await api.updateManagedIssue({ pullRequestNumber: 17, issueNumber: 99, state: 'closed', body: '<!-- sellyond-200-qa:pr:17 -->', labels: ['sellyond-200-qa'] })
  assert.ok(calls.every(({ url }) => url.startsWith('https://api.github.com/repos/891D3/SellYond/')))
  assert.ok(calls.some(({ options }) => options.method === 'POST'))
  assert.ok(calls.some(({ options }) => options.method === 'PATCH'))
  await assert.rejects(api.request('/repos/891D3/SellYond/issues/99/comments', { method: 'POST' }), /写操作只能通过固定/)
})
