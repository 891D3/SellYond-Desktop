#!/usr/bin/env bash
set -euo pipefail
set +x

# JIT 配置使用独立文件或标准输入，避免 secret 出现在进程参数和 shell 历史中。
# 文件权限必须仅允许当前运维账号读取。
if [[ -n "${1:-}" ]]; then
  if [[ ! -f "$1" || ! -r "$1" ]]; then
    echo 'JIT 配置文件不存在、为链接或不可读。' >&2
    exit 2
  fi
  [[ ! -L "$1" ]] || { echo 'JIT 配置文件不能是符号链接。' >&2; exit 2; }
  jit_config="$(cat -- "$1")"
else
  # GitHub API 返回包含 .runner/.credentials 的 JSON；Runner CLI 需要其中的 Base64 字段。
  jit_config="$(python3 -c 'import json,sys; value=json.load(sys.stdin).get("encoded_jit_config"); print(value if isinstance(value,str) and value else "")')"
fi
if [[ -z "$jit_config" ]]; then
  echo '用法：run-jit-vm.sh [仅本人可读的 JIT 配置文件]；也可从标准输入读取。' >&2
  exit 2
fi

base_dir="${BASE_DIR:-/opt/sellyond-actions-runner}"
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/vm-common.sh"
script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
VM_LOCK_FILE="$base_dir/ci-vm.lock"
image_file="${TEMPLATE_IMAGE:-$base_dir/images/noble-ci-template.qcow2}"
runner_archive="${RUNNER_ARCHIVE:-$base_dir/runner-package/actions-runner-linux-x64-2.338.2.tar.gz}"
instance_id="sellyond-ci-$(date +%s)-${SCHEDULER_PID:-$$}"
instance_dir="$base_dir/instances/jit-$(date +%s)-${SCHEDULER_PID:-$$}"
log_file="$base_dir/logs/jit-$(date +%s)-$$.log"
# QEMU 是当前 shell 的子进程，其 PID 与 $$ 不同；名称必须在启动前确定，
# 并与 /proc 身份校验及 vm.json 使用同一值，不能拿子进程 PID 重新拼名称。
vm_name="sellyond-ci-vm-$$"
vm_pid=''
vm_port=''
vm_start_ticks=''
disk_file="$instance_dir/disk.qcow2"

if [[ -z "${DATABASE_URL:-}" ]]; then
  echo 'JIT VM 缺少本机开发/测试 DATABASE_URL，拒绝启动。' >&2
  exit 2
fi
command -v nc >/dev/null 2>&1 || { echo '宿主机缺少 nc，无法建立 JIT PostgreSQL 专用转发。' >&2; exit 2; }

process_is_ours() {
  local pid="$1" expected_ticks="$2" command_line wrapped
  [[ "$pid" =~ ^[1-9][0-9]*$ && "$pid" != 1 ]] || return 1
  [[ "$(proc_start_ticks "$pid" 2>/dev/null || true)" == "$expected_ticks" ]] || return 1
  command_line="$(python3 - "${VM_PROC_ROOT:-/proc}/$pid/cmdline" <<'PY'
import sys

try:
    with open(sys.argv[1], "rb") as command_file:
        print("\n".join(part.decode(errors="replace") for part in command_file.read().split(b"\0") if part))
except OSError:
    raise SystemExit(1)
PY
  )" || return 1
  wrapped=$'\n'"$command_line"$'\n'
  [[ "$wrapped" == *$'\n-name\n'"$vm_name"$'\n'* \
    && "$wrapped" == *$'\n-drive\nfile='"$disk_file"',if=virtio,format=qcow2'$'\n'* ]]
}

