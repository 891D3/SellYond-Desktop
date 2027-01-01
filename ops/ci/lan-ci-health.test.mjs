import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const testDirectory = dirname(fileURLToPath(import.meta.url))
const repositoryRoot = resolve(testDirectory, '../..')
const checker = resolve(testDirectory, 'check-lan-ci-health.sh')
const reporter = resolve(testDirectory, 'report-lan-ci-health.mjs')
const sha = 'a'.repeat(40)
const marker = '<!-- sellyond-lan-ci-health-keys: host-disk -->'
const safeSecret = 'fixture-secret-value'
const quietHealthyOutput = /^LAN CI healthy: [^\n]+\n$/

function schedulerState(overrides = {}, baseDir = '/fixture') {
  const now = new Date().toISOString()
  return {
    schema_version: 1,
    repository: '891D3/SellYond',
    status: 'idle',
    run_id: null,
    job_id: null,
    runner_id: null,
    runner_name: '',
    claimed_at: now,
    heartbeat_at: now,
    updated_at: now,
    instance_dir: '',
    last_error: '',
    ...overrides,
  }
}

// Dispatcher 状态契约：每个 timer 周期都重写 updated_at（空闲也写），字段见 check-lan-ci-health.sh 头部注释。
function dispatcherState(overrides = {}) {
  const now = new Date().toISOString()
  return {
    schema_version: 1,
    updated_at: now,
    status: 'idle',
    target: '',
    purpose: '',
    head_sha: '',
    run_id: null,
    first_run_id: null,
    attempt: 0,
    last_error: '',
    ...overrides,
  }
}

// dispatcher.lock owner 契约：JSON 对象，字段 pid/start_token/pid_start_time/acquired_at，
// 通过原子 link 发布。fixture 同时写假 /proc/<pid>/cmdline 与 /proc/<pid>/stat（第 22 字段 starttime）。
function dispatcherLockOwner(pid, { startToken, pidStartTime, acquiredAt } = {}) {
  return {
    pid,
    start_token: startToken ?? `token-${pid}`,
    pid_start_time: pidStartTime ?? 987654,
    acquired_at: acquiredAt ?? new Date().toISOString(),
  }
}

// /proc/<pid>/stat：剥到最后一个 ')' 之后的第 20 列即第 22 字段 starttime。
function procStatLine(pid, startTime) {
  // 剩余字段从 state（第 3 字段）开始，starttime 是第 22 字段 = 剥离后第 20 列，前面恰有 18 个占位字段。
  return `${pid} (bash) S ${Array.from({ length: 18 }, () => '0').join(' ')} ${startTime} 0 0 0 0 0\n`
}

