import { readFile } from 'node:fs/promises'
import { githubRequest, requiredEnvironment } from './github-api.mjs'

const repository = requiredEnvironment('GITHUB_REPOSITORY')
const [owner, name] = repository.split('/')
const labels = JSON.parse(await readFile('.github/agent-labels.json', 'utf8'))
if (!Array.isArray(labels)) throw new Error('agent-labels.json 必须是数组')

for (const label of labels) {
  if (!label || typeof label.name !== 'string') throw new Error('标签定义缺少 name')
  let existing
  try {
    existing = await githubRequest(`/repos/${owner}/${name}/labels/${encodeURIComponent(label.name)}`)
  } catch (error) {
    if (!String(error).includes('返回 404')) throw error
  }

  if (!existing) {
    await githubRequest(`/repos/${owner}/${name}/labels`, { method: 'POST', body: label })
    continue
  }
  if (existing.color !== label.color || existing.description !== label.description) {
    await githubRequest(`/repos/${owner}/${name}/labels/${encodeURIComponent(label.name)}`, {
      method: 'PATCH',
      body: { color: label.color, description: label.description },
    })
  }
}

console.log(`Agent 标签已就绪：${labels.length}`)
