import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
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
const scriptPath = path.join(ciDirectory, 'manage-persistent-vm.sh')
const scriptSource = readFileSync(scriptPath, 'utf8')
const runnerHash = scriptSource.match(/runner_hash='([a-f0-9]{64})'/)?.[1]
const runnerServiceSource = readFileSync(
  path.join(ciDirectory, 'templates/sellyond-actions-runner.service'),
  'utf8',
)
const hostServiceSource = readFileSync(
  path.join(ciDirectory, 'templates/sellyond-persistent-vm.user.service'),
  'utf8',
)
const fixtureToken = ['contract', 'token', 'mustNotLeak'].join('_')

function writeExecutable(filePath, source) {
  writeFileSync(filePath, source, { mode: 0o755 })
}

function writeNulFile(filePath, argumentsList) {
  mkdirSync(path.dirname(filePath), { recursive: true })
  writeFileSync(filePath, Buffer.from(`${argumentsList.join('\0')}\0`, 'utf8'))
}

// 用真实 flock 验证锁语义；macOS 没有 flock 命令，因此通过 Python fcntl 实现替身。
function useRealFlock(binaryDirectory) {
  const realPython = spawnSync('/bin/sh', ['-c', 'command -v python3'], { encoding: 'utf8' }).stdout.trim()
  writeExecutable(path.join(binaryDirectory, 'flock'), `#!${realPython}
import fcntl
import sys

arguments = sys.argv[1:]
if arguments[:1] == ['-n']:
    fcntl.flock(int(arguments[1]), fcntl.LOCK_EX | fcntl.LOCK_NB)
elif arguments[:1] == ['-u']:
    fcntl.flock(int(arguments[1]), fcntl.LOCK_UN)
else:
    raise SystemExit(2)
`)
}

function procStat(startTicks) {
  // /proc/<pid>/stat 共包含 pid、comm 与 20 个后续字段；starttime 是第 22 字段。
  // 这里构造完整 22 字段，并故意让 comm 含空格和右括号，覆盖解析器的边界处理。
  const fields = Array(22).fill('0')
  fields[0] = '31337'
  fields[1] = '(qemu fixture ) process)'
  fields[2] = 'S'
  fields[17] = '20'
  fields[19] = '1'
  fields[21] = startTicks
  return `${fields.join(' ')}\n`
}

function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, 'utf8'))
}

function writeState(baseDirectory, values) {
  const runtimeDirectory = path.join(baseDirectory, 'persistent/runtime')
  mkdirSync(runtimeDirectory, { recursive: true })
  writeFileSync(path.join(runtimeDirectory, 'vm.json'), `${JSON.stringify(values)}\n`)
}