async function fixture(options = {}) {
  const directory = await mkdtemp(resolve(tmpdir(), 'sellyond-lan-health-test-'))
  const baseDir = resolve(directory, 'runner')
  const dispatcherBaseDir = resolve(directory, 'dispatcher')
  const stateDir = resolve(directory, 'state')
  const binDir = resolve(directory, 'bin')
  const logsDir = resolve(baseDir, 'logs')
  await mkdir(binDir, { recursive: true })
  await mkdir(logsDir, { recursive: true })
  await mkdir(dispatcherBaseDir, { recursive: true })
  await mkdir(stateDir, { recursive: true })
  await writeFile(resolve(directory, 'meminfo'), 'MemTotal: 8388608 kB\nMemAvailable: 4194304 kB\n')
  await writeFile(resolve(directory, 'kvm'), '')
  await writeFile(resolve(baseDir, 'ci-vm.lock'), '')
  await writeFile(resolve(baseDir, 'scheduler.lock'), '')
  // 两次 timer 之间 dispatcher.lock 通常不存在；需要时由具体测试用 setDispatcherLockOwner 写入。
  const schedulerService = resolve(directory, 'sellyond-jit-scheduler.service')
  const schedulerTimer = resolve(directory, 'sellyond-jit-scheduler.timer')
  const dispatcherService = resolve(directory, 'sellyond-lan-ci-dispatcher.service')
  const dispatcherTimer = resolve(directory, 'sellyond-lan-ci-dispatcher.timer')
  await writeFile(schedulerService, '[Service]\nExecStart=/bin/bash /fixture/scheduler.sh\n')
  await writeFile(schedulerTimer, '[Timer]\nOnBootSec=5min\nOnUnitActiveSec=5min\n')
  await writeFile(dispatcherService, '[Service]\nExecStart=/bin/bash /fixture/dispatcher.sh\n')
  await writeFile(dispatcherTimer, '[Timer]\nOnBootSec=2min\nOnUnitActiveSec=5min\n')
  await writeFile(resolve(directory, 'systemd.txt'), [
    'sellyond-jit-scheduler.service active running success',
    'sellyond-jit-scheduler.timer active waiting success',
    'sellyond-lan-ci-dispatcher.service inactive dead success',
    'sellyond-lan-ci-dispatcher.timer active waiting success',
  ].join('\n') + '\n')
  await writeFile(resolve(binDir, 'stat'), '#!/usr/bin/env bash\nif [[ "${1:-}" == -c && "${2:-}" == %a && -n "${TOKEN_FILE_FIXTURE:-}" ]]; then printf "600\\n"; exit 0; fi\nexec /usr/bin/stat "$@"\n', { mode: 0o755 })
  await writeFile(resolve(directory, 'locks.txt'), '')
  await writeFile(resolve(baseDir, 'scheduler-state.json'), JSON.stringify(schedulerState()))
  await writeFile(resolve(dispatcherBaseDir, 'dispatcher-state.json'), JSON.stringify(dispatcherState()))
  await writeFile(resolve(directory, 'runner.json'), JSON.stringify({
    runners: [{ status: 'online', busy: false, labels: [{ name: 'sellyond-lan-ci' }] }],
    workflow_runs: [],
  }))

  const pgrepIds = options.pgrepIds ?? ''
  await writeFile(resolve(binDir, 'pgrep'), `#!/usr/bin/env bash\nprintf '%s' '${pgrepIds}'\n`, { mode: 0o755 })
  await writeFile(resolve(binDir, 'df'), `#!/usr/bin/env bash\nif [[ "\${HEALTH_DISK_FREE:-20971520}" == missing ]]; then exit 1; fi\nprintf "Filesystem 1024-blocks Used Available Capacity Mounted\\n/dev/test 41943040 20971520 %s 50%%%% /\\n" "\${HEALTH_DISK_FREE:-20971520}"\n`, { mode: 0o755 })
  await writeFile(resolve(binDir, 'ps'), `#!/usr/bin/env bash
if [[ "\${1:-}" == -p ]]; then
  [[ "\${FAKE_PROCESS_ARGS+x}" ]] || FAKE_PROCESS_ARGS="qemu-system-x86_64 -name sellyond-ci-vm-\${VM_ID:-4242} -drive file=\"$BASE_DIR/instances/jit-100-\${VM_ID:-4242}/disk.qcow2\" -netdev user,hostfwd=tcp:127.0.0.1:2222-:22"
  printf '%s\\n' "\${FAKE_PROCESS_ARGS}"
fi
`, { mode: 0o755 })
  await writeFile(resolve(binDir, 'kill'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 })
  await writeFile(resolve(binDir, 'find'), `#!/usr/bin/env bash
if [[ "\${FAKE_FIND_LOGS:-}" == true ]]; then
  shift
  while (( $# )); do
    if [[ "\$1" == -printf ]]; then shift 2; continue; fi
    shift
  done
  for file in "\${BASE_DIR}"/logs/jit-*.log; do
    [[ -f "\$file" ]] || continue
    printf "%s\\0" "\$file"
  done
  exit 0
fi
exec /usr/bin/find "$@"
`, { mode: 0o755 })
  await writeFile(resolve(binDir, 'readlink'), '#!/usr/bin/env bash\nprintf \"%s\\n\" \"${@: -1}\"\n', { mode: 0o755 })
  await writeFile(resolve(binDir, 'head'), '#!/usr/bin/env bash\nexec /usr/bin/head "$@"\n', { mode: 0o755 })
  await writeFile(resolve(binDir, 'basename'), '#!/usr/bin/env bash\nexec /usr/bin/basename "$@"\n', { mode: 0o755 })
  await writeFile(resolve(binDir, 'node'), `#!/usr/bin/env bash\nexec ${process.execPath} "$@"\n`, { mode: 0o755 })
  await writeFile(resolve(binDir, 'ssh'), '#!/usr/bin/env bash\nexit "${HEALTH_SSH_STATUS:-0}"\n', { mode: 0o755 })
  await writeFile(resolve(binDir, 'curl'), '#!/usr/bin/env bash\nprintf "curl should not run in contract fixtures\\n" >&2\nexit 97\n', { mode: 0o755 })
  await writeFile(resolve(binDir, 'grep'), '#!/usr/bin/env bash\nexec /usr/bin/grep "$@"\n', { mode: 0o755 })
  await writeFile(resolve(binDir, 'awk'), '#!/usr/bin/env bash\nexec /usr/bin/awk "$@"\n', { mode: 0o755 })
  await writeFile(resolve(binDir, 'date'), `#!/usr/bin/env bash\nif [[ "\${1:-}" == +%s ]]; then printf "%s\\n" ${Math.floor(Date.now() / 1000)}; exit 0; fi\nexec /bin/date "$@"\n`, { mode: 0o755 })
  await writeFile(resolve(binDir, 'lslocks'), '#!/usr/bin/env bash\ncat "$HEALTH_LOCKS_FIXTURE"\n', { mode: 0o755 })
  await writeFile(resolve(binDir, 'systemctl'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 })

  if (options.pid !== undefined) {
    await writeFile(resolve(baseDir, 'vm.pid'), `${options.pid}\n`)
    const pidStartTicks = options.pidStartTicks ?? 987654
    const instanceDir = resolve(baseDir, 'instances/jit-100-4242')
    await mkdir(instanceDir, { recursive: true })
    await writeFile(resolve(baseDir, 'vm.json'), JSON.stringify({
      pid: options.pid,
      pid_start_ticks: pidStartTicks,
      disk: resolve(instanceDir, 'disk.qcow2'),
      qemu_name: 'sellyond-ci-vm-4242',
      run_id: 9001,
      job_id: 9002,
      instance_dir: instanceDir,
      ...(options.vm ?? {}),
    }))
    await writeFile(resolve(instanceDir, 'disk.qcow2'), 'fixture disk')
    await mkdir(resolve(directory, `proc/${options.pid}`), { recursive: true })
    const statFields = Array(22).fill('0')
    statFields[0] = String(options.pid)
    statFields[1] = '(qemu-system-x86_64)'
    statFields[2] = 'S'
    statFields[21] = String(pidStartTicks)
    await writeFile(resolve(directory, `proc/${options.pid}/stat`), statFields.join(' ') + '\n')
  }
  if (options.instance) {
    const instanceDir = resolve(baseDir, 'instances', options.instance.directory ?? 'jit-100-4242')
    await mkdir(instanceDir, { recursive: true })
    const instanceId = options.instance.id ?? `sellyond-ci-100-${options.instance.vmId ?? 4242}`
    await writeFile(resolve(instanceDir, 'meta-data'), `instance-id: ${instanceId}\n`)
    await writeFile(resolve(instanceDir, 'id_ed25519'), 'fixture private key\n')
  }
  if (options.log) {
    await writeFile(resolve(logsDir, 'jit-4242.log'), options.log)
  }

  const environment = {
    ...process.env,
    PATH: `${binDir}:${process.env.PATH}`,
    BASE_DIR: baseDir,
    HEALTH_STATE_DIR: stateDir,
    HEALTH_MEMINFO_FILE: resolve(directory, 'meminfo'),
    KVM_DEVICE: resolve(directory, 'kvm'),
    HEALTH_QEMU_EXE: '/usr/bin/qemu-system-x86_64',
    GITHUB_REPOSITORY: '891D3/SellYond',
    GITHUB_API_URL: 'https://github.invalid/api',
    DEPLOYED_SHA: sha,
    HEALTH_GREP_FIXTURE: options.log ? resolve(logsDir, 'jit-4242.log') : '',
    FAKE_FIND_LOGS: 'true',
    GH_TOKEN: 'fixture-token-not-a-secret',
    GITHUB_TOKEN: '',
    LAN_CI_HEALTH_TOKEN_FILE: '',
    VM_PID_FILE: resolve(baseDir, 'vm.pid'),
    VM_JSON_FILE: resolve(baseDir, 'vm.json'),
    SCHEDULER_STATE_FILE: resolve(baseDir, 'scheduler-state.json'),
    CI_VM_LOCK_FILE: resolve(baseDir, 'ci-vm.lock'),
    SCHEDULER_LOCK_FILE: resolve(baseDir, 'scheduler.lock'),
    DISPATCHER_STATE_FILE: resolve(dispatcherBaseDir, 'dispatcher-state.json'),
    DISPATCHER_LOCK_FILE: resolve(dispatcherBaseDir, 'dispatcher.lock'),
    DISPATCHER_SERVICE_UNIT: dispatcherService,
    DISPATCHER_TIMER_UNIT: dispatcherTimer,
    GITHUB_TOKEN_FILE: resolve(directory, 'missing-token'),
    HEALTH_PROC_ROOT: resolve(directory, 'proc'),
    SCHEDULER_SERVICE_UNIT: schedulerService,
    SCHEDULER_TIMER_UNIT: schedulerTimer,
    HEALTH_SYSTEMD_STATUS_FIXTURE: resolve(directory, 'systemd.txt'),
    HEALTH_LOCKS_FIXTURE: resolve(directory, 'locks.txt'),
  }
  if (options.noToken) {
    environment.GH_TOKEN = ''
  }
  if (options.api) {
    environment.HEALTH_GITHUB_MODE = options.api
    environment.HEALTH_GITHUB_FIXTURE = resolve(directory, 'runner.json')
  }
  if (options.scheduler) {
    await writeFile(resolve(baseDir, 'scheduler-state.json'), JSON.stringify(schedulerState(options.scheduler)))
  }
  if (options.healthLocks) {
    await writeFile(resolve(directory, 'locks.txt'), resolve(baseDir, 'ci-vm.lock') + '\n')
  } else if (options.locks) {
    const resolvedLocks = options.locks.map((lock) => lock.replace('/fixture', baseDir))
    await writeFile(resolve(directory, 'locks.txt'), resolvedLocks.join('\n') + '\n')
  }
  if (options.tokenFile) {
    environment.GITHUB_TOKEN_FILE = resolve(directory, 'github-token')
    await writeFile(environment.GITHUB_TOKEN_FILE, options.tokenFile, { mode: options.tokenMode ?? 0o600 })
  }
  if (options.curlFixture) {
    environment.TOKEN_FILE_FIXTURE = options.tokenFile ? environment.GITHUB_TOKEN_FILE : ''
    await writeFile(resolve(binDir, 'curl'), `#!/usr/bin/env bash
printf '%s\\0' "$@" > "$BASE_DIR/curl-args.bin"
cat > "$BASE_DIR/curl-config.txt"
output=""
for (( index=1; index<=$#; index++ )); do
  argument="\${!index}"
  if [[ "$argument" == --output ]]; then (( index+=1 )); output="\${!index}"; fi
done
[[ -n "$output" ]] && printf '{"runners":[],"workflow_runs":[]}\\n' > "$output"
printf '200'
`, { mode: 0o755 })
  }
  return {
    directory,
    stateDir,
    environment,
    async run(overrides = {}) {
      return spawnSync('bash', [checker], {
        cwd: repositoryRoot,
        encoding: 'utf8',
        env: { ...environment, ...overrides },
        timeout: 30_000,
      })
    },
    async report() {
      return JSON.parse(await readFile(resolve(stateDir, 'status.json'), 'utf8'))
    },
    async alertState() {
      return JSON.parse(await readFile(resolve(stateDir, 'alert-state.json'), 'utf8'))
    },
    async setScheduler(overrides) {
      return writeFile(resolve(baseDir, 'scheduler-state.json'), JSON.stringify(schedulerState(overrides)))
    },
    async setDispatcher(overrides) {
      return writeFile(environment.DISPATCHER_STATE_FILE, JSON.stringify(dispatcherState(overrides)))
    },
    // 写入 dispatcher.lock owner 文件并登记假 /proc 身份（cmdline + stat 第 22 字段）。
    async setDispatcherLockOwner(pid, { command = 'bash /opt/sellyond-actions-runner/ops/ci/run-lan-ci-dispatcher.sh run', pidStartTime = 987654, statStartTime = null, noProc = false, raw = null } = {}) {
      if (raw !== null) {
        return writeFile(environment.DISPATCHER_LOCK_FILE, raw)
      }
      await writeFile(environment.DISPATCHER_LOCK_FILE, JSON.stringify(dispatcherLockOwner(pid, { pidStartTime })))
      if (noProc) return
      await mkdir(resolve(directory, 'proc', String(pid)), { recursive: true })
      const parts = command.split(' ')
      await writeFile(resolve(directory, 'proc', String(pid), 'cmdline'), parts.map((part) => `${part}\0`).join(''))
      await writeFile(resolve(directory, 'proc', String(pid), 'stat'), procStatLine(pid, statStartTime ?? pidStartTime))
    },
    async setApi(payload) {
      return writeFile(resolve(directory, 'runner.json'), JSON.stringify(payload))
    },
    async rawReport() {
      return readFile(resolve(stateDir, 'status.json'), 'utf8')
    },
    cleanup() {
      return rm(directory, { recursive: true, force: true })
    },
  }
}

