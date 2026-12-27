import { Readable, Transform } from 'node:stream'

const API_ORIGIN = 'https://api.github.com'
const API_VERSION = '2022-11-28'
const REPOSITORY_ROUTE = '/repos/891D3/SellYond/'
const SOURCE_ARCHIVE_MAX_BYTES = 500 * 1024 * 1024

/** 仅向固定仓库的 GitHub REST API 发请求，App 安装 token 仅在宿主进程内存使用。 */
export function createGitHubAppApi({ token, fetchImpl = globalThis.fetch, timeoutMs = 15_000, archiveTimeoutMs = 10 * 60_000 } = {}) {
  if (typeof token !== 'string' || !token.startsWith('ghs_')) {
    throw new Error('GitHub App 安装 token 无效')
  }
  if (typeof fetchImpl !== 'function') throw new Error('当前运行时没有 fetch 实现')

  /** 拒绝仓库外路径、绝对 URL 和重定向，避免 token 被用于其他目标。 */
  async function request(route, { method = 'GET', body } = {}) {
    const [pathname, query = ''] = typeof route === 'string' ? route.split('?') : ['', '']
    const isExpectedPullRequestQuery = pathname === `${REPOSITORY_ROUTE}pulls` &&
      /^state=open&per_page=100&page=[1-9][0-9]*$/.test(query)
    const isExpectedCheckRunsQuery = /^\/repos\/891D3\/SellYond\/commits\/[a-f0-9]{40}\/check-runs$/i.test(pathname) &&
      /^per_page=100(?:&page=[1-9][0-9]*)?$/.test(query)
    const isExpectedIssuesQuery = pathname === `${REPOSITORY_ROUTE}issues` &&
      /^state=all&per_page=100&page=[1-9][0-9]*$/.test(query)
    const isExpectedIssueRoute = new RegExp(`^${REPOSITORY_ROUTE}issues/[1-9][0-9]*$`).test(pathname)
    const isExpectedCheckRunRoute = new RegExp(`^${REPOSITORY_ROUTE}check-runs/[1-9][0-9]*$`).test(pathname)
    const isManagedIssuesCollection = pathname === `${REPOSITORY_ROUTE}issues`
    if (typeof route !== 'string' || !pathname.startsWith(REPOSITORY_ROUTE) || pathname.includes('..') ||
        pathname.includes('#') || (query && !isExpectedPullRequestQuery && !isExpectedCheckRunsQuery && !isExpectedIssuesQuery) ||
        (method !== 'GET' && !pathname.endsWith('/check-runs') && !isExpectedIssueRoute && !isExpectedCheckRunRoute &&
          !(method === 'POST' && isManagedIssuesCollection))) {
      throw new Error('GitHub API 路径必须位于固定仓库范围内')
    }
    let response
    try {
      response = await fetchImpl(`${API_ORIGIN}${route}`, {
        method,
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'User-Agent': 'sellyond-200-coordinator',
          'X-GitHub-Api-Version': API_VERSION,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
    } catch {
      throw new Error(`GitHub API 网络请求失败：${method} ${route}`)
    }
    if (!response.ok) throw new Error(`GitHub API 请求失败：${method} ${route}（HTTP ${response.status}）`)
    if (response.status === 204) return null
    try {
      return await response.json()
    } catch {
      throw new Error(`GitHub API 返回无效 JSON：${method} ${route}`)
    }
  }

  /** 拉取指定仓库的开放 PR，分页直到服务端返回不足一页。 */
  async function listOpenPullRequests() {
    const results = []
    for (let page = 1; ; page += 1) {
      const pullRequests = await request(`${REPOSITORY_ROUTE}pulls?state=open&per_page=100&page=${page}`)
      if (!Array.isArray(pullRequests)) throw new Error('GitHub PR 列表响应格式无效')
      results.push(...pullRequests)
      if (pullRequests.length < 100) return results
    }
  }

  /** 读取单个 PR 的当前 head SHA；调用者应在开始和结束任务时各复核一次。 */
  async function getPullRequest(number) {
    if (!Number.isSafeInteger(number) || number <= 0) throw new Error('PR 编号无效')
    const pullRequest = await request(`${REPOSITORY_ROUTE}pulls/${number}`)
    if (pullRequest.number !== number || !/^[a-f0-9]{40}$/i.test(pullRequest.head?.sha ?? '')) {
      throw new Error('GitHub PR 响应缺少有效的 PR 编号或完整 head SHA')
    }
    if (pullRequest.base?.ref !== 'main') return Object.freeze({ ...pullRequest, eligible: false })
    return Object.freeze({ ...pullRequest, eligible: true })
  }

  /** 读取指定 SHA 的 Check Runs，供轮询器按 external_id 幂等跳过已处理的 SHA。 */
  async function listCheckRuns(headSha) {
    if (!/^[a-f0-9]{40}$/i.test(headSha ?? '')) throw new Error('Check Run 查询必须指定完整 40 位 SHA')
    const response = await request(`${REPOSITORY_ROUTE}commits/${headSha}/check-runs?per_page=100`)
    if (!Array.isArray(response.check_runs)) throw new Error('GitHub Check Run 列表响应格式无效')
    return response.check_runs
  }

  /** 分页读取精确 SHA 的全部 Check Runs，供 QA 校验可信 CI App 结论。 */
  async function listAllCheckRuns(headSha) {
    if (!/^[a-f0-9]{40}$/i.test(headSha ?? '')) throw new Error('Check Run 查询必须指定完整 40 位 SHA')
    const results = []
    for (let page = 1; ; page += 1) {
      const response = await request(`${REPOSITORY_ROUTE}commits/${headSha}/check-runs?per_page=100&page=${page}`)
      if (!Array.isArray(response.check_runs)) throw new Error('GitHub Check Run 列表响应格式无效')
      results.push(...response.check_runs)
      if (response.check_runs.length < 100) return results
    }
  }

  async function getCheckRun(checkRunId) {
    if (!Number.isSafeInteger(checkRunId) || checkRunId <= 0) throw new Error('Check Run ID 无效')
    return request(`${REPOSITORY_ROUTE}check-runs/${checkRunId}`)
  }

  /** 仅对目标 PR 的 QA 管理器开放 Issue 列表；结果须由 PR marker 再次收窄。 */
  async function listIssuesForPullRequest(pullRequestNumber) {
    if (!Number.isSafeInteger(pullRequestNumber) || pullRequestNumber <= 0) throw new Error('PR 编号无效')
    const results = []
    for (let page = 1; ; page += 1) {
      const response = await request(`${REPOSITORY_ROUTE}issues?state=all&per_page=100&page=${page}`)
      if (!Array.isArray(response)) throw new Error('GitHub Issue 列表响应格式无效')
      results.push(...response)
      if (response.length < 100) return results.filter((issue) => {
        const body = typeof issue.body === 'string' ? issue.body : ''
        const marker = `<!-- sellyond-200-qa:pr:${pullRequestNumber} -->`
        const hasQaLabel = Array.isArray(issue.labels) && issue.labels.some((label) => label?.name === 'sellyond-200-qa')
        return body.includes(marker) || (hasQaLabel && new RegExp(`(?:PR|pull request)\\s*#?${pullRequestNumber}\\b`, 'i').test(body))
      })
    }
  }

  /** 只创建带固定 PR 范围标记的 QA Issue。 */
  async function createManagedIssue({ pullRequestNumber, title, body, labels = ['sellyond-200-qa'] }) {
    validateManagedIssueInput(pullRequestNumber, title, body, labels)
    return request(`${REPOSITORY_ROUTE}issues`, {
      method: 'POST', body: { title, body, labels },
    })
  }

  /** 只更新或关闭经过调用方唯一匹配的 QA Issue 编号。 */
  async function updateManagedIssue({ pullRequestNumber, issueNumber, title, body, state, labels }) {
    if (!Number.isSafeInteger(pullRequestNumber) || pullRequestNumber <= 0) throw new Error('PR 编号无效')
    if (!Number.isSafeInteger(issueNumber) || issueNumber <= 0) throw new Error('Issue 编号无效')
    if (state !== undefined && !['open', 'closed'].includes(state)) throw new Error('Issue 状态无效')
    if (title !== undefined && (typeof title !== 'string' || !title.trim() || title.length > 240)) throw new Error('Issue 标题无效')
    if (body !== undefined && (typeof body !== 'string' || body.length > 65_535 ||
        !body.includes(`<!-- sellyond-200-qa:pr:${pullRequestNumber} -->`))) throw new Error('Issue 正文缺少 PR 范围标记')
    if (!Array.isArray(labels) || !labels.includes('sellyond-200-qa') || labels.some((label) => typeof label !== 'string' || label.length > 50)) throw new Error('Issue 标签无效')
    await getManagedIssue(issueNumber, pullRequestNumber)
    return request(`${REPOSITORY_ROUTE}issues/${issueNumber}`, {
      method: 'PATCH', body: { ...(title === undefined ? {} : { title }), ...(body === undefined ? {} : { body }),
        ...(state === undefined ? {} : { state }), labels },
    })
  }

  async function getManagedIssue(issueNumber, pullRequestNumber) {
    if (!Number.isSafeInteger(pullRequestNumber) || pullRequestNumber <= 0) throw new Error('PR 编号无效')
    if (!Number.isSafeInteger(issueNumber) || issueNumber <= 0) throw new Error('Issue 编号无效')
    const issue = await request(`${REPOSITORY_ROUTE}issues/${issueNumber}`)
    if (issue.pull_request || typeof issue.body !== 'string' ||
        !issue.body.includes(`<!-- sellyond-200-qa:pr:${pullRequestNumber} -->`)) throw new Error('Issue 不属于指定 PR 的 QA 管理范围')
    return issue
  }

  /** 在精确 commit SHA 上创建 CI、PR QA 或补充 post-merge QA Check Run。 */
  async function createCheckRun({ name, headSha, detailsUrl, externalId }) {
    if (!['SellYond LAN CI', 'SellYond LAN QA', 'SellYond Post-Merge QA'].includes(name)) throw new Error('Check Run 名称无效')
    if (!/^[a-f0-9]{40}$/i.test(headSha ?? '')) throw new Error('Check Run 必须绑定完整 40 位 SHA')
    if (detailsUrl !== undefined && (typeof detailsUrl !== 'string' || !detailsUrl.startsWith('https://github.com/891D3/SellYond/'))) {
      throw new Error('Check Run details_url 超出目标仓库范围')
    }
    if (externalId !== undefined && (typeof externalId !== 'string' || externalId.length > 255)) {
      throw new Error('Check Run external_id 无效')
    }
    if (name === 'SellYond LAN QA' && !/^sellyond-200-qa:pr:[1-9][0-9]*:sha:[a-f0-9]{40}$/.test(externalId ?? '')) {
      throw new Error('QA Check Run 必须使用固定 PR/SHA 绑定')
    }
    if (name === 'SellYond Post-Merge QA' && !/^sellyond-200-post-merge-qa:pr:[1-9][0-9]*:merge:[a-f0-9]{40}$/.test(externalId ?? '')) {
      throw new Error('Post-Merge QA Check Run 必须使用固定 PR/merge SHA 绑定')
    }
    return request(`${REPOSITORY_ROUTE}check-runs`, {
      method: 'POST',
      body: {
        name,
        head_sha: headSha,
        status: 'in_progress',
        ...(detailsUrl === undefined ? {} : { details_url: detailsUrl }),
        ...(externalId === undefined ? {} : { external_id: externalId }),
        output: { title: `${name} running`, summary: name === 'SellYond LAN CI'
          ? '200 宿主已领取；测试将在一次性 KVM VM 内执行。'
          : '200 宿主正在对精确源码归档执行只读静态检查；不会执行源码，也不改变 PR 合并门禁。' },
      },
    })
  }

  /** 完成已有 Check Run；结果只能写入明确的成功、失败或取消状态。 */
  async function completeCheckRun({ checkRunId, conclusion, title, summary, text }) {
    if (!Number.isSafeInteger(checkRunId) || checkRunId <= 0) throw new Error('Check Run ID 无效')
    if (!['success', 'failure', 'cancelled', 'timed_out', 'action_required'].includes(conclusion)) {
      throw new Error('Check Run conclusion 无效')
    }
    for (const value of [title, summary]) {
      if (typeof value !== 'string' || !value.trim() || value.length > 65_535) {
        throw new Error('Check Run 结论说明无效')
      }
    }
    if (text !== undefined && (typeof text !== 'string' || text.length > 65_535)) {
      throw new Error('Check Run 详细输出过长或格式无效')
    }
    return request(`${REPOSITORY_ROUTE}check-runs/${checkRunId}`, {
      method: 'PATCH',
      body: {
        status: 'completed',
        conclusion,
        completed_at: new Date().toISOString(),
        output: { title, summary, ...(text === undefined ? {} : { text }) },
      },
    })
  }

  /** 按完整提交 SHA 下载 GitHub 源码归档；只跟随固定 codeload 仓库地址且不转发 token。 */
  async function downloadSourceArchive(headSha) {
    if (!/^[a-f0-9]{40}$/i.test(headSha ?? '')) throw new Error('源码归档必须指定完整 40 位 SHA')
    const route = `${REPOSITORY_ROUTE}tarball/${headSha}`
    let response
    try {
      response = await fetchImpl(`${API_ORIGIN}${route}`, {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(archiveTimeoutMs),
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${token}`,
          'User-Agent': 'sellyond-200-coordinator',
          'X-GitHub-Api-Version': API_VERSION,
        },
      })
    } catch {
      throw new Error(`GitHub 源码归档请求失败：${route}`)
    }

    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location')
      let target
      try {
        target = new URL(location)
      } catch {
        throw new Error('GitHub 源码归档重定向地址无效')
      }
      if (target.protocol !== 'https:' || target.hostname !== 'codeload.github.com' ||
          target.username || target.password || target.port ||
          target.pathname !== `/891D3/SellYond/legacy.tar.gz/${headSha}` || target.hash ||
          target.searchParams.size !== 1 || !target.searchParams.has('token') ||
          !target.searchParams.get('token') || target.search.length > 4096) {
        throw new Error('GitHub 源码归档重定向超出目标仓库或 SHA 范围')
      }
      try {
        // 安全边界：codeload 请求不带 App 安装 token，且不允许二次重定向。
        response = await fetchImpl(target, {
          method: 'GET',
          redirect: 'error',
          signal: AbortSignal.timeout(archiveTimeoutMs),
          headers: { Accept: 'application/octet-stream', 'User-Agent': 'sellyond-200-coordinator' },
        })
      } catch {
        throw new Error('GitHub 源码归档下载失败')
      }
    }
    if (!response.ok || !response.body) throw new Error(`GitHub 源码归档不可用（HTTP ${response.status}）`)
    const contentLength = Number(response.headers.get('content-length'))
    if (Number.isFinite(contentLength) && contentLength > SOURCE_ARCHIVE_MAX_BYTES) {
      throw new Error('GitHub 源码归档超过 500 MiB 限制')
    }

    let byteCount = 0
    const sizeLimit = new Transform({
      transform(chunk, encoding, callback) {
        byteCount += chunk.length
        if (byteCount > SOURCE_ARCHIVE_MAX_BYTES) callback(new Error('GitHub 源码归档超过 500 MiB 限制'))
        else callback(null, chunk)
      },
    })
    return Readable.fromWeb(response.body).pipe(sizeLimit)
  }

  return Object.freeze({
    request: async (route, options = {}) => {
      if ((options.method ?? 'GET') !== 'GET') throw new Error('写操作只能通过固定的 QA/Check API 执行')
      return request(route, options)
    },
    listOpenPullRequests,
    getPullRequest,
    listCheckRuns,
    listAllCheckRuns,
    getCheckRun,
    createCheckRun,
    completeCheckRun,
    listIssuesForPullRequest,
    createManagedIssue,
    updateManagedIssue,
    getManagedIssue,
    downloadSourceArchive,
  })
}

function validateManagedIssueInput(pullRequestNumber, title, body, labels) {
  if (!Number.isSafeInteger(pullRequestNumber) || pullRequestNumber <= 0) throw new Error('PR 编号无效')
  if (typeof title !== 'string' || !title.trim() || title.length > 240) throw new Error('Issue 标题无效')
  const prMarkers = typeof body === 'string' ? [...body.matchAll(/<!-- sellyond-200-qa:pr:[1-9][0-9]* -->/g)] : []
  if (typeof body !== 'string' || body.length > 65_535 || prMarkers.length !== 1 ||
      prMarkers[0][0] !== `<!-- sellyond-200-qa:pr:${pullRequestNumber} -->`) throw new Error('Issue 正文缺少 PR 范围标记')
  if (!Array.isArray(labels) || !labels.includes('sellyond-200-qa') || labels.some((label) => label !== 'sellyond-200-qa')) {
    throw new Error('QA Issue 标签无效')
  }
}