function createFixture({ processIdentity = 'ours', jit = false, running = false, disk = false } = {}) {
  const baseDirectory = mkdtempSync(path.join(tmpdir(), 'sellyond-persistent-test-'))
  const binaryDirectory = path.join(baseDirectory, 'bin')
  const procRoot = path.join(baseDirectory, 'proc')
  const fakeBase = path.join(baseDirectory, 'runner-base')
  const diskPath = path.join(fakeBase, 'persistent/sellyond-persistent.qcow2')
  const runtimeDirectory = path.join(fakeBase, 'persistent/runtime')
  const imagePath = path.join(fakeBase, 'images/noble-ci-template.qcow2')
  const runnerArchive = path.join(fakeBase, 'runner-package/actions-runner-linux-x64-2.338.2.tar.gz')
  const callsPath = path.join(baseDirectory, 'calls.jsonl')
  const sshRequestsPath = path.join(baseDirectory, 'ssh-requests.bin')
  const pid = processIdentity === 'unrelated' ? 424242 : 31337
  const startTicks = processIdentity === 'unrelated' ? '111222' : '987654'
  const sshPort = '43219'
  mkdirSync(binaryDirectory, { recursive: true })
  mkdirSync(path.dirname(imagePath), { recursive: true })
  mkdirSync(path.dirname(runnerArchive), { recursive: true })
  mkdirSync(runtimeDirectory, { recursive: true })
  mkdirSync(path.join(baseDirectory, 'images'), { recursive: true })
  mkdirSync(procRoot, { recursive: true })
  writeFileSync(imagePath, 'sanitized template fixture')
  writeFileSync(runnerArchive, 'fixture runner archive')
  writeFileSync(callsPath, '')
  writeFileSync(sshRequestsPath, '')
  writeFileSync(path.join(procRoot, 'meminfo'), 'MemAvailable: 8388608 kB\n')
  assert.equal(runnerHash, 'baebf204307bac6193480852732f0aba2ae97b6c5597c244f4d5558390147c40')

  const commandLine = processIdentity === 'ours'
    ? [
      'qemu-system-x86_64', '-name', 'sellyond-persistent-vm',
      '-drive', `file=${diskPath},if=virtio,format=qcow2`,
    ]
    : ['unrelated-service', '--safe']
  writeNulFile(path.join(procRoot, String(pid), 'cmdline'), commandLine)
  writeFileSync(path.join(procRoot, String(pid), 'stat'), procStat(startTicks))
  if (jit) {
    writeNulFile(path.join(procRoot, '51515/cmdline'), [
      'qemu-system-x86_64', '-name', 'sellyond-ci-vm-51515',
      '-drive', `file=${fakeBase}/instances/jit-51515/disk.qcow2,if=virtio,format=qcow2`,
    ])
  }

  const realPython = spawnSync('/bin/sh', ['-c', 'command -v python3'], { encoding: 'utf8' }).stdout.trim()
  writeExecutable(path.join(binaryDirectory, 'python3'), `#!/bin/sh
exec "${realPython}" "$@"
`)

  writeExecutable(path.join(binaryDirectory, 'flock'), `#!/bin/sh
exit 0
`)
  writeExecutable(path.join(binaryDirectory, 'ssh-keygen'), `#!/bin/sh
set -eu
while [ "$#" -gt 0 ]; do
  if [ "$1" = '-f' ]; then
    shift
    printf 'private-key-fixture\\n' > "$1"
    printf 'ssh-ed25519 fixture-key runner\\n' > "$1.pub"
    exit 0
  fi
  shift
done
exit 2
`)
  writeFileSync(path.join(runtimeDirectory, 'seed.img'), 'existing seed fixture')
  writeExecutable(path.join(binaryDirectory, 'cloud-localds'), `#!/bin/sh
set -eu
[ "$#" -ge 2 ]
printf 'seed-fixture\\n' > "$1"
printf 'cloud-localds %s\\n' "$1" >> "$CALLS_FILE"
`)
  writeExecutable(path.join(binaryDirectory, 'qemu-img'), `#!/usr/bin/env bash
set -euo pipefail
printf 'qemu-img %s\\n' "$*" >> "$CALLS_FILE"
operation=''
output=''
backing=''
while [ "$#" -gt 0 ]; do
  case "$1" in
    create) operation=create ;;
    info) operation=info ;;
    convert) operation=convert ;;
    check) operation=check ;;
    -b) shift; backing="$1" ;;
    -F) shift ;;
    -f) shift ;;
    -O) shift ;;
    --output=json) ;;
    *)
      # create 的最后一个参数是磁盘大小而非输出路径，忽略它以免写进测试运行目录。
      if [[ "$operation" == create && "$1" =~ ^[1-9][0-9]*[GM]$ ]]; then
        :
      else
        output="$1"
      fi
      ;;
  esac
  shift
done
case "$operation" in
  info)
    if [ -f "$output" ]; then
      printf '{"format":"qcow2","backing-filename":"%s"}\\n' "$TEMPLATE_IMAGE"
    else
      printf 'disk missing\\n' >&2
      exit 1
    fi
    ;;
  create)
    printf 'created-disk\\n' > "$output"
    ;;
  convert)
    printf 'clean-template\\n' > "$output"
    ;;
  check)
    [ -s "$output" ] || exit 1
    ;;
esac
`)
  writeExecutable(path.join(binaryDirectory, 'qemu-system-x86_64'), `#!/usr/bin/env bash
set -euo pipefail
printf 'qemu-system-x86_64 %s\\n' "$*" >> "$CALLS_FILE"
name=''
drive=''
while [ "$#" -gt 0 ]; do
  case "$1" in
    -name) shift; name="$1" ;;
    -drive) shift; if [[ "$1" == file=*sellyond-persistent.qcow2,* ]]; then drive="$1"; fi ;;
  esac
  shift
done
printf '%s\\n' "$$" > "$PID_FILE"
mkdir -p "$VM_PROC_ROOT/$$"
fields=(S 0 0 1 0 -1 0 0 0 0 0 0 0 0 0 0 20 0 0 987654)
printf '31337 (qemu fixture ) process) %s\\n' "\${fields[*]}" > "$VM_PROC_ROOT/$$/stat"
python3 - "$VM_PROC_ROOT/$$/cmdline" "$name" "$drive" <<'PYPROC'
import sys
with open(sys.argv[1], 'wb') as command_file:
    command_file.write(b'qemu-system-x86_64\\0-name\\0' + sys.argv[2].encode() + b'\\0-drive\\0' + sys.argv[3].encode() + b'\\0')
PYPROC
printf 'qemu_fixture_ready pid=%s\\n' "$$" >> "$CALLS_FILE"
if [[ "$name" == sellyond-persistent-vm ]]; then
  trap 'exit 0' TERM
  if [[ "\${FIXTURE_IGNORE_POWEROFF:-}" == true ]]; then
    while true; do sleep 1; done
  else
    while true; do sleep 1; done
  fi
else
  sleep 1
fi
`)
  writeExecutable(path.join(binaryDirectory, 'ssh'), `#!/usr/bin/env bash
set -euo pipefail
python3 - "$@" "$SSH_REQUESTS_FILE" <<'PYSSH'
import sys
with open(sys.argv[-1], 'ab') as request_file:
    request_file.write(b'\\0'.join(argument.encode() for argument in sys.argv[1:-1]) + b'\\0')
    # 显式分隔 argv 与 stdin，测试才能分别断言 token 只出现在标准输入中。
    request_file.write(b'\\n--STDIN--\\n')
PYSSH
read_stdin=true
for argument in "$@"; do
  if [ "$argument" = '-n' ]; then read_stdin=false; fi
done
case "$*" in
  *'test -f "$HOME/actions-runner/.runner"'*) exit 1 ;;
  *'test -e "$HOME/actions-runner/.runner"'*) exit 1 ;;
  *'Runner.Listener" --version'*) printf '2.338.2\\n' ;;
esac
if [ "$read_stdin" = true ]; then cat >> "$SSH_REQUESTS_FILE"; fi
exit 0
`)
  writeExecutable(path.join(binaryDirectory, 'scp'), `#!/usr/bin/env bash
set -euo pipefail
printf 'scp %s\\n' "$*" >> "$CALLS_FILE"
while [ "$#" -gt 0 ]; do
  case "$1" in
    -P) shift; port="$1" ;;
    runner@*) destination="$1" ;;
    *) source="$1" ;;
  esac
  shift
done
printf '%s\\n' "$source" >> "$TRANSFER_SOURCE_FILE"
printf '%s' "$destination" > "$TRANSFER_DESTINATION_FILE"
exit 0
`)
  writeExecutable(path.join(binaryDirectory, 'gh'), `#!/bin/sh
printf '%s\\n' 'sellyond-lan-persistent' > "$RUNNER_NAME_FILE"
exit 0
`)

  if (running || disk) {
    mkdirSync(path.dirname(diskPath), { recursive: true })
    writeFileSync(diskPath, 'persistent user data')
    writeState(fakeBase, {
      pid,
      pid_start_ticks: startTicks,
      disk: diskPath,
      qemu_name: 'sellyond-persistent-vm',
      ssh_port: sshPort,
      status: running ? 'running' : 'stopped',
      runner_configured: false,
    })
  }

  return {
    baseDirectory,
    fakeBase,
    diskPath,
    imagePath,
    runnerArchive,
    procRoot,
    binaryDirectory,
    callsPath,
    sshRequestsPath,
    pid,
    startTicks,
    sshPort,
    running,
    environment: {
      PATH: `${binaryDirectory}:/usr/bin:/bin`,
      BASE_DIR: fakeBase,
      TEMPLATE_IMAGE: imagePath,
      RUNNER_ARCHIVE: runnerArchive,
      VM_PROC_ROOT: procRoot,
      CALLS_FILE: callsPath,
      SSH_REQUESTS_FILE: sshRequestsPath,
      PID_FILE: path.join(baseDirectory, 'qemu.pid'),
      QEMU_PID: String(pid),
      FIXTURE_RUNNER_ARCHIVE_HASH: runnerHash,
      TRANSFER_SOURCE_FILE: path.join(baseDirectory, 'transfer-source'),
      TRANSFER_DESTINATION_FILE: path.join(baseDirectory, 'transfer-destination'),
      RUNNER_NAME_FILE: path.join(baseDirectory, 'runner-name'),
      BOOT_TIMEOUT_SECONDS: '2',
      STOP_TIMEOUT_SECONDS: '2',
      VM_MEMORY_MIB: '6144',
      VM_HOST_CPUS_OVERRIDE: '8',
    },
  }
}

