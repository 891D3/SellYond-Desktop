import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import test from 'node:test'

test('本地开发构建不依赖远端部署 SHA 注入', async () => {
  const workflows = await readdir('.github/workflows')
  assert.deepEqual(workflows.sort(), ['README.md'])
  const viteConfig = await readFile('apps/web/vite.config.ts', 'utf8')
  assert.match(viteConfig, /assertBuildDeploymentSha\(process\.env\.VITE_DEPLOYMENT_SHA, process\.env\.NODE_ENV !== 'production'\)/)
})

test('部署测试把 DSH_DEPLOYMENT_SHA 与侧栏版本关联', async () => {
  const spec = await readFile('tests/deployed/deployment.spec.ts', 'utf8')
  assert.match(spec, /process\.env\.DSH_DEPLOYMENT_SHA/)
  assert.match(spec, /data-deployment-sha/)
  // 部署测试的可见短 SHA 文案必须跟随正式界面，不能重新依赖已移除的旧前缀。
  assert.match(spec, /toContainText\(`v0\.1　\$\{expectedShortSha\}`\)/)
})