async function withFixture(options, callback) {
  const value = await fixture(options)
  try {
    return await callback(value)
  } finally {
    await value.cleanup()
  }
}

async function createReporterServer(options = {}) {
  const directory = await mkdtemp(resolve(tmpdir(), 'sellyond-lan-health-api-'))
  let issue = {
    number: 41,
    state: 'open',
    title: '[LAN CI health] sellyond-lan-ci infrastructure failure',
    labels: [{ name: 'automation:agent-failure' }],
    body: marker,
  }
  const modulePath = resolve(directory, 'scripts/github-api.mjs')
  await mkdir(dirname(modulePath), { recursive: true })
  const fakeApiLines = [
    "import fs from 'node:fs'",
    'export async function githubRequest(path, options = {}) {',
    '  const request = { path, method: options.method ?? "GET", body: options.body ?? null }',
    '  fs.appendFileSync(' + JSON.stringify(resolve(directory, 'requests.jsonl')) + ', JSON.stringify(request) + "\\n")',
    options.failPath
      ? '  if (path === ' + JSON.stringify(options.failPath) + ') throw new Error("fixture API failure")'
      : '',
    options.failOnce
      ? '  const requestCount = fs.existsSync(' + JSON.stringify(resolve(directory, 'request-count')) + ') ? Number(fs.readFileSync(' + JSON.stringify(resolve(directory, 'request-count')) + ', "utf8")) : 0; fs.writeFileSync(' + JSON.stringify(resolve(directory, 'request-count')) + ', String(requestCount + 1)); if (requestCount === 0) throw new Error("fixture transient failure")'
      : '',
    options.fail
      ? '  if (path.includes(' + JSON.stringify(options.fail) + ')) throw new Error("fixture API failure")'
      : '',
    '  if (process.env.FAKE_REPORT_TOKEN_FILE) {',
    '    const token = fs.readFileSync(process.env.FAKE_REPORT_TOKEN_FILE, "utf8").trim()',
    '    if (process.env.GH_TOKEN !== token) throw new Error("fixture reporter token mismatch")',
    '    if (!fs.existsSync(process.env.FAKE_TOKEN_PROBE)) fs.writeFileSync(process.env.FAKE_TOKEN_PROBE, "read")',
    '  }',
    '  if (options.method === "POST" && path.endsWith("/issues")) { openIssue = { number: 41, state: "open", title: "[LAN CI health] sellyond-lan-ci infrastructure failure", labels: [], ...options.body }; return openIssue }',
    '  if ((!options.method || options.method === "GET") && path.startsWith("/search/issues")) return { items: ' + (options.searchEmpty ? '[]' : '[openIssue]') + ' }',
    '  if ((!options.method || options.method === "GET") && /\\/issues\\/\\d+$/.test(path)) return openIssue',
    '  if (options.method === "PATCH" && /\\/issues\\/\\d+$/.test(path)) { openIssue = { ...openIssue, ...options.body }; return openIssue }',
    '  return { ok: true }',
    '}',
    'export async function commentOnIssue(repository, number, body) {',
    '  return githubRequest(`/repos/${repository}/issues/${number}/comments`, { method: "POST", body: { body } })',
    '}',
  ]
  await writeFile(modulePath, [
    `let openIssue = ${JSON.stringify(issue)}`,
    ...fakeApiLines,
  ].join('\n'))
  const reporterPath = resolve(directory, 'ops/ci/report-lan-ci-health.mjs')
  await mkdir(dirname(reporterPath), { recursive: true })
  await writeFile(reporterPath, await readFile(reporter, 'utf8'))

  const api = {
    reporterPath,
    directory,
    requests: async () => {
      try {
        return (await readFile(resolve(directory, 'requests.jsonl'), 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse)
      } catch (error) {
        if (error.code === 'ENOENT') return []
        throw error
      }
    },
    run(input, recoveryNumber, environment = {}) {
      const result = spawnSync(process.execPath, [reporterPath, ...(recoveryNumber ? [String(recoveryNumber)] : [])], {
        cwd: repositoryRoot,
        input: JSON.stringify(input),
        encoding: 'utf8',
        env: { ...process.env, ...environment },
        timeout: 20_000,
      })
      if (result.status !== 0) console.error(result.stderr)
      return result
    },
    cleanup() {
      return rm(directory, { recursive: true, force: true })
    },
  }
  return api
}

function input(overrides = {}) {
  return {
    schemaVersion: '1',
    repository: 'owner/repository',
    overall: 'critical',
    failureKeys: ['host-disk'],
    checks: [{ name: 'disk', status: 'fail', summary: '可用磁盘不足。' }],
    observations: 'disk: fail - 可用磁盘不足。',
    deployment: { host: 'lan-test-host', deployedSha: sha },
    observedAt: Date.now(),
    ...overrides,
  }
}

test('systemd 契约采用用户级五分钟 Persistent 定时器', async () => {
  const timer = await readFile(resolve(testDirectory, 'templates/sellyond-lan-ci-health.timer'), 'utf8')
  const service = await readFile(resolve(testDirectory, 'templates/sellyond-lan-ci-health.service'), 'utf8')
  assert.match(timer, /^Persistent=true$/m)
  assert.match(timer, /^AccuracySec=1min$/m)
  assert.match(timer, /^OnBootSec=5min$/m)
  assert.match(timer, /^OnUnitActiveSec=5min$/m)
  assert.match(service, /^Type=oneshot$/m)
  assert.doesNotMatch(service, /User=|GH_TOKEN=|GITHUB_TOKEN=/)
  // Health 的 BASE_DIR 专指 Scheduler 状态目录；Dispatcher 状态与锁走各自独立目录。
  assert.match(service, /^Environment=BASE_DIR=@SCHEDULER_BASE_DIR@$/m)
  assert.match(service, /^Environment=DISPATCHER_STATE_FILE=@DISPATCHER_BASE_DIR@\/dispatcher-state\.json$/m)
  assert.match(service, /^Environment=DISPATCHER_LOCK_FILE=@DISPATCHER_BASE_DIR@\/dispatcher\.lock$/m)
  assert.match(service, /^ExecStart=\/bin\/bash @REPO_ROOT@\/ops\/ci\/check-lan-ci-health\.sh$/m)
  assert.match(service, /^Environment=HEALTH_STATE_DIR=\/home\/sellyond-runner\/\.local\/state\/sellyond-lan-ci-health$/m)
  assert.match(service, /^Environment=HEALTH_REPORT_PATH=\/home\/sellyond-runner\/\.local\/state\/sellyond-lan-ci-health\/status\.json$/m)
  assert.match(service, /^ReadWritePaths=\/home\/sellyond-runner\/\.local\/state\/sellyond-lan-ci-health$/m)
  assert.match(service, /^ProtectHome=read-only$/m)
  assert.doesNotMatch(service, /^ProtectHome=true$/m)
  assert.doesNotMatch(service, /\/var\/lib/)
  assert.doesNotMatch(service, /^User=/m)
  assert.match(service, /^Environment=LAN_CI_HEALTH_TOKEN_FILE=/m)
  assert.match(service, /^UMask=0077$/m)
})

test('Health 读取独立 Dispatcher state/lock，不把 Scheduler BASE_DIR 下同名文件当作来源', async () => {
  await withFixture({}, async (value) => {
    const schedulerStatePath = resolve(value.environment.BASE_DIR, 'dispatcher-state.json')
    const schedulerLockPath = resolve(value.environment.BASE_DIR, 'dispatcher.lock')
    assert.notEqual(value.environment.DISPATCHER_STATE_FILE, schedulerStatePath)
    assert.notEqual(value.environment.DISPATCHER_LOCK_FILE, schedulerLockPath)

    // 同名诱饵文件留在 Scheduler 目录；Health 应使用显式配置的 Dispatcher 独立路径。
    await writeFile(schedulerStatePath, JSON.stringify({ schema_version: 2, status: 'invalid-decoy' }))
    await writeFile(schedulerLockPath, 'not-json-decoy')
    const valid = await value.run()
    assert.equal(valid.status, 0, valid.stderr)

    await writeFile(value.environment.DISPATCHER_STATE_FILE, JSON.stringify({ schema_version: 2, status: 'invalid' }))
    const invalidDispatcherState = await value.run()
    assert.equal(invalidDispatcherState.status, 1, invalidDispatcherState.stderr)
    assert.ok((await value.report()).failureKeys.includes('dispatcher-state'))

    await value.setDispatcher({})
    await value.setDispatcherLockOwner(0, { raw: 'not-json-dispatcher-lock' })
    const invalidDispatcherLock = await value.run()
    assert.equal(invalidDispatcherLock.status, 2, invalidDispatcherLock.stderr)
    assert.ok((await value.report()).failureKeys.includes('dispatcher-lock'))
  })
})

test('宿主资源健康且无 token 时正常退出，不把在线观测缺失判成 Runner 故障', async () => {
  await withFixture({ noToken: true }, async (value) => {
    const result = await value.run()
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, quietHealthyOutput)
    assert.doesNotMatch(result.stdout, /fixture-token|GH_TOKEN=/)
    const report = await value.report()
    assert.equal(report.overall, 'ok')
    assert.equal(report.github.tokenAvailable, false)
    assert.equal(report.github.apiReachable, false)
    assert.ok(report.checks.some((check) => check.name === 'github_api' && check.status === 'degraded'))
    assert.equal(report.failureKeys.length, 0)
  })
})