function invoke(fixture, command, { input = '', environment = {} } = {}) {
  return spawnSync('bash', [scriptPath, command], {
    cwd: repositoryRoot,
    env: { ...process.env, ...fixture.environment, ...environment },
    input,
    encoding: 'utf8',
    timeout: 15000,
  })
}

async function runCommandWithTrace(fixture, command, environment = {}) {
  const tracePath = path.join(fixture.baseDirectory, 'shell.trace')
  const result = spawnSync('bash', ['-x', scriptPath, command], {
    cwd: repositoryRoot,
    env: { ...process.env, ...fixture.environment, ...environment, PS4: '+${LINENO}: ', BASH_XTRACEFD: 3 },
    input: '',
    encoding: 'utf8',
    timeout: 15000,
    stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
  })
  return result
}

function cleanupFixture(fixture) {
  const pidFile = path.join(fixture.baseDirectory, 'qemu.pid')
  if (existsSync(pidFile)) {
    const pid = Number(readFileSync(pidFile, 'utf8').trim())
    if (Number.isInteger(pid) && pid > 1) {
      try { process.kill(pid, 'SIGTERM') } catch {}
    }
  }
  rmSync(fixture.baseDirectory, { recursive: true, force: true })
}

function withFixture(options, callback) {
  const fixture = createFixture(options)
  try {
    callback(fixture)
  } finally {
    cleanupFixture(fixture)
  }
}

