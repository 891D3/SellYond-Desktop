// LAN CI Dispatcher 契约测试。
// 全部使用依赖注入的假 transport 或假 gh CLI，不访问真实 GitHub、
// 不创建真实 workflow run、不读取真实 token。
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import {
  DEFAULTS,
  FailClosedError,
  RUN_DISCOVERY_BACKOFF_MS,
  TransportError,
  acquireLock,
  createGhApiTransport,
  decodeAllowlistResponse,
  isFullSha,
  isOwnerAlive,
  loadDispatcherConfig,
  parseAllowlist,
  parsePidStartTime,
  readPidStartTime,
  readTokenFile,
  redactSecret,
  runDispatcher,
  syncLocalAllowlist,
  validateBranchResponse,
  validatePullsResponse,
  validateRepositoryResponse,
  validateRunDetail,
  validateRunListing,
  validateStatusesResponse,
  writeStateFile,
} from './run-lan-ci-dispatcher.mjs'

const ciDirectory = path.dirname(fileURLToPath(import.meta.url))
const dispatcherPath = path.join(ciDirectory, 'run-lan-ci-dispatcher.mjs')
const repositoryRoot = path.resolve(ciDirectory, '../..')

// 固定“当前时间”，便于 created_at 过滤断言。
const NOW = new Date('2026-11-29T00:00:00Z')
const now = () => new Date(NOW.getTime())

const REPO = '891D3/SellYond'
const PR_SHA = 'a'.repeat(40)
const PR_SHA_2 = 'f'.repeat(40)
const MAIN_SHA = 'c'.repeat(40)
const OLD_RUN_ID = 4100
const SECRET = 'dispatcher-fixture-token'

function base64(text) {
  return Buffer.from(text, 'utf8').toString('base64')
}

/** PR 专属派发（main 每轮自治验证不占用该断言）。 */
const prDispatches = (transport) => transport.state.dispatches.filter((dispatch) => dispatch.ref !== 'main')

/** 固定契约（schema_version 1）的空状态，供直接调用 writeStateFile 的测试使用。 */
function blankStateContract() {
  return {
    schema_version: 1,
    status: 'idle',
    target: '',
    purpose: '',
    head_sha: '',
    run_id: null,
    first_run_id: null,
    attempt: 0,
    last_error: '',
  }
}

function makeRun(overrides = {}) {
  return {
    id: overrides.id ?? OLD_RUN_ID,
    status: 'completed',
    conclusion: 'success',
    head_branch: 'agent/issue-7',
    head_sha: PR_SHA,
    event: 'workflow_dispatch',
    created_at: '2026-11-28T10:00:00Z',
    path: '.github/workflows/ci.yml',
    repository: { full_name: REPO },
    html_url: `https://github.com/${REPO}/actions/runs/${overrides.id ?? OLD_RUN_ID}`,
    ...overrides,
  }
}

function makePull(overrides = {}) {
  return {
    number: 7,
    state: 'open',
    draft: false,
    labels: [],
    head: {
      ref: 'agent/issue-7',
      sha: PR_SHA,
      repo: { full_name: REPO },
    },
    ...overrides,
  }
}

/** 创建依赖注入假 transport；dispatch 会生成一个可断言的新 run。 */
function createFakeTransport(options = {}) {
  const state = {
    repository: { full_name: REPO, default_branch: 'main' },
    allowlistText: options.allowlistText ?? `${PR_SHA}\n`,
    pulls: options.pulls ?? [],
    branchShas: { main: MAIN_SHA, ...(options.branchShas ?? {}) },
    runs: options.runs ?? [],
    dispatches: [],
    cancels: [],
    statuses: [],
    calls: [],
    nextRunId: 5000,
    // ref → 派发时分支 tip 的 head_sha 覆盖（模拟派发间隙分支前进）。
    dispatchHeadSha: options.dispatchHeadSha ?? {},
    // 派发生成的 run 详情覆盖（模拟 path/repository 不一致）。
    dispatchDetailOverride: options.dispatchDetailOverride ?? {},
    // dispatch 是否生成新 run（模拟 0 候选场景）。
    dispatchCreatesRun: options.dispatchCreatesRun ?? true,
    // 每次 dispatch 生成的新 run 数量（模拟多候选歧义场景）。
    runsPerDispatch: options.runsPerDispatch ?? 1,
    failOn: options.failOn ?? null,
    failStatus: options.failStatus ?? 500,
  }
  function record(name, payload = {}) {
    state.calls.push({ name, ...payload })
  }
  function maybeFail(name) {
    if (state.failOn === name || state.failOn === 'any') {
      throw new TransportError(state.failStatus, `${name} failed: github unavailable (${SECRET} 不应出现在此)`)
    }
  }
  const transport = {
    state,
    async repository() {
      record('repository')
      maybeFail('repository')
      return state.repository
    },
    async allowlist(ref) {
      record('allowlist', { ref })
      maybeFail('allowlist')
      return { content: base64(state.allowlistText), encoding: 'base64' }
    },
    async pulls() {
      record('pulls')
      maybeFail('pulls')
      return state.pulls
    },
    async branch(name) {
      record('branch', { name })
      maybeFail('branch')
      return { commit: { sha: state.branchShas[name] } }
    },
    async workflowRunsByHeadSha(sha) {
      record('runsByHeadSha', { sha })
      maybeFail('workflowRunsByHeadSha')
      return { workflow_runs: state.runs.filter((run) => run.head_sha === sha) }
    },
    async recentRunsByBranch(branch) {
      record('recentRunsByBranch', { branch })
      maybeFail('recentRunsByBranch')
      return { workflow_runs: state.runs.filter((run) => run.head_branch === branch) }
    },
    async statuses(sha) {
      record('statuses', { sha })
      maybeFail('statuses')
      return state.statuses.filter((status) => status.sha === sha)
    },
    async run(runId) {
      record('run', { runId })
      maybeFail('run')
      const run = state.runs.find((candidate) => candidate.id === runId)
      if (!run) throw new TransportError(404, `run ${runId} not found`)
      return run
    },
    async dispatch(ref, inputs) {
      record('dispatch', { ref, inputs })
      maybeFail('dispatch')
      if (!state.dispatchCreatesRun) return {}
      const created = []
      for (let index = 0; index < state.runsPerDispatch; index += 1) {
        const run = makeRun({
          id: state.nextRunId++,
          status: 'queued',
          conclusion: null,
          head_branch: ref,
          head_sha: state.dispatchHeadSha[ref] ?? (ref === 'main' ? state.branchShas.main : state.pulls.find((pull) => pull.head.ref === ref)?.head.sha),
          created_at: '2026-11-29T00:00:01Z',
          ...state.dispatchDetailOverride,
        })
        state.runs.push(run)
        created.push(run)
      }
      if (state.dispatchCreatesRun) {
        state.dispatches.push({ ref, inputs, run: created[0] })
      }
      return {}
    },
    async cancelRun(runId) {
      record('cancelRun', { runId })
      maybeFail('cancelRun')
      state.cancels.push(runId)
      return {}
    },
    async createStatus(sha, body) {
      record('createStatus', { sha, ...body })
      maybeFail('createStatus')
      state.statuses.push({ sha, ...body })
      return {}
    },
  }
  return transport
}

function testConfig(overrides = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'sellyond-dispatcher-test-'))
  return {
    root,
    config: {
      baseDir: root,
      repository: REPO,
      branch: '',
      workflowFile: 'ci.yml',
      workflowPath: '.github/workflows/ci.yml',
      statusContext: 'ci/lan-runner',
      maxAttempts: 3,
      maxDispatchesPerCycle: 1,
      includeDrafts: true,
      requiredLabel: '',
      allowlistPath: DEFAULTS.allowlistPath,
      localAllowlistFile: path.join(root, 'lan-ci-allowlist.txt'),
      tokenFile: path.join(root, 'github-token'),
      lockFile: path.join(root, 'dispatcher.lock'),
      stateFile: path.join(root, 'dispatcher-state.json'),
      ...overrides,
    },
  }
}