test('QEMU 死亡时判定基础设施故障且不执行自愈', async () => {
  await withFixture({ pid: 4242 }, async (value) => {
    const result = await value.run()
    assert.equal(result.status, 2, result.stderr)
    assert.match(result.stderr, /^LAN CI critical: [^\n]+\n$/)
        const report = await value.report()
    assert.equal(report.overall, 'critical')
    assert.ok(report.failureKeys.includes('vm-pid'))
  })
})

test('PID 文件与 QEMU 进程身份不匹配时告警', async () => {
  await withFixture({ pid: 5252, pgrepIds: '4242\n' }, async (value) => {
    const result = await value.run()
    assert.equal(result.status, 2, result.stderr)
    assert.match(result.stderr, /^LAN CI critical: [^\n]+\n$/)
        assert.ok((await value.report()).failureKeys.includes('vm-pid'))
  })
})

test('磁盘不足判定故障，Runner API 不可用仍单独分类', async () => {
  await withFixture({ api: 'unavailable' }, async (value) => {
    const result = await value.run({ HEALTH_DISK_FREE: '1048576' })
    assert.equal(result.status, 2, result.stderr)
    assert.match(result.stderr, /^LAN CI critical: [^\n]+\n$/)
    const report = await value.report()
    assert.ok(report.failureKeys.includes('host-disk'))
    assert.ok(!report.failureKeys.includes('github-network'))
    assert.ok(report.checks.some((check) => check.name === 'github_api' && check.status === 'degraded'))
  })
})

test('健康 VM 检查 SSH 和 actions-runner systemd 状态', async () => {
  await withFixture({ pid: 4242, pgrepIds: '4242\n', instance: {}, healthLocks: true, scheduler: { status: 'running', run_id: 9001, job_id: 9002, runner_id: 77, runner_name: 'jit-runner-77' } }, async (value) => {
    const result = await value.run()
    assert.equal(result.status, 0, `${result.stderr}\n${JSON.stringify(await value.report())}`)
    assert.match(result.stdout, quietHealthyOutput)
    const report = await value.report()
    assert.equal(report.vm.state, 'running')
    assert.ok(report.checks.some((check) => check.name === 'runner_service' && check.status === 'ok'))
  })
})

test('Runner 不活跃判定故障', async () => {
  await withFixture({ pid: 4242, pgrepIds: '4242\n', instance: {}, healthLocks: true, scheduler: { status: 'running', run_id: 9001, job_id: 9002, runner_id: 77, runner_name: 'jit-runner-77' } }, async (value) => {
    const result = await value.run({ HEALTH_SSH_STATUS: '3' })
    assert.equal(result.status, 2, result.stderr)
    assert.match(result.stderr, /^LAN CI critical: [^\n]+\n$/)
    assert.ok((await value.report()).failureKeys.includes('runner-service'))
  })
})

test('JIT 空闲时没有注册或只有历史 offline Runner 也保持正常', async () => {
  for (const runners of [[], Array.from({ length: 39 }, (_, index) => ({ status: 'offline', busy: false, labels: [{ name: 'sellyond-lan-ci' }] }))]) {
    await withFixture({ api: 'online' }, async (value) => {
      await value.setApi({ runners, workflow_runs: [] })
      const result = await value.run()
      assert.equal(result.status, 0, result.stderr)
      assert.match(result.stdout, quietHealthyOutput)
      assert.ok(!(await value.report()).failureKeys.includes('github-runner'))
    })
  }
})

test('调度 service 的 oneshot inactive/dead/success 与 timer active/waiting 均正常', async () => {
  for (const service of ['active running success', 'inactive dead success']) {
    await withFixture({}, async (value) => {
      await writeFile(value.environment.HEALTH_SYSTEMD_STATUS_FIXTURE, [
        `sellyond-jit-scheduler.service ${service}`,
        'sellyond-jit-scheduler.timer active waiting success',
        'sellyond-lan-ci-dispatcher.service inactive dead success',
        'sellyond-lan-ci-dispatcher.timer active waiting success',
      ].join('\n') + '\n')
      const result = await value.run()
      assert.equal(result.status, 0, result.stderr)
      assert.ok(!(await value.report()).failureKeys.includes('scheduler-units'))
      assert.ok(!(await value.report()).failureKeys.includes('dispatcher-units'))
    })
  }
})

test('调度 timer 未激活或 service 失败会告警', async () => {
  for (const units of [
    ['inactive dead success', 'inactive dead success'],
    ['inactive dead failed', 'active waiting success'],
    ['inactive dead success', 'active elapsed success'],
  ]) {
    await withFixture({}, async (value) => {
      await writeFile(value.environment.HEALTH_SYSTEMD_STATUS_FIXTURE, [
        `sellyond-jit-scheduler.service ${units[0]}`,
        `sellyond-jit-scheduler.timer ${units[1]}`,
        'sellyond-lan-ci-dispatcher.service inactive dead success',
        'sellyond-lan-ci-dispatcher.timer active waiting success',
      ].join('\n') + '\n')
      const result = await value.run()
      assert.equal(result.status, 2, result.stderr)
      assert.ok((await value.report()).failureKeys.includes('scheduler-units'))
    })
  }
})

test('Dispatcher units：oneshot idle/dead/success 正常且空闲时静默', async () => {
  for (const service of ['inactive dead success']) {
    await withFixture({}, async (value) => {
      await writeFile(value.environment.HEALTH_SYSTEMD_STATUS_FIXTURE, [
        'sellyond-jit-scheduler.service active running success',
        'sellyond-jit-scheduler.timer active waiting success',
        `sellyond-lan-ci-dispatcher.service ${service}`,
        'sellyond-lan-ci-dispatcher.timer active waiting success',
      ].join('\n') + '\n')
      const result = await value.run()
      assert.equal(result.status, 0, result.stderr)
      const report = await value.report()
      assert.ok(!report.failureKeys.some((key) => key.startsWith('dispatcher-')), report.failureKeys)
      assert.equal(report.dispatcher.contract, 'complete')
      assert.equal(report.dispatcher.status, 'idle')
      assert.equal(report.dispatcher.lock, 'missing')
    })
  }
})

test('Dispatcher units：service 失败或 timer 未激活会按 dispatcher-units 告警', async () => {
  for (const units of [
    ['inactive dead failed', 'active waiting success'],
    ['inactive dead success', 'inactive dead success'],
  ]) {
    await withFixture({}, async (value) => {
      await writeFile(value.environment.HEALTH_SYSTEMD_STATUS_FIXTURE, [
        'sellyond-jit-scheduler.service active running success',
        'sellyond-jit-scheduler.timer active waiting success',
        `sellyond-lan-ci-dispatcher.service ${units[0]}`,
        `sellyond-lan-ci-dispatcher.timer ${units[1]}`,
      ].join('\n') + '\n')
      const result = await value.run()
      assert.equal(result.status, 2, result.stderr)
      assert.ok((await value.report()).failureKeys.includes('dispatcher-units'))
    })
  }
})

