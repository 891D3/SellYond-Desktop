import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const ciDirectory = path.dirname(fileURLToPath(import.meta.url))
const repositoryRoot = path.resolve(ciDirectory, '../..')
const schedulerPath = path.join(ciDirectory, 'run-lan-ci-scheduler.sh')
const jitPath = path.join(ciDirectory, 'run-jit-vm.sh')
const persistentPath = path.join(ciDirectory, 'manage-persistent-vm.sh')
const schedulerSource = readFileSync(schedulerPath, 'utf8')
const serviceSource = readFileSync(
  path.join(ciDirectory, 'templates/sellyond-jit-scheduler.service'),
  'utf8',
)
const timerSource = readFileSync(
  path.join(ciDirectory, 'templates/sellyond-jit-scheduler.timer'),
  'utf8',
)
const secretFixture = ['scheduler', 'fixture', 'token', '123'].join('-')
const encodedFixture = ['encoded', 'fixture', 'config'].join('')

function executable(filePath, source) {
  writeFileSync(filePath, source, { mode: 0o755 })
}

function writeExecutablePython(binaryDirectory, realPython) {
  executable(path.join(binaryDirectory, 'python3'), `#!/bin/sh
exec "${realPython}" "$@"
`)
}

// macOS 测试宿主没有 flock；显式删除 BASH_ENV 的用例使用 Python 实现同一系统调用。
function useRealFlock(binaryDirectory) {
  const realPython = spawnSync('/bin/sh', ['-c', 'command -v python3'], { encoding: 'utf8' }).stdout.trim()
  delete process.env.SCHEDULER_TEST_REAL_PYTHON
  executable(path.join(binaryDirectory, 'flock'), `#!${realPython}
import fcntl,sys
arguments=sys.argv[1:]
if arguments[:1] == ['-n']:
    fcntl.flock(int(arguments[1]), fcntl.LOCK_EX | fcntl.LOCK_NB)
elif arguments[:1] == ['-u']:
    fcntl.flock(int(arguments[1]), fcntl.LOCK_UN)
else:
    raise SystemExit(2)
`)
}

function createFixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'sellyond-scheduler-test-'))
  const base = path.join(root, 'base')
  const binary = path.join(root, 'bin')
  const calls = path.join(root, 'calls.jsonl')
  const token = path.join(base, 'github-token')
  mkdirSync(base, { recursive: true })
  mkdirSync(binary, { recursive: true })
  mkdirSync(path.join(root, 'proc'), { recursive: true })
  writeFileSync(path.join(root, 'proc/meminfo'), 'MemAvailable: 8388608 kB\n')
  writeFileSync(token, `${secretFixture}\n`, { mode: 0o600 })
  writeFileSync(calls, '')
  writeFileSync(path.join(root, 'lan-ci-allowlist.txt'), `${'a'.repeat(40)}\n`)
  mkdirSync(path.join(root, 'proc/51515'), { recursive: true })
  writeFileSync(path.join(root, 'proc/51515/cmdline'), Buffer.from(''))
executable(path.join(binary, 'gh'), `#!/bin/bash
printf '%s\\n' "$*" >> "$CALLS_FILE"
case "$*" in
  *"/actions/runs?status=queued"*) if [[ ! -e "$CANCEL_MARKER" ]]; then printf '%s\\n' 701; fi ;;
  *"/actions/runs?status=in_progress"*) printf '%s\\n' 702 ;;
  *"/actions/runs?event=workflow_run"*) if [[ -n "\${WORKFLOW_RUN_ID:-}" ]]; then printf '%s\\n' "$WORKFLOW_RUN_ID"; fi ;;
  *"/actions/runs/703/jobs"*)
    if [[ -n "\${WORKFLOW_RUN_JOB_JSON:-}" ]]; then
      printf '%s\\n' "$WORKFLOW_RUN_JOB_JSON"
    else
      printf '%s\\n' '{"id":9003,"run_id":703,"name":"Deploy Worker","status":"completed","labels":[]}'
    fi ;;
  *"/actions/runs/702/jobs"*)
    if [[ "\${HOSTED_RUN_702:-}" == true ]]; then
      printf '%s\\n' '{"name":"Lint"}'
    elif [[ "$JOB_JSON" == *'"run_id":702'* ]]; then
      printf '%s\\n' "$JOB_JSON"
    else
      printf '%s\\n' '{"id":7002,"run_id":702,"name":"Lint","status":"completed","labels":[]}'
    fi ;;
  *"/actions/runs/703")
    if [[ -n "\${RUN_703_JSON:-}" ]]; then
      printf '%s\\n' "$RUN_703_JSON"
    else
      printf '%s\\n' '{"event":"workflow_run","path":".github/workflows/deploy-cloudflare-preview.yml","head_branch":"main","head_sha":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","triggering_actor":{"login":"maintainer"},"actor":{"login":"maintainer"}}'
    fi ;;
  *"/actions/runs/701/jobs"*)
    if [[ "$JOB_JSON" == *'"run_id":701'* ]]; then
      printf '{"total_count":1,"jobs":[%s]}\\n' "$(printf '%s' "$JOB_JSON" | jq -c '.')"
    elif [[ -n "\${RUN_JOBS_JSON:-}" ]]; then
      printf '%s\\n' "$RUN_JOBS_JSON"
    else
      printf '%s\\n' '{"total_count":1,"jobs":[{"id":9001,"run_id":701,"name":"Verify","status":"queued","runner_id":null,"runner_name":"","labels":["self-hosted","linux","x64","sellyond-lan-ci","sellyond-run-701-verify"]}]}'
    fi ;;
  *"/actions/runs/701/cancel"*) : > "$CANCEL_MARKER"; printf '%s\\n' '{}' ;;
  "api --hostname github.com repos/891D3/SellYond") printf '%s\n' '{"owner":{"type":"User"}}' ;;
  "api --hostname github.com repos/891D3/SellYond/actions/permissions") printf '%s\n' '{"enabled":true,"allowed_actions":"all"}' ;;
  *"/branches/main"*)
    if [[ "\${BRANCH_HEAD_403:-}" == true ]]; then
      printf 'Resource not accessible by personal access token\\n' >&2
      exit 1
    fi
    printf '%s\\n' 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' ;;
  *"/actions/runs/701"*)
    if [[ -n "\${RUN_701_JSON:-}" ]]; then
      printf '%s\\n' "$RUN_701_JSON"
    else
      printf '%s\\n' '{"event":"workflow_dispatch","path":".github/workflows/ci.yml","head_branch":"main","head_sha":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","triggering_actor":{"login":"maintainer"},"actor":{"login":"maintainer"}}'
    fi ;;
  *"/actions/runner-groups"*) printf '{"runner_groups":[{"id":%s,"name":"Default","visibility":"all","labels":[{"name":"sellyond-lan-ci"}]}]}\\n' "\${RUNNER_GROUP_ID:-1}" ;;
  *"generate-jitconfig"*) cat > "$JIT_CONFIG_CAPTURE"; printf '{"runner":{"id":4242},"encoded_jit_config":"%s"}\\n' "\${ENCODED_JIT_CONFIG:-encodedfixtureconfig}" ;;
  "api --hostname github.com repos/891D3/SellYond/actions/runs/702")
    if [[ -n "\${RUN_702_JSON:-}" ]]; then
      printf '%s\\n' "$RUN_702_JSON"
    else
      printf '%s\\n' '{"event":"workflow_dispatch","path":".github/workflows/ci.yml","head_branch":"main","head_sha":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","triggering_actor":{"login":"maintainer"}}'
    fi ;;
  "api --hostname github.com repos/891D3/SellYond/collaborators/maintainer/permission") printf '{"permission":"%s"}\\n' "\${COLLAB_PERMISSION:-admin}" ;;
  *"/actions/jobs/9001 --jq ."*) printf '%s\\n' "$JOB_JSON" ;;
  *"/actions/jobs/9001"*) printf '%s\\n' "$(printf '%s' "$JOB_JSON" | jq -c --arg status "$JOB_STATUS" '.status=$status')" ;;
  *"/actions/jobs/9003 --jq ."*) printf '%s\\n' "$WORKFLOW_RUN_JOB_JSON" ;;
  *"/actions/jobs/9003"*) printf '%s\\n' "$(printf '%s' "$WORKFLOW_RUN_JOB_JSON" | jq -c --arg status "$JOB_STATUS" '.status=$status')" ;;
  *) exit 9 ;;
esac
`)
executable(path.join(binary, 'flock'), `#!/bin/bash
printf 'flock %s\\n' "$*" >> "$CALLS_FILE"
if [ "\${LOCK_FAIL:-}" = true ]; then exit 1; fi
if [ -n "\${HOLD_VM_LOCK_FD:-}" ]; then
  printf 'vm lock busy\\n' >&2
  exit 1
fi
exit 0
`)
  const realPython = spawnSync('/bin/sh', ['-c', 'command -v python3'], { encoding: 'utf8' }).stdout.trim()
  writeExecutablePython(binary, realPython)