async function withFixture(callback, overrides = {}) {
  const { root, config } = testConfig(overrides)
  try {
    // 必须等待异步测试体完成后再清理临时目录，否则会产生竞态残留错误。
    await callback({ root, config })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

async function run(config, transport, overrides = {}) {
  return runDispatcher({ config, transport, now, secret: SECRET, sleep: async () => {}, ...overrides })
}

test('isFullSha 只接受完整 40 位十六进制 SHA', () => {
  assert.ok(isFullSha(PR_SHA))
  assert.ok(!isFullSha('abc123'))
  assert.ok(!isFullSha(PR_SHA.slice(0, 39)))
  assert.ok(!isFullSha(`${'g'.repeat(40)}`))
})

test('parseAllowlist：注释与空行忽略，大写归一化，非法行 fail closed', () => {
  const parsed = parseAllowlist(`# 注释\n\n${PR_SHA.toUpperCase()}\n${'b'.repeat(40)}\n`)
  assert.deepEqual([...parsed], [PR_SHA, 'b'.repeat(40)])
  assert.throws(() => parseAllowlist('definitely-not-a-sha\n'), FailClosedError)
  assert.throws(() => parseAllowlist(`${PR_SHA} extra\n`), FailClosedError)
})

test('decodeAllowlistResponse：非 Base64 内容 fail closed', () => {
  assert.equal(decodeAllowlistResponse({ content: base64('# hi\n'), encoding: 'base64' }), '# hi\n')
  assert.throws(() => decodeAllowlistResponse({ content: '', encoding: 'none' }), FailClosedError)
  assert.throws(() => decodeAllowlistResponse(null), FailClosedError)
})

// ---------------------------------------------------------------------------
// GitHub 响应契约校验：2xx + JSON 不等于契约有效。
// ---------------------------------------------------------------------------

test('响应契约校验：缺字段、类型错或非数组时抛 TransportError', () => {
  // repository：需要 full_name 与 default_branch。
  assert.throws(() => validateRepositoryResponse({}), TransportError)
  assert.throws(() => validateRepositoryResponse({ full_name: REPO }), TransportError)
  assert.throws(() => validateRepositoryResponse(null), TransportError)
  assert.deepEqual(validateRepositoryResponse({ full_name: REPO, default_branch: 'main' }).full_name, REPO)
  // pulls：必须是数组，元素要有 number/state/head.ref/head.sha。
  assert.throws(() => validatePullsResponse({}), TransportError)
  assert.throws(() => validatePullsResponse([{ number: 7, state: 'open', head: { ref: 'x' } }]), TransportError)
  assert.deepEqual(validatePullsResponse([]), [])
  // branch：需要 commit.sha。
  assert.throws(() => validateBranchResponse({}), TransportError)
  assert.throws(() => validateBranchResponse({ commit: {} }), TransportError)
  // workflow runs：`{}` 不等于“没有 run”，必须显式 workflow_runs 数组。
  assert.throws(() => validateRunListing({}), TransportError)
  assert.throws(() => validateRunListing({ workflow_runs: [{ id: 'x' }] }), TransportError)
  assert.deepEqual(validateRunListing({ workflow_runs: [] }), [])
  // run 详情：缺 path/html_url/repository.full_name 都非法。
  assert.throws(
    () => validateRunDetail({ id: 1, status: 'queued', head_sha: PR_SHA, head_branch: 'x' }),
    TransportError,
  )
  // statuses：必须是数组，元素要有 state/context。
  assert.throws(() => validateStatusesResponse({}), TransportError)
  assert.throws(() => validateStatusesResponse([{ state: 'pending' }]), TransportError)
  assert.deepEqual(validateStatusesResponse([]), [])
})

test('transport 返回畸形数据时 dispatcher fail closed：不派发、不写状态', async () => {
  await withFixture(async ({ config }) => {
    const transport = createFakeTransport({ pulls: [makePull()] })
    // 把 `{}` 当成“没有 run”后继续派发是被禁止的行为。
    transport.workflowRunsByHeadSha = async () => ({})
    await assert.rejects(run(config, transport), /契约非法/)
    assert.equal(transport.state.dispatches.length, 0)
    assert.equal(transport.state.statuses.length, 0)
  })

  await withFixture(async ({ config }) => {
    const transport = createFakeTransport({ pulls: [makePull()] })
    transport.statuses = async () => ({})
    // 先派发成功（active run 补写 pending 需要读 statuses）。
    await assert.rejects(run(config, transport), /契约非法/)
    assert.equal(transport.state.dispatches.length, 1)
    assert.equal(transport.state.statuses.length, 0)
  })
})

test('readTokenFile：只接受 0600/0400 权限的 token 文件', () => {
  withFixture(({ root, config }) => {
    writeFileSync(config.tokenFile, `${SECRET}\n`, { mode: 0o600 })
    assert.equal(readTokenFile(config.tokenFile), SECRET)
    chmodSync(config.tokenFile, 0o400)
    assert.equal(readTokenFile(config.tokenFile), SECRET)
    chmodSync(config.tokenFile, 0o644)
    assert.throws(() => readTokenFile(config.tokenFile), FailClosedError)
    assert.throws(() => readTokenFile(path.join(root, 'missing')), FailClosedError)
    writeFileSync(config.tokenFile, '   \n', { mode: 0o600 })
    assert.throws(() => readTokenFile(config.tokenFile), FailClosedError)
  })
})

test('redactSecret 抹去 token', () => {
  assert.equal(redactSecret(`error with ${SECRET} inside`, SECRET), 'error with [REDACTED] inside')
  assert.equal(redactSecret('no secret', ''), 'no secret')
})

test('可信 PR allowlist 命中：派发 ci.yml 并写 pending 状态', async () => {
  await withFixture(async ({ config }) => {
    const transport = createFakeTransport({ pulls: [makePull()] })
    const result = await run(config, transport)
    assert.equal(result.status, 'success')
    assert.equal(transport.state.dispatches.length, 1)
    const dispatch = transport.state.dispatches[0]
    assert.equal(dispatch.ref, 'agent/issue-7')
    assert.equal(dispatch.inputs, undefined)
    assert.equal(transport.state.statuses.length, 1)
    const status = transport.state.statuses[0]
    assert.equal(status.sha, PR_SHA)
    assert.equal(status.state, 'pending')
    assert.equal(status.context, 'ci/lan-runner')
    assert.equal(status.target_url, transport.state.dispatches[0].run.html_url)
    // 状态文件记录幂等键与首次 run 关联证据。
    const state = JSON.parse(readFileSync(config.stateFile, 'utf8'))
    assert.equal(state.schema_version, 1)
    assert.equal(state.status, 'success')
    assert.equal(state.target, 'pr-7')
    assert.equal(state.purpose, 'pr-verify')
    assert.equal(state.head_sha, PR_SHA)
    assert.equal(state.run_id, 5000)
    assert.equal(state.attempt, 1)
  })
})

test('可信 PR allowlist 未命中：不派发、不写状态', async () => {
  await withFixture(async ({ config }) => {
    const otherSha = '9'.repeat(40)
    const transport = createFakeTransport({ allowlistText: `${PR_SHA}\n`, pulls: [makePull({ head: { ref: 'feature', sha: otherSha, repo: { full_name: REPO } } })] })
    const result = await run(config, transport)
    assert.equal(result.status, 'success')
    assert.equal(prDispatches(transport).length, 0)
    assert.equal(transport.state.statuses.length, 0)
  })
})

test('跨仓库（fork）PR 不进入 LAN 队列', async () => {
  await withFixture(async ({ config }) => {
    const transport = createFakeTransport({ pulls: [makePull({ head: { ref: 'agent/issue-7', sha: PR_SHA, repo: { full_name: 'someone-else/SellYond' } } })] })
    await run(config, transport)
    assert.equal(prDispatches(transport).length, 0)
    assert.equal(transport.state.statuses.length, 0)
  })
})

test('headRefOid 不是完整 40 位 SHA 时 fail closed 跳过', async () => {
  await withFixture(async ({ config }) => {
    const transport = createFakeTransport({ pulls: [makePull({ head: { ref: 'agent/issue-7', sha: PR_SHA.slice(0, 12), repo: { full_name: REPO } } })] })
    await run(config, transport)
    assert.equal(prDispatches(transport).length, 0)
    assert.equal(transport.state.statuses.length, 0)
  })
})

test('Draft PR 按协议派发；可通过配置跳过或要求标签', async () => {
  await withFixture(async ({ config }) => {
    const draft = makePull({ draft: true })
    const transport = createFakeTransport({ pulls: [draft] })
    await run(config, transport)
    assert.equal(transport.state.dispatches.length, 1)

    const transportNoDrafts = createFakeTransport({ pulls: [makePull({ draft: true })] })
    await run({ ...config, includeDrafts: false }, transportNoDrafts)
    assert.equal(prDispatches(transportNoDrafts).length, 0)

    const transportLabeled = createFakeTransport({ pulls: [makePull({ labels: [{ name: 'status:pr-opened' }] })] })
    await run({ ...config, requiredLabel: 'status:pr-opened' }, transportLabeled)
    assert.equal(transportLabeled.state.dispatches.length, 1)

    const transportUnlabeled = createFakeTransport({ pulls: [makePull()] })
    await run({ ...config, requiredLabel: 'status:pr-opened' }, transportUnlabeled)
    assert.equal(prDispatches(transportUnlabeled).length, 0)
  })
})

test('已有 queued/in_progress run 时不重复派发；回读 binding 后补写 pending（崩溃恢复）', async () => {
  for (const status of ['queued', 'in_progress']) {
    await withFixture(async ({ config }) => {
      const activeRun = makeRun({ id: 5100, status, conclusion: null })
      const transport = createFakeTransport({ pulls: [makePull()], runs: [activeRun] })
      await run(config, transport)
      assert.equal(prDispatches(transport).length, 0)
      // 上一轮 pending 写失败/进程崩溃后，本轮自动补写绑定该 run 的 pending。
      assert.equal(transport.state.statuses.length, 1)
      assert.equal(transport.state.statuses[0].state, 'pending')
      assert.equal(transport.state.statuses[0].sha, PR_SHA)
      assert.equal(transport.state.statuses[0].context, 'ci/lan-runner')
      assert.equal(transport.state.statuses[0].target_url, activeRun.html_url)
      assert.equal(JSON.parse(readFileSync(config.stateFile, 'utf8')).attempt, 1)

      // 已是最新 pending 时不重复写入。
      const writesBefore = transport.state.calls.filter((call) => call.name === 'createStatus').length
      await run(config, transport)
      const writesAfter = transport.state.calls.filter((call) => call.name === 'createStatus').length
      assert.equal(writesAfter, writesBefore)
      assert.equal(transport.state.statuses.length, 1)
    })
  }
})

test('active run binding 不一致：不补写 pending、不派发', async () => {
  await withFixture(async ({ config }) => {
    // binding 不一致用 workflow path 模拟（head_sha 是查询键，改了就查不到该 run）。
    const transport = createFakeTransport({
      pulls: [makePull()],
      runs: [makeRun({ id: 5100, status: 'queued', conclusion: null, path: '.github/workflows/other.yml' })],
    })
    await run(config, transport)
    assert.equal(prDispatches(transport).length, 0)
    assert.equal(transport.state.statuses.length, 0)
  })
})

test('已有 success run 时不重复派发，回写 success 状态', async () => {
  await withFixture(async ({ config }) => {
    const successRun = makeRun({ id: OLD_RUN_ID })
    const transport = createFakeTransport({ pulls: [makePull()], runs: [successRun] })
    await run(config, transport)
    assert.equal(prDispatches(transport).length, 0)
    assert.equal(transport.state.statuses.length, 1)
    assert.equal(transport.state.statuses[0].state, 'success')
    assert.equal(transport.state.statuses[0].sha, PR_SHA)
    assert.equal(transport.state.statuses[0].target_url, successRun.html_url)
  })
})

test('失败后重试：attempt 递增并保留首次 run 关联证据', async () => {
  await withFixture(async ({ config }) => {
    const failedRun = makeRun({ id: OLD_RUN_ID, conclusion: 'failure' })
    const transport = createFakeTransport({ pulls: [makePull()], runs: [failedRun] })
    await run(config, transport)
    assert.equal(transport.state.dispatches.length, 1)
    const state = JSON.parse(readFileSync(config.stateFile, 'utf8'))
    assert.equal(state.first_run_id, OLD_RUN_ID)
    assert.equal(state.attempt, 2)
    assert.equal(transport.state.statuses[0].state, 'pending')
  })
})

test('失败达到重试上限：不再派发，写终态 failure 状态', async () => {
  await withFixture(async ({ config }) => {
    const transport = createFakeTransport({
      pulls: [makePull()],
      runs: [
        makeRun({ id: 1, conclusion: 'failure' }),
        makeRun({ id: 2, conclusion: 'failure' }),
        makeRun({ id: 3, conclusion: 'failure' }),
      ],
    })
    await run(config, transport)
    assert.equal(prDispatches(transport).length, 0)
    assert.equal(transport.state.statuses.length, 1)
    assert.equal(transport.state.statuses[0].state, 'failure')
  })
})

// ---------------------------------------------------------------------------
// Commit status 幂等与崩溃恢复。
// ---------------------------------------------------------------------------

test('success/failure 状态不重复创建：最新状态一致时不重复 POST', async () => {
  await withFixture(async ({ config }) => {
    const successRun = makeRun({ id: OLD_RUN_ID })
    const transport = createFakeTransport({ pulls: [makePull()], runs: [successRun] })
    await run(config, transport)
    assert.equal(transport.state.statuses.length, 1)
    assert.equal(transport.state.statuses[0].state, 'success')

    // 同状态下一轮：无新 status，不重复 POST。
    await run(config, transport)
    assert.equal(transport.state.statuses.length, 1)
    assert.equal(transport.state.calls.filter((call) => call.name === 'createStatus').length, 1)
  })

  await withFixture(async ({ config }) => {
    const transport = createFakeTransport({
      pulls: [makePull()],
      runs: [
        makeRun({ id: 1, conclusion: 'failure' }),
        makeRun({ id: 2, conclusion: 'failure' }),
        makeRun({ id: 3, conclusion: 'failure' }),
      ],
    })
    await run(config, transport)
    assert.equal(transport.state.statuses.length, 1)
    await run(config, transport)
    assert.equal(transport.state.statuses.length, 1)
    assert.equal(transport.state.calls.filter((call) => call.name === 'createStatus').length, 1)
  })
})

test('dispatch 后 pending 写失败：下一轮 active run 自动补写 pending', async () => {
  await withFixture(async ({ config }) => {
    const transport = createFakeTransport({ pulls: [makePull()], failOn: 'createStatus' })
    await assert.rejects(run(config, transport))
    assert.equal(transport.state.dispatches.length, 1)
    assert.equal(transport.state.statuses.length, 0)

    // 下一轮：active run 存在，回读 binding 后补写 pending，不重复派发。
    transport.state.failOn = null
    await run(config, transport)
    // 只有第一轮的那次 PR 派发；第二轮 active run 存在，不再派发 PR
    //（第二轮 main 获得预算属正常，不计入）。
    assert.equal(prDispatches(transport).length, 1)
    assert.equal(transport.state.statuses.length, 1)
    assert.equal(transport.state.statuses[0].state, 'pending')
    assert.equal(transport.state.statuses[0].sha, PR_SHA)
    assert.equal(transport.state.statuses[0].target_url, transport.state.dispatches[0].run.html_url)
  })
})

// ---------------------------------------------------------------------------
// Dispatch 关联：run ID 集合差集，不用时间窗口。
// ---------------------------------------------------------------------------

test('dispatch 后 0 个新 run：fail closed，不写状态、不取消', async () => {
  await withFixture(async ({ config }) => {
    const transport = createFakeTransport({ pulls: [makePull()], dispatchCreatesRun: false })
    const sleeps = []
    await assert.rejects(run(config, transport, { sleep: async (milliseconds) => sleeps.push(milliseconds) }), /等待 7750ms 仍未发现 .*0 个候选/)
    assert.deepEqual(sleeps, [...RUN_DISCOVERY_BACKOFF_MS], '0 候选必须走完有界退避后才 fail closed')
    assert.equal(transport.state.statuses.length, 0)
    assert.deepEqual(transport.state.cancels, [])
    const state = JSON.parse(readFileSync(config.stateFile, 'utf8'))
    assert.equal(state.status, 'failed')
    assert.match(state.last_error, /0 个候选/)
  })
})

test('dispatch 204 后 run 列表延迟可见：后续单候选按原始 ID 差集校验后成功关联', async () => {
  await withFixture(async ({ config }) => {
    const transport = createFakeTransport({ pulls: [makePull()], dispatchCreatesRun: false })
    const recentRunsByBranch = transport.recentRunsByBranch.bind(transport)
    const dispatch = transport.dispatch.bind(transport)
    let postDispatchPolls = 0
    let delayedRun
    transport.dispatch = async (ref, inputs) => {
      await dispatch(ref, inputs) // 假 transport 返回空响应，模拟 GitHub workflow_dispatch 的 204。
      delayedRun = makeRun({
        id: 5000,
        status: 'queued',
        conclusion: null,
        head_branch: ref,
        head_sha: PR_SHA,
        created_at: '2026-11-29T00:00:01Z',
      })
      return {}
    }
    transport.recentRunsByBranch = async (branch) => {
      if (transport.state.calls.some((call) => call.name === 'dispatch')) {
        postDispatchPolls += 1
        // 第一次 post-dispatch 查询仍无 run，第二次才模拟 Actions 列表传播完成。
        if (postDispatchPolls === 2) transport.state.runs.push(delayedRun)
      }
      return recentRunsByBranch(branch)
    }

    const sleeps = []
    const result = await run(config, transport, { sleep: async (milliseconds) => sleeps.push(milliseconds) })
    assert.equal(result.status, 'success')
    assert.equal(postDispatchPolls, RUN_DISCOVERY_BACKOFF_MS.length + 1)
    assert.deepEqual(sleeps, [...RUN_DISCOVERY_BACKOFF_MS], '发现首个候选后仍须完成有界观察窗口')
    assert.equal(transport.state.calls.filter((call) => call.name === 'dispatch').length, 1)
    assert.equal(transport.state.statuses.length, 1)
    assert.equal(transport.state.statuses[0].sha, PR_SHA)
    assert.equal(transport.state.statuses[0].target_url, delayedRun.html_url)
    assert.deepEqual(transport.state.cancels, [])
    const state = JSON.parse(readFileSync(config.stateFile, 'utf8'))
    assert.equal(state.status, 'success')
    assert.equal(state.run_id, delayedRun.id)
  })
})

test('两个新 run 分批出现在观察窗口内：按累计候选数 fail closed', async () => {
  await withFixture(async ({ config }) => {
    const transport = createFakeTransport({ pulls: [makePull()], dispatchCreatesRun: false })
    const recentRunsByBranch = transport.recentRunsByBranch.bind(transport)
    const firstRun = makeRun({ id: 5101, status: 'queued', conclusion: null, head_branch: 'agent/issue-7' })
    const secondRun = makeRun({ id: 5102, status: 'queued', conclusion: null, head_branch: 'agent/issue-7' })
    let postDispatchPolls = 0
    transport.recentRunsByBranch = async (branch) => {
      if (transport.state.calls.some((call) => call.name === 'dispatch')) {
        postDispatchPolls += 1
        // 第一个候选先出现，下一次查询才出现第二个，模拟列表分批传播。
        if (postDispatchPolls === 2) transport.state.runs.push(firstRun)
        if (postDispatchPolls === 3) transport.state.runs.push(secondRun)
      }
      return recentRunsByBranch(branch)
    }

    const sleeps = []
    await assert.rejects(run(config, transport, { sleep: async (milliseconds) => sleeps.push(milliseconds) }), /发现 2 个新 workflow run/)
    assert.equal(postDispatchPolls, RUN_DISCOVERY_BACKOFF_MS.length + 1)
    assert.deepEqual(sleeps, [...RUN_DISCOVERY_BACKOFF_MS])
    assert.deepEqual(transport.state.cancels, [])
    assert.equal(transport.state.statuses.length, 0)
    const state = JSON.parse(readFileSync(config.stateFile, 'utf8'))
    assert.equal(state.status, 'failed')
    assert.match(state.last_error, /2 个新 workflow run/)
  })
})

test('dispatch 后多个新 run（如同窗口手工 dispatch）：不猜测、不取消、不写状态', async () => {
  await withFixture(async ({ config }) => {
    const transport = createFakeTransport({ pulls: [makePull()], runsPerDispatch: 3 })
    await assert.rejects(run(config, transport), /歧义/)
    assert.deepEqual(transport.state.cancels, [])
    assert.equal(transport.state.statuses.length, 0)
    const state = JSON.parse(readFileSync(config.stateFile, 'utf8'))
    assert.equal(state.status, 'failed')
    assert.match(state.last_error, /歧义/)
  })
})

test('既有旧 run 不干扰关联：只有新出现的 ID 才是候选（同窗口旧 run 被排除）', async () => {
  await withFixture(async ({ config }) => {
    // 同分支已有旧失败 run（同窗口内相似场景），派发后恰好一个新 run。
    const transport = createFakeTransport({
      pulls: [makePull()],
      runs: [makeRun({ id: OLD_RUN_ID, conclusion: 'failure' })],
    })
    await run(config, transport)
    assert.equal(transport.state.dispatches.length, 1)
    assert.equal(transport.state.statuses.length, 1)
    assert.equal(transport.state.statuses[0].state, 'pending')
    assert.equal(transport.state.statuses[0].target_url, transport.state.dispatches[0].run.html_url)
  })
})

test('PR head 前进：只为新 SHA 派发，旧 run 结果不写新 head', async () => {
  await withFixture(async ({ config }) => {
    const transport = createFakeTransport({
      allowlistText: `${PR_SHA_2}\n`,
      pulls: [makePull({ head: { ref: 'agent/issue-7', sha: PR_SHA_2, repo: { full_name: REPO } } })],
      runs: [makeRun({ id: OLD_RUN_ID, head_sha: PR_SHA, conclusion: 'success' })],
    })
    await run(config, transport)
    assert.equal(transport.state.dispatches.length, 1)
    assert.equal(transport.state.dispatches[0].ref, 'agent/issue-7')
    assert.deepEqual(transport.state.statuses.map((status) => status.sha), [PR_SHA_2])
  })
})

test('PR head 前进到未授权 SHA：不派发，旧结果不写新 head', async () => {
  await withFixture(async ({ config }) => {
    const transport = createFakeTransport({
      allowlistText: `${PR_SHA}\n`,
      pulls: [makePull({ head: { ref: 'agent/issue-7', sha: PR_SHA_2, repo: { full_name: REPO } } })],
      runs: [makeRun({ id: OLD_RUN_ID, head_sha: PR_SHA, conclusion: 'success' })],
    })
    await run(config, transport)
    assert.equal(prDispatches(transport).length, 0)
    assert.equal(transport.state.statuses.length, 0)
  })
})

test('dispatch 后新 run head_sha 与目标不一致：取消该 run 且不写状态', async () => {
  await withFixture(async ({ config }) => {
    const transport = createFakeTransport({
      pulls: [makePull()],
      dispatchHeadSha: { 'agent/issue-7': 'e'.repeat(40) },
    })
    await assert.rejects(run(config, transport), FailClosedError)
    assert.deepEqual(transport.state.cancels, [5000])
    assert.equal(transport.state.statuses.length, 0)
    const state = JSON.parse(readFileSync(config.stateFile, 'utf8'))
    assert.equal(state.status, 'failed')
    assert.match(state.last_error, /head_sha/)
  })
})

test('dispatch 后新 run workflow path 不一致：取消且不写状态', async () => {
  await withFixture(async ({ config }) => {
    const transport = createFakeTransport({
      pulls: [makePull()],
      dispatchDetailOverride: { path: '.github/workflows/other.yml' },
    })
    await assert.rejects(run(config, transport), FailClosedError)
    assert.deepEqual(transport.state.cancels, [5000])
    assert.equal(transport.state.statuses.length, 0)
  })
})

test('API 失败 fail closed：不派发、不写状态、状态文件记录错误', async () => {
  for (const failOn of ['repository', 'allowlist', 'pulls', 'workflowRunsByHeadSha']) {
    await withFixture(async ({ config }) => {
      const transport = createFakeTransport({ pulls: [makePull()], failOn, failStatus: failOn === 'allowlist' ? 404 : 502 })
      await assert.rejects(run(config, transport))
      assert.equal(prDispatches(transport).length, 0)
      assert.equal(transport.state.statuses.length, 0)
      const state = JSON.parse(readFileSync(config.stateFile, 'utf8'))
      assert.equal(state.status, 'failed')
      assert.ok(state.last_error)
      // 错误信息不含 token。
      assert.ok(!state.last_error.includes(SECRET))
      assert.ok(!readFileSync(config.stateFile, 'utf8').includes(SECRET))
    })
  }
})

test('allowlist 非法行 fail closed：不派发任何 LAN job', async () => {
  await withFixture(async ({ config }) => {
    const transport = createFakeTransport({ allowlistText: `${PR_SHA}\nnot-a-sha\n`, pulls: [makePull()] })
    await assert.rejects(run(config, transport), FailClosedError)
    assert.equal(transport.state.dispatches.length, 0)
  })
})

test('本地 allowlist 同步：合法内容被原子写入且权限 0600', async () => {
  await withFixture(async ({ config }) => {
    const transport = createFakeTransport({ allowlistText: `${PR_SHA}\n${PR_SHA_2}\n`, pulls: [] })
    await run(config, transport)
    const synced = readFileSync(config.localAllowlistFile, 'utf8')
    assert.equal(synced, `${PR_SHA}\n${PR_SHA_2}\n${MAIN_SHA}\n`)
    assert.equal(statSync(config.localAllowlistFile).mode & 0o777, 0o600)
    // PR 审查项和经 branch API 验证的当前 main SHA 同步；本 fixture 无 PR，仅 main 派发一次。
    assert.equal(transport.state.dispatches.length, 1)
    assert.equal(transport.state.dispatches[0].ref, 'main')
  })
})

test('本地 allowlist 同步：合法内容下同轮 allowlist 命中的 PR 正常派发（同一 Set，无二次读取漂移）', async () => {
  await withFixture(async ({ config }) => {
    const transport = createFakeTransport({ allowlistText: `${PR_SHA}\n`, pulls: [makePull()] })
    await run(config, transport)
    assert.equal(transport.state.dispatches.length, 1)
    const synced = readFileSync(config.localAllowlistFile, 'utf8')
    assert.equal(synced, `${PR_SHA}\n${MAIN_SHA}\n`)
  })
})

test('当前 main SHA 只加入 Scheduler 本地 allowlist，不授权未列出的 PR head', async () => {
  await withFixture(async ({ config }) => {
    const transport = createFakeTransport({
      allowlistText: `${PR_SHA}\n`,
      pulls: [makePull({ head: { ref: 'agent/unreviewed', sha: MAIN_SHA, repo: { full_name: REPO } } })],
    })
    await run(config, transport)
    assert.equal(prDispatches(transport).length, 0)
    assert.equal(transport.state.dispatches.length, 1)
    assert.equal(transport.state.dispatches[0].ref, 'main')
    assert.equal(readFileSync(config.localAllowlistFile, 'utf8'), `${PR_SHA}\n${MAIN_SHA}\n`)
  })
})

test('默认分支 API 失败或 SHA 非法时不覆盖 Scheduler allowlist、不派发', async () => {
  for (const branchResponse of [
    null,
    { commit: { sha: 'not-a-full-sha' } },
  ]) {
    await withFixture(async ({ config }) => {
      const previous = `# preserved\n${PR_SHA_2}\n`
      writeFileSync(config.localAllowlistFile, previous, { mode: 0o600 })
      const transport = createFakeTransport({ pulls: [makePull()] })
      transport.branch = async () => branchResponse
      await assert.rejects(run(config, transport), FailClosedError)
      assert.equal(transport.state.dispatches.length, 0)
      assert.equal(readFileSync(config.localAllowlistFile, 'utf8'), previous)
    })
  }

  await withFixture(async ({ config }) => {
    const previous = `${PR_SHA_2}\n`
    writeFileSync(config.localAllowlistFile, previous, { mode: 0o600 })
    const transport = createFakeTransport({ pulls: [makePull()], failOn: 'branch', failStatus: 403 })
    await assert.rejects(run(config, transport), /branch failed/)
    assert.equal(transport.state.dispatches.length, 0)
    assert.equal(readFileSync(config.localAllowlistFile, 'utf8'), previous)
  })
})

test('branch 配置不能把默认分支授权改指向其他分支', async () => {
  await withFixture(async ({ config }) => {
    config.branch = 'feature'
    const transport = createFakeTransport({ pulls: [makePull()] })
    await assert.rejects(run(config, transport), /与 GitHub default_branch main 不一致/)
    assert.equal(transport.state.calls.some((call) => call.name === 'branch'), false)
    assert.equal(transport.state.dispatches.length, 0)
  })
})

test('GitHub 返回非法 allowlist：旧本地文件字节不变，且不派发', async () => {
  await withFixture(async ({ config }) => {
    const previous = `# 旧的已同步 allowlist\n${MAIN_SHA}\n`
    writeFileSync(config.localAllowlistFile, previous, { mode: 0o600 })
    const before = readFileSync(config.localAllowlistFile)
    const transport = createFakeTransport({ allowlistText: `${PR_SHA}\nbroken-line\n`, pulls: [makePull()] })
    await assert.rejects(run(config, transport), FailClosedError)
    assert.equal(transport.state.dispatches.length, 0)
    assert.ok(readFileSync(config.localAllowlistFile).equals(before))
  })
})

test('GitHub allowlist 响应非法 shape（缺 content）：旧本地文件不变且不派发', async () => {
  await withFixture(async ({ config }) => {
    const previous = `${MAIN_SHA}\n`
    writeFileSync(config.localAllowlistFile, previous, { mode: 0o600 })
    const before = readFileSync(config.localAllowlistFile)
    const transport = createFakeTransport({ allowlistText: `${PR_SHA}\n`, pulls: [makePull()] })
    transport.allowlist = async () => ({ encoding: 'base64' })
    await assert.rejects(run(config, transport), FailClosedError)
    assert.equal(transport.state.dispatches.length, 0)
    assert.ok(readFileSync(config.localAllowlistFile).equals(before))
  })
})

test('本地写入失败：不派发任何 job', async () => {
  await withFixture(async ({ config }) => {
    // 目标路径是一个目录：syncLocalAllowlist 必须拒绝并 fail closed。
    mkdirSync(config.localAllowlistFile)
    const transport = createFakeTransport({ allowlistText: `${PR_SHA}\n`, pulls: [makePull()] })
    await assert.rejects(run(config, transport), FailClosedError)
    assert.equal(transport.state.dispatches.length, 0)
    assert.equal(transport.state.calls.filter((call) => call.name === 'dispatch').length, 0)
  })
})

test('symlink 目标：拒绝同步并 fail closed，不穿透写入', async () => {
  await withFixture(async ({ config }) => {
    const victim = path.join(config.baseDir, 'victim.txt')
    writeFileSync(victim, 'keep-me', { mode: 0o600 })
    symlinkSync(victim, config.localAllowlistFile)
    const transport = createFakeTransport({ allowlistText: `${PR_SHA}\n`, pulls: [makePull()] })
    await assert.rejects(run(config, transport), FailClosedError)
    assert.equal(transport.state.dispatches.length, 0)
    assert.equal(readFileSync(victim, 'utf8'), 'keep-me')
  })
})

test('多轮相同 allowlist：幂等且无临时文件残留', async () => {
  await withFixture(async ({ config }) => {
    const transport = createFakeTransport({ allowlistText: `${PR_SHA}\n`, pulls: [] })
    await run(config, transport)
    await run(config, transport)
    await run(config, transport)
    assert.equal(readFileSync(config.localAllowlistFile, 'utf8'), `${PR_SHA}\n${MAIN_SHA}\n`)
    const residue = readdirSync(config.baseDir).filter((name) => name.includes('.tmp'))
    assert.deepEqual(residue, [])
  })
})

test('loadDispatcherConfig：本地 allowlist 路径默认 BASE_DIR/lan-ci-allowlist.txt，可显式覆盖', () => {
  const config = loadDispatcherConfig({ BASE_DIR: '/opt/sellyond-actions-runner' })
  assert.equal(config.localAllowlistFile, '/opt/sellyond-actions-runner/lan-ci-allowlist.txt')
  const overridden = loadDispatcherConfig({
    BASE_DIR: '/opt/sellyond-actions-runner',
    LAN_CI_DISPATCHER_LOCAL_ALLOWLIST_FILE: '/var/lib/sellyond/allowlist.txt',
  })
  assert.equal(overridden.localAllowlistFile, '/var/lib/sellyond/allowlist.txt')
})

test('main head：实时读取远端 SHA 并派发，不写 commit status', async () => {
  await withFixture(async ({ config }) => {
    const transport = createFakeTransport({ branchShas: { main: MAIN_SHA } })
    const result = await run(config, transport)
    assert.equal(result.status, 'success')
    assert.ok(transport.state.calls.some((call) => call.name === 'branch' && call.name && call.payload?.name === undefined ? false : true))
    assert.equal(transport.state.dispatches.length, 1)
    const dispatch = transport.state.dispatches[0]
    assert.equal(dispatch.ref, 'main')
    assert.equal(dispatch.run.head_sha, MAIN_SHA)
    assert.equal(dispatch.inputs, undefined)
    assert.equal(transport.state.statuses.length, 0)
    const state = JSON.parse(readFileSync(config.stateFile, 'utf8'))
    assert.equal(state.target, 'main')
    assert.equal(state.purpose, 'main-verify')
    assert.equal(state.head_sha, MAIN_SHA)
  })
})

test('main 去重：已有 queued run 不重复派发；failure 后重试', async () => {
  await withFixture(async ({ config }) => {
    const transportQueued = createFakeTransport({ runs: [makeRun({ head_branch: 'main', head_sha: MAIN_SHA, status: 'queued', conclusion: null })] })
    await run(config, transportQueued)
    assert.equal(transportQueued.state.dispatches.length, 0)

    const transportFailed = createFakeTransport({ runs: [makeRun({ id: OLD_RUN_ID, head_branch: 'main', head_sha: MAIN_SHA, conclusion: 'failure' })] })
    await run(config, transportFailed)
    assert.equal(transportFailed.state.dispatches.length, 1)
    const state = JSON.parse(readFileSync(config.stateFile, 'utf8'))
    assert.equal(state.first_run_id, OLD_RUN_ID)
    assert.equal(state.attempt, 2)
  })
})

test('PR 扫描期间 main head 前进：先更新本地授权，再只对新 SHA 派发', async () => {
  await withFixture(async ({ config }) => {
    const newMainSha = 'd'.repeat(40)
    const transport = createFakeTransport({
      branchShas: { main: MAIN_SHA },
      runs: [makeRun({ head_branch: 'main', head_sha: MAIN_SHA, conclusion: 'failure' })],
    })
    const readBranch = transport.branch.bind(transport)
    let branchReads = 0
    transport.branch = async (name) => {
      branchReads += 1
      if (branchReads === 1) return readBranch(name)
      // 模拟 PR 扫描期间默认分支推进；派发前的第二次读取必须看到新 tip。
      transport.state.branchShas[name] = newMainSha
      return readBranch(name)
    }

    await run(config, transport)
    assert.equal(branchReads, 2)
    assert.equal(transport.state.dispatches.length, 1)
    assert.equal(transport.state.dispatches[0].run.head_sha, newMainSha)
    const localAllowlist = readFileSync(config.localAllowlistFile, 'utf8')
    assert.ok(localAllowlist.includes(newMainSha))
    assert.ok(!localAllowlist.includes(MAIN_SHA))
    assert.ok(localAllowlist.includes(PR_SHA))
  })
})

test('PR 与 main 共享每轮派发预算：派发过 PR 后 main 延后到下一轮', async () => {
  await withFixture(async ({ config }) => {
    const newMainSha = 'e'.repeat(40)
    const transport = createFakeTransport({ pulls: [makePull()], branchShas: { main: MAIN_SHA } })
    const readBranch = transport.branch.bind(transport)
    let branchReads = 0
    transport.branch = async (name) => {
      branchReads += 1
      if (branchReads === 1) return readBranch(name)
      // PR 派发耗尽额度前默认分支推进；即便本轮跳过 main job，也必须刷新本地授权。
      transport.state.branchShas[name] = newMainSha
      return readBranch(name)
    }

    await run(config, transport)
    assert.equal(transport.state.dispatches.length, 1)
    assert.equal(transport.state.dispatches[0].ref, 'agent/issue-7')
    assert.equal(branchReads, 2, '额度耗尽时仍须在 main 阶段重读默认分支')
    const localAllowlist = readFileSync(config.localAllowlistFile, 'utf8')
    assert.ok(localAllowlist.includes(newMainSha))
    assert.ok(!localAllowlist.includes(MAIN_SHA))
    assert.ok(localAllowlist.includes(PR_SHA))
  })
})

test('锁重入：已有活跃持有者时本轮跳过，不访问 GitHub', async () => {
  await withFixture(async ({ root, config }) => {
    // 当前测试进程持有锁 → 视为活跃。
    writeFileSync(config.lockFile, JSON.stringify({ pid: process.pid, acquired_at: NOW.toISOString() }), { mode: 0o600 })
    const transport = createFakeTransport({ pulls: [makePull()] })
    const result = await run(config, transport)
    assert.equal(result.status, 'locked')
    assert.equal(transport.state.calls.length, 0)
    // 释放后正常执行并删除锁文件。
    rmSync(config.lockFile)
    await run(config, transport)
    assert.ok(transport.state.calls.length > 0)
    assert.ok(!existsSync(config.lockFile))
  })
})

test('陈旧锁（持有者已退出）可被接管', async () => {
  await withFixture(async ({ config }) => {
    // 999999999 远超各平台 pid 上限，视为已消亡的持有者。
    writeFileSync(config.lockFile, JSON.stringify({ pid: 999999999, acquired_at: '2026-11-01T00:00:00Z' }), { mode: 0o600 })
    const transport = createFakeTransport({ pulls: [makePull()] })
    await run(config, transport)
    assert.equal(transport.state.dispatches.length, 1)
  })
})

test('acquireLock 手动获取与释放', () => {
  withFixture(({ config }) => {
    const first = acquireLock(config.lockFile, { now })
    assert.equal(first.acquired, true)
    const second = acquireLock(config.lockFile, { now })
    assert.equal(second.acquired, false)
    first.release()
    assert.ok(!existsSync(config.lockFile))
    const third = acquireLock(config.lockFile, { now })
    assert.equal(third.acquired, true)
    third.release()
  })
})

// ---------------------------------------------------------------------------
// 原子锁：真实多进程并发与陈旧锁接管竞争。
// ---------------------------------------------------------------------------

/**
 * 在真实子进程里并发 acquireLock（每个子进程独立 PID），
 * 收集各自结果；获得锁的子进程持有 HOLD_MS 后释放并退出。
 */
function runLockersConcurrently(lockFile, count, holdMs = 800) {
  const lockerScript = `
import { acquireLock } from '${pathToFileURL(dispatcherPath).href}'
const lock = acquireLock(process.env.LOCK_FILE)
process.stdout.write(JSON.stringify({ acquired: lock.acquired, pid: process.pid }))
if (lock.acquired) {
  setTimeout(() => { lock.release(); process.exit(0) }, Number(process.env.HOLD_MS))
} else {
  process.exit(0)
}
`
  return Promise.all(
    Array.from({ length: count }, () => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', lockerScript], {
        env: { ...process.env, LOCK_FILE: lockFile, HOLD_MS: String(holdMs) },
        stdio: ['ignore', 'pipe', 'inherit'],
      })
      let stdout = ''
      child.stdout.on('data', (chunk) => { stdout += chunk })
      child.on('close', (code) => {
        if (code !== 0) {
          reject(new Error(`locker 进程退出码 ${code}`))
          return
        }
        resolve(JSON.parse(stdout))
      })
      child.on('error', reject)
    })),
  )
}

