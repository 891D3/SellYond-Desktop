import { githubRequest, requiredEnvironment } from './github-api.mjs'

const repository = requiredEnvironment('GITHUB_REPOSITORY')
const eventType = requiredEnvironment('AGENT_EVENT_TYPE')
const [owner, name] = repository.split('/')
const payload = JSON.parse(requiredEnvironment('AGENT_EVENT_PAYLOAD'))

await githubRequest(`/repos/${owner}/${name}/dispatches`, {
  method: 'POST',
  body: {
    event_type: eventType,
    client_payload: payload,
  },
})

console.log(`已发送 GitHub Agent 事件：${eventType}`)