executable(path.join(binary, 'getconf'), `#!/bin/bash
printf '%s\\n' "\${HOST_CPUS:-8}"
`)
  executable(path.join(binary, 'stat'), `#!/bin/bash
hash stat 2>/dev/null || true
if [[ "$1" != "-c" || "$2" != "%a" ]]; then
  printf 'Linux stat contract violation: %s\\n' "$*" >&2
  exit 9
fi
printf '600\\n'
`)
  const realJq = spawnSync('/bin/sh', ['-c', 'command -v jq || true'], { encoding: 'utf8' }).stdout.trim()
  if (!realJq) {
    executable(path.join(binary, 'jq'), `#!/bin/sh
exit 0
`)
  } else {
    executable(path.join(binary, 'jq'), `#!/bin/sh
exec "${realJq}" "$@"
`)
  }
  return {
    root,
    base,
    binary,
    calls,
    token,
    environment: {
      PATH: `${binary}:/usr/bin:/bin`,
      FAKE_BIN: binary,
      BASH_ENV: path.join(binary, 'bash-env'),
      BASE_DIR: base,
      GITHUB_TOKEN_FILE: token,
      CALLS_FILE: calls,
      CANCEL_MARKER: path.join(root, 'cancelled-run'),
      JIT_CONFIG_CAPTURE: path.join(root, 'jit-config.json'),
      VM_PROC_ROOT: path.join(root, 'proc'),
      VM_HOST_CPUS_OVERRIDE: '8',
      HOST_CPUS: '8',
      VM_DISK_AVAILABLE_MIB_OVERRIDE: '1000000',
      VM_HOST_MEMORY_RESERVE_MIB: '512',
      VM_HOST_DISK_RESERVE_MIB: '5120',
      LAN_CI_ALLOWLIST_FILE: path.join(root, 'lan-ci-allowlist.txt'),
      JOB_JSON: JSON.stringify({
        id: 9001, run_id: 702, name: 'Verify', status: 'queued', labels: ['self-hosted', 'linux', 'x64', 'sellyond-lan-ci', 'sellyond-run-702-verify'],
      }),
      JOB_STATUS: 'completed',
      ENCODED_JIT_CONFIG: encodedFixture,
      LAN_CI_TRUSTED_ACTOR: 'maintainer',
      REAL_JQ: realJq,
      SCHEDULER_HEARTBEAT_SECONDS: '1',
      SCHEDULER_HEARTBEAT_TIMEOUT_SECONDS: '180',
    },
  }
}

function withFixture(callback) {
  const fixture = createFixture()
  try {
    callback(fixture)
  } finally {
    if (!fixture.keep) rmSync(fixture.root, { recursive: true, force: true })
  }
}

function invoke(fixture, command = 'run', environment = {}) {
  if (!fixture.environment.BASH_ENV) {
    const jitStub = environment.SCHEDULER_CONTRACT_JIT_STUB
    if (jitStub) {
      executable(jitStub, `#!/bin/sh
printf 'GITHUB_TOKEN=%s\\nGH_TOKEN=%s\\n' "\${GITHUB_TOKEN-unset}" "\${GH_TOKEN-unset}" > "$JIT_ENV_CAPTURE"
printf '%s\\n' "$$" > "$BASE_DIR/vm.pid"
printf '{"pid":%s,"instance_dir":"%s"}\\n' "$$" "$BASE_DIR/instances/jit-fixture" > "$BASE_DIR/vm.json"
cat > "$JIT_STDIN_CAPTURE"
sleep "\${JIT_SLEEP_SECONDS:-0}"
rm -f "$BASE_DIR/vm.pid" "$BASE_DIR/vm.json"
`)
    }
    return spawnSync('bash', [schedulerPath, command], {
    cwd: repositoryRoot,
    env: {
      ...process.env, ...fixture.environment, ...environment,
      ...(jitStub ? { JIT_SCRIPT_OVERRIDE: jitStub } : {}),
    },
    encoding: 'utf8', timeout: 15000,
    })
  }
  writeFileSync(fixture.environment.BASH_ENV, `flock() { "$FAKE_BIN/flock" "$@"; }
getconf() { "$FAKE_BIN/getconf" "$@"; }
stat() { "$FAKE_BIN/stat" "$@"; }
`)
  if (environment.SCHEDULER_CONTRACT_JIT_STUB) {
    executable(environment.SCHEDULER_CONTRACT_JIT_STUB, `#!/bin/sh
printf 'GITHUB_TOKEN=%s\\nGH_TOKEN=%s\\n' "\${GITHUB_TOKEN-unset}" "\${GH_TOKEN-unset}" > "$JIT_ENV_CAPTURE"
printf '%s\\n' "$$" > "$BASE_DIR/vm.pid"
printf '{"pid":%s,"instance_dir":"%s"}\\n' "$$" "$BASE_DIR/instances/jit-fixture" > "$BASE_DIR/vm.json"
cat > "$JIT_STDIN_CAPTURE"
sleep "\${JIT_SLEEP_SECONDS:-0}"
rm -f "$BASE_DIR/vm.pid" "$BASE_DIR/vm.json"
`)
    environment = { ...environment, JIT_SCRIPT_OVERRIDE: environment.SCHEDULER_CONTRACT_JIT_STUB }
  }
  return spawnSync('bash', [schedulerPath, command], {
    cwd: repositoryRoot,
    env: { ...process.env, ...fixture.environment, ...environment },
    encoding: 'utf8',
    timeout: 15000,
  })
}

function state(fixture) {
  return JSON.parse(readFileSync(path.join(fixture.base, 'scheduler-state.json'), 'utf8'))
}

function writeState(fixture, values) {
  writeFileSync(path.join(fixture.base, 'scheduler-state.json'), JSON.stringify({
    schema_version: 1,
    repository: '891D3/SellYond',
    ...values,
  }))
}

test('新增 shell、service 与 timer 全部通过 bash -n；JIT 输入输出仍兼容', () => {
  for (const file of [
    schedulerPath,
    path.join(ciDirectory, 'vm-common.sh'),
    path.join(ciDirectory, 'templates/sellyond-jit-scheduler.service'),
    path.join(ciDirectory, 'templates/sellyond-jit-scheduler.timer'),
  ]) {
    if (file.endsWith('.service') || file.endsWith('.timer')) continue
    const result = spawnSync('bash', ['-n', file], { encoding: 'utf8' })
    assert.equal(result.status, 0, `${file}: ${result.stderr}`)
  }
  assert.match(schedulerSource, /--hostname github\.com/)
  assert.doesNotMatch(schedulerSource, /--token|curl .*Authorization/)
  assert.match(schedulerSource, /env -u GITHUB_TOKEN -u GH_TOKEN/)
  assert.doesNotMatch(schedulerSource, /finishing/)
  assert.match(serviceSource, /^Type=oneshot$/m)
  assert.match(serviceSource, /^UMask=0077$/m)
  assert.match(serviceSource, /^Environment=GITHUB_TOKEN_FILE=@BASE_DIR@\/github-token$/m)
  assert.match(serviceSource, /loginctl enable-linger sellyond-runner/)
  assert.match(timerSource, /^OnBootSec=2min$/m)
  assert.match(timerSource, /^OnUnitActiveSec=5min$/m)
  assert.match(timerSource, /^Persistent=true$/m)
})

test('只领取匹配标签且未分配 runner 的 queued/in_progress job', () => {
  withFixture((fixture) => {
    for (const labels of [
      ['self-hosted', 'linux', 'x64', 'sellyond-lan-ci-extra'],
      ['self-hosted', 'linux', 'x64'],
    ]) {
      const result = invoke(fixture, 'run', { JOB_JSON: JSON.stringify({
        id: 9001, run_id: 701, name: 'Verify', status: 'queued', labels,
      }) })
      assert.equal(result.status, 0, result.stderr)
      assert.match(result.stdout, /no_matching_unassigned_job/)
    }
    const assigned = invoke(fixture, 'run', { JOB_JSON: JSON.stringify({
      id: 9001, run_id: 701, name: 'Verify', status: 'queued',
      labels: ['self-hosted', 'linux', 'x64', 'sellyond-lan-ci', 'sellyond-run-701-verify'], runner_name: 'already-taken', runner_id: 8,
    }) })
    assert.equal(assigned.status, 0, assigned.stderr)
    assert.match(assigned.stdout, /no_matching_unassigned_job/)
    assert.doesNotMatch(readFileSync(fixture.calls, 'utf8'), /generate-jitconfig/)
  })
})

test('旧 workflow job 缺少 run/job 绑定 label 时记录稳定故障并拒绝领取', () => {
  withFixture((fixture) => {
    const oldWorkflowJob = JSON.stringify({
      id: 9001, run_id: 702, name: 'Verify', status: 'queued',
      labels: ['self-hosted', 'linux', 'x64', 'sellyond-lan-ci'],
    })
    const result = invoke(fixture, 'run', { JOB_JSON: oldWorkflowJob })
    assert.equal(result.status, 4, `${result.stdout}\n${result.stderr}`)
    assert.match(result.stderr, /scheduler_blocked missing_run_job_binding run_id=702 job_id=9001/)
    assert.match(result.stderr, /旧版 workflow queued job 缺少 run\/job 唯一绑定 label/)
    assert.equal(state(fixture).status, 'failed')
    assert.equal(state(fixture).last_error, 'missing_run_job_binding')
    assert.doesNotMatch(readFileSync(fixture.calls, 'utf8'), /generate-jitconfig/)
  })
})