test('Dispatcher lock：真正空闲（无锁 + units 正常 + state 新鲜）静默，轮次中 owner 一致也静默', async () => {
  await withFixture({}, async (value) => {
    const idle = await value.run()
    assert.equal(idle.status, 0, idle.stderr)
    const report = await value.report()
    assert.ok(!report.failureKeys.some((key) => key.startsWith('dispatcher-')), report.failureKeys)
    assert.equal(report.dispatcher.lock, 'missing')
  })
  await withFixture({}, async (value) => {
    await writeFile(value.environment.HEALTH_SYSTEMD_STATUS_FIXTURE, [
      'sellyond-jit-scheduler.service active running success',
      'sellyond-jit-scheduler.timer active waiting success',
      'sellyond-lan-ci-dispatcher.service active running success',
      'sellyond-lan-ci-dispatcher.timer active waiting success',
    ].join('\n') + '\n')
    await value.setDispatcherLockOwner(4321)
    await value.setDispatcher({ status: 'dispatching', target: 'pr-154', head_sha: 'a'.repeat(40), purpose: 'pr-verify', run_id: 9001, first_run_id: 9001, attempt: 1 })
    const running = await value.run()
    assert.equal(running.status, 0, running.stderr)
    const report = await value.report()
    assert.ok(!report.failureKeys.some((key) => key.startsWith('dispatcher-')), report.failureKeys)
    assert.equal(report.dispatcher.lock, 'held')
    // 轮次刚开始：真实 Dispatcher 取锁后先写空 dispatching（target 字段全空），同样必须静默。
    await value.setDispatcher({ status: 'dispatching' })
    const starting = await value.run()
    assert.equal(starting.status, 0, starting.stderr)
    assert.ok(!(await value.report()).failureKeys.some((key) => key.startsWith('dispatcher-')))
  })
})

test('Dispatcher lock：malformed owner、PID 不存在、start time 不符、cmdline 不符、外部进程同持均判故障', async () => {
  await withFixture({}, async (value) => {
    await value.setDispatcherLockOwner(0, { raw: 'not-json{{{' })
    const malformed = await value.run()
    assert.equal(malformed.status, 2, malformed.stderr)
    assert.ok((await value.report()).failureKeys.includes('dispatcher-lock'))
  })
  await withFixture({}, async (value) => {
    await value.setDispatcherLockOwner(4321, { noProc: true })
    const deadPid = await value.run()
    assert.equal(deadPid.status, 2, deadPid.stderr)
    assert.ok((await value.report()).failureKeys.includes('dispatcher-lock'))
  })
  await withFixture({}, async (value) => {
    // PID 复用：owner 记录的 pid_start_time 与 /proc/<pid>/stat 第 22 字段不一致。
    await value.setDispatcherLockOwner(4321, { pidStartTime: 111111, statStartTime: 987654 })
    const reused = await value.run()
    assert.equal(reused.status, 2, reused.stderr)
    assert.ok((await value.report()).failureKeys.includes('dispatcher-lock'))
  })
  await withFixture({}, async (value) => {
    await value.setDispatcherLockOwner(4321, { command: 'qemu-system-x86_64 -name sellyond-ci-vm-4242' })
    const foreignCmdline = await value.run()
    assert.equal(foreignCmdline.status, 2, foreignCmdline.stderr)
    assert.ok((await value.report()).failureKeys.includes('dispatcher-lock'))
  })
  await withFixture({}, async (value) => {
    await value.setDispatcherLockOwner(4321)
    const lockFile = value.environment.DISPATCHER_LOCK_FILE
    const locksFixture = value.environment.HEALTH_LOCKS_FIXTURE
    await writeFile(locksFixture, `${lockFile} 4321\n${lockFile} 4322\n`)
    const foreignHolder = await value.run()
    assert.equal(foreignHolder.status, 2, foreignHolder.stderr)
    assert.ok((await value.report()).failureKeys.includes('dispatcher-lock'))
  })
})

test('Dispatcher state：状态过期或 schema 非法分别告警', async () => {
  await withFixture({}, async (value) => {
    await value.setDispatcher({ updated_at: new Date(Date.now() - 21 * 60_000).toISOString() })
    const stale = await value.run()
    assert.equal(stale.status, 2, stale.stderr)
    assert.ok((await value.report()).failureKeys.includes('dispatcher-freshness'))
  })
  await withFixture({}, async (value) => {
    await writeFile(value.environment.DISPATCHER_STATE_FILE, JSON.stringify({ schema_version: 2, status: 'idle' }))
    const badSchema = await value.run()
    assert.equal(badSchema.status, 1, badSchema.stderr)
    assert.ok((await value.report()).failureKeys.includes('dispatcher-state'))
  })
  await withFixture({}, async (value) => {
    await writeFile(value.environment.DISPATCHER_STATE_FILE, JSON.stringify(dispatcherState({ status: 'running-forever' })))
    const badStatus = await value.run()
    assert.equal(badStatus.status, 1, badStatus.stderr)
    assert.ok((await value.report()).failureKeys.includes('dispatcher-state'))
  })
})

test('Dispatcher state：dispatching 空字段合法，非法值必须报告；last_error 非空必须报告', async () => {
  await withFixture({}, async (value) => {
    await value.setDispatcher({ status: 'dispatching', head_sha: 'nope', purpose: 'pr-verify', run_id: 9001 })
    const badSha = await value.run()
    assert.equal(badSha.status, 1, badSha.stderr)
    assert.ok((await value.report()).failureKeys.includes('dispatcher-state'))
  })
  await withFixture({}, async (value) => {
    await value.setDispatcher({ status: 'dispatching', head_sha: 'a'.repeat(40), purpose: 'steal-data', run_id: 9001 })
    const badPurpose = await value.run()
    assert.equal(badPurpose.status, 1, badPurpose.stderr)
    assert.ok((await value.report()).failureKeys.includes('dispatcher-state'))
  })
  await withFixture({}, async (value) => {
    await value.setDispatcher({ status: 'failed', last_error: 'workflow dispatch rejected' })
    const failed = await value.run()
    assert.equal(failed.status, 2, failed.stderr)
    const report = await value.report()
    assert.ok(report.failureKeys.includes('dispatcher-last-error'))
    assert.ok(report.observations.includes('workflow dispatch rejected'))
  })
  await withFixture({}, async (value) => {
    // success 允许带目标字段；last_error 为空字符串是正常状态，必须静默。
    await value.setDispatcher({ status: 'success', target: 'pr-154', purpose: 'pr-verify', head_sha: 'a'.repeat(40), run_id: 9001, first_run_id: 9001, attempt: 2, last_error: '' })
    const success = await value.run()
    assert.equal(success.status, 0, success.stderr)
    const report = await value.report()
    assert.ok(!report.failureKeys.some((key) => key.startsWith('dispatcher-')), report.failureKeys)
  })
  await withFixture({}, async (value) => {
    // failed 状态 last_error 为空字符串同样要按 dispatcher-last-error 告警。
    await value.setDispatcher({ status: 'failed', last_error: '' })
    const failedEmpty = await value.run()
    assert.equal(failedEmpty.status, 2, failedEmpty.stderr)
    assert.ok((await value.report()).failureKeys.includes('dispatcher-last-error'))
  })
  await withFixture({}, async (value) => {
    // last_error 必须是字符串；非字符串（如对象）属于 schema 非法，不得放宽。
    await writeFile(value.environment.DISPATCHER_STATE_FILE, JSON.stringify(dispatcherState({ last_error: { message: 'oops' } })))
    const badTypeError = await value.run()
    assert.equal(badTypeError.status, 1, badTypeError.stderr)
    assert.ok((await value.report()).failureKeys.includes('dispatcher-state'))
  })
  await withFixture({}, async (value) => {
    // attempt 必须是非负整数。
    await writeFile(value.environment.DISPATCHER_STATE_FILE, JSON.stringify(dispatcherState({ attempt: 'many' })))
    const badAttempt = await value.run()
    assert.equal(badAttempt.status, 1, badAttempt.stderr)
    assert.ok((await value.report()).failureKeys.includes('dispatcher-state'))
  })
})

test('Dispatcher 多故障组合一次报告全部 failure key', async () => {
  await withFixture({}, async (value) => {
    await writeFile(value.environment.HEALTH_SYSTEMD_STATUS_FIXTURE, [
      'sellyond-jit-scheduler.service active running success',
      'sellyond-jit-scheduler.timer active waiting success',
      'sellyond-lan-ci-dispatcher.service inactive dead failed',
      'sellyond-lan-ci-dispatcher.timer active waiting success',
    ].join('\n') + '\n')
    await value.setDispatcher({ updated_at: new Date(Date.now() - 30 * 60_000).toISOString(), status: 'failed', last_error: 'dispatch failed' })
    const result = await value.run()
    assert.equal(result.status, 2, result.stderr)
    const failureKeys = (await value.report()).failureKeys
    for (const key of ['dispatcher-units', 'dispatcher-freshness', 'dispatcher-last-error']) {
      assert.ok(failureKeys.includes(key), failureKeys)
    }
  })
})