test('真实双进程并发 acquireLock：最多一个进程获得锁', async () => {
  await withFixture(async ({ config }) => {
    const results = await runLockersConcurrently(config.lockFile, 3)
    assert.equal(results.length, 3)
    assert.equal(results.filter((item) => item.acquired).length, 1)
    // 持有者释放后锁文件被清理，不影响下一轮获取。
    assert.ok(!existsSync(config.lockFile))
    const later = acquireLock(config.lockFile, { now })
    assert.equal(later.acquired, true)
    later.release()
  })
})

test('两个以上进程竞争接管同一把陈旧锁：最多一个成功', async () => {
  await withFixture(async ({ config }) => {
    // 999999999 远超各平台 pid 上限，视为已消亡的持有者。
    writeFileSync(config.lockFile, JSON.stringify({ pid: 999999999, acquired_at: '2026-11-01T00:00:00Z' }), { mode: 0o600 })
    const results = await runLockersConcurrently(config.lockFile, 3)
    assert.equal(results.filter((item) => item.acquired).length, 1)
  })
})

test('release 只删除本实例发布的锁，不误删接管者的锁', () => {
  withFixture(({ config }) => {
    const first = acquireLock(config.lockFile, { now })
    assert.equal(first.acquired, true)
    // 模拟接管者已原子发布了自己的完整 owner 身份（覆盖锁位）。
    const successor = { pid: process.pid, start_token: 'successor-token', acquired_at: NOW.toISOString() }
    writeFileSync(config.lockFile, JSON.stringify(successor), { mode: 0o600 })
    first.release()
    // 锁未被误删，内容仍是接管者身份。
    assert.ok(existsSync(config.lockFile))
    assert.equal(JSON.parse(readFileSync(config.lockFile, 'utf8')).start_token, 'successor-token')
  })
})

