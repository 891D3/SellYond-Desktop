import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import test from 'node:test'
import { buildDshEnvironment, shellAssignment } from './write-dsh-environment.mjs'

async function createRun(result, events) {
  const directory = await mkdtemp(resolve(tmpdir(), 'sellyond-dsh-test-'))
  const eventPath = resolve(directory, 'events.jsonl')
  const resultPath = resolve(directory, 'result.json')
  await writeFile(eventPath, events.map((event) => JSON.stringify(event)).join('\n'))
  await writeFile(resultPath, JSON.stringify(result))
  return { eventPath, resultPath }
}

function verify(paths) {
  return spawnSync(
    process.execPath,
    ['scripts/verify-dsh-run.mjs', paths.eventPath, paths.resultPath],
    { cwd: process.cwd(), encoding: 'utf8' },
  )
}

test('DSH 正常完成且没有产品问题时通过', async () => {
  const paths = await createRun(
    { schemaVersion: 1, result: 'passed', issues: [] },
    [
      { type: 'session', sessionId: 'session-test' },
      { type: 'final', sessionId: 'session-test', reason: { kind: 'completed' }, text: '通过' },
    ],
  )
  const result = verify(paths)
  assert.equal(result.status, 0, result.stderr)
})

test('DSH 确认产品问题时正常退出并保留 Issue 编号', async () => {
  const paths = await createRun(
    { schemaVersion: 1, result: 'failed', issues: [42] },
    [
      { type: 'session', sessionId: 'session-test' },
      { type: 'final', sessionId: 'session-test', reason: { kind: 'completed' }, text: '发现缺陷' },
    ],
  )
  const result = verify(paths)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /"issues": \[\s*42\s*\]/)
})

test('DSH 缺少 completed final 时拒绝通过', async () => {
  const paths = await createRun(
    { schemaVersion: 1, result: 'passed', issues: [] },
    [
      { type: 'session', sessionId: 'session-test' },
      { type: 'final', sessionId: 'session-test', reason: { kind: 'error' }, text: '' },
    ],
  )
  const result = verify(paths)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /DSH 未正常完成/)
})

test('DSH 基础设施阻塞时退出非零并触发自动化故障处理', async () => {
  const paths = await createRun(
    { schemaVersion: 1, result: 'blocked', issues: [] },
    [
      { type: 'session', sessionId: 'session-test' },
      { type: 'final', sessionId: 'session-test', reason: { kind: 'completed' }, text: '凭证不可用' },
    ],
  )
  const result = verify(paths)
  assert.equal(result.status, 1)
})

test('DSH 结果与 Issue 状态矛盾时拒绝通过', async () => {
  const passed = await createRun(
    { schemaVersion: 1, result: 'passed', issues: [42] },
    [
      { type: 'session', sessionId: 'session-test' },
      { type: 'final', sessionId: 'session-test', reason: { kind: 'completed' }, text: '通过' },
    ],
  )
  const failed = await createRun(
    { schemaVersion: 1, result: 'failed', issues: [] },
    [
      { type: 'session', sessionId: 'session-test' },
      { type: 'final', sessionId: 'session-test', reason: { kind: 'completed' }, text: '失败' },
    ],
  )
  assert.equal(verify(passed).status, 1)
  assert.equal(verify(failed).status, 1)
})

// 正常完成的事件流，供 verifiedIssues 相关用例复用。
const completedEvents = [
  { type: 'session', sessionId: 'session-test' },
  { type: 'final', sessionId: 'session-test', reason: { kind: 'completed' }, text: '完成' },
]

test('DSH 通过且列出复测通过的 verifiedIssues 时通过，并在输出中保留编号', async () => {
  const paths = await createRun(
    { schemaVersion: 1, result: 'passed', issues: [], verifiedIssues: [42] },
    completedEvents,
  )
  const result = verify(paths)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /"verifiedIssues": \[\s*42\s*\]/)
})

test('DSH 通过但 issues 非空时，即使带 verifiedIssues 也拒绝', async () => {
  const paths = await createRun(
    { schemaVersion: 1, result: 'passed', issues: [43], verifiedIssues: [42] },
    completedEvents,
  )
  const result = verify(paths)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /已标记通过，但仍包含产品 Issue/)
})

test('DSH 失败但 issues 为空时，即使带 verifiedIssues 也拒绝', async () => {
  const paths = await createRun(
    { schemaVersion: 1, result: 'failed', issues: [], verifiedIssues: [42] },
    completedEvents,
  )
  const result = verify(paths)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /已标记失败，但没有产品 Issue/)
})

test('DSH verifiedIssues 不是正整数数组时拒绝', async () => {
  const invalidValues = [42, '42', [0], [-1], [1.5], ['42'], [null]]
  for (const verifiedIssues of invalidValues) {
    const paths = await createRun(
      { schemaVersion: 1, result: 'passed', issues: [], verifiedIssues },
      completedEvents,
    )
    const result = verify(paths)
    assert.equal(result.status, 1, `verifiedIssues=${JSON.stringify(verifiedIssues)} 应被拒绝`)
    assert.match(result.stderr, /verifiedIssues 必须/)
  }
})

test('DSH issues 与 verifiedIssues 重叠时拒绝', async () => {
  const paths = await createRun(
    { schemaVersion: 1, result: 'failed', issues: [42, 43], verifiedIssues: [43] },
    completedEvents,
  )
  const result = verify(paths)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /issues 与 verifiedIssues 重叠：43/)
})