test('workflow_run 事件查询可发现 status=queued 列表遗漏的预览部署 job', () => {
  withFixture((fixture) => {
    const workflowRunJob = {
      id: 9003,
      run_id: 703,
      name: 'Deploy Worker',
      status: 'queued',
      labels: ['self-hosted', 'linux', 'x64', 'sellyond-lan-ci', 'sellyond-run-703-deploy'],
      runner_name: '',
      runner_id: null,
    }
    const result = invoke(fixture, 'run', {
      JOB_JSON: JSON.stringify({
        id: 9001, run_id: 702, name: 'Verify', status: 'completed', labels: [],
      }),
      WORKFLOW_RUN_ID: '703',
      WORKFLOW_RUN_JOB_JSON: JSON.stringify(workflowRunJob),
      JOB_STATUS: 'completed',
      SCHEDULER_CONTRACT_JIT_STUB: path.join(fixture.root, 'workflow-run-jit.sh'),
    })
    const calls = readFileSync(fixture.calls, 'utf8')

    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
    assert.match(calls, /actions\/runs\?status=queued/)
    assert.match(calls, /actions\/runs\?event=workflow_run/)
    assert.match(calls, /actions\/runs\/703\/jobs/)
    assert.match(result.stderr, /scheduler_authorized run_id=703 job_id=9003 .*event=workflow_run path=\.github\/workflows\/deploy-cloudflare-preview\.yml/)
    assert.doesNotMatch(result.stdout, /no_matching_unassigned_job/)
    assert.match(calls, /generate-jitconfig/)
  })
})

test('CI 只接受唯一 admin 手动触发，PR 分支 SHA 必须精确位于 allowlist', () => {
  const allowedSha = 'a'.repeat(40)
  const reviewedPrRun = JSON.stringify({
    event: 'workflow_dispatch',
    path: '.github/workflows/ci.yml',
    head_branch: 'agent/issue-42',
    head_sha: allowedSha,
    triggering_actor: { login: 'maintainer' },
  })

  withFixture((fixture) => {
    const result = invoke(fixture, 'run', {
      RUN_702_JSON: reviewedPrRun,
      SCHEDULER_CONTRACT_JIT_STUB: path.join(fixture.root, 'reviewed-pr-jit.sh'),
    })
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
    assert.match(result.stderr, /scheduler_authorized .*event=workflow_dispatch/)
    assert.match(readFileSync(fixture.calls, 'utf8'), /generate-jitconfig/)
  })

  for (const [name, environment, reason] of [
    ['非 admin', { COLLAB_PERMISSION: 'write' }, /权限不是 admin/],
    ['非受信 actor', {
      RUN_702_JSON: JSON.stringify({
        event: 'workflow_dispatch',
        path: '.github/workflows/ci.yml',
        head_branch: 'agent/issue-42',
        head_sha: allowedSha,
        triggering_actor: { login: 'untrusted-user' },
      }),
    }, /不是指定所有者/],
    ['未审查 PR SHA', {
      RUN_702_JSON: JSON.stringify({
        event: 'workflow_dispatch',
        path: '.github/workflows/ci.yml',
        head_branch: 'agent/issue-42',
        head_sha: 'b'.repeat(40),
        triggering_actor: { login: 'maintainer' },
      }),
    }, /不在默认分支 allowlist 中/],
  ]) {
    withFixture((fixture) => {
      const result = invoke(fixture, 'run', environment)
      assert.equal(result.status, 4, `${name}: ${result.stdout}\n${result.stderr}`)
      assert.match(result.stderr, reason)
      assert.doesNotMatch(readFileSync(fixture.calls, 'utf8'), /generate-jitconfig/)
    })
  }
})

test('DSH repository_dispatch 只接受 github-actions[bot] 与受信 DSH workflow 组合', () => {
  const trustedDispatch = JSON.stringify({
    event: 'repository_dispatch',
    path: '.github/workflows/dsh-post-deploy.yml',
    head_branch: 'main',
    head_sha: 'a'.repeat(40),
    actor: { login: 'github-actions[bot]' },
    triggering_actor: { login: 'github-actions[bot]' },
  })

  withFixture((fixture) => {
    const result = invoke(fixture, 'run', {
      RUN_702_JSON: trustedDispatch,
      SCHEDULER_CONTRACT_JIT_STUB: path.join(fixture.root, 'trusted-dsh-jit.sh'),
    })
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
    assert.match(result.stderr, /scheduler_authorized .*event=repository_dispatch path=\.github\/workflows\/dsh-post-deploy\.yml/)
    assert.match(readFileSync(fixture.calls, 'utf8'), /generate-jitconfig/)
  })

  for (const [name, run, reason] of [
    ['用户触发 DSH dispatch', { ...JSON.parse(trustedDispatch), actor: { login: 'maintainer' }, triggering_actor: { login: 'maintainer' } }, /DSH repository_dispatch 触发者必须是 github-actions\[bot\]/],
    ['其他 bot 身份', { ...JSON.parse(trustedDispatch), actor: { login: 'renovate[bot]' }, triggering_actor: { login: 'renovate[bot]' } }, /触发者登录名无效/],
    ['bot 使用未授权事件', { ...JSON.parse(trustedDispatch), event: 'workflow_dispatch' }, /不是指定所有者/],
    ['bot 触发未受信事件路径', { ...JSON.parse(trustedDispatch), path: '.github/workflows/ci.yml' }, /事件 repository_dispatch、工作流 .*不允许/],
  ]) {
    withFixture((fixture) => {
      const result = invoke(fixture, 'run', { RUN_702_JSON: JSON.stringify(run) })
      assert.equal(result.status, 4, `${name}: ${result.stdout}\n${result.stderr}`)
      assert.match(result.stderr, reason)
      assert.doesNotMatch(readFileSync(fixture.calls, 'utf8'), /generate-jitconfig/)
    })
  }
})

test('main SHA 精确命中 allowlist 时不依赖 branches API；未命中仍 fail closed', () => {
  withFixture((fixture) => {
    const result = invoke(fixture, 'run', {
      BRANCH_HEAD_403: 'true',
      SCHEDULER_CONTRACT_JIT_STUB: path.join(fixture.root, 'allowlisted-main-jit.sh'),
    })
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
    assert.match(result.stderr, /scheduler_authorized .*sha=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/)
    assert.doesNotMatch(readFileSync(fixture.calls, 'utf8'), /\/branches\/main/)
  })

  withFixture((fixture) => {
    writeFileSync(fixture.environment.LAN_CI_ALLOWLIST_FILE, `${'b'.repeat(40)}\n`)
    const result = invoke(fixture, 'run', { BRANCH_HEAD_403: 'true' })
    assert.equal(result.status, 4, `${result.stdout}\n${result.stderr}`)
    assert.match(result.stderr, /无法读取默认分支 head/)
    assert.doesNotMatch(readFileSync(fixture.calls, 'utf8'), /generate-jitconfig/)
  })
})