test('Dispatcher 故障复用同一 automation Issue，恢复后关闭', async () => {
  const api = await createReporterServer()
  try {
    await withFixture({}, async (value) => {
      await writeFile(value.environment.HEALTH_SYSTEMD_STATUS_FIXTURE, [
        'sellyond-jit-scheduler.service active running success',
        'sellyond-jit-scheduler.timer active waiting success',
        'sellyond-lan-ci-dispatcher.service inactive dead failed',
        'sellyond-lan-ci-dispatcher.timer active waiting success',
      ].join('\n') + '\n')
      const age = Math.floor(Date.now() / 1000) - 20 * 60 - 30
      await writeFile(resolve(value.stateDir, 'alert-state.json'), JSON.stringify({ overall: 'critical', failureKeys: ['dispatcher-units'], deployedSha: sha, issueReported: false, issueNumber: null, alertSince: age }))
      const reported = await value.run({ GH_TOKEN: 'fixture-token-not-a-secret', HEALTH_REPORTER_PATH: api.reporterPath })
      assert.equal(reported.status, 2, reported.stderr)
      const second = await value.run({ GH_TOKEN: 'fixture-token-not-a-secret', HEALTH_REPORTER_PATH: api.reporterPath })
      assert.equal(second.status, 2, second.stderr)
      let requests = await api.requests()
      assert.ok(requests.length > 0, JSON.stringify(requests))
      assert.equal(requests.filter((request) => request.path.includes('/comments')).length, 1, JSON.stringify(requests))
      await writeFile(value.environment.HEALTH_SYSTEMD_STATUS_FIXTURE, [
        'sellyond-jit-scheduler.service active running success',
        'sellyond-jit-scheduler.timer active waiting success',
        'sellyond-lan-ci-dispatcher.service inactive dead success',
        'sellyond-lan-ci-dispatcher.timer active waiting success',
      ].join('\n') + '\n')
      const recovered = await value.run({ GH_TOKEN: 'fixture-token-not-a-secret', HEALTH_REPORTER_PATH: api.reporterPath })
      assert.equal(recovered.status, 0, recovered.stderr)
      requests = await api.requests()
      assert.equal(requests.filter((request) => request.body?.state === 'closed').length, 1, JSON.stringify(requests))
      assert.ok(!requests.some((request) => JSON.stringify(request.body).includes('status:ready-for-agent')))
    })
  } finally {
    await api.cleanup()
  }
})

test('超过 20 分钟的 LAN Verify queued job 告警，不取消工作流', async () => {
  const createdAt = new Date(Date.now() - 21 * 60_000).toISOString()
  const jobsUrl = 'https://github.invalid/repos/891D3/SellYond/actions/runs/9/jobs'
  await withFixture({ api: 'online' }, async (value) => {
    await value.setApi({
      runners: [{ status: 'offline', busy: false, labels: [{ name: 'sellyond-lan-ci' }] }],
      workflow_runs: [{ id: 9, status: 'in_progress', created_at: createdAt, jobs_url: jobsUrl }],
      jobs: [{ id: 10, run_id: 9, name: 'Verify', status: 'queued', created_at: createdAt, labels: ['sellyond-lan-ci'] }],
    })
    const result = await value.run()
    assert.equal(result.status, 2, result.stderr)
    assert.match(result.stderr, /^LAN CI critical: [^\n]+\n$/)
    const report = await value.report()
    assert.ok(report.failureKeys.includes('run-queue'))
    assert.match(report.observations, /不会取消 workflow timeout-minutes/)
    assert.ok(report.checks.some((check) => check.name === 'github_runner' && check.status === 'degraded'))
  })
})

test('最近 Runner 日志只输出错误计数，不输出 Secret 原文', async () => {
  await withFixture({ pid: 4242, pgrepIds: '4242\n', instance: {}, scheduler: { status: 'running', run_id: 9001, job_id: 9002, runner_id: 77, runner_name: 'jit-runner-77' }, healthLocks: true, log: `connect to github.example failed token=${safeSecret}\nOOMKilled token=${safeSecret}\n` }, async (value) => {
    const result = await value.run()
    assert.equal(result.status, 2, result.stderr)
    assert.match(result.stderr, /^LAN CI critical: [^\n]+\n$/)
    assert.ok(!`${result.stdout}${result.stderr}`.includes(safeSecret))
    assert.ok(!(await value.report()).observations.includes(safeSecret))
  })
})

test('GitHub token 权限不足只标记观测降级，不误判 Runner', async () => {
  await withFixture({ api: 'forbidden' }, async (value) => {
    const result = await value.run()
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, quietHealthyOutput)
    const report = await value.report()
    assert.equal(report.github.apiReachable, false)
    assert.ok(report.checks.some((check) => check.name === 'github_api' && check.status === 'degraded'))
    assert.equal(report.failureKeys.length, 0)
  })
})

test('Issue reporter 创建一次后复用稳定开放 Issue，不设置 ready 标签', async () => {
  const api = await createReporterServer()
  try {
    const first = api.run(input())
    const second = api.run(input())
    assert.equal(first.status, 0, first.stderr)
    assert.equal(second.status, 0, second.stderr)
    assert.match(first.stdout, /issue=41/)
    assert.match(second.stdout, /issue=41/)
    const requests = await api.requests()
    assert.equal(requests.filter((request) => request.method === 'POST' && request.path === '/repos/owner/repository/issues').length, 0)
    assert.equal(requests.filter((request) => request.path.includes('/comments')).length, 2)
    assert.equal(requests.filter((request) => request.path.includes('/labels')).length, 2)
    assert.ok(requests.every((request) => !JSON.stringify(request.body ?? {}).includes('status:ready-for-agent')))
  } finally {
    await api.cleanup()
  }
})

test('Issue reporter 按保存编号恢复评论一次并关闭，不重新搜索创建', async () => {
  const api = await createReporterServer()
  try {
    const failure = api.run(input())
    assert.equal(failure.status, 0, failure.stderr)
    const recovered = api.run(input({
      overall: 'degraded',
      failureKeys: ['health-recovered'],
      checks: [{ name: 'disk', status: 'ok', summary: '磁盘恢复。' }],
      observations: 'disk: ok - 磁盘恢复。',
    }), 41)
    assert.equal(recovered.status, 0, recovered.stderr)
    const requests = await api.requests()
    assert.equal(requests.filter((request) => request.path.startsWith('/search/issues')).length, 1)
    assert.equal(requests.filter((request) => request.path.endsWith('/issues/41') && request.method === 'PATCH').length, 1)
    const closeRequest = requests.find((request) => request.body?.state === 'closed')
    assert.equal(closeRequest.body.state_reason, 'completed')
    assert.equal(requests.filter((request) => request.path.includes('/comments')).at(-1).body.body.includes('巡检恢复'), true)
  } finally {
    await api.cleanup()
  }
})

test('Issue reporter 正文更新失败会保留未完成状态，重试不再重复创建', async () => {
  const api = await createReporterServer({ failOnce: true })
  try {
    const failed = api.run(input({ overall: 'degraded', failureKeys: ['host-disk', 'host-memory'] }))
    assert.equal(failed.status, 1, failed.stderr)
    const retried = api.run(input({ overall: 'degraded', failureKeys: ['host-disk', 'host-memory'] }))
    assert.equal(retried.status, 0, retried.stderr)
    const requests = await api.requests()
    assert.equal(requests.filter((request) => request.method === 'POST' && request.path === '/repos/owner/repository/issues').length, 0)
    assert.equal(requests.filter((request) => request.method === 'PATCH' && request.path === '/repos/owner/repository/issues/41').length, 1)
    assert.equal(requests.filter((request) => request.path.includes('/comments')).length, 1)
  } finally {
    await api.cleanup()
  }
})

function activeScheduler(overrides = {}) {
  return {
    run_id: 9001,
    job_id: 9002,
    runner_id: 77,
    runner_name: 'jit-runner-77',
    status: 'running',
    ...overrides,
  }
}

test('idle 允许空身份，queued/claimed/starting/running/cleaning 正常静默', async () => {
  await withFixture({}, async (value) => {
    const idle = await value.run()
    assert.equal(idle.status, 0, idle.stderr)
    assert.match(idle.stdout, quietHealthyOutput)
    const report = await value.report()
    assert.equal(report.scheduler.status, 'idle')
    assert.equal(report.failureKeys.length, 0)
  })
  for (const status of ['queued', 'claimed', 'starting', 'running', 'cleaning']) {
    await withFixture({ scheduler: activeScheduler({ status }) }, async (value) => {
      const result = await value.run()
      assert.equal(result.status, 0, result.stderr)
      assert.match(result.stdout, quietHealthyOutput)
      assert.equal((await value.report()).scheduler.status, status)
    })
  }
})