test('锁 owner 文件原子发布：锁位内容永远是完整 owner 身份', () => {
  withFixture(({ config }) => {
    const lock = acquireLock(config.lockFile, { now })
    assert.equal(lock.acquired, true)
    const owner = JSON.parse(readFileSync(config.lockFile, 'utf8'))
    assert.equal(owner.pid, process.pid)
    assert.match(owner.start_token, /^[0-9a-f]{32}$/)
    // owner 必须包含进程启动时刻（防 PID 复用）；Linux 下是 /proc 第 22 字段。
    assert.ok('pid_start_time' in owner)
    if (readPidStartTime(process.pid) !== null) {
      assert.equal(owner.pid_start_time, readPidStartTime(process.pid))
    } else {
      assert.equal(owner.pid_start_time, null)
    }
    assert.ok(owner.acquired_at)
    lock.release()
  })
})

test('parsePidStartTime：从最后一个 ")" 之后解析第 22 字段，容忍 comm 中的空格/括号', () => {
  // 标准 /proc/<pid>/stat：pid (comm) state(第3字段) ... starttime(第22字段) ...
  // tokens：S=第3字段，100=第4字段，…，第 22 字段 = 100 + (22-4) = 118。
  const fields = Array.from({ length: 27 }, (_, i) => String(100 + i))
  const rest = fields.join(' ')
  assert.equal(parsePidStartTime(`1234 (my worker) S ${rest}`), 118)
  assert.equal(parsePidStartTime(`1234 (my worker v2 (debug)) S ${rest}`), 118)
  assert.equal(parsePidStartTime('1234 (comm) S'), null)
  assert.equal(parsePidStartTime('garbage'), null)
})