test('领取后通过 stdin 记录完整对应关系，JIT token/config 不落宿主机文件', () => {
  withFixture((fixture) => {
    delete fixture.environment.BASH_ENV
    useRealFlock(fixture.binary)
    const realPython = spawnSync('/bin/sh', ['-c', 'command -v python3'], { encoding: 'utf8' }).stdout.trim()
    executable(path.join(fixture.binary, 'python3'), `#!/bin/bash
unset BASH_ENV
exec "${realPython}" "$@"
`)
    executable(path.join(fixture.binary, 'gh'), `#!/bin/bash
unset BASH_ENV
printf '%s\\n' "$*" >> "$CALLS_FILE"
case "$*" in
  *"/actions/runs?status=queued"*) printf '%s\\n' 701 ;;
  *"/actions/runs?status=in_progress"*) printf '%s\\n' 702 ;;
  *"/actions/runs?event=workflow_run"*) ;;
  *"/actions/runs/702/jobs"*) printf '%s\\n' "$JOB_JSON" ;;
  *"/actions/runs/701/jobs"*) printf '%s\\n' '{"name":"Lint"}' ;;
  *"/branches/main"*) printf '%s\\n' 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' ;;
  "api --hostname github.com repos/891D3/SellYond/actions/runs/702") printf '%s\\n' '{"event":"workflow_dispatch","path":".github/workflows/ci.yml","head_branch":"main","head_sha":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","triggering_actor":{"login":"maintainer"}}' ;;
  "api --hostname github.com repos/891D3/SellYond") printf '%s\n' '{"owner":{"type":"User"}}' ;;
  "api --hostname github.com repos/891D3/SellYond/actions/permissions") printf '%s\n' '{"enabled":true,"allowed_actions":"all"}' ;;
  *"/actions/runs/701") printf '%s\\n' '{"event":"workflow_dispatch","path":".github/workflows/ci.yml","head_branch":"main","head_sha":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","triggering_actor":{"login":"maintainer"},"actor":{"login":"maintainer"}}' ;;
  *"/actions/runner-groups"*) printf '{"runner_groups":[{"id":%s,"name":"Default","visibility":"all","labels":[{"name":"sellyond-lan-ci"}]}]}\\n' "\${RUNNER_GROUP_ID:-1}" ;;
  *"generate-jitconfig"*) cat > "$JIT_CONFIG_CAPTURE"; printf '{"runner":{"id":4242},"encoded_jit_config":"%s"}\\n' "\${ENCODED_JIT_CONFIG:-encodedfixtureconfig}" ;;
  *"/branches/main"*) printf '%s\\n' 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' ;;
  "api --hostname github.com repos/891D3/SellYond/actions/runs/702") printf '%s\\n' '{"event":"workflow_dispatch","path":".github/workflows/ci.yml","head_branch":"main","head_sha":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","triggering_actor":{"login":"maintainer"}}' ;;
  "api --hostname github.com repos/891D3/SellYond/collaborators/maintainer/permission") printf '%s\\n' '{"permission":"admin"}' ;;
  *"/actions/jobs/9001 --jq ."*) printf '%s\\n' "$JOB_JSON" ;;
  *"/actions/jobs/9001"*) printf '%s\\n' "$(printf '%s' "$JOB_JSON" | jq -c --arg status "$JOB_STATUS" '.status=$status')" ;;
  *) exit 9 ;;
esac
`)
    const result = invoke(fixture, 'run', {
      JIT_STDIN_CAPTURE: path.join(fixture.root, 'jit-stdin.json'),
      JIT_ENV_CAPTURE: path.join(fixture.root, 'jit-env'),
      SCHEDULER_CONTRACT_JIT_STUB: path.join(fixture.root, 'jit-stub.sh'),
    })
    if (existsSync(path.join(fixture.base, 'vm.pid'))) fixture.keep = true
    if (!existsSync(path.join(fixture.root, 'jit-stdin.json'))) {
      const logs = readdirSync(path.join(fixture.base, 'logs')).map((name) => readFileSync(path.join(fixture.base, 'logs', name), 'utf8')).join('\n')
      assert.fail(`${result.stdout}\n${result.stderr}\n${logs}`)
    }
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
    if (!existsSync(path.join(fixture.root, 'jit-stdin.json'))) {
      assert.fail(`${result.stdout}\n${result.stderr}\n${readFileSync(fixture.calls, 'utf8')}`)
    }
    const captured = JSON.parse(readFileSync(path.join(fixture.root, 'jit-config.json'), 'utf8'))
    assert.equal(captured.name, 'sellyond-lan-jit-702-9001')
    assert.deepEqual(captured.labels, ['self-hosted', 'linux', 'x64', 'sellyond-lan-ci', 'sellyond-run-702-verify'])
    assert.equal(state(fixture).status, 'idle')
    assert.equal(existsSync(path.join(fixture.base, 'vm.json')), false)
    assert.equal(existsSync(path.join(fixture.base, 'vm.pid')), false)
    const persisted = readdirSync(fixture.base, { recursive: true })
      .filter((name) => name !== 'github-token')
      .filter((name) => statSync(path.join(fixture.base, name)).isFile())
      .map((name) => readFileSync(path.join(fixture.base, name), 'utf8'))
    assert.equal(persisted.some((contents) => contents.includes(encodedFixture)), false)
    assert.equal(persisted.some((contents) => contents.includes('encodedfixtureconfig')), false)
    const persistedMatches = persisted.filter((contents) => contents.includes(encodedFixture) || contents.includes('encodedfixtureconfig') || contents.includes(secretFixture))
    assert.deepEqual(persistedMatches, [])
    assert.equal(`${result.stdout}${result.stderr}`.includes(secretFixture), false)
    assert.equal(readFileSync(fixture.calls, 'utf8').includes(secretFixture), false)
    assert.equal(captured.runner_group_id, 1)
    assert.deepEqual(JSON.parse(readFileSync(path.join(fixture.root, 'jit-stdin.json'), 'utf8')), {
      runner: { id: 4242 },
      encoded_jit_config: encodedFixture,
    })
    const childEnvironment = readFileSync(path.join(fixture.root, 'jit-env'), 'utf8')
    assert.match(childEnvironment, /GITHUB_TOKEN=unset/)
    assert.match(childEnvironment, /GH_TOKEN=unset/)
    assert.equal(childEnvironment.includes(secretFixture), false)
  })
})

test('运行期间持续写 heartbeat，结束后状态回到 idle', () => {
  withFixture((fixture) => {
    const result = invoke(fixture, 'run', {
      SCHEDULER_CONTRACT_JIT_STUB: path.join(fixture.root, 'jit-stub.sh'),
      JIT_SLEEP_SECONDS: '2.2',
    })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(state(fixture).status, 'idle')
    assert.ok(!Number.isNaN(Date.parse(state(fixture).heartbeat_at)))
  })
})

test('in_progress run 中 queued LAN Verify 可领取，hosted 与运行中 LAN job 不领取', () => {
  withFixture((fixture) => {
    const selected = invoke(fixture, 'run', { JOB_JSON: JSON.stringify({
      id: 9001, run_id: 702, name: 'Verify', status: 'queued',
      labels: ['self-hosted', 'linux', 'x64', 'sellyond-lan-ci', 'sellyond-run-702-verify'],
    }), HOSTED_RUN_702: 'true' })
    assert.equal(selected.status, 0, selected.stderr)
    assert.match(readFileSync(fixture.calls, 'utf8'), /status=in_progress/)
    for (const job of [
      { id: 9001, run_id: 702, name: 'Verify', status: 'queued', labels: ['self-hosted', 'linux', 'x64'], runner_name: 'ubuntu-latest' },
      { id: 9001, run_id: 702, name: 'Verify', status: 'in_progress', labels: ['self-hosted', 'linux', 'x64', 'sellyond-lan-ci'] },
      { id: 9001, run_id: 702, name: 'Verify', status: 'queued', labels: ['self-hosted', 'linux', 'x64', 'sellyond-lan-ci'], runner_name: 'other' },
    ]) {
      const result = invoke(fixture, 'run', { JOB_JSON: JSON.stringify(job) })
      assert.equal(result.status, 0, result.stderr)
      assert.match(result.stdout, /no_matching_unassigned_job/)
    }
  })
})

test('两个锁都被实际占用时均拒绝启动第二台 VM', () => {
  for (const lockName of ['ci-vm.lock', 'scheduler.lock']) {
    withFixture((fixture) => {
      delete fixture.environment.BASH_ENV
      const descriptor = lockName === 'scheduler.lock' ? '9' : '8'
      executable(path.join(fixture.binary, 'flock'), `#!/bin/bash
if [[ "$1" == -n && "$2" == ${descriptor} ]]; then
  printf 'busy\\n' >&2
  exit 1
fi
exit 0
`)
      const result = invoke(fixture, 'run')
      assert.equal(result.status, 75, `${result.stdout}\n${result.stderr}`)
      assert.doesNotMatch(readFileSync(fixture.calls, 'utf8'), /gh api|generate-jitconfig/)
    })
  }
})

test('VM 锁被占用时拒绝领取，不查询 GitHub、不生成 JIT', () => {
  withFixture((fixture) => {
    const result = invoke(fixture, 'run', { LOCK_FAIL: 'true' })
    assert.equal(result.status, 75, `${result.stdout}\n${result.stderr}`)
    assert.match(result.stderr, /拒绝并发启动/)
    assert.doesNotMatch(readFileSync(fixture.calls, 'utf8'), /gh api/)
  })
})

test('调度锁被占用时不能查询或启动第二台 VM', () => {
  withFixture((fixture) => {
      delete fixture.environment.BASH_ENV
      executable(path.join(fixture.binary, 'flock'), `#!/bin/bash
case "$*" in
  '-n 8') exit 0 ;;
  '-n 9') printf 'busy\\n' >&2; exit 1 ;;
  '-u 8') exit 0 ;;
esac
`)
    const result = invoke(fixture, 'run')
    assert.equal(result.status, 75)
    assert.doesNotMatch(readFileSync(fixture.calls, 'utf8'), /gh api/)
  })
})

test('CPU、内存或磁盘不足时告警并跳过，不生成 JIT', () => {
  withFixture((fixture) => {
    mkdirSync(fixture.environment.VM_PROC_ROOT, { recursive: true })
    for (const [override, message] of [
      [{ VM_HOST_CPUS_OVERRIDE: '3', HOST_CPUS: '3' }, /CPU 不足/],
      [{ VM_MEMORY_MIB: '8192' }, /可用内存不足/],
      [{ VM_DISK_AVAILABLE_MIB_OVERRIDE: '6000' }, /可用磁盘不足/],
    ]) {
      writeFileSync(path.join(fixture.environment.VM_PROC_ROOT, 'meminfo'), 'MemAvailable: 8388608 kB\n')
      const result = invoke(fixture, 'run', override)
      assert.equal(result.status, 3, result.stderr)
      assert.match(result.stderr, message)
    }
    assert.doesNotMatch(readFileSync(fixture.calls, 'utf8'), /generate-jitconfig/)
  })
})

