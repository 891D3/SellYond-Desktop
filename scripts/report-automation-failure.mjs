import { commentOnIssue, githubRequest, requiredEnvironment, updateIssueLabels } from './github-api.mjs'

const repository = requiredEnvironment('GITHUB_REPOSITORY')
const workflowName = requiredEnvironment('AUTOMATION_NAME')
const workflowRunId = requiredEnvironment('GITHUB_RUN_ID')
const workflowRunUrl = requiredEnvironment('GITHUB_RUN_URL')
const summary = process.env.AUTOMATION_SUMMARY?.trim() || '自动化工作流执行失败。'
const [owner, name] = repository.split('/')
const title = `[automation] ${workflowName} failed`

const search = await githubRequest(
  `/search/issues?q=${encodeURIComponent(`repo:${repository} is:issue is:open in:title "${title}"`)}`,
)
let issue = search.items?.[0]

if (!issue) {
  issue = await githubRequest(`/repos/${owner}/${name}/issues`, {
    method: 'POST',
    body: {
      title,
      body: [
        '## 自动化故障',
        '',
        `- 工作流：${workflowName}`,
        `- Actions run：${workflowRunId}`,
        `- 链接：${workflowRunUrl}`,
        '',
        summary,
        '',
        '该 Issue 只用于 Agent 或基础设施故障，不代表产品问题。',
      ].join('\n'),
      // 先创建 Issue，再补标签；即使仓库缺少自定义标签，故障也不能因此丢失。
      labels: [],
    },
  })
} else {
  await commentOnIssue(repository, issue.number, [
    '## 自动化再次失败',
    '',
    `- 工作流：${workflowName}`,
    `- Actions run：${workflowRunId}`,
    `- 链接：${workflowRunUrl}`,
    '',
    summary,
  ].join('\n'))
}

// 标签可能因首次配置失败而尚不存在；标题仍能保证故障可见，
// 标签补齐不能反向阻止故障 Issue 创建。
for (const label of ['bug', 'automation:agent-failure']) {
  await updateIssueLabels(repository, issue.number, [label], [])
    .catch((error) => console.error(`自动化故障标签 ${label} 补齐失败：${error.message}`))
}

console.log(`自动化故障已登记：#${issue.number}`)