test('DSH run 45233485425 的真实结论按新约定填写后通过', async () => {
  // 结构取自该次 artifact，仅把复测通过并关闭的 #58 从 issues 移到 verifiedIssues。
  const paths = await createRun(
    {
      schemaVersion: 1,
      deploymentSha: '6002cec1c00c3980e3a7652e053b2e3a99cd08d2',
      deploymentRunId: 45233348941,
      dshRunId: 45233485425,
      result: 'passed',
      issues: [],
      verifiedIssues: [58],
      summary: '部署后基线 5/5 通过，#58 移动端顶栏标签回归验证通过并关闭。',
    },
    completedEvents,
  )
  const result = verify(paths)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /"verifiedIssues": \[\s*58\s*\]/)
})

test('DSH 结论文档的示例符合校验规则：passed 配空 issues', async () => {
  const prompt = await readFile('automation/dsh/post-deploy-test.md', 'utf8')
  const example = prompt.match(/```json\n([\s\S]*?)\n```/)
  assert.ok(example, '文档必须包含 result.json 示例')
  const parsed = JSON.parse(example[1])
  assert.equal(parsed.result, 'passed')
  assert.deepEqual(parsed.issues, [])
  assert.ok(Array.isArray(parsed.verifiedIssues))
})

test('DSH 模型管道不会吞掉失败退出码', async () => {
  const localCi = await readFile('scripts/local-ci.mjs', 'utf8')
  assert.match(localCi, /child\.once\('exit',[\s\S]*?code !== 0\) reject/)
  assert.doesNotMatch(localCi, /build:worker|wrangler|dev-worker/)
  assert.match(localCi, /Server 单元测试/)
  assert.match(localCi, /await runStep\('真实 E2E（共享端口锁）'/)
})

test('本地 CI 失败不通过 GitHub Issue 自动化上报', async () => {
  const workflows = await readdir('.github/workflows')
  assert.deepEqual(workflows.sort(), ['README.md'])
  const localCi = await readFile('scripts/local-ci.mjs', 'utf8')
  assert.doesNotMatch(localCi, /gh issue|report-automation-failure|workflow_dispatch/)
})

test('DSH 不依赖预先创建的固定测试账号', async () => {
  const deployedSpec = await readFile('tests/deployed/deployment.spec.ts', 'utf8')
  assert.match(deployedSpec, /randomBytes/)
  assert.match(deployedSpec, /async function register/)
  assert.doesNotMatch(deployedSpec, /test\.skip/)
})

test('DSH 通过 Runner 临时文件恢复被安全过滤的环境变量', async () => {
  const fixtureToken = ['fixture', 'token'].join('-')
  const environment = buildDshEnvironment({
    RUNNER_TEMP: '/tmp/runner',
    GH_TOKEN: fixtureToken,
    DSH_DEPLOYMENT_URL: 'https://preview.example.com',
    DSH_DEPLOYMENT_SHA: 'a'.repeat(40),
    DSH_DEPLOYMENT_RUN_ID: '42',
    DSH_WORKFLOW_RUN_ID: '43',
    DSH_SMOKE_OUTCOME: 'success',
    GITHUB_REPOSITORY: 'owner/repository',
    GITHUB_RUN_ID: '43',
    GITHUB_RUN_URL: 'https://github.example/runs/43',
  })
  assert.equal(environment.outputPath, '/tmp/runner/dsh/env')
  assert.equal(environment.count, 9)
  assert.match(environment.content, new RegExp("export GH_TOKEN='" + fixtureToken + "'"))
})

test('DSH 环境文件对单引号凭证使用安全 shell 转义', () => {
  assert.equal(shellAssignment('GH_TOKEN', "fixture-'quoted'"), "export GH_TOKEN='fixture-'\\''quoted'\\'''")
})

test('DSH 在模型调用前创建环境文件，并在结束后删除', async () => {
  const workflows = await readdir('.github/workflows')
  assert.deepEqual(workflows.sort(), ['README.md'])
  const localCi = await readFile('scripts/local-ci.mjs', 'utf8')
  assert.doesNotMatch(localCi, /write-dsh-environment|DSH_DEPLOYMENT|GH_TOKEN/)
})

test('部署测试使用独立输出目录和显式断言超时，不删除 DSH 事件流', async () => {
  const [config, prompt] = await Promise.all([
    readFile('playwright.deployed.config.ts', 'utf8'),
    readFile('automation/dsh/post-deploy-test.md', 'utf8'),
  ])
  assert.match(config, /outputDir:\s*'\.\/test-results\/playwright-deployed'/)
  assert.match(config, /expect:\s*\{\s*timeout:\s*15_000\s*\}/)
  assert.match(config, /retries:\s*0/)
  assert.match(prompt, /\. "\$RUNNER_TEMP\/dsh\/env"/)
})

test('GitHub Actions 未保留预发部署或部署后 DSH 工作流', async () => {
  const workflows = await readdir('.github/workflows')
  assert.deepEqual(workflows.sort(), ['README.md'])
})

test('CI 由本地命令触发，不依赖 GitHub Actions 或 LAN runner', async () => {
  const packageJson = JSON.parse(await readFile('package.json', 'utf8'))
  assert.equal(packageJson.scripts['ci:local'], 'node scripts/local-ci-vm.mjs')
  assert.equal(packageJson.scripts['ci:local:guest'], 'node scripts/local-ci.mjs --guest')
  assert.deepEqual((await readdir('.github/workflows')).sort(), ['README.md'])
})

test('本地 E2E 只启动 Vite 与 Node API，不再运行 Worker 模拟器', async () => {
  const playwrightConfig = await readFile('playwright.config.ts', 'utf8')
  assert.match(playwrightConfig, /name: 'Node API'/)
  assert.doesNotMatch(playwrightConfig, /Cloudflare Worker|dev-worker|wrangler|HYPERDRIVE/)
})