cleanup() {
  if [[ -n "$vm_pid" ]]; then
    if [[ -n "$vm_start_ticks" ]] && process_is_ours "$vm_pid" "$vm_start_ticks"; then
      kill -TERM "$vm_pid" 2>/dev/null || true
      for attempt in $(seq 1 15); do
        process_is_ours "$vm_pid" "$vm_start_ticks" || break
        sleep 1
      done
      if process_is_ours "$vm_pid" "$vm_start_ticks"; then
        printf '错误：JIT QEMU 在 TERM 后仍无法确认退出；保留 VM 状态供恢复。\n' >&2
        return 0
      fi
      # 只有确认是本 VM 的进程才回收；身份不匹配时必须立即放弃，
      # 否则 wait 会永久阻塞在无关进程上，导致 EXIT trap 无法结束。
      wait "$vm_pid" 2>/dev/null || true
    fi
  fi
  if [[ -d "$instance_dir" ]]; then
    for file in disk.qcow2 seed.img user-data meta-data id_ed25519 id_ed25519.pub start-runner.sh database-url; do
      if [[ -f "$instance_dir/$file" ]]; then
        unlink "$instance_dir/$file"
      fi
    done
    rmdir "$instance_dir" 2>/dev/null || true
  fi
  if [[ -f "$base_dir/vm.json" ]] \
    && python3 - "$base_dir/vm.json" "$instance_dir" <<'PY'
import json
import sys

try:
    with open(sys.argv[1], encoding="utf-8") as state_file:
        state = json.load(state_file)
except (OSError, ValueError):
    raise SystemExit(1)
raise SystemExit(0 if state.get("instance_dir") == sys.argv[2] else 1)
PY
  then
    unlink "$base_dir/vm.json"
  fi
  if [[ -f "$base_dir/vm.pid" ]] \
    && [[ "$(cat -- "$base_dir/vm.pid")" == "$vm_pid" ]]; then
    unlink "$base_dir/vm.pid"
  fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# 单个任务独占一层写时磁盘；共享模板只读，结束后由 trap 删除本次磁盘和临时密钥。
umask 077
mkdir -p "$instance_dir" "$base_dir/logs"
acquire_vm_lock 8 "$VM_LOCK_FILE" || exit $?
DATABASE_URL="$DATABASE_URL" node "$script_dir/local-test-database.mjs" "$instance_dir/database-url" \
  || { echo 'JIT VM 数据库配置校验失败，拒绝启动。' >&2; exit 2; }
guest_database_url_b64="$(base64 -w0 "$instance_dir/database-url")"
unlink "$instance_dir/database-url"
unset DATABASE_URL
VM_DISK_SIZE=16G VM_CPUS="${VM_CPUS:-4}" VM_MEMORY_MIB="${VM_MEMORY_MIB:-5734}" \
  assert_vm_resources "$base_dir" || exit $?
if [[ -n "${JIT_RUN_ID:-}" && ! "${JIT_RUN_ID:-}" =~ ^[1-9][0-9]*$ ]] \
  || [[ -n "${JIT_JOB_ID:-}" && ! "${JIT_JOB_ID:-}" =~ ^[1-9][0-9]*$ ]]; then
  echo 'JIT_RUN_ID/JIT_JOB_ID 必须是 GitHub 数字 ID。' >&2
  exit 2
fi
if [[ -e "$base_dir/vm.json" || -e "$base_dir/vm.pid" ]]; then
  echo '存在未清理的 VM 状态；先运行 manage-persistent-vm.sh status，不自动覆盖或删除。' >&2
  exit 3
fi
# 常驻 VM 不再持有 ci-vm.lock（否则管理命令无法操作运行中的 VM），
# 因此 JIT 必须在同一把锁内显式核对常驻状态，避免两台 VM 同时占用 4C/6GiB。
persistent_status=0
persistent_vm_active "$base_dir" || persistent_status=$?
if (( persistent_status == 0 )); then
  echo '常驻 VM 正在运行；常驻与 JIT 互斥，拒绝启动。' >&2
  exit 3
fi
if (( persistent_status == 2 )); then
  echo '常驻 VM 状态无法确认；先运行 manage-persistent-vm.sh status，拒绝启动 JIT。' >&2
  exit 3
fi
ssh-keygen -q -t ed25519 -N '' -C sellyond-ci-vm -f "$instance_dir/id_ed25519"
vm_port=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')
public_key=$(cat "$instance_dir/id_ed25519.pub")

cat > "$instance_dir/user-data" <<USERDATA
#cloud-config
users:
  - name: runner
    groups: sudo
    sudo: ALL=(ALL) NOPASSWD:ALL
    shell: /bin/bash
    lock_passwd: true
    ssh_authorized_keys:
      - $public_key
ssh_pwauth: false
write_files:
  - path: /run/sellyond-database-url
    owner: runner:runner
    permissions: '0600'
    encoding: b64
    content: $guest_database_url_b64
USERDATA
printf 'instance-id: %s\n' "$instance_id" > "$instance_dir/meta-data"
cloud-localds "$instance_dir/seed.img" "$instance_dir/user-data" "$instance_dir/meta-data"
unset guest_database_url_b64
qemu-img create -f qcow2 -F qcow2 -b "$image_file" "$instance_dir/disk.qcow2" 16G

qemu-system-x86_64 -name "$vm_name" -accel kvm -machine q35 -cpu host \
  -smp "${VM_CPUS:-4}" -m "${VM_MEMORY_MIB:-5734}" \
  -drive file="$instance_dir/disk.qcow2",if=virtio,format=qcow2 \
  -drive file="$instance_dir/seed.img",if=virtio,format=raw,readonly=on \
  -cdrom /usr/share/OVMF/OVMF_CODE_4M.fd \
  -netdev "user,id=net0,hostfwd=tcp:127.0.0.1:$vm_port-:22,guestfwd=tcp:${SELLYOND_GUEST_DB_HOST:-127.0.0.1}:5432-cmd:nc 127.0.0.1 5432" \
  -device virtio-net-pci,netdev=net0 -display none \
  -serial file:"$log_file" -monitor none -no-reboot &
vm_pid=$!
for attempt in $(seq 1 50); do
  vm_start_ticks="$(proc_start_ticks "$vm_pid" 2>/dev/null || true)"
  if [[ -n "$vm_start_ticks" ]] && process_is_ours "$vm_pid" "$vm_start_ticks"; then
    break
  fi
  if ! kill -0 "$vm_pid" 2>/dev/null; then
    vm_start_ticks=''
    echo 'JIT QEMU 启动失败；未记录 VM 状态。' >&2
    tail -n 40 "$log_file" >&2 || true
    exit 1
  fi
  sleep 0.1
done
[[ -n "$vm_start_ticks" ]] && process_is_ours "$vm_pid" "$vm_start_ticks" \
  || { echo '无法确认 JIT QEMU 身份；未记录 VM 状态。' >&2; exit 1; }
if [[ -n "${JIT_RUN_ID:-}" ]]; then
  python3 - "$base_dir/vm.json" "$base_dir/vm.pid" "$vm_pid" "$instance_dir" "$log_file" "$vm_start_ticks" "$vm_name" <<'PYSTATE'
import datetime
import json
import os
import sys

path, pid_path, pid, instance_dir, log_file, start_ticks, vm_name = sys.argv[1:]
try:
    state = {
        "schema_version": 1,
        "pid": int(pid),
        "pid_start_ticks": int(start_ticks),
        "disk": os.path.join(instance_dir, "disk.qcow2"),
        "qemu_name": vm_name,
        "run_id": int(os.environ["JIT_RUN_ID"]),
        "job_id": int(os.environ["JIT_JOB_ID"]),
        "instance_dir": instance_dir,
        "log_file": log_file,
        "status": "starting",
        "updated_at": datetime.datetime.now(datetime.timezone.utc).isoformat(),
    }
    for output_path, contents in ((path, json.dumps(state) + "\n"), (pid_path, pid + "\n")):
        descriptor, temporary_path = __import__("tempfile").mkstemp(dir=os.path.dirname(output_path))
        try:
            os.fchmod(descriptor, 0o600)
            with os.fdopen(descriptor, "w", encoding="utf-8") as output_file:
                output_file.write(contents)
            os.replace(temporary_path, output_path)
        finally:
            if os.path.exists(temporary_path):
                os.unlink(temporary_path)
except OSError as error:
    raise SystemExit(f"无法记录 JIT VM 状态：{error}")
PYSTATE
fi

ssh_options=(-i "$instance_dir/id_ed25519" -p "$vm_port" -o BatchMode=yes -o ConnectTimeout=3 \
  -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR)
for attempt in $(seq 1 "${JIT_SSH_ATTEMPTS:-90}"); do
  if ssh "${ssh_options[@]}" runner@127.0.0.1 true >/dev/null 2>&1; then
    break
  fi
  if ! kill -0 "$vm_pid" 2>/dev/null; then
    echo 'JIT 虚拟机启动失败。' >&2
    tail -n 60 "$log_file" >&2 || true
    exit 1
  fi
  sleep 2
done
if ! ssh "${ssh_options[@]}" runner@127.0.0.1 true >/dev/null 2>&1; then
  echo 'JIT 虚拟机 SSH 启动超时。' >&2
  exit 124
fi

scp_options=(-i "$instance_dir/id_ed25519" -P "$vm_port" -o BatchMode=yes \
  -o ConnectTimeout=3 -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
  -o LogLevel=ERROR)
scp -q "${scp_options[@]}" "$runner_archive" runner@127.0.0.1:/tmp/actions-runner.tar.gz

# 启动脚本和 JIT 配置分别通过 SCP 与 SSH 标准输入传输，避免 here-doc 覆盖管道输入。
cat > "$instance_dir/start-runner.sh" <<'REMOTE'
#!/usr/bin/env bash
set -euo pipefail
mkdir -p "$HOME/actions-runner"
tar -xzf /tmp/actions-runner.tar.gz -C "$HOME/actions-runner"
unlink /tmp/actions-runner.tar.gz
cd "$HOME/actions-runner"
umask 077
if [[ ! -s /run/sellyond-database-url ]]; then
  echo 'JIT guest 缺少一次性数据库运行配置。' >&2
  exit 2
fi
DATABASE_URL="$(cat /run/sellyond-database-url)"
export DATABASE_URL
unlink /run/sellyond-database-url
jit_config_file="$(mktemp "$HOME/.jit-config.XXXXXX")"
trap 'if [[ -n "${jit_config_file:-}" ]]; then unlink "$jit_config_file"; fi' EXIT
cat > "$jit_config_file"
set +e
python3 - "$jit_config_file" <<'PY_CONFIG'
import base64
import binascii
import json
import os
import sys

path = sys.argv[1]
with open(path, encoding="utf-8") as config_source:
    encoded = config_source.read().strip()
try:
    decoded = base64.b64decode(encoded, validate=True)
    config = json.loads(decoded.decode("utf-8"))
except (binascii.Error, UnicodeDecodeError, ValueError, TypeError):
    raise SystemExit("invalid_jit_config")
if not isinstance(config, dict) or not config:
    raise SystemExit("empty_jit_config")
for name, content in config.items():
    if not isinstance(name, str) or not isinstance(content, str):
        raise SystemExit("invalid_jit_config_entry")
    if not name or name in (".", "..") or "/" in name or "\\" in name:
        raise SystemExit("invalid_jit_config_name")
    with open(name, "wb") as output:
        output.write(base64.b64decode(content, validate=True))
    os.chmod(name, 0o600)
PY_CONFIG
unlink "$jit_config_file"
jit_config_file=''
./run.sh
runner_status=$?
set -e
printf 'runner_exit=%s\n' "$runner_status"
exit "$runner_status"
REMOTE
scp -q "${scp_options[@]}" "$instance_dir/start-runner.sh" runner@127.0.0.1:/tmp/start-runner.sh
set +e
# 配置只经 SSH 标准输入传输；VM 收到后写入 0600 文件，启动前立即删除。
printf '%s\n' "$jit_config" | ssh "${ssh_options[@]}" runner@127.0.0.1 'bash /tmp/start-runner.sh'
job_status=$?
set -e
printf 'jit_vm_job_exit=%s\n' "$job_status"
if [[ -f "$base_dir/vm.json" ]]; then
  python3 - "$base_dir/vm.json" <<'PYSTATE'
import json
import os
import sys

path = sys.argv[1]
with open(path, encoding="utf-8") as state_file:
    state = json.load(state_file)
state["status"] = "finished" if os.environ.get("JIT_JOB_STATUS") == "completed" else "failed"
state["job_status"] = os.environ.get("JIT_JOB_STATUS", "unknown")
state["updated_at"] = __import__("datetime").datetime.now(__import__("datetime").timezone.utc).isoformat()
with open(path, "w", encoding="utf-8") as state_file:
    json.dump(state, state_file)
    state_file.write("\n")
PYSTATE
fi
exit "$job_status"