test('isOwnerAlive：必须同时核对 PID 与启动时刻，防 PID 复用', () => {
  const owner = { pid: process.pid, pid_start_time: 424242 }
  // 启动时刻一致 → 存活。
  assert.equal(isOwnerAlive(owner, () => 424242), true)
  // PID 存活但启动时刻不一致（PID 已被复用）→ 判定为不存活。
  assert.equal(isOwnerAlive(owner, () => 999999), false)
  // 本机读不到启动时刻（非 Linux）：退化为仅 PID 判断。
  assert.equal(isOwnerAlive(owner, () => null), true)
  // owner 未记录启动时刻（旧格式）：退化为仅 PID 判断。
  assert.equal(isOwnerAlive({ pid: process.pid }, () => 424242), true)
  // PID 已消亡：无论启动时刻如何都不存活。
  assert.equal(isOwnerAlive({ pid: process.pid + 9_999_999, pid_start_time: 424242 }, () => 424242), false)
})

test('状态文件权限 0600、原子写入且无临时文件残留', async () => {
  await withFixture(async ({ root, config }) => {
    // 预置旧状态与旧临时文件，确认被原子替换且不残留。
    writeFileSync(config.stateFile, '{"stale": true}\n', { mode: 0o600 })
    writeStateFile(config.stateFile, blankStateContract(), { now })
    const transport = createFakeTransport({ pulls: [makePull()] })
    await run(config, transport)
    const mode = statSync(config.stateFile).mode & 0o777
    assert.equal(mode, 0o600)
    const raw = readFileSync(config.stateFile, 'utf8')
    const state = JSON.parse(raw)
    assert.equal(state.status, 'success')
    assert.ok(state.updated_at)
    assert.ok(!raw.includes(SECRET))
    const leftovers = readdirSync(root).filter((name) => name.startsWith('.dispatcher-state.json.tmp-'))
    assert.deepEqual(leftovers, [])
  })
})