test('所有新增 shell 模板通过 bash -n，且 JIT 继续接受文件与 stdin', () => {
  for (const shellFile of [
    scriptPath,
    ...readdirSync(path.join(ciDirectory, 'templates')).map((name) => path.join(ciDirectory, 'templates', name)),
  ]) {
    const result = spawnSync('bash', ['-n', shellFile], { encoding: 'utf8' })
    assert.equal(result.status, 0, `${shellFile}: ${result.stderr}`)
  }
  const jitSource = readFileSync(path.join(ciDirectory, 'run-jit-vm.sh'), 'utf8')
  const originalJit = spawnSync('git', ['show', 'HEAD:ops/ci/run-jit-vm.sh'], {
    cwd: repositoryRoot,
    encoding: 'utf8',
  })
  assert.equal(originalJit.status, 0)
  assert.match(jitSource, /encoded_jit_config/)
  assert.match(jitSource, /jit_config="\$\(cat -- "\$1"\)"/)
  assert.match(jitSource, /VM_CPUS:-4/)
  assert.match(jitSource, /VM_MEMORY_MIB:-5734/)
})

test('systemd 模板约束用户、工作目录、重启策略、启动目标和可信边界', () => {
  assert.match(runnerServiceSource, /^User=runner$/m)
  assert.match(runnerServiceSource, /^Group=runner$/m)
  assert.match(runnerServiceSource, /^WorkingDirectory=\/home\/runner\/actions-runner$/m)
  assert.match(runnerServiceSource, /^Restart=always$/m)
  assert.match(runnerServiceSource, /^WantedBy=multi-user.target$/m)
  assert.match(hostServiceSource, /^\[Service\]$/m)
  assert.doesNotMatch(hostServiceSource, /^User=/m)
  assert.doesNotMatch(hostServiceSource, /manage-persistent-vm\.sh (?!start|stop)/)
  assert.match(scriptSource, /127\.0\.0\.1:"\$port"-:22/)
  assert.doesNotMatch(scriptSource, /-virtfs|hostfwd=tcp:(?!127\.0\.0\.1)/)
  assert.match(scriptSource, /不可信 fork PR/)
})