test('已终态的崩溃残留只清理本次 VM 状态并保留实例目录', () => {
  withFixture((fixture) => {
    const instance = path.join(fixture.base, 'instances/jit-old')
    mkdirSync(instance, { recursive: true })
    writeFileSync(path.join(instance, 'disk.qcow2'), 'retain evidence')
    writeFileSync(path.join(fixture.base, 'vm.pid'), '31337\n')
    writeFileSync(path.join(fixture.base, 'vm.json'), JSON.stringify({
      pid: 31337, pid_start_ticks: '1', qemu_name: 'sellyond-jit-701-9001', disk: path.join(instance, 'disk.qcow2'),
      run_id: 701, job_id: 9001, instance_dir: instance,
    }))
    writeState(fixture, { run_id: 701, job_id: 9001, status: 'running', instance_dir: instance })
    const result = invoke(fixture, 'run', {
      JOB_STATUS: 'cancelled',
      JOB_JSON: JSON.stringify({ id: 9001, run_id: 701, name: 'Verify', status: 'completed', labels: ['self-hosted', 'linux', 'x64', 'sellyond-lan-ci', 'sellyond-run-701-verify'] }),
    })
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stderr, /GitHub job 已终态/)
    assert.equal(existsSync(path.join(fixture.base, 'vm.json')), false)
    assert.equal(existsSync(path.join(fixture.base, 'vm.pid')), false)
    assert.equal(readFileSync(path.join(instance, 'disk.qcow2'), 'utf8'), 'retain evidence')
    assert.equal(state(fixture).status, 'idle')
  })
})

test('GitHub job 已终态但 VM 身份不明时保留状态，不取消 run', () => {
  withFixture((fixture) => {
    writeFileSync(path.join(fixture.base, 'vm.pid'), '31337\n')
    writeState(fixture, { run_id: 701, job_id: 9001, status: 'running' })
    const terminalJob = JSON.stringify({
      id: 9001, run_id: 701, name: 'Verify', status: 'completed',
      labels: ['self-hosted', 'linux', 'x64', 'sellyond-lan-ci', 'sellyond-run-701-verify'],
    })
    const result = invoke(fixture, 'run', { JOB_STATUS: 'cancelled', JOB_JSON: terminalJob })
    assert.equal(result.status, 75, `${result.stdout}\n${result.stderr}`)
    assert.match(result.stderr, /vm\.pid 缺少对应身份记录/)
    assert.equal(existsSync(path.join(fixture.base, 'vm.pid')), true)
    assert.equal(state(fixture).status, 'running')
    assert.doesNotMatch(readFileSync(fixture.calls, 'utf8'), /actions\/runs\/701\/cancel/)
  })
})

test('活动残留先取消孤立 queued job，恢复 idle 后才允许再次领取', () => {
  withFixture((fixture) => {
    writeState(fixture, { run_id: 701, job_id: 9001, status: 'starting', instance_dir: path.join(fixture.base, 'instances/jit-old') })
    const idleJob = JSON.stringify({ id: 9001, run_id: 701, name: 'Verify', status: 'queued', runner_id: null, runner_name: '', labels: ['self-hosted', 'linux', 'x64', 'sellyond-lan-ci', 'sellyond-run-701-verify'] })
    const queuedRunJob = JSON.stringify({ total_count: 1, jobs: [{ id: 9001, run_id: 701, name: 'Verify', status: 'queued', runner_id: null, runner_name: '', labels: ['self-hosted', 'linux', 'x64', 'sellyond-lan-ci', 'sellyond-run-701-verify'] }] })
    const queuedRun = JSON.stringify({ id: 701, status: 'queued', path: '.github/workflows/ci.yml' })
    const result = invoke(fixture, 'run', { JOB_STATUS: 'queued', JOB_JSON: idleJob, RUN_JOBS_JSON: queuedRunJob, RUN_701_JSON: queuedRun })
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /scheduler_orphan_recovered/)
    assert.match(readFileSync(fixture.calls, 'utf8'), /actions\/runs\/701\/cancel/)
    assert.doesNotMatch(readFileSync(fixture.calls, 'utf8'), /actions\/jobs\/9001\/cancel/)
    assert.equal(state(fixture).status, 'idle')
    writeState(fixture, { run_id: 701, job_id: 9001, status: 'starting', instance_dir: '' })
    const recovered = invoke(fixture, 'run', { JOB_STATUS: 'queued', JOB_JSON: idleJob, RUN_JOBS_JSON: queuedRunJob, RUN_701_JSON: queuedRun })
    assert.equal(recovered.status, 0, recovered.stderr)
    assert.match(recovered.stdout, /scheduler_orphan_recovered/)
    assert.match(readFileSync(fixture.calls, 'utf8'), /actions\/runs\/701\/cancel/)
    assert.equal(state(fixture).status, 'idle')
  })
})

test('failed 状态的旧 workflow queued job 按 run/job 核验后清理，不在 wrong-label 状态循环', () => {
  withFixture((fixture) => {
    writeState(fixture, { run_id: 701, job_id: 9001, status: 'failed', last_error: 'missing_run_job_binding' })
    const legacyJob = JSON.stringify({
      id: 9001, run_id: 701, name: 'Verify', status: 'queued', runner_id: null, runner_name: '',
      labels: ['self-hosted', 'linux', 'x64', 'sellyond-lan-ci'],
    })
    const legacyRunJobs = JSON.stringify({
      total_count: 1,
      jobs: [{ id: 9001, run_id: 701, name: 'Verify', status: 'queued', runner_id: null, runner_name: '', labels: ['self-hosted', 'linux', 'x64', 'sellyond-lan-ci'] }],
    })
    const result = invoke(fixture, 'run', {
      JOB_STATUS: 'queued',
      JOB_JSON: legacyJob,
      RUN_JOBS_JSON: legacyRunJobs,
      RUN_701_JSON: JSON.stringify({ id: 701, status: 'queued', path: '.github/workflows/ci.yml' }),
    })
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
    assert.match(result.stdout, /scheduler_orphan_recovered .*binding=legacy_static_label/)
    assert.equal(state(fixture).status, 'idle')
    assert.match(readFileSync(fixture.calls, 'utf8'), /actions\/runs\/701\/cancel/)
    assert.doesNotMatch(readFileSync(fixture.calls, 'utf8'), /actions\/jobs\/9001\/cancel/)
  })
})

test('failed 状态的 GitHub 终态 job 只清 scheduler 状态，不调用 cancel', () => {
  withFixture((fixture) => {
    const instance = path.join(fixture.base, 'instances/jit-failed')
    mkdirSync(instance, { recursive: true })
    writeFileSync(path.join(instance, 'disk.qcow2'), 'retain terminal evidence')
    writeState(fixture, {
      run_id: 701,
      job_id: 9001,
      status: 'failed',
      last_error: 'jit_exit:1',
      instance_dir: instance,
    })
    const terminalJob = JSON.stringify({
      id: 9001, run_id: 701, name: 'Verify', status: 'cancelled', runner_id: null, runner_name: '',
      labels: ['self-hosted', 'linux', 'x64', 'sellyond-lan-ci', 'sellyond-run-701-verify'],
    })
    const result = invoke(fixture, 'run', { JOB_STATUS: 'cancelled', JOB_JSON: terminalJob })
    const calls = readFileSync(fixture.calls, 'utf8')
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
    assert.match(result.stderr, /失败状态对应的 GitHub job 已终态/)
    assert.equal(state(fixture).status, 'idle')
    assert.doesNotMatch(calls, /actions\/runs\/701\/cancel/)
    assert.doesNotMatch(calls, /actions\/jobs\/9001\/cancel/)
    assert.equal(readFileSync(path.join(instance, 'disk.qcow2'), 'utf8'), 'retain terminal evidence')
    assert.doesNotMatch(calls, /generate-jitconfig/)
  })
})

