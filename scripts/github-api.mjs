const apiBase = process.env.GITHUB_API_URL ?? 'https://api.github.com'

/**
 * 统一读取 GitHub token。调用方不会打印 token，也不会把它写进产物。
 * 自动化流程中优先使用调用方明确传入的 GH_TOKEN。
 */
function token() {
  const value = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN
  if (!value) throw new Error('缺少 GH_TOKEN 或 GITHUB_TOKEN')
  return value
}

/** 读取必需的字符串环境变量，并在错误信息中只给出变量名。 */
export function requiredEnvironment(name) {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`缺少环境变量 ${name}`)
  return value
}

/**
 * 调用 GitHub REST API。响应为空时返回 null，否则返回解析后的 JSON。
 * 错误信息只包含状态码和 GitHub 返回的错误摘要，不包含请求头。
 */
export async function githubRequest(path, options = {}) {
  const response = await fetch(`${apiBase}${path}`, {
    method: options.method ?? 'GET',
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${token()}`,
      'content-type': 'application/json',
      'user-agent': 'sellyond-agent-automation',
      'x-github-api-version': '2022-11-28',
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    signal: AbortSignal.timeout(20_000),
  })

  if (!response.ok) {
    const detail = (await response.text()).slice(0, 1_000)
    throw new Error(`GitHub API ${options.method ?? 'GET'} ${path} 返回 ${response.status}: ${detail}`)
  }
  if (response.status === 204) return null
  return response.json()
}

/** 仅把允许的标签写回 Issue，避免调用方意外删除其他 Agent 的标签。 */
export async function updateIssueLabels(repository, issueNumber, additions = [], removals = []) {
  const [owner, name] = repository.split('/')
  if (!owner || !name || !Number.isInteger(issueNumber)) {
    throw new Error('Issue 标签更新需要有效的 repository 和 issueNumber')
  }
  await githubRequest(`/repos/${owner}/${name}/issues/${issueNumber}/labels`, {
    method: 'POST',
    body: { labels: additions },
  })
  for (const label of removals) {
    const encoded = encodeURIComponent(label)
    await githubRequest(`/repos/${owner}/${name}/issues/${issueNumber}/labels/${encoded}`, {
      method: 'DELETE',
    }).catch((error) => {
      // 并发重试时标签可能已被其他步骤移除；不把 404 当作新的失败。
      if (!String(error).includes('返回 404')) throw error
    })
  }
}

/** 给 Issue 追加评论；调用方负责确保正文不包含秘密和敏感业务数据。 */
export async function commentOnIssue(repository, issueNumber, body) {
  const [owner, name] = repository.split('/')
  if (!owner || !name) throw new Error('Issue 评论需要 owner/name 形式的仓库标识')
  return githubRequest(`/repos/${owner}/${name}/issues/${issueNumber}/comments`, {
    method: 'POST',
    body: { body },
  })
}