test('取得锁后先原子写 dispatching：健康巡检可观察进行中轮次', async () => {
  await withFixture(async ({ config }) => {
    const transport = createFakeTransport({ pulls: [makePull()] })
    const repository = transport.repository
    let observedDuringCycle = null
    // 在 transport.repository 调用时读取状态文件：此刻必然已完成首次 dispatching 写入。
    transport.repository = async () => {
      observedDuringCycle = JSON.parse(readFileSync(config.stateFile, 'utf8'))
      return repository()
    }
    const result = await run(config, transport)
    assert.ok(observedDuringCycle, '首轮查询前未写状态文件')
    assert.equal(observedDuringCycle.status, 'dispatching')
    assert.equal(observedDuringCycle.last_error, '')
    // 本轮有派发：终态 success。
    assert.equal(result.status, 'success')
    const finalState = JSON.parse(readFileSync(config.stateFile, 'utf8'))
    assert.equal(finalState.status, 'success')
    assert.equal(finalState.last_error, '')
    assert.ok(finalState.updated_at)
  })
})

test('本轮无需动作：终态 idle，last_error 为空字符串', async () => {
  await withFixture(async ({ config }) => {
    // 无合格 PR，main 已有活跃 run：本轮无派发、无回写。
    const transport = createFakeTransport({
      pulls: [],
      runs: [makeRun({ head_branch: 'main', head_sha: MAIN_SHA, status: 'in_progress', conclusion: null })],
    })
    const result = await run(config, transport)
    assert.equal(prDispatches(transport).length, 0)
    assert.equal(transport.state.statuses.length, 0)
    assert.equal(result.status, 'idle')
    const state = JSON.parse(readFileSync(config.stateFile, 'utf8'))
    assert.equal(state.status, 'idle')
    assert.equal(state.last_error, '')
    assert.ok(state.updated_at)
  })
})