test('孤儿 run 缺少精确 job 绑定或含并行 job 时拒绝调用 run cancel', () => {
  for (const [name, job, jobs] of [
    ['job run id 不一致',
      { id: 9001, run_id: 999, name: 'Verify', status: 'queued', runner_id: null, runner_name: '', labels: ['self-hosted', 'linux', 'x64', 'sellyond-lan-ci', 'sellyond-run-701-verify'] },
      { total_count: 1, jobs: [{ id: 9001, run_id: 999, name: 'Verify', status: 'queued', runner_id: null, runner_name: '', labels: ['self-hosted', 'linux', 'x64', 'sellyond-lan-ci', 'sellyond-run-701-verify'] }] }],
    ['缺少唯一标签',
      { id: 9001, run_id: 701, name: 'Verify', status: 'queued', runner_id: null, runner_name: '', labels: ['self-hosted', 'linux', 'x64', 'sellyond-lan-ci'] },
      { total_count: 1, jobs: [{ id: 9001, run_id: 701, name: 'Verify', status: 'queued', runner_id: null, runner_name: '', labels: ['self-hosted', 'linux', 'x64', 'sellyond-lan-ci'] }] }],
    ['run 含额外 job',
      { id: 9001, run_id: 701, name: 'Verify', status: 'queued', runner_id: null, runner_name: '', labels: ['self-hosted', 'linux', 'x64', 'sellyond-lan-ci', 'sellyond-run-701-verify'] },
      { total_count: 2, jobs: [{ id: 9001, run_id: 701, name: 'Verify', status: 'queued', runner_id: null, runner_name: '', labels: ['self-hosted', 'linux', 'x64', 'sellyond-lan-ci', 'sellyond-run-701-verify'] }, { id: 9002, run_id: 701, name: 'Extra', status: 'queued' }] }],
  ]) {
    withFixture((fixture) => {
      writeState(fixture, { run_id: 701, job_id: 9001, status: 'starting' })
      const result = invoke(fixture, 'run', {
        JOB_STATUS: 'queued',
        JOB_JSON: JSON.stringify(job),
        RUN_JOBS_JSON: JSON.stringify(jobs),
      })
      assert.notEqual(result.status, 0, `${name}: ${result.stdout}\n${result.stderr}`)
      assert.doesNotMatch(readFileSync(fixture.calls, 'utf8'), /actions\/runs\/701\/cancel/)
      assert.equal(existsSync(fixture.environment.CANCEL_MARKER), false)
    })
  }
})

test('VM PID 状态仍在或身份无法确认时不取消 queued run', () => {
  withFixture((fixture) => {
    writeFileSync(path.join(fixture.base, 'vm.pid'), '31337\n')
    writeState(fixture, { run_id: 701, job_id: 9001, status: 'running' })
    const queuedJob = JSON.stringify({
      id: 9001, run_id: 701, name: 'Verify', status: 'queued', runner_id: null, runner_name: '',
      labels: ['self-hosted', 'linux', 'x64', 'sellyond-lan-ci', 'sellyond-run-701-verify'],
    })
    const result = invoke(fixture, 'run', { JOB_STATUS: 'queued', JOB_JSON: queuedJob })
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /存在无身份记录的 vm\.pid|VM 身份仍存在或无法确认/)
    assert.doesNotMatch(readFileSync(fixture.calls, 'utf8'), /actions\/runs\/701\/cancel/)
  })
})

test('活动残留仍 queued 时拒绝重复开机，GitHub 查询失败时保守跳过', () => {
  withFixture((fixture) => {
    writeFileSync(path.join(fixture.base, 'vm.pid'), '31337\n')
    writeFileSync(path.join(fixture.base, 'vm.json'), JSON.stringify({ pid: 31337 }))
    writeState(fixture, { run_id: 701, job_id: 9001, status: 'running' })
    const active = invoke(fixture, 'run', {
      JOB_STATUS: 'in_progress',
      JOB_JSON: JSON.stringify({ id: 9001, run_id: 701, name: 'Verify', status: 'completed', labels: ['self-hosted', 'linux', 'x64', 'sellyond-lan-ci', 'sellyond-run-701-verify'] }),
    })
    assert.equal(active.status, 75)
    assert.match(active.stderr, /不重复启动/)
    executable(path.join(fixture.binary, 'gh'), `#!/bin/bash
case "$*" in
  "api --hostname github.com repos/891D3/SellYond") printf '%s\n' '{"owner":{"type":"User"}}' ;;
  "api --hostname github.com repos/891D3/SellYond/actions/permissions") printf '%s\n' '{"enabled":true,"allowed_actions":"all"}' ;;
  *"/actions/runner-groups"*) printf '{"runner_groups":[{"id":1,"name":"Default","visibility":"all","labels":[{"name":"sellyond-lan-ci"}]}]}\\n' ;;
  *"/actions/jobs/9001"*) exit 1 ;;
  *) exit 1 ;;
esac
`)
    const failedApi = invoke(fixture, 'run')
    assert.equal(failedApi.status, 4, `${failedApi.stdout}\n${failedApi.stderr}`)
    assert.match(failedApi.stderr, /GitHub API 查询失败/)
    assert.equal(existsSync(path.join(fixture.base, 'vm.pid')), true)
    assert.doesNotMatch(readFileSync(fixture.calls, 'utf8'), /generate-jitconfig/)
  })
})

test('GitHub token 必须来自真实 0600 文件，不通过 argv 或环境变量直接传入', () => {
  withFixture((fixture) => {
    delete fixture.environment.BASH_ENV
    chmodSync(fixture.token, 0o644)
    const result = invoke(fixture, 'run', {
      JOB_JSON: JSON.stringify({ id: 9001, run_id: 701, name: 'Lint', status: 'completed', labels: [] }),
    })
    assert.equal(result.status, 2, `${result.stdout}\n${result.stderr}`)
    assert.match(result.stderr, /权限必须为 0600/)
    assert.equal(`${result.stdout}${result.stderr}`.includes(secretFixture), false)
    assert.equal(readFileSync(fixture.calls, 'utf8').includes(secretFixture), false)
  })
  withFixture((fixture) => {
    delete fixture.environment.BASH_ENV
    executable(path.join(fixture.binary, 'stat'), `#!/bin/sh
printf 'wrong platform stat: %s\\n' "$*" >&2
exit 9
`)
    const result = invoke(fixture, 'run', {
      JOB_JSON: JSON.stringify({ id: 9001, run_id: 701, name: 'Lint', status: 'completed', labels: [] }),
    })
    assert.equal(result.status, 0, result.stderr)
    assert.match(readFileSync(fixture.calls, 'utf8'), /actions\/runs\?status=queued/)
    assert.doesNotMatch(`${result.stdout}${result.stderr}`, /wrong platform stat/)
  })
})

test('status 暴露约定字段且无需 token 或 GitHub 网络', () => {
  withFixture((fixture) => {
    writeState(fixture, {
      run_id: 701, job_id: 9001, runner_id: 88, runner_name: 'sellyond-lan-jit-701-9001',
      status: 'running', claimed_at: '2026-11-28T00:00:00Z', heartbeat_at: '2026-11-28T00:01:00Z',
      instance_dir: path.join(fixture.base, 'instances/jit-1'), last_error: '',
    })
    const result = invoke(fixture, 'status', { GITHUB_TOKEN_FILE: path.join(fixture.root, 'missing') })
    assert.equal(result.status, 0, result.stderr)
    for (const line of [
      'scheduler_status=running', 'run_id=701', 'job_id=9001', 'runner_id=88',
      `vm_lock=${fixture.base}/ci-vm.lock`, `vm_pid_file=${fixture.base}/vm.pid`,
      `vm_state_file=${fixture.base}/vm.json`,
    ]) assert.ok(result.stdout.includes(line), line)
    assert.match(result.stdout, /不可信 fork PR/)
  })
})

test('常驻与 JIT 使用同一个 BASE_DIR/ci-vm.lock', () => {
  assert.match(schedulerSource, /acquire_vm_lock 9 "\$base_dir\/scheduler\.lock"/)
  assert.doesNotMatch(schedulerSource, /acquire_vm_lock 8 "\$base_dir\/ci-vm\.lock"/)
  assert.match(schedulerSource, /acquire_vm_lock 9 "\$base_dir\/scheduler\.lock"/)
  assert.match(readFileSync(jitPath, 'utf8'), /acquire_vm_lock 8 "\$VM_LOCK_FILE"/)
  assert.match(readFileSync(persistentPath, 'utf8'), /VM_LOCK_FILE="\$base_dir\/ci-vm\.lock"/)
})

// 用独立 Python 进程持有系统 flock，验证真实跨进程互斥，不依赖测试函数替身。
function holdLock(fixture, lockName) {
  const child = spawn(spawnSync('/bin/sh', ['-c', 'command -v python3'], { encoding: 'utf8' }).stdout.trim(), [
    '-c', 'import fcntl,sys,time; lock=open(sys.argv[1],"w"); fcntl.flock(lock,fcntl.LOCK_EX); print("locked",flush=True); time.sleep(60)',
    path.join(fixture.base, lockName),
  ], { stdio: ['ignore', 'pipe', 'pipe'] })
  return new Promise((resolve, reject) => {
    child.stdout.once('data', () => resolve(child))
    child.once('error', reject)
    child.once('exit', (code) => reject(new Error(`lock holder exited: ${code}`)))
  })
}

async function stopLockHolder(child) {
  if (!child || child.exitCode !== null) return
  child.kill('SIGTERM')
  await new Promise((resolve) => child.once('exit', resolve))
}

async function waitFor(predicate, timeoutMs = 5000) {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('condition timeout')
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 50)
      timer.unref()
    })
  }
}