test('不存在 sanitize 模板时拒绝创建磁盘，也不启动 QEMU', () => {
  withFixture({}, (fixture) => {
    const result = invoke(fixture, 'start', { environment: { TEMPLATE_IMAGE: `${fixture.imagePath}.missing` } })
    assert.equal(result.status, 2)
    assert.match(result.stderr, /模板不存在/)
    assert.equal(existsSync(fixture.diskPath), false)
    assert.doesNotMatch(readFileSync(fixture.callsPath, 'utf8'), /qemu-system|qemu-img create/)
  })
})

test('JIT 正在运行时拒绝启动常驻 VM，磁盘保持不变', () => {
  withFixture({ jit: true }, (fixture) => {
    const result = invoke(fixture, 'start')
    assert.equal(result.status, 3, result.stderr)
    assert.match(result.stderr, /JIT VM.*互斥/)
    assert.equal(existsSync(fixture.diskPath), false)
  })
})

test('首次启动创建 4 vCPU / 6 GiB 的独立磁盘，仅回环动态端口且无目录挂载', () => {
  withFixture({}, (fixture) => {
    const result = invoke(fixture, 'start')
    assert.equal(result.status, 0, `${result.stderr}\n${readFileSync(fixture.callsPath, 'utf8')}`)
    assert.match(result.stdout, /persistent_disk_created=/)
    assert.match(result.stdout, /persistent_vm_status=running/)
    const procStatContents = readFileSync(path.join(fixture.procRoot, readFileSync(path.join(fixture.baseDirectory, 'qemu.pid'), 'utf8').trim(), 'stat'), 'utf8')
    assert.match(procStatContents, /987654/)
    const qemuPid = readFileSync(path.join(fixture.fakeBase, 'persistent/runtime/qemu.pid'), 'utf8').trim()
    const state = readJson(path.join(fixture.fakeBase, 'persistent/runtime/vm.json'))
    assert.equal(state.disk, fixture.diskPath)
    assert.equal(state.pid, qemuPid)
    const calls = readFileSync(fixture.callsPath, 'utf8')
    assert.match(calls, /qemu-img create -f qcow2 -F qcow2 .*32G/)
    assert.match(calls, /qemu-system-x86_64 .*-smp 4 -m 6144/)
    assert.match(calls, /hostfwd=tcp:127\.0\.0\.1:\d+-:22/)
    assert.doesNotMatch(calls, /hostfwd=tcp:0\.0\.0\.0|-virtfs|9p|docker.sock/)
    assert.equal(statSync(path.join(fixture.fakeBase, 'persistent/runtime/vm.json')).mode & 0o777, 0o600)
    assert.equal(statSync(path.join(fixture.fakeBase, 'persistent/runtime/qemu.pid')).mode & 0o777, 0o600)
  })
})

test('PID 和磁盘均匹配时幂等报告当前 PID，不重复创建或启动', () => {
  withFixture({ running: true, disk: true }, (fixture) => {
    const result = invoke(fixture, 'start')
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, new RegExp(`persistent_vm_pid=${fixture.pid}`))
    assert.doesNotMatch(readFileSync(fixture.callsPath, 'utf8'), /qemu-img create|qemu-system-x86_64/)
  })
})

test('启动后的 QEMU 不继承 ci-vm.lock，运行中仍可读取 status', () => {
  withFixture({}, (fixture) => {
    useRealFlock(fixture.binaryDirectory)
    const start = invoke(fixture, 'start')
    assert.equal(start.status, 0, `${start.stdout}\n${start.stderr}`)
    const status = invoke(fixture, 'status')
    assert.equal(status.status, 0, `${status.stdout}\n${status.stderr}`)
    assert.match(status.stdout, /persistent_vm_status=running/)
  })
})