test('failed 允许空身份并明确要求 last_error', async () => {
  await withFixture({ scheduler: { status: 'failed', last_error: 'JIT 配置已过期' } }, async (value) => {
    const result = await value.run()
    assert.equal(result.status, 2, result.stderr)
    const report = await value.report()
    assert.ok(report.failureKeys.includes('scheduler-last-error'))
    assert.ok(!report.failureKeys.includes('scheduler-state'))
    assert.match(report.observations, /JIT 配置已过期/)
  })
  await withFixture({ scheduler: { status: 'failed', last_error: '' } }, async (value) => {
    const result = await value.run()
    assert.equal(result.status, 2, result.stderr)
    assert.match((await value.report()).observations, /未提供错误摘要/)
  })
})

test('failed 状态包含摘要并计入持续异常', async () => {
  await withFixture({ scheduler: activeScheduler({ status: 'failed', last_error: 'JIT 启动失败' }) }, async (value) => {
    const result = await value.run()
    assert.equal(result.status, 2, result.stderr)
    assert.match(result.stderr, /^LAN CI critical: [^\n]+\n$/)
    const report = await value.report()
    assert.ok(report.failureKeys.includes('scheduler-last-error'))
    assert.match(report.observations, /JIT 启动失败/)
  })
})

test('180 秒是运行心跳边界，181 秒才判定异常', async () => {
  for (const [age, expectedStatus] of [[180, 0], [181, 2]]) {
    await withFixture({ scheduler: activeScheduler({ heartbeat_at: new Date(Date.now() - age * 1000).toISOString() }) }, async (value) => {
      const result = await value.run()
      assert.equal(result.status, expectedStatus, result.stderr)
      const report = await value.report()
      if (expectedStatus === 0) assert.ok(!report.failureKeys.includes('scheduler-heartbeat'))
      else assert.ok(report.failureKeys.includes('scheduler-heartbeat'))
    })
  }
})

test('PID 启动时刻变化会被识别为身份不匹配', async () => {
  await withFixture({ pid: 4242, pgrepIds: '4242\n', instance: {}, scheduler: activeScheduler(), locks: [resolve('/fixture', 'runner/ci-vm.lock')] }, async (value) => {
    await writeFile(resolve(value.environment.HEALTH_PROC_ROOT, '4242/stat'), Array(22).fill('0').map((value, index) => index === 21 ? '999999' : value).join(' ') + '\n')
    const result = await value.run()
    assert.equal(result.status, 2, result.stderr)
    const report = await value.report()
    assert.ok(report.failureKeys.includes('vm-identity'))
    assert.match(report.observations, /启动时刻/)
  })
})

test('vm.json 实例目录或磁盘路径不一致会告警', async () => {
  for (const field of ['instance_dir', 'disk']) {
    await withFixture({ pid: 4242, pgrepIds: '4242\n', instance: {}, scheduler: activeScheduler(), locks: [resolve('/fixture', 'runner/ci-vm.lock')] }, async (value) => {
      const identity = JSON.parse(await readFile(value.environment.VM_JSON_FILE, 'utf8'))
      identity[field] = field === 'instance_dir' ? resolve(value.directory, 'runner/instances/jit-101-4242') : resolve(value.directory, 'runner/instances/jit-100-4242/other.qcow2')
      await writeFile(value.environment.VM_JSON_FILE, JSON.stringify(identity))
      const result = await value.run()
      assert.equal(result.status, 2, result.stderr)
      assert.ok((await value.report()).failureKeys.includes('vm-identity'))
    })
  }
})

test('vm.json 实例目录必须与 PID 对应，元数据不替代主身份', async () => {
  await withFixture({ pid: 4242, pgrepIds: '4242\n', instance: {}, locks: ['/fixture/runner/ci-vm.lock'] }, async (value) => {
    const identity = JSON.parse(await readFile(value.environment.VM_JSON_FILE, 'utf8'))
    identity.instance_dir = resolve(value.environment.BASE_DIR, 'instances/jit-100-4243')
    identity.disk = resolve(identity.instance_dir, 'disk.qcow2')
    await mkdir(identity.instance_dir, { recursive: true })
    await writeFile(identity.disk, 'fixture disk')
    await writeFile(value.environment.VM_JSON_FILE, JSON.stringify(identity))
    const result = await value.run()
    assert.equal(result.status, 2, result.stderr)
    assert.ok((await value.report()).failureKeys.includes('vm-identity'))
  })
  await withFixture({ pid: 4242, pgrepIds: '4242\n', instance: {}, locks: ['/fixture/runner/ci-vm.lock'] }, async (value) => {
    const identity = JSON.parse(await readFile(value.environment.VM_JSON_FILE, 'utf8'))
    identity.instance_dir = resolve(value.environment.BASE_DIR, 'instances/jit-100-4243')
    identity.disk = resolve(identity.instance_dir, 'disk.qcow2')
    await mkdir(identity.instance_dir, { recursive: true })
    await writeFile(identity.disk, 'fixture disk')
    await writeFile(value.environment.VM_JSON_FILE, JSON.stringify(identity))
    const result = await value.run()
    assert.equal(result.status, 2, result.stderr)
    assert.ok((await value.report()).failureKeys.includes('vm-identity'))
  })
})

test('第二台 QEMU 和未持有的 VM 锁会分别告警', async () => {
  await withFixture({ pid: 4242, pgrepIds: '4242\n5252\n', instance: {}, scheduler: activeScheduler() }, async (value) => {
    const result = await value.run()
    assert.equal(result.status, 2, result.stderr)
    const report = await value.report()
    assert.ok(report.failureKeys.includes('vm-pid'))
    assert.match(report.observations, /2 台/)
  })
  await withFixture({ pid: 4242, pgrepIds: '4242\n', instance: {}, scheduler: activeScheduler(), locks: [resolve('/fixture', 'runner/ci-vm.lock')] }, async (value) => {
    const result = await value.run()
    assert.equal(result.status, 1, result.stderr)
    assert.ok((await value.report()).failureKeys.includes('vm-lock'))
  })
})

test('宿主内存与磁盘资源不足均计入故障', async () => {
  await withFixture({}, async (value) => {
    await writeFile(value.environment.HEALTH_MEMINFO_FILE, 'MemTotal: 8388608 kB\nMemAvailable: 524288 kB\n')
    const result = await value.run({ HEALTH_DISK_FREE: '1048576' })
    assert.equal(result.status, 2, result.stderr)
    const failures = (await value.report()).failureKeys
    assert.ok(failures.includes('host-memory'))
    assert.ok(failures.includes('host-disk'))
  })
})

test('GitHub API 故障单独分类且不触发 Runner 故障', async () => {
  await withFixture({ api: 'unavailable' }, async (value) => {
    const result = await value.run()
    assert.equal(result.status, 0, result.stderr)
    const report = await value.report()
    assert.ok(report.checks.some((check) => check.name === 'github_api' && check.status === 'degraded'))
    assert.ok(!report.failureKeys.includes('github-runner'))
  })
})

test('token 文件权限错误时不读取 token，Linux stat 契约有覆盖', async () => {
  await withFixture({ noToken: true, tokenFile: 'fixture-token-not-a-secret', tokenMode: 0o644 }, async (value) => {
    const result = await value.run()
    assert.equal(result.status, 0, result.stderr)
    const report = await value.report()
    assert.equal(report.github.tokenConfigured, true)
    assert.equal(report.github.tokenAvailable, false)
    assert.ok(!`${result.stdout}${result.stderr}${JSON.stringify(report)}`.includes('fixture-token-not-a-secret'))
  })
})

test('token 文件通过环境传给 reporter，不出现在 argv、日志或报告中', async () => {
  const api = await createReporterServer()
  const token = 'fixture-token-not-a-secret'
  try {
    await withFixture({ tokenFile: token, curlFixture: true }, async (value) => {
      const shortDisk = '#!/usr/bin/env bash\nprintf "Filesystem 1024-blocks Used Available Capacity Mounted\\n/dev/test 41943040 40000000 1943040 5%% /\\n"\n'
      await writeFile(resolve(value.directory, 'bin/df'), shortDisk, { mode: 0o755 })
      const environment = {
        GH_TOKEN: '',
        HEALTH_REPORTER_PATH: api.reporterPath,
        FAKE_REPORT_TOKEN_FILE: value.environment.GITHUB_TOKEN_FILE,
        FAKE_TOKEN_PROBE: resolve(value.directory, 'reporter-read-token'),
      }
      const age = Math.floor(Date.now() / 1000) - 20 * 60 - 30
      await writeFile(resolve(value.stateDir, 'alert-state.json'), JSON.stringify({ overall: 'critical', failureKeys: ['host-disk'], deployedSha: sha, issueReported: false, issueNumber: null, alertSince: age }))
      const result = await value.run(environment)
      assert.equal(result.status, 2, result.stderr)
      assert.equal(await readFile(environment.FAKE_TOKEN_PROBE, 'utf8'), 'read')
      const curlArguments = await readFile(resolve(value.environment.BASE_DIR, 'curl-args.bin'))
      assert.ok(!curlArguments.includes(Buffer.from(token)))
      const curlConfig = await readFile(resolve(value.environment.BASE_DIR, 'curl-config.txt'), 'utf8')
      assert.ok(curlConfig.includes(token))
      const requests = await api.requests()
      assert.ok(!JSON.stringify(requests).includes(token))
      const report = await value.rawReport()
      assert.ok(!`${result.stdout}${result.stderr}${report}`.includes(token))
      assert.ok(!(await readFile(resolve(value.stateDir, 'github-report.out'))).toString().includes(token))
      assert.ok(!(await readFile(resolve(value.stateDir, 'github-report.err'))).toString().includes(token))
    })
  } finally {
    await api.cleanup()
  }
})