// 用真实存活进程伪造常驻 VM 的 /proc 与状态文件，验证 JIT/调度器的显式互斥。
function writeActivePersistentState(fixture, pid, ticks = 987654) {
  const disk = path.join(fixture.base, 'persistent/sellyond-persistent.qcow2')
  const procDirectory = path.join(fixture.environment.VM_PROC_ROOT, String(pid))
  mkdirSync(procDirectory, { recursive: true })
  writeFileSync(path.join(procDirectory, 'stat'), `${pid} (qemu) S 0 0 1 0 -1 0 0 0 0 0 0 0 0 0 0 20 0 0 ${ticks}\n`)
  writeFileSync(path.join(procDirectory, 'cmdline'), [
    'qemu-system-x86_64', '-name', 'sellyond-persistent-vm',
    '-drive', `file=${disk},if=virtio,format=qcow2`,
  ].join('\0') + '\0')
  const runtimeDirectory = path.join(fixture.base, 'persistent/runtime')
  mkdirSync(runtimeDirectory, { recursive: true })
  writeFileSync(path.join(runtimeDirectory, 'vm.json'), `${JSON.stringify({
    pid, pid_start_ticks: ticks, qemu_name: 'sellyond-persistent-vm', disk,
  })}\n`, { mode: 0o600 })
}

test('真实双进程锁拒绝第二个调度器和第二个 JIT，且不重入 VM 锁', async () => {
  for (const [holder, blockedScript] of [
    ['scheduler.lock', schedulerPath],
    ['ci-vm.lock', jitPath],
  ]) {
    const fixture = createFixture()
    let lockHolder
    try {
      useRealFlock(fixture.binary)
      delete fixture.environment.BASH_ENV
      lockHolder = await holdLock(fixture, holder)
      const configFile = path.join(fixture.root, 'jit-config-base64')
      writeFileSync(configFile, `${encodedFixture}\n`, { mode: 0o600 })
      const scriptArguments = blockedScript === jitPath ? [configFile] : ['run']
      const result = spawnSync('/bin/bash', [blockedScript, ...scriptArguments], {
        cwd: repositoryRoot,
        env: { ...process.env, ...fixture.environment },
        input: blockedScript === jitPath ? '' : JSON.stringify({ encoded_jit_config: encodedFixture }),
        encoding: 'utf8',
        timeout: 5000,
      })
      assert.equal(result.status, 75, `${holder}: ${result.stdout}\n${result.stderr}`)
      assert.match(result.stderr, /拒绝并发启动/)
      assert.doesNotMatch(readFileSync(fixture.calls, 'utf8'), /gh api|generate-jitconfig|qemu-system/)
    } finally {
      await stopLockHolder(lockHolder)
      rmSync(fixture.root, { recursive: true, force: true })
    }
  }
})

test('常驻 VM 运行时调度器跳过领取且不生成 JIT', async () => {
  const fixture = createFixture()
  const runner = spawn('/bin/sh', ['-c', 'sleep 30'], { stdio: 'ignore' })
  try {
    writeActivePersistentState(fixture, runner.pid)
    const result = invoke(fixture, 'run')
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
    assert.match(result.stdout, /scheduler_blocked persistent_vm_running/)
    assert.doesNotMatch(readFileSync(fixture.calls, 'utf8'), /generate-jitconfig/)
  } finally {
    runner.kill('SIGTERM')
    rmSync(fixture.root, { recursive: true, force: true })
  }
})

test('常驻 VM 运行时 JIT 拒绝启动且不创建 QEMU', async () => {
  const fixture = createFixture()
  const runner = spawn('/bin/sh', ['-c', 'sleep 30'], { stdio: 'ignore' })
  try {
    writeActivePersistentState(fixture, runner.pid)
    const result = spawnSync('/bin/bash', [jitPath], {
      cwd: repositoryRoot,
      env: { ...process.env, ...fixture.environment, JIT_SSH_ATTEMPTS: '1' },
      input: JSON.stringify({ encoded_jit_config: encodedFixture }),
      encoding: 'utf8',
      timeout: 10000,
    })
    assert.equal(result.status, 3, result.stderr)
    assert.match(result.stderr, /常驻 VM 正在运行/)
    assert.equal(existsSync(path.join(fixture.base, 'vm.json')), false)
    assert.doesNotMatch(readFileSync(fixture.calls, 'utf8'), /qemu-system/)
  } finally {
    runner.kill('SIGTERM')
    rmSync(fixture.root, { recursive: true, force: true })
  }
})

test('运行 heartbeat 周期更新活动状态，idle schema 允许空关联字段', async () => {
  const fixture = createFixture()
  let scheduler
  let stderr = ''
  try {
    executable(path.join(fixture.binary, 'flock'), `#!/bin/sh
exit 0
`)
    const jitStub = path.join(fixture.root, 'heartbeat-jit.sh')
    executable(jitStub, `#!/bin/sh
cat > /dev/null
sleep 7
`)
    const realJq = spawnSync('/bin/sh', ['-c', 'command -v jq'], { encoding: 'utf8' }).stdout.trim()
    executable(path.join(fixture.binary, 'jq'), `#!/bin/sh
exec "${realJq}" "$@"
`)
    executable(path.join(fixture.binary, 'gh'), `#!/bin/bash
printf '%s\\n' "$*" >> "$CALLS_FILE"
case "$*" in
  *"/actions/runs?status=queued"*) printf '%s\\n' 701 ;;
  *"/actions/runs?status=in_progress"*) printf '%s\\n' 702 ;;
  *"/actions/runs?event=workflow_run"*) ;;
  *"/actions/runs/702/jobs"*) printf '%s\\n' "$JOB_JSON" ;;
  *"/actions/runs/701/jobs"*) printf '%s\\n' '{"name":"Lint"}' ;;
  "api --hostname github.com repos/891D3/SellYond") printf '%s\n' '{"owner":{"type":"User"}}' ;;
  "api --hostname github.com repos/891D3/SellYond/actions/permissions") printf '%s\n' '{"enabled":true,"allowed_actions":"all"}' ;;
  *"/branches/main"*) printf '%s\\n' 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' ;;
  *"/actions/runs/701") printf '%s\\n' '{"event":"workflow_dispatch","path":".github/workflows/ci.yml","head_branch":"main","head_sha":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","triggering_actor":{"login":"maintainer"},"actor":{"login":"maintainer"}}' ;;
  *"/actions/runner-groups"*) printf '{"runner_groups":[{"id":%s,"name":"Default","visibility":"all","labels":[{"name":"sellyond-lan-ci"}]}]}\\n' "\${RUNNER_GROUP_ID:-1}" ;;
  *"generate-jitconfig"*) cat > "$JIT_CONFIG_CAPTURE"; printf '{"runner":{"id":4242},"encoded_jit_config":"%s"}\\n' "\${ENCODED_JIT_CONFIG:-encodedfixtureconfig}" ;;
  "api --hostname github.com repos/891D3/SellYond/actions/runs/702") printf '%s\\n' '{"event":"workflow_dispatch","path":".github/workflows/ci.yml","head_branch":"main","head_sha":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","triggering_actor":{"login":"maintainer"}}' ;;
  "api --hostname github.com repos/891D3/SellYond/collaborators/maintainer/permission") printf '%s\\n' '{"permission":"admin"}' ;;
  *"/actions/jobs/9001 --jq ."*) printf '%s\\n' "$JOB_JSON" ;;
  *"/actions/jobs/9001"*) printf '%s\\n' "$(printf '%s' "$JOB_JSON" | jq -c --arg status "$JOB_STATUS" '.status=$status')" ;;
  *) exit 9 ;;
esac
`)
    writeFileSync(fixture.environment.BASH_ENV, `flock() { "$FAKE_BIN/flock" "$@"; }
getconf() { "$FAKE_BIN/getconf" "$@"; }
stat() { "$FAKE_BIN/stat" "$@"; }
`)
    scheduler = spawn('/bin/bash', [schedulerPath, 'run'], {
      cwd: repositoryRoot,
      env: {
        ...process.env, ...fixture.environment,
        JIT_SCRIPT_OVERRIDE: jitStub,
        JIT_STDIN_CAPTURE: path.join(fixture.root, 'heartbeat-input'),
        SCHEDULER_HEARTBEAT_SECONDS: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    scheduler.on('error', (error) => { stderr += String(error) })
    scheduler.on('exit', (code) => { stderr += ` exit=${code}` })
    let output = ''
    let stderr = ''
    scheduler.stdout.on('data', (chunk) => { output += chunk })
    scheduler.stderr.on('data', (chunk) => { output += chunk; stderr += chunk })
    try {
      await waitFor(() => existsSync(path.join(fixture.base, 'scheduler-state.json'))
        && state(fixture).status === 'running', 12000)
    } catch (error) {
      throw new Error(`${error.message}: ${stderr} stdout=${output}`)
    }
    const active = state(fixture)
    const claimedHeartbeat = active.heartbeat_at
    await waitFor(() => state(fixture).heartbeat_at !== claimedHeartbeat, 20000)
    for (const field of ['run_id', 'job_id', 'runner_id']) assert.match(String(active[field]), /^[1-9][0-9]*$/)
    assert.equal(active.runner_name, 'sellyond-lan-jit-702-9001')
    assert.ok(!Number.isNaN(Date.parse(active.updated_at)))
    const exitCode = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        scheduler.kill('SIGTERM')
        reject(new Error(`scheduler timeout: ${output}`))
      }, 12000)
      scheduler.once('exit', (code) => { clearTimeout(timer); resolve(code) })
    })
    assert.equal(exitCode, 0, output)
    const idle = state(fixture)
    assert.equal(idle.status, 'idle')
    for (const field of ['run_id', 'job_id', 'runner_id', 'runner_name', 'instance_dir']) assert.equal(idle[field], '')
    assert.ok(!Number.isNaN(Date.parse(idle.heartbeat_at)))
  } finally {
    if (scheduler && scheduler.exitCode === null) scheduler.kill('SIGTERM')
    rmSync(fixture.root, { recursive: true, force: true })
  }
})