test('真实 proc 启动时刻解析使用第 22 字段', () => {
  const fixture = createFixture({ running: true, disk: true })
  try {
    const result = spawnSync('/bin/bash', ['-c', `
source ops/ci/vm-common.sh >/dev/null 2>&1 || true
proc_start_ticks "$QEMU_PID"
`], { cwd: repositoryRoot, env: { ...process.env, ...fixture.environment }, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout.trim(), fixture.startTicks)
  } finally {
    cleanupFixture(fixture)
  }
})

test('getconf 返回空值时 CPU 探测回退 Python', () => {
  withFixture({}, (fixture) => {
    writeExecutable(path.join(fixture.binaryDirectory, 'getconf'), '#!/bin/sh\nexit 0\n')
    writeExecutable(path.join(fixture.binaryDirectory, 'python3'), '#!/bin/sh\nprintf "7\\n"\n')
    const result = spawnSync('/bin/bash', ['-c', 'source ops/ci/vm-common.sh; host_cpu_count'], {
      cwd: repositoryRoot,
      env: { ...process.env, ...fixture.environment, VM_HOST_CPUS_OVERRIDE: '' },
      encoding: 'utf8',
    })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout.trim(), '7')
  })
})

test('常驻脚本自身读取 proc 第 22 字段', () => {
  const fixture = createFixture({ running: true, disk: true })
  const result = spawnSync('/bin/bash', ['-c', `
proc_root="$VM_PROC_ROOT"
source "$SCRIPT_PATH" help >/dev/null
proc_start_ticks "$QEMU_PID"
`], {
    cwd: repositoryRoot,
    env: { ...process.env, ...fixture.environment, QEMU_PID: '31337', SCRIPT_PATH: scriptPath },
    encoding: 'utf8',
  })
  cleanupFixture(fixture)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout.trim(), '987654')
})

test('PID 文件匹配但进程身份或启动时刻不匹配时不杀进程、不启动 VM', () => {
  withFixture({ processIdentity: 'unrelated', running: true, disk: true }, (fixture) => {
    const runtimeDirectory = path.join(fixture.fakeBase, 'persistent/runtime')
    writeFileSync(path.join(runtimeDirectory, 'qemu.pid'), `${fixture.pid}\n`)
    const result = invoke(fixture, 'stop')
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /pid_mismatch_or_already_stopped/)
    assert.match(result.stdout, /未终止任何进程/)
    assert.equal(existsSync(fixture.diskPath), true)
    assert.doesNotMatch(readFileSync(fixture.sshRequestsPath, 'utf8'), /poweroff/)
  })
  withFixture({ running: true, disk: true }, (fixture) => {
    const statePath = path.join(fixture.fakeBase, 'persistent/runtime/vm.json')
    const state = readJson(statePath)
    state.pid_start_ticks = '111222'
    writeFileSync(statePath, JSON.stringify(state))
    const result = invoke(fixture, 'stop')
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /pid_mismatch_or_already_stopped/)
    assert.match(result.stdout, /未终止任何进程/)
    assert.equal(readFileSync(fixture.diskPath, 'utf8'), 'persistent user data')
    assert.doesNotMatch(readFileSync(fixture.sshRequestsPath, 'utf8'), /poweroff/)
  })
  withFixture({ running: true, disk: true }, (fixture) => {
    const statePath = path.join(fixture.fakeBase, 'persistent/runtime/vm.json')
    const state = readJson(statePath)
    state.disk = path.join(fixture.baseDirectory, 'another-disk.qcow2')
    writeFileSync(statePath, JSON.stringify(state))
    const result = invoke(fixture, 'stop')
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /pid_mismatch_or_already_stopped/)
    assert.match(result.stdout, /未终止任何进程/)
    assert.doesNotMatch(readFileSync(fixture.sshRequestsPath, 'utf8'), /poweroff/)
  })
})