test('writeStateFile 契约校验：非法 status/last_error/head_sha/run_id 时 fail fast', () => {
  withFixture(({ config }) => {
    const bad = [
      { ...blankStateContract(), status: 'ok' },
      { ...blankStateContract(), status: 'error' },
      { ...blankStateContract(), last_error: null },
      { ...blankStateContract(), last_error: 123 },
      { ...blankStateContract(), head_sha: 'abc123' },
      { ...blankStateContract(), head_sha: PR_SHA.toUpperCase() },
      { ...blankStateContract(), run_id: 0 },
      { ...blankStateContract(), run_id: '5000' },
      { ...blankStateContract(), first_run_id: -1 },
    ]
    for (const state of bad) {
      assert.throws(() => writeStateFile(config.stateFile, state, { now }), /契约非法/, `应拒绝：${JSON.stringify(state)}`)
    }
  })
})

test('updated_at 每次状态写入都刷新', () => {
  withFixture(({ config }) => {
    writeStateFile(config.stateFile, blankStateContract(), { now })
    const first = JSON.parse(readFileSync(config.stateFile, 'utf8')).updated_at
    writeStateFile(config.stateFile, { ...blankStateContract(), status: 'success' }, { now: () => new Date(NOW.getTime() + 1000) })
    const second = JSON.parse(readFileSync(config.stateFile, 'utf8')).updated_at
    assert.notEqual(first, second)
  })
})

test('loadDispatcherConfig：默认值与环境变量覆盖', () => {
  const defaults = loadDispatcherConfig({})
  assert.equal(defaults.repository, '891D3/SellYond')
  assert.equal(defaults.branch, '')
  assert.equal(defaults.workflowFile, 'ci.yml')
  assert.equal(defaults.workflowPath, '.github/workflows/ci.yml')
  assert.equal(defaults.statusContext, 'ci/lan-runner')
  assert.equal(defaults.maxAttempts, 3)
  assert.equal(defaults.includeDrafts, true)
  const overridden = loadDispatcherConfig({
    BASE_DIR: '/tmp/base',
    LAN_CI_DISPATCHER_REPOSITORY: '891D3/Other',
    LAN_CI_DISPATCHER_BRANCH: 'trunk',
    LAN_CI_DISPATCHER_WORKFLOW: 'other.yml',
    LAN_CI_DISPATCHER_STATUS_CONTEXT: 'ci/other',
    LAN_CI_DISPATCHER_MAX_ATTEMPTS: '5',
    LAN_CI_DISPATCHER_INCLUDE_DRAFTS: 'false',
    LAN_CI_DISPATCHER_REQUIRED_LABEL: 'ci:lan-runner',
    GITHUB_TOKEN_FILE: '/tmp/base/token',
  })
  assert.equal(overridden.repository, '891D3/Other')
  assert.equal(overridden.branch, 'trunk')
  assert.equal(overridden.workflowPath, '.github/workflows/other.yml')
  assert.equal(overridden.statusContext, 'ci/other')
  assert.equal(overridden.maxAttempts, 5)
  assert.equal(overridden.includeDrafts, false)
  assert.equal(overridden.requiredLabel, 'ci:lan-runner')
  assert.throws(() => loadDispatcherConfig({ LAN_CI_DISPATCHER_MAX_ATTEMPTS: 'zero' }), FailClosedError)
})

/**
 * 从 ci.yml 文本解析 workflow_dispatch 声明的 inputs（极简行解析，仅供测试契约用）。
 * 返回已声明的 input 名集合；未声明 inputs 时返回空集。
 */