test('LAN_CI_HEALTH_TOKEN_FILE 专用 token 优先于 GITHUB_TOKEN_FILE 且被 reporter 实际读取', async () => {
  const api = await createReporterServer()
  const healthToken = 'fixture-token-not-a-secret'
  const fallbackToken = '{{SECRET_2mhvrc8dnq}}'
  try {
    await withFixture({ tokenFile: fallbackToken, curlFixture: true }, async (value) => {
      const shortDisk = '#!/usr/bin/env bash\nprintf "Filesystem 1024-blocks Used Available Capacity Mounted\\n/dev/test 41943040 40000000 1943040 5%% /\\n"\n'
      await writeFile(resolve(value.directory, 'bin/df'), shortDisk, { mode: 0o755 })
      const healthTokenFile = resolve(value.directory, 'health-token')
      await writeFile(healthTokenFile, healthToken, { mode: 0o600 })
      const environment = {
        GH_TOKEN: '',
        GITHUB_TOKEN: '',
        LAN_CI_HEALTH_TOKEN_FILE: healthTokenFile,
        HEALTH_REPORTER_PATH: api.reporterPath,
        FAKE_REPORT_TOKEN_FILE: healthTokenFile,
        FAKE_TOKEN_PROBE: resolve(value.directory, 'reporter-read-token'),
      }
      const age = Math.floor(Date.now() / 1000) - 20 * 60 - 30
      await writeFile(resolve(value.stateDir, 'alert-state.json'), JSON.stringify({ overall: 'critical', failureKeys: ['host-disk'], deployedSha: sha, issueReported: false, issueNumber: null, alertSince: age }))
      const result = await value.run(environment)
      assert.equal(result.status, 2, result.stderr)
      assert.equal(await readFile(environment.FAKE_TOKEN_PROBE, 'utf8'), 'read')
      const report = await value.report()
      assert.equal(report.github.tokenConfigured, true)
      assert.equal(report.github.tokenAvailable, true)
    })
  } finally {
    await api.cleanup()
  }
})

test('LAN_CI_HEALTH_TOKEN_FILE 权限过宽时 fail closed，不回退到共用 token', async () => {
  await withFixture({ noToken: true, tokenFile: 'fixture-token-not-a-secret', tokenMode: 0o600 }, async (value) => {
    const healthTokenFile = resolve(value.directory, 'health-token')
    await writeFile(healthTokenFile, 'fixture-token-not-a-secret', { mode: 0o644 })
    const result = await value.run({ LAN_CI_HEALTH_TOKEN_FILE: healthTokenFile })
    assert.equal(result.status, 0, result.stderr)
    const report = await value.report()
    assert.equal(report.github.tokenConfigured, true)
    assert.equal(report.github.tokenAvailable, false)
    assert.ok(!`${result.stdout}${result.stderr}${JSON.stringify(report)}`.includes('fixture-token-not-a-secret'))
  })
})

test('reporter 失败时记录 github_issue fail，告警不算创建成功', async () => {
  const api = await createReporterServer({ fail: '/search/issues' })
  try {
    await withFixture({ tokenFile: 'fixture-token-not-a-secret', curlFixture: true }, async (value) => {
      const shortDisk = '#!/usr/bin/env bash\nprintf "Filesystem 1024-blocks Used Available Capacity Mounted\\n/dev/test 41943040 40000000 1943040 5%% /\\n"\n'
      await writeFile(resolve(value.directory, 'bin/df'), shortDisk, { mode: 0o755 })
      const environment = {
        GH_TOKEN: '',
        HEALTH_REPORTER_PATH: api.reporterPath,
        FAKE_REPORT_TOKEN_FILE: value.environment.GITHUB_TOKEN_FILE,
      }
      const age = Math.floor(Date.now() / 1000) - 20 * 60 - 30
      await writeFile(resolve(value.stateDir, 'alert-state.json'), JSON.stringify({ overall: 'critical', failureKeys: ['host-disk'], deployedSha: sha, issueReported: false, issueNumber: null, alertSince: age }))
      const result = await value.run(environment)
      assert.equal(result.status, 2, result.stderr)
      const report = await value.report()
      assert.ok(report.checks.some((check) => check.name === 'github_issue' && check.status === 'fail'))
      const alertState = await value.alertState()
      assert.equal(alertState.issueReported, false)
      assert.equal(alertState.issueNumber, null)
      assert.equal(alertState.overall, 'critical')
    })
  } finally {
    await api.cleanup()
  }
})

test('历史失败日志不反复告警，当前任务日志只输出计数', async () => {
  await withFixture({}, async (value) => {
    await writeFile(resolve(value.environment.BASE_DIR, 'logs/jit-111-5252.log'), `connect to github.example failed token=${safeSecret}\nOOMKilled\n`)
    const result = await value.run()
    assert.equal(result.status, 0, result.stderr)
    assert.ok(!(await value.report()).failureKeys.includes('runner-log'))
  })
  await withFixture({ pid: 4242, pgrepIds: '4242\n', instance: {}, scheduler: activeScheduler(), log: `I/O error token=${safeSecret}\n`, healthLocks: true }, async (value) => {
    const result = await value.run()
    assert.equal(result.status, 2, result.stderr)
    const report = await value.report()
    assert.ok(report.failureKeys.includes('runner-log'))
    assert.ok(!JSON.stringify(report).includes(safeSecret))
  })
})

test('持续异常满 20 分钟才上报，相同故障不重复评论，恢复仅关闭一次', async () => {
  const api = await createReporterServer()
  try {
    await withFixture({}, async (value) => {
      const shortDisk = '#!/usr/bin/env bash\nprintf "Filesystem 1024-blocks Used Available Capacity Mounted\\n/dev/test 41943040 40000000 1943040 5%% /\\n"\n'
      await writeFile(resolve(value.directory, 'bin/df'), shortDisk, { mode: 0o755 })
      const token = 'fixture-token-not-a-secret'
      const first = await value.run({ GH_TOKEN: token })
      assert.equal(first.status, 2, first.stderr)
      assert.equal((await api.requests()).length, 0)
      const age = Math.floor(Date.now() / 1000) - 20 * 60 - 30
      await writeFile(resolve(value.stateDir, 'alert-state.json'), JSON.stringify({ overall: 'critical', failureKeys: ['host-disk'], deployedSha: sha, issueReported: false, issueNumber: null, alertSince: age }))
      const reported = await value.run({ GH_TOKEN: token, HEALTH_REPORTER_PATH: api.reporterPath })
      assert.equal(reported.status, 2, reported.stderr)
      await value.run({ GH_TOKEN: token, HEALTH_REPORTER_PATH: api.reporterPath })
      let requests = await api.requests()
      assert.ok(requests.length > 0, JSON.stringify(requests))
      assert.equal(requests.filter((request) => request.path.includes('/comments')).length, 1, JSON.stringify(requests))
      await writeFile(resolve(value.directory, 'bin/df'), '#!/usr/bin/env bash\nprintf "Filesystem 1024-blocks Used Available Capacity Mounted\\n/dev/test 41943040 20971520 20971520 50%% /\\n"\n', { mode: 0o755 })
      const firstRecovery = await value.run({ GH_TOKEN: token, HEALTH_REPORTER_PATH: api.reporterPath })
      assert.equal(firstRecovery.status, 0, firstRecovery.stderr)
      await value.run({ GH_TOKEN: token, HEALTH_REPORTER_PATH: api.reporterPath })
      requests = await api.requests()
      assert.equal(requests.filter((request) => request.body?.state === 'closed').length, 1, JSON.stringify(requests))
      assert.equal(requests.filter((request) => request.path.includes('/comments')).length, 2)
      assert.ok(!requests.some((request) => JSON.stringify(request.body).includes('status:ready-for-agent')))
    })
  } finally {
    await api.cleanup()
  }
})