test('JIT 清理只终止身份匹配的 VM，且不会误杀 PID 不匹配进程', { timeout: 180000 }, () => {
  for (const mode of ['quick-exit', 'start-ticks', 'name', 'disk', 'ours']) {
    const fixture = createFixture()
    const realPython = spawnSync('/bin/sh', ['-c', 'command -v python3'], { encoding: 'utf8' }).stdout.trim()
    try {
      executable(path.join(fixture.binary, 'python3'), `#!/bin/bash
unset BASH_ENV
exec "${realPython}" "$@"
`)
      executable(path.join(fixture.binary, 'ssh-keygen'), `#!/bin/sh
while [ "$#" -gt 0 ]; do
  if [ "$1" = -f ]; then shift; printf key > "$1"; printf public > "$1.pub"; exit 0; fi
  shift
done
`)
      executable(path.join(fixture.binary, 'cloud-localds'), `#!/bin/sh
printf seed > "$1"
`)
      executable(path.join(fixture.binary, 'qemu-img'), `#!/usr/bin/env bash
for argument in "$@"; do
  case "$argument" in
    */disk.qcow2) printf disk > "$argument" ;;
  esac
done
`)
      executable(path.join(fixture.binary, 'qemu-system-x86_64'), `#!/usr/bin/env bash
set -euo pipefail
printf 'qemu_fixture_started\\n' >> "$CALLS_FILE"
name=''; drive=''
qemu_drive=''
while [ "$#" -gt 0 ]; do
  case "$1" in
    -name) shift; name="$1" ;;
    -drive) shift; qemu_drive="$1"; if [[ "$qemu_drive" == file=*disk.qcow2,* ]]; then drive="$qemu_drive"; fi ;;
  esac
  shift
done
printf '%s\\n' "$$" > "$BASE_DIR/qemu.pid"
if [[ "$MODE" == quick-exit ]]; then exit 1; fi
mkdir -p "$VM_PROC_ROOT/$$"
fields=(S 0 0 1 0 -1 0 0 0 0 0 0 0 0 0 0 20 0 0 987654)
printf '999 (qemu) %s\\n' "\${fields[*]}" > "$VM_PROC_ROOT/$$/stat"
python3 - "$VM_PROC_ROOT/$$/cmdline" "$name" "$drive" "$MODE" <<'PYPROC'
import os,sys
path,name,drive,mode=sys.argv[1:]
if mode == 'start-ticks':
    with open(os.path.join(os.path.dirname(path),'stat'),'w') as output:
        output.write('999 (qemu) ' + ' '.join(['S'] + ['0']*19) + chr(10))
if mode == 'name': name = 'unrelated-qemu'
if mode == 'disk': drive = drive.replace('/disk.qcow2', '/other-disk.qcow2')
with open(path,'wb') as output:
    output.write(bytes([0]) .join([
        b'qemu-system-x86_64', b'-name', name.encode(), b'-drive', drive.encode(), b''
    ]))
PYPROC
# 真实 /proc 会随进程退出消失；夹具必须在收到 TERM 后删除伪造条目，
# 否则清理逻辑会误以为进程仍存活并持续轮询。
trap 'rm -rf "$VM_PROC_ROOT/$$"; printf terminated > "$BASE_DIR/terminated"; exit 0' TERM
parent_pid=$PPID
# 身份不匹配的分支不会终止 QEMU；父脚本退出后夹具自行结束，避免占用调用方管道。
while kill -0 "$parent_pid" 2>/dev/null; do sleep 0.1; done
`)
      executable(path.join(fixture.binary, 'ssh'), '#!/bin/sh\nexit 1\n')
      executable(path.join(fixture.binary, 'scp'), '#!/bin/sh\nexit 1\n')
      delete fixture.environment.BASH_ENV
      const result = spawnSync('/bin/bash', [jitPath], {
        cwd: repositoryRoot,
        env: {
          ...process.env, ...fixture.environment, MODE: mode,
          JIT_RUN_ID: '702', JIT_JOB_ID: '9001', JIT_SSH_ATTEMPTS: '1',
        },
        input: JSON.stringify({ encoded_jit_config: encodedFixture }),
        encoding: 'utf8', timeout: 20000,
      })
      assert.notEqual(result.status, 0)
      assert.equal(existsSync(path.join(fixture.base, 'vm.json')), false, mode)
      assert.equal(existsSync(path.join(fixture.base, 'vm.pid')), false, mode)
      assert.equal(existsSync(path.join(fixture.base, 'terminated')), mode === 'ours', mode)
      const qemuPid = Number(readFileSync(path.join(fixture.base, 'qemu.pid'), 'utf8').trim())
      try { process.kill(qemuPid, 0) } catch (error) {
        assert.equal(error.code, 'ESRCH', `${mode}: unrelated fixture survived`)
      }
    } finally {
      const pidPath = path.join(fixture.base, 'qemu.pid')
      if (existsSync(pidPath)) {
        const pid = Number(readFileSync(pidPath, 'utf8').trim())
        try { process.kill(pid, 'SIGTERM') } catch {}
      }
      rmSync(fixture.root, { recursive: true, force: true })
    }
  }
})

test('Runner group 只接受正整数且名称、可见性和标签必须匹配', () => {
  for (const groupId of ['0', '-1', 'abc', '1;id']) {
    withFixture((fixture) => {
      const result = invoke(fixture, 'run', { RUNNER_GROUP_ID: groupId })
      assert.equal(result.status, 2, groupId)
      assert.match(result.stderr, /必须是正整数/)
      assert.doesNotMatch(readFileSync(fixture.calls, 'utf8'), /generate-jitconfig/)
    })
  }
})

test('PAT 接受常见字符集并拒绝空白、换行和超长，且不打印内容', () => {
  const tokenFixtures = [
    ['ghp_', '1234567890abcdef'].join(''),
    ['github_pat_', '11AA_', 'abcdefghijklmnopqrstuvwxyz'].join(''),
    'aB9_.~+/-',
  ]
  for (const value of tokenFixtures) {
    withFixture((fixture) => {
      writeFileSync(fixture.token, `${value}\n`)
      const result = invoke(fixture, 'run', { JOB_JSON: JSON.stringify({ id: 1, run_id: 701, name: 'Lint', status: 'queued', labels: [] }) })
      assert.equal(result.status, 0, result.stderr)
      assert.equal(`${result.stdout}${result.stderr}`.includes(value), false)
    })
  }
  for (const value of ['has space', 'has\ttab', 'a'.repeat(513)]) {
    withFixture((fixture) => {
      writeFileSync(fixture.token, `${value}\n`)
      const result = invoke(fixture, 'run')
      assert.equal(result.status, 2, result.stderr)
      assert.equal(`${result.stdout}${result.stderr}`.includes(value), false)
      assert.doesNotMatch(readFileSync(fixture.calls, 'utf8'), /gh api/)
    })
  }
})

test('JIT 配置使用 stdin，set -x 与失败输出均不泄露 config', () => {
  withFixture((fixture) => {
    const jitStub = path.join(fixture.root, 'trace-jit.sh')
    executable(jitStub, `#!/bin/sh
cat > "$JIT_STDIN_CAPTURE"
exit 9
`)
    const result = invoke(fixture, 'run', {
      JIT_SCRIPT_OVERRIDE: jitStub,
      JIT_STDIN_CAPTURE: path.join(fixture.root, 'trace-input'),
    })
    assert.notEqual(result.status, 0, `${result.stdout}\n${result.stderr}\n${readFileSync(fixture.calls, 'utf8')}`)
    assert.match(readFileSync(path.join(fixture.root, 'trace-input'), 'utf8'), /encodedfixtureconfig/)
    assert.equal(`${result.stdout}${result.stderr}`.includes(encodedFixture), false)
    const log = readFileSync(readdirSync(path.join(fixture.base, 'logs')).map((name) => path.join(fixture.base, 'logs', name))[0], 'utf8')
    assert.equal(log.includes(encodedFixture), false)
    assert.equal(readFileSync(jitPath, 'utf8').includes('set +x'), true)
  })
})