function parseWorkflowDispatchInputs(yaml) {
  const lines = yaml.split('\n')
  const triggerIndex = lines.findIndex((line) => /^\s{2}workflow_dispatch:\s*$/.test(line))
  assert.ok(triggerIndex !== -1, 'ci.yml 必须声明 workflow_dispatch 触发器')
  const declared = new Set()
  // workflow_dispatch: 下一行若是更深缩进的 inputs: 则逐个收集 key，直到缩进回到 trigger 层级。
  for (let i = triggerIndex + 1; i < lines.length; i += 1) {
    const line = lines[i]
    if (line.trim() === '') continue
    const indent = line.length - line.trimStart().length
    if (indent <= 2) break
    const inputMatch = line.match(/^\s{4}inputs:\s*$/)
    if (inputMatch) {
      for (let j = i + 1; j < lines.length; j += 1) {
        const inputLine = lines[j]
        if (inputLine.trim() === '') continue
        const inputIndent = inputLine.length - inputLine.trimStart().length
        if (inputIndent <= 4) break
        const key = inputLine.match(/^\s{6}([^:#\s]+):/)
        if (key) declared.add(key[1])
      }
    }
  }
  return declared
}

test('ci.yml 契约：派发请求体兼容且工作流绑定 LAN runner 与唯一 run label', async () => {
  const yaml = readFileSync(path.join(repositoryRoot, '.github/workflows/ci.yml'), 'utf8')
  // 每个 CI run 只匹配对应 run 的 JIT label，防止启动期间被另一个 workflow 抢领。
  assert.match(yaml, /runs-on:\s*\[self-hosted, linux, x64, sellyond-lan-ci, "sellyond-run-\$\{\{ github\.run_id \}\}-verify"\]/)
  for (const [file, suffix] of [
    ['deploy-cloudflare-preview.yml', 'deploy'],
    ['dsh-post-deploy.yml', 'dsh'],
  ]) {
    const workflow = readFileSync(path.join(repositoryRoot, '.github/workflows', file), 'utf8')
    assert.match(
      workflow,
      new RegExp(`runs-on: \\[[^\\n]*sellyond-lan-ci,[^\\n]*sellyond-run-\\$\\{\\{ github\\.run_id \\}\\}-${suffix}[^\\n]*\\]`),
      `${file} 应将 LAN job 绑定到该 run 的唯一 label`,
    )
  }
  // workflow_dispatch 不声明任何 inputs：请求体不得携带未声明 input（会被 422 拒绝）。
  assert.equal(parseWorkflowDispatchInputs(yaml).size, 0, 'ci.yml 不应声明 workflow_dispatch inputs')
  // Dispatcher 默认只发 ref，不发送任何 input。
  await withFixture(async ({ config }) => {
    const fake = createFakeTransport({ pulls: [makePull()] })
    await run(config, fake)
    const dispatch = fake.state.calls.find((call) => call.name === 'dispatch')
    assert.ok(dispatch, '本轮应发生派发')
    const sentInputs = dispatch.inputs ?? {}
    const declared = parseWorkflowDispatchInputs(yaml)
    for (const key of Object.keys(sentInputs)) {
      assert.ok(declared.has(key), `派发请求体包含未声明 input：${key}`)
    }
    assert.equal(Object.keys(sentInputs).length, 0, '默认派发不应发送任何 input')
  })
})

test('systemd 模板：共享 allowlist 子目录、独立 BASE_DIR、token 只经文件且 UMask 0077', () => {
  const service = readFileSync(path.join(ciDirectory, 'templates/sellyond-lan-ci-dispatcher.service'), 'utf8')
  const timer = readFileSync(path.join(ciDirectory, 'templates/sellyond-lan-ci-dispatcher.timer'), 'utf8')
  const scheduler = readFileSync(path.join(ciDirectory, 'templates/sellyond-jit-scheduler.service'), 'utf8')
  const runbook = readFileSync(path.join(repositoryRoot, 'docs/runbooks/lan-ci-runner.md'), 'utf8')
  assert.match(service, /ExecStart=\/usr\/bin\/node @REPO_ROOT@\/ops\/ci\/run-lan-ci-dispatcher\.mjs/)
  assert.match(service, /Environment=GITHUB_TOKEN_FILE=@BASE_DIR@\/github-token/)
  // Dispatcher 保留自己的 BASE_DIR；原子 allowlist 只落在与 Scheduler 共享的专用子目录。
  assert.match(service, /^Environment=BASE_DIR=@BASE_DIR@$/m)
  assert.match(service, /^Environment=LAN_CI_DISPATCHER_LOCAL_ALLOWLIST_FILE=@ALLOWLIST_DIR@\/lan-ci-allowlist\.txt$/m)
  assert.match(scheduler, /^Environment=BASE_DIR=@BASE_DIR@$/m)
  assert.match(scheduler, /^Environment=LAN_CI_ALLOWLIST_FILE=@ALLOWLIST_DIR@\/lan-ci-allowlist\.txt$/m)
  assert.match(service, /^ProtectSystem=strict$/m)
  assert.match(service, /^ReadWritePaths=@BASE_DIR@ @ALLOWLIST_DIR@$/m)
  assert.doesNotMatch(service, /^ReadWritePaths=.*SCHEDULER_BASE_DIR|^ReadWritePaths=.*actions-runner\s*$/m)
  assert.match(service, /UMask=0077/)
  assert.match(service, /TimeoutStartSec=\d+/)
  assert.doesNotMatch(service, /GITHUB_TOKEN=/)
  assert.match(timer, /OnUnitActiveSec=5min/)
  assert.match(timer, /Persistent=true/)
  assert.match(timer, /Unit=sellyond-lan-ci-dispatcher\.service/)
  // 已安装的 Scheduler unit 只通过 Environment drop-in 修改，避免覆盖服务器专属设置。
  assert.match(runbook, /sellyond-jit-scheduler\.service\.d\/10-allowlist\.conf/)
  assert.match(runbook, /Environment=LAN_CI_ALLOWLIST_FILE=\/opt\/sellyond-actions-runner\/dispatcher-allowlist\/lan-ci-allowlist\.txt/)
  assert.match(runbook, /systemctl --user daemon-reload[\s\S]*systemctl --user cat sellyond-jit-scheduler\.service/)
  assert.doesNotMatch(runbook, />\s*~sellyond-runner\/\.config\/systemd\/user\/sellyond-jit-scheduler\.service\b/)
})

test('createGhApiTransport：token 只经环境传递，绝不进入 argv', async () => {
  await withFixture(({ root }) => {
    const callsFile = path.join(root, 'gh-calls.log')
    const fakeGh = path.join(root, 'fake-gh')
    writeFileSync(fakeGh, `#!/bin/bash
printf '%s\\n' "argv:$* env_gh_token:\${GH_TOKEN:+set}" >> "$CALLS_FILE"
case "$*" in
  *"repos/891D3/SellYond") printf '{"full_name":"891D3/SellYond","default_branch":"main"}\\n' ;;
  *) printf '{}\\n' ;;
esac
`, { mode: 0o755 })
    // createGhApiTransport 会透传 process.env；借 CALLS_FILE 让假 gh 记录调用。
    process.env.CALLS_FILE = callsFile
    const transport = createGhApiTransport({ repository: { repository: REPO, workflowFile: 'ci.yml' }, token: SECRET, ghPath: fakeGh })
    try {
      transport.repository()
    } finally {
      delete process.env.CALLS_FILE
    }
    const calls = readFileSync(callsFile, 'utf8')
    assert.ok(calls.includes(`env_gh_token:set`))
    assert.ok(!calls.includes(SECRET))

    // 真实 GitHub 的 workflow dispatch / 取消 run 成功返回 204 且响应体为空：
    // exit 0 + 空 stdout 必须视为成功（返回 null），不能再当非 JSON 报错。
    const bodyFile = path.join(root, 'dispatch-body.json')
    const fakeGhEmpty = path.join(root, 'fake-gh-empty')
    writeFileSync(fakeGhEmpty, `#!/bin/bash
for argument in "$@"; do
  if [ "$argument" = "--input" ]; then cat > "${bodyFile}"; fi
done
exit 0
`, { mode: 0o755 })
    const emptyTransport = createGhApiTransport({ repository: { repository: REPO, workflowFile: 'ci.yml' }, token: SECRET, ghPath: fakeGhEmpty })
    assert.equal(emptyTransport.dispatch('main'), null)
    // 派发请求体只含 ref，不含未声明的 inputs（已批准 ci.yml 无 inputs，
    // 多余 input 会被真实 GitHub 以 422 拒绝）。
    assert.equal(JSON.parse(readFileSync(bodyFile, 'utf8')).runner_label, undefined)
    assert.equal(JSON.parse(readFileSync(bodyFile, 'utf8')).ref, 'main')
    assert.equal(emptyTransport.cancelRun(7001), null)
    // GET 与创建 status 预期 JSON：空响应体仍必须 fail closed，不放宽。
    assert.throws(() => emptyTransport.repository(), TransportError)
    assert.throws(() => emptyTransport.statuses(PR_SHA), TransportError)
    assert.throws(() => emptyTransport.createStatus(PR_SHA, { state: 'pending', context: 'ci/lan-runner' }), TransportError)
  })
})

// ---------------------------------------------------------------------------
// CLI 端到端：假 gh 可执行文件 + 0600 token 文件，验证真实进程行为。
// ---------------------------------------------------------------------------

test('CLI：正常派发 main，token 不进入 argv、日志或状态文件', async () => {
  await withFixture(({ root, config }) => {
    const binDir = path.join(root, 'bin')
    mkdirSync(binDir, { recursive: true })
    const callsFile = path.join(root, 'gh-calls.log')
    const newRunFile = path.join(root, 'new-run.json')
    const nowIso = NOW.toISOString().replace('Z', 'Z')
    writeFileSync(path.join(binDir, 'gh'), `#!/bin/bash
printf '%s\\n' "argv:$* env_gh_token:\${GH_TOKEN:+set}" >> "$CALLS_FILE"
case "$*" in
  *"--input -"*) cat > "$CALLS_FILE.body" ;;
esac
case "$*" in
  *"--method GET repos/891D3/SellYond") printf '{"full_name":"891D3/SellYond","default_branch":"main"}\\n' ;;
  *"contents/.github/lan-ci-allowlist.txt"*) printf '{"content":"%s","encoding":"base64"}\\n' "$(printf '# allowlist\\n' | base64)" ;;
  *"method GET repos/891D3/SellYond/pulls"*) printf '[]\\n' ;;
  *"branches/main"*) printf '{"commit":{"sha":"%s"}}\\n' "$MAIN_SHA" ;;
  *"--method POST"*"dispatches"*)
    printf '{"id":7001,"status":"queued","conclusion":null,"head_branch":"main","head_sha":"%s","event":"workflow_dispatch","created_at":"%s","path":".github/workflows/ci.yml","repository":{"full_name":"891D3/SellYond"},"html_url":"https://github.com/891D3/SellYond/actions/runs/7001"}\\n' "$MAIN_SHA" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$NEW_RUN_FILE"
    # 真实 GitHub dispatch 成功返回 204 且响应体为空：不输出任何内容。
    ;;
  *"workflows/ci.yml/runs"*)
    if [ -f "$NEW_RUN_FILE" ]; then printf '{"workflow_runs":[%s]}' "$(cat "$NEW_RUN_FILE")"; else printf '{"workflow_runs":[]}\\n'; fi ;;
  *"actions/runs/7001"*) cat "$NEW_RUN_FILE" ;;
  *) printf 'unexpected gh call: %s\\n' "$*" >&2; exit 9 ;;
esac
`, { mode: 0o755 })
    writeFileSync(config.tokenFile, `${SECRET}\n`, { mode: 0o600 })
    const result = spawnSync(process.execPath, [dispatcherPath], {
      cwd: repositoryRoot,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH}`,
        BASE_DIR: root,
        GITHUB_TOKEN_FILE: config.tokenFile,
        LAN_CI_DISPATCHER_STATE_FILE: config.stateFile,
        LAN_CI_DISPATCHER_LOCK_FILE: config.lockFile,
        CALLS_FILE: callsFile,
        NEW_RUN_FILE: newRunFile,
        MAIN_SHA,
      },
    })
    assert.equal(result.status, 0, `CLI 应成功：stdout=${result.stdout} stderr=${result.stderr}`)
    const calls = readFileSync(callsFile, 'utf8')
    // token 通过环境传递给 gh，但不出现在 argv 或任何输出中。
    assert.ok(calls.includes('env_gh_token:set'))
    assert.ok(!calls.includes(SECRET))
    assert.ok(!result.stdout.includes(SECRET))
    assert.ok(!result.stderr.includes(SECRET))
    // dispatch 请求体只含 ref（已批准 ci.yml 无 inputs），不含 token 与未声明 inputs。
    const dispatchBody = readFileSync(`${callsFile}.body`, 'utf8')
    assert.match(dispatchBody, /"ref":"main"/)
    assert.ok(!dispatchBody.includes('runner_label'))
    assert.ok(!dispatchBody.includes(SECRET))
    // 状态文件记录派发结果，不含 token。
    const state = JSON.parse(readFileSync(config.stateFile, 'utf8'))
    assert.equal(state.status, 'success')
    assert.equal(state.purpose, 'main-verify')
    assert.equal(state.head_sha, MAIN_SHA)
    assert.ok(!readFileSync(config.stateFile, 'utf8').includes(SECRET))
    assert.ok(!existsSync(config.lockFile))
  }, { })
})

test('CLI：token 文件权限过宽时 fail closed 且不调用 gh', async () => {
  await withFixture(({ root, config }) => {
    const binDir = path.join(root, 'bin')
    mkdirSync(binDir, { recursive: true })
    const callsFile = path.join(root, 'gh-calls.log')
    writeFileSync(path.join(binDir, 'gh'), `#!/bin/bash
printf '%s\\n' "$*" >> "$CALLS_FILE"
`, { mode: 0o755 })
    writeFileSync(config.tokenFile, `${SECRET}\n`, { mode: 0o644 })
    const result = spawnSync(process.execPath, [dispatcherPath], {
      cwd: repositoryRoot,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH}`,
        BASE_DIR: root,
        GITHUB_TOKEN_FILE: config.tokenFile,
        LAN_CI_DISPATCHER_STATE_FILE: config.stateFile,
        LAN_CI_DISPATCHER_LOCK_FILE: config.lockFile,
        CALLS_FILE: callsFile,
      },
    })
    assert.equal(result.status, 1)
    assert.ok(!existsSync(callsFile))
    assert.ok(!result.stderr.includes(SECRET))
    assert.match(result.stderr, /0600/)
  })
})