test('状态发现 PID 不匹配时返回非零并明确 stale，不终止无关进程', () => {
  withFixture({ processIdentity: 'unrelated', running: true, disk: true }, (fixture) => {
    const result = invoke(fixture, 'status')
    assert.equal(result.status, 1, result.stderr)
    assert.match(result.stdout, /persistent_vm_status=stale/)
    assert.match(result.stdout, /pid_mismatch/)
    assert.match(result.stdout, /互斥/)
  })
})

test('停止优先请求 VM systemd poweroff，且不删除常驻盘', () => {
  withFixture({ running: true, disk: true }, (fixture) => {
    const sshStub = path.join(fixture.binaryDirectory, 'ssh')
    writeExecutable(sshStub, `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "$CALLS_FILE"
python3 - "$VM_PROC_ROOT/$QEMU_PID/cmdline" "$QEMU_PID" <<'PYREMOVE'
import os
import sys
os.unlink(sys.argv[1])
PYREMOVE
`)
    const result = invoke(fixture, 'stop')
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /poweroff=systemd/)
    assert.match(readFileSync(fixture.callsPath, 'utf8'), /sudo systemctl poweroff/)
    assert.equal(readFileSync(fixture.diskPath, 'utf8'), 'persistent user data')
  })
})

test('快照输出已存在时拒绝覆盖，常驻盘与旧模板保留', () => {
  withFixture({ running: true, disk: true }, (fixture) => {
    const snapshotImage = path.join(fixture.baseDirectory, 'existing-template.qcow2')
    writeFileSync(snapshotImage, 'old template')
    const result = invoke(fixture, 'snapshot', { environment: { SNAPSHOT_IMAGE: snapshotImage } })
    assert.equal(result.status, 2)
    assert.match(result.stderr, /拒绝覆盖/)
    assert.equal(readFileSync(snapshotImage, 'utf8'), 'old template')
    assert.equal(readFileSync(fixture.diskPath, 'utf8'), 'persistent user data')
  })
})

test('prepare-runner 的 token 只经 SSH stdin，宿主机 argv、日志和临时文件均无 token', () => {
  withFixture({ running: true, disk: true }, (fixture) => {
    const runtimeDirectory = path.join(fixture.fakeBase, 'persistent/runtime')
    writeExecutable(path.join(fixture.binaryDirectory, 'sha256sum'), `#!/bin/sh
printf '%s  %s\\n' "$FIXTURE_RUNNER_ARCHIVE_HASH" "$1"
`)
    const result = invoke(fixture, 'prepare-runner', {
      input: `${fixtureToken}\n`,
      environment: { RUNNER_REGISTRATION_TOKEN: fixtureToken },
    })
    assert.equal(result.status, 0, result.stderr)
    const requests = readFileSync(fixture.sshRequestsPath, 'utf8')
    assert.ok(requests.includes(fixtureToken))
    const commandArguments = requests.split('\n--STDIN--\n')[0].split('\0').filter(Boolean)
    assert.equal(commandArguments.some((argument) => argument.includes(fixtureToken)), false)
    assert.equal(commandArguments.some((argument) => argument.includes('--token')), false)
    const calls = readFileSync(fixture.callsPath, 'utf8')
    assert.doesNotMatch(calls, /--token|registration token/)
    assert.equal(`${result.stdout}${result.stderr}`.includes(fixtureToken), false)
    const persistedFiles = readdirSync(runtimeDirectory).map((name) => readFileSync(path.join(runtimeDirectory, name), 'utf8'))
    assert.equal(persistedFiles.some((contents) => contents.includes(fixtureToken)), false)
    const transferSources = readFileSync(path.join(fixture.baseDirectory, 'transfer-source'), 'utf8')
      .trim().split('\n')
    const unitSource = transferSources.find((file) => path.basename(file) === 'sellyond-actions-runner.service')
    assert.ok(unitSource, `未传输 Runner unit：${transferSources.join(', ')}`)
    assert.match(readFileSync(unitSource, 'utf8'), /Restart=always/)
    assert.match(scriptSource, /mktemp "\$HOME\/\.runner-registration\.XXXXXX"/)
    assert.match(scriptSource, /chmod 0600 \.runner \.credentials/)
  })
})
