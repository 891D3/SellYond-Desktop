#!/usr/bin/env bash
set -euo pipefail

# 常驻 VM 与 JIT VM 共用约 8 GiB 的宿主机，任何启动、注册和快照操作前都检查互斥。
# 所有磁盘、密钥、种子盘和日志都位于 BASE_DIR；QEMU 不接收任何宿主机目录挂载参数。
script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd -- "$script_dir/../.." && pwd)"
source "$script_dir/vm-common.sh"
base_dir="${BASE_DIR:-/opt/sellyond-actions-runner}"
image_file="${TEMPLATE_IMAGE:-$base_dir/images/noble-ci-template.qcow2}"
runner_archive="${RUNNER_ARCHIVE:-$base_dir/runner-package/actions-runner-linux-x64-2.338.2.tar.gz}"
runner_repository_url="${RUNNER_REPOSITORY_URL:-https://github.com/891D3/SellYond}"
runner_name="${RUNNER_NAME:-sellyond-lan-persistent}"
runner_labels='self-hosted linux x64 sellyond-lan-ci'
vm_name='sellyond-persistent-vm'
vm_cpus="${VM_CPUS:-4}"
vm_memory_mib="${VM_MEMORY_MIB:-6144}"
vm_disk_size="${VM_DISK_SIZE:-32G}"
boot_timeout="${BOOT_TIMEOUT_SECONDS:-180}"
stop_timeout="${STOP_TIMEOUT_SECONDS:-90}"
proc_root="${VM_PROC_ROOT:-/proc}"
persistent_dir="$base_dir/persistent"
runtime_dir="$persistent_dir/runtime"
log_dir="$base_dir/logs"
disk_file="$persistent_dir/sellyond-persistent.qcow2"
state_file="$runtime_dir/vm.json"
pid_file="$runtime_dir/qemu.pid"
ssh_key="$runtime_dir/id_ed25519"
ssh_public_key="$runtime_dir/id_ed25519.pub"
seed_file="$runtime_dir/seed.img"
user_data_file="$runtime_dir/user-data"
meta_data_file="$runtime_dir/meta-data"
known_hosts_file="$runtime_dir/known_hosts"
qemu_log="$log_dir/persistent-qemu.log"
runner_service='sellyond-actions-runner.service'
runner_hash='baebf204307bac6193480852732f0aba2ae97b6c5597c244f4d5558390147c40'
ssh_options=()

die() {
  printf '错误：%s\n' "$1" >&2
  exit "${2:-1}"
}

usage() {
  cat <<'HELP'
用法：manage-persistent-vm.sh start|stop|status|prepare-runner|snapshot|help

  start            从 noble-ci-template.qcow2 创建常驻盘并启动；已运行时只报告 PID
  stop             优先让 VM 内 systemd poweroff，超时仅 TERM 经身份校验的 QEMU
  status           显示 PID、磁盘、Runner 状态、JIT 互斥和宿主机内存提示
  prepare-runner   安装 Runner 2.338.2、注册标签并启用 VM 内开机自启
  snapshot         Runner idle 且 GitHub busy=false 时，从临时副本生成新的干净模板
  help             显示本说明

注册 token 只从 stdin 读取，不进入 argv、日志、仓库或 shell history。推荐：
  read -r -s -p 'Runner registration token: ' RUNNER_REGISTRATION_TOKEN; echo
  printf '%s\n' "$RUNNER_REGISTRATION_TOKEN" | \
    BASE_DIR=/opt/sellyond-actions-runner bash ops/ci/manage-persistent-vm.sh prepare-runner
  unset RUNNER_REGISTRATION_TOKEN
也可使用 gh api --method POST repos/891D3/SellYond/actions/runners/registration-token
返回的 .token；该 token 短时有效，且只能注册到可信仓库。

常用环境变量：
  BASE_DIR=/opt/sellyond-actions-runner
  VM_CPUS=4 VM_MEMORY_MIB=6144 VM_DISK_SIZE=32G
  TEMPLATE_IMAGE=<sanitize 后的 noble-ci-template.qcow2 绝对路径>
  RUNNER_ARCHIVE=<已核验的 2.338.2 tar.gz 绝对路径>
  RUNNER_REPOSITORY_URL=https://github.com/891D3/SellYond
  RUNNER_NAME=sellyond-lan-persistent
  SNAPSHOT_IMAGE=<不存在的新输出模板绝对路径>

安全边界：
  - 常驻 VM 与每任务 JIT VM 严禁同时运行；脚本检测到 JIT 时拒绝启动。
  - Runner 持续持有仓库 Secrets 能力，只能用于可信仓库和可信 PR。
  - 不可信 fork PR 不得进入此 Runner；工作流必须另有独立可信 PR 门禁。
  - 不挂载宿主机仓库、HOME、工作目录、Docker socket 或 /dev/kvm。
  - SSH 仅通过 QEMU user NAT 绑定 127.0.0.1 的动态端口，不开放公网入站。

宿主机用户 systemd：
  将 ops/ci/templates/sellyond-persistent-vm.user.service 中的 @REPO_ROOT@
  和 @BASE_DIR@ 替换为绝对路径，安装到专用账号的 ~/.config/systemd/user/。
  执行 systemctl --user daemon-reload && systemctl --user enable --now
  sellyond-persistent-vm.service。退出登录后恢复需管理员一次性执行
  loginctl enable-linger <专用账号>；本脚本不会提权或修改其他账号。
HELP
}

require_value() {
  [[ -n "${!1:-}" ]] || die "$1 不能为空。"
}

validate_settings() {
  [[ "$base_dir" = /* ]] || die 'BASE_DIR 必须是绝对路径。'
  [[ "$vm_cpus" =~ ^[1-9][0-9]*$ ]] || die 'VM_CPUS 必须是正整数。'
  [[ "$vm_memory_mib" =~ ^[1-9][0-9]*$ ]] || die 'VM_MEMORY_MIB 必须是正整数。'
  [[ "$vm_disk_size" =~ ^[1-9][0-9]*[GM]$ ]] || die 'VM_DISK_SIZE 必须类似 32G 或 32768M。'
  [[ "$boot_timeout" =~ ^[1-9][0-9]*$ ]] || die 'BOOT_TIMEOUT_SECONDS 必须是正整数。'
  [[ "$stop_timeout" =~ ^[1-9][0-9]*$ ]] || die 'STOP_TIMEOUT_SECONDS 必须是正整数。'
  [[ "$runner_name" =~ ^[A-Za-z0-9_.-]+$ ]] || die 'RUNNER_NAME 含不安全字符。'
  [[ "$runner_repository_url" =~ ^https://github\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] \
    || die 'RUNNER_REPOSITORY_URL 必须是可信的 GitHub 仓库 HTTPS 地址。'
  [[ "$proc_root" = /* ]] || die 'VM_PROC_ROOT 必须是绝对路径。'
  [[ "$base_dir" != *$'\n'* && "$image_file" != *$'\n'* ]] || die '目录或模板路径不能包含换行。'
}

require_commands() {
  local command_name
  for command_name in python3 flock ssh ssh-keygen qemu-img qemu-system-x86_64 cloud-localds; do
    command -v "$command_name" >/dev/null 2>&1 || die "缺少命令：$command_name"
  done
}

# 状态文件使用 JSON 但只接受白名单字段，避免把 shell 片段当作状态执行。
state_get() {
  local key="$1"
  python3 - "$state_file" "$key" <<'PY'
import json
import sys

allowed = {
    "pid", "pid_start_ticks", "disk", "qemu_name", "ssh_port", "status",
    "runner_configured", "last_stop_reason", "updated_at",
}
key = sys.argv[2]
if key not in allowed:
    raise SystemExit(2)
try:
    with open(sys.argv[1], encoding="utf-8") as state_file:
        value = json.load(state_file).get(key, "")
except (OSError, ValueError, AttributeError):
    raise SystemExit(1)
if isinstance(value, bool):
    print("true" if value else "false")
else:
    print(value)
PY
}

state_set() {
  python3 - "$state_file" "$@" <<'PY'
import json
import os
import sys
import tempfile

allowed = {
    "pid", "pid_start_ticks", "disk", "qemu_name", "ssh_port", "status",
    "runner_configured", "last_stop_reason", "updated_at",
}
path = sys.argv[1]
pairs = sys.argv[2:]
if len(pairs) % 2:
    raise SystemExit(2)
updates = dict(zip(pairs[::2], pairs[1::2]))
if not set(updates).issubset(allowed):
    raise SystemExit(2)
state = {}
if os.path.exists(path):
    with open(path, encoding="utf-8") as state_file:
        state = json.load(state_file)
state.update(updates)
state["updated_at"] = __import__("datetime").datetime.now(
    __import__("datetime").timezone.utc
).isoformat()
descriptor, temporary_path = tempfile.mkstemp(prefix=".vm-state-", dir=os.path.dirname(path))
try:
    os.fchmod(descriptor, 0o600)
    with os.fdopen(descriptor, "w", encoding="utf-8") as temporary_file:
        json.dump(state, temporary_file, ensure_ascii=False, sort_keys=True)
        temporary_file.write("\n")
    os.replace(temporary_path, path)
finally:
    if os.path.exists(temporary_path):
        os.unlink(temporary_path)
PY
}

write_pid_file() {
  python3 - "$pid_file" "$1" <<'PY'
import os
import sys
import tempfile

path, pid = sys.argv[1:]
descriptor, temporary_path = tempfile.mkstemp(prefix=".qemu-pid-", dir=os.path.dirname(path))
try:
    os.fchmod(descriptor, 0o600)
    with os.fdopen(descriptor, "w", encoding="ascii") as pid_file:
        pid_file.write(pid + "\n")
    os.replace(temporary_path, path)
finally:
    if os.path.exists(temporary_path):
        os.unlink(temporary_path)
PY
}

proc_command_line() {
  local pid="$1"
  python3 - "$proc_root/$pid/cmdline" <<'PY'
import sys

try:
    with open(sys.argv[1], "rb") as command_file:
        arguments = command_file.read().split(b"\0")
    for argument in arguments:
        if argument:
            print(argument.decode("utf-8", errors="replace"))
except OSError:
    raise SystemExit(1)
PY
}

# 同时核对 PID 启动时刻、QEMU 名称和完整磁盘参数，PID 复用或伪造 pid 文件均不会误杀。
process_is_ours() {
  local pid="$1" expected_ticks="$2" expected_disk="$3" command_line wrapped
  [[ "$pid" =~ ^[1-9][0-9]*$ && "$pid" != 1 ]] || return 1
  [[ "$expected_disk" == "$disk_file" ]] || return 1
  [[ "$(proc_start_ticks "$pid" 2>/dev/null || true)" == "$expected_ticks" ]] || return 1
  command_line="$(proc_command_line "$pid" 2>/dev/null || true)"
  [[ -n "$command_line" ]] || return 1
  wrapped=$'\n'"$command_line"$'\n'
  [[ "$wrapped" == *$'\n-name\n'"$vm_name"$'\n'* ]] || return 1
  [[ "$wrapped" == *$'\n-drive\nfile='"$expected_disk"',if=virtio,format=qcow2'$'\n'* ]] || return 1
}

managed_process_is_running() {
  local pid ticks disk
  pid="$(state_get pid 2>/dev/null || true)"
  ticks="$(state_get pid_start_ticks 2>/dev/null || true)"
  disk="$(state_get disk 2>/dev/null || true)"
  [[ -n "$pid" && -n "$ticks" && -n "$disk" ]] || return 1
  process_is_ours "$pid" "$ticks" "$disk"
}

# 只读取 /proc 参数并返回 PID，不打印其他进程命令行，避免泄露无关进程信息。
find_jit_pid() {
  local command_file pid command_line wrapped name_marker drive_marker serial_marker line_end
  name_marker=$'\n-name\n'
  drive_marker=$'\n-drive\n'
  serial_marker=$'\n-serial\n'
  line_end=$'\n'
  for command_file in "$proc_root"/[0-9]*/cmdline; do
    [[ -r "$command_file" ]] || continue
    pid="${command_file#"$proc_root"/}"
    pid="${pid%/cmdline}"
    command_line="$(proc_command_line "$pid" 2>/dev/null || true)"
    [[ -n "$command_line" ]] || continue
    wrapped=$'\n'"$command_line"$'\n'
    if [[ "$wrapped" == *"$name_marker"sellyond-ci-vm-* \
      || "$wrapped" == *"$serial_marker"file:*/jit-*.log"$line_end"* \
      || "$wrapped" == *"$drive_marker"file:*/instances/jit-* ]]; then
      printf '%s\n' "$pid"
      return 0
    fi
  done
  return 1
}

assert_no_jit() {
  local jit_pid
  if jit_pid="$(find_jit_pid)"; then
    die "PID $jit_pid 检测到 JIT VM，常驻 VM 与 JIT VM 必须互斥，不能同时运行。" 3
  fi
}

set_ssh_context() {
  local port="$1" key="$2" known_hosts="$3"
  ssh_options=(-i "$key" -p "$port" -o BatchMode=yes -o ConnectTimeout=5 \
    -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile="$known_hosts" \
    -o LogLevel=ERROR)
}

ssh_vm() {
  ssh "${ssh_options[@]}" -n runner@127.0.0.1 "$@"
}

# 只有 Runner 注册命令需要标准输入；其他 SSH 检查都以 -n 断开输入，避免提前读走 token。
ssh_vm_with_stdin() {
  ssh "${ssh_options[@]}" runner@127.0.0.1 "$@"
}

wait_for_ssh() {
  local pid="$1" timeout="$2" attempts=0
  while (( attempts * 2 < timeout )); do
    if ssh_vm true >/dev/null 2>&1; then
      return 0
    fi
    if ! kill -0 "$pid" 2>/dev/null; then
      return 1
    fi
    sleep 2
    attempts=$((attempts + 1))
  done
  return 124
}

verify_backing_image() {
  local image_info
  image_info="$(qemu-img info --output=json "$disk_file")"
  python3 - "$image_file" "$image_info" <<'PY'
import json
import os
import sys

info = json.loads(sys.argv[2])
expected = os.path.realpath(sys.argv[1])
actual = os.path.realpath(info.get("backing-filename", ""))
if info.get("format") != "qcow2" or not actual or actual != expected:
    raise SystemExit("常驻盘不是从指定 sanitize 模板创建的独立 qcow2。")
PY
}

ensure_cloud_seed() {
  if [[ ! -e "$ssh_key" && ! -e "$ssh_public_key" ]]; then
    ssh-keygen -q -t ed25519 -N '' -C sellyond-persistent-vm -f "$ssh_key"
  fi
  [[ -s "$ssh_key" && -s "$ssh_public_key" ]] || die '常驻 SSH 密钥不完整；为保护磁盘，不会自动重置。'
  if [[ ! -f "$seed_file" ]]; then
    cat > "$user_data_file" <<USERDATA
#cloud-config
users:
  - name: runner
    groups: sudo
    sudo: ALL=(ALL) NOPASSWD:ALL
    shell: /bin/bash
    lock_passwd: true
    ssh_authorized_keys:
      - $(cat "$ssh_public_key")
ssh_pwauth: false
USERDATA
    printf 'instance-id: sellyond-persistent-vm\n' > "$meta_data_file"
    cloud-localds "$seed_file" "$user_data_file" "$meta_data_file"
  fi
}

write_seed_for_boot() {
  local boot_seed="$runtime_dir/boot-seed.img"
  if [[ -f "$seed_file" ]]; then
    printf '%s\n' "$seed_file"
    return 0
  fi
  cat > "$user_data_file" <<USERDATA
#cloud-config
users:
  - name: runner
    groups: sudo
    sudo: ALL=(ALL) NOPASSWD:ALL
    shell: /bin/bash
    lock_passwd: true
    ssh_authorized_keys:
      - $(cat "$ssh_public_key")
ssh_pwauth: false
runcmd:
  - sed -i '\|ssh_authorized_keys|d' /home/runner/.ssh/authorized_keys
USERDATA
  printf 'instance-id: sellyond-persistent-vm\n' > "$meta_data_file"
  cloud-localds "$boot_seed" "$user_data_file" "$meta_data_file"
  printf '%s\n' "$boot_seed"
}

write_running_state() {
  local pid="$1" ticks="$2" port="$3" configured="${4:-false}"
  state_set pid "$pid" pid_start_ticks "$ticks" disk "$disk_file" qemu_name "$vm_name" \
    ssh_port "$port" status running runner_configured "$configured" last_stop_reason ''
  write_pid_file "$pid"
}

terminate_owned_qemu() {
  local pid="$1" ticks="$2" attempts=0
  process_is_ours "$pid" "$ticks" "$disk_file" || return 1
  kill -TERM "$pid" 2>/dev/null || true
  while (( attempts < 15 )); do
    process_is_ours "$pid" "$ticks" "$disk_file" || return 0
    sleep 1
    attempts=$((attempts + 1))
  done
  return 1
}

start_vm() {
  local pid ticks port configured=false attempts=0
  local seed_for_boot
  if managed_process_is_running; then
    pid="$(state_get pid)"
    port="$(state_get ssh_port)"
    printf 'persistent_vm_status=running\npersistent_vm_pid=%s\nssh_endpoint=127.0.0.1:%s\n' "$pid" "$port"
    printf '互斥：常驻 VM 已运行，不能再启动任何 JIT VM。\n'
    return 0
  fi
  assert_no_jit
  VM_DISK_SIZE="$vm_disk_size" VM_CPUS="$vm_cpus" VM_MEMORY_MIB="$vm_memory_mib" \
    assert_vm_resources "$base_dir" || exit $?
  [[ -d "$persistent_dir" && -d "$runtime_dir" ]] || die '常驻目录不存在。'

  if [[ -f "$disk_file" ]]; then
    verify_backing_image || die '常驻盘校验失败；不会覆盖或重建磁盘。'
  else
    [[ ! -L "$disk_file" ]] || die '常驻盘路径是符号链接，拒绝创建。'
    [[ -f "$image_file" ]] || die "sanitize 模板不存在：$image_file" 2
    qemu-img create -f qcow2 -F qcow2 -b "$image_file" "$disk_file" "$vm_disk_size" >/dev/null
    printf 'persistent_disk_created=%s\n' "$disk_file"
  fi
  ensure_cloud_seed
  seed_for_boot="$(write_seed_for_boot)"
  configured="$(state_get runner_configured 2>/dev/null || printf false)"
  [[ "$configured" == true || "$configured" == false ]] || configured=false
  port="$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')"
  set_ssh_context "$port" "$ssh_key" "$known_hosts_file"
  [[ ! -e "$pid_file" ]] || unlink "$pid_file"

  # nohup 仅用于脱离当前登录；QEMU 仍由真实 PID、启动时刻和磁盘参数共同确权。
  # 8>&- 关闭继承的 ci-vm.lock FD，否则 QEMU 会一直持锁，导致 stop/status/
  # prepare-runner 无法再进入；与 JIT 的互斥改由常驻状态文件配合锁完成。
  nohup qemu-system-x86_64 -name "$vm_name" -accel kvm -machine q35 -cpu host \
    -smp "$vm_cpus" -m "$vm_memory_mib" \
    -drive file="$disk_file",if=virtio,format=qcow2 \
    -drive file="$seed_for_boot",if=virtio,format=raw,readonly=on \
    -cdrom /usr/share/OVMF/OVMF_CODE_4M.fd \
    -netdev user,id=net0,hostfwd=tcp:127.0.0.1:"$port"-:22 \
    -device virtio-net-pci,netdev=net0 -display none \
    -serial file:"$qemu_log" -monitor none -no-reboot \
    >> "$qemu_log" 2>&1 < /dev/null 8>&- &
  pid=$!

  while (( attempts < 20 )); do
    ticks="$(proc_start_ticks "$pid" 2>/dev/null || true)"
    if [[ -n "$ticks" ]] && process_is_ours "$pid" "$ticks" "$disk_file"; then
      break
    fi
    if ! kill -0 "$pid" 2>/dev/null; then
      state_set pid '' pid_start_ticks '' status stopped last_stop_reason qemu_exited
      die '常驻 QEMU 启动失败；磁盘和用户数据均已保留。'
    fi
    sleep 0.1
    attempts=$((attempts + 1))
  done
  [[ -n "${ticks:-}" ]] && process_is_ours "$pid" "$ticks" "$disk_file" \
    || die '无法确认常驻 QEMU 身份；已拒绝继续操作。'
  write_running_state "$pid" "$ticks" "$port" "$configured"

  set +e
  wait_for_ssh "$pid" "$boot_timeout"
  local ssh_status=$?
  set -e
  if (( ssh_status != 0 )); then
    terminate_owned_qemu "$pid" "$ticks" || true
    wait "$pid" 2>/dev/null || true
    [[ ! -e "$pid_file" ]] || unlink "$pid_file"
    state_set pid '' pid_start_ticks '' ssh_port '' status stopped last_stop_reason ssh_timeout
    die "常驻 VM SSH 启动超时或失败（状态 $ssh_status）；磁盘已保留。"
  fi
  printf 'persistent_vm_status=running\npersistent_vm_pid=%s\nssh_endpoint=127.0.0.1:%s\n' "$pid" "$port"
  printf 'disk=%s\nrunner_configured=%s\n' "$disk_file" "$configured"
  printf '互斥：常驻 VM 运行时不得启动 JIT VM；可信仓库限制仍然有效。\n'
}

stop_vm() {
  local pid ticks attempts=0
  if ! managed_process_is_running; then
    [[ ! -e "$pid_file" ]] || unlink "$pid_file"
    if [[ -f "$state_file" ]]; then
      state_set pid '' pid_start_ticks '' ssh_port '' status stopped last_stop_reason pid_mismatch
    fi
    printf 'persistent_vm_status=stopped\nreason=pid_mismatch_or_already_stopped\n未终止任何进程。\n'
    return 0
  fi

  pid="$(state_get pid)"
  ticks="$(state_get pid_start_ticks)"
  set_ssh_context "$(state_get ssh_port)" "$ssh_key" "$known_hosts_file"
  # SSH 不可达时会自然进入超时分支；poweroff 断开连接的非零状态不代表 QEMU 仍在运行。
  ssh_vm 'sudo systemctl poweroff' >/dev/null 2>&1 || true
  while (( attempts * 2 < stop_timeout )); do
    if ! process_is_ours "$pid" "$ticks" "$disk_file"; then
      [[ ! -e "$pid_file" ]] || unlink "$pid_file"
      state_set pid '' pid_start_ticks '' ssh_port '' status stopped last_stop_reason systemd_poweroff
      printf 'persistent_vm_status=stopped\npoweroff=systemd_poweroff\n未删除常驻盘或用户数据。\n'
      return 0
    fi
    sleep 1
    attempts=$((attempts + 1))
  done

  # 超时后再次确权才发送 TERM；绝不 pkill、killall 或按名称杀死其他 QEMU。
  if ! process_is_ours "$pid" "$ticks" "$disk_file"; then
    [[ ! -e "$pid_file" ]] || unlink "$pid_file"
    state_set pid '' pid_start_ticks '' ssh_port '' status stopped last_stop_reason exited_after_timeout
    printf 'persistent_vm_status=stopped\n'
    return 0
  fi
  printf 'systemd poweroff 超时；仅向已验证的常驻 QEMU PID %s 发送 TERM。\n' "$pid" >&2
  if ! terminate_owned_qemu "$pid" "$ticks"; then
    state_set status stopping
    die 'TERM 后 QEMU 仍在运行；未升级为 KILL，请检查 VM 内部状态。'
  fi
  wait "$pid" 2>/dev/null || true
  [[ ! -e "$pid_file" ]] || unlink "$pid_file"
  state_set pid '' pid_start_ticks '' ssh_port '' status stopped last_stop_reason qemu_term
  printf 'persistent_vm_status=stopped\npoweroff=qemu_term\n未删除常驻盘或用户数据。\n'
}

status_vm() {
  local pid port runner_state='unknown' jit_pid='' host_memory
  if managed_process_is_running; then
    pid="$(state_get pid)"
    port="$(state_get ssh_port)"
    set_ssh_context "$port" "$ssh_key" "$known_hosts_file"
    if ssh_vm 'systemctl is-active --quiet sellyond-actions-runner.service' >/dev/null 2>&1; then
      runner_state=active
    elif ssh_vm true >/dev/null 2>&1; then
      runner_state=inactive
    fi
    printf 'persistent_vm_status=running\npersistent_vm_pid=%s\nssh_endpoint=127.0.0.1:%s\n' "$pid" "$port"
  elif [[ -f "$state_file" && -n "$(state_get pid 2>/dev/null || true)" ]]; then
    printf 'persistent_vm_status=stale\nreason=pid_mismatch\n未终止任何进程。\n'
  else
    printf 'persistent_vm_status=stopped\n'
  fi
  printf 'disk=%s\ndisk_exists=%s\nrunner_service=%s\n' "$disk_file" \
    "$([[ -f "$disk_file" ]] && printf true || printf false)" "$runner_state"
  host_memory="$(python3 -c 'import os; print((os.sysconf("SC_PHYS_PAGES") * os.sysconf("SC_PAGE_SIZE")) // (1024 ** 2))' 2>/dev/null || printf unknown)"
  printf 'host_memory_mib=%s\nvm_memory_mib=%s\n' "$host_memory" "$vm_memory_mib"
  printf 'vm_resource_requirement=cpus:%s memory_mib:%s disk_mib:%s\n' \
    "$vm_cpus" "$vm_memory_mib" "$(vm_disk_size_mib)"
  printf '互斥：常驻 VM 与 JIT VM 只能运行一个；4 vCPU / 6 GiB 常驻 VM 不得与 JIT 并存。\n'
  printf '安全：仅可信仓库；不可信 fork PR 必须由独立可信 PR 门禁拦截。\n'
  if jit_pid="$(find_jit_pid)"; then
    printf 'warning=JIT VM 正在运行（PID %s）；当前组合存在内存耗尽风险。\n' "$jit_pid" >&2
    return 3
  fi
  if [[ "$host_memory" != unknown ]] && (( host_memory < 8192 )); then
    printf 'warning=宿主机内存低于 8192 MiB，启动前需重新评估资源。\n' >&2
  fi
  managed_process_is_running
}

file_sha256() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

prepare_runner() {
  local remote_script remote_archive remote_unit remote_base registration_token actual_hash
  local prepare_status=0 runner_version
  assert_no_jit
  [[ -f "$runner_archive" ]] || die "Runner 包不存在：$runner_archive" 2
  actual_hash="$(file_sha256 "$runner_archive")"
  [[ "$actual_hash" == "$runner_hash" ]] || die 'Runner 2.338.2 包摘要与 download-runner.sh 不一致。'
  [[ -f "$script_dir/templates/$runner_service" ]] || die '缺少 VM 内 Runner systemd 模板。'
  ensure_running_vm

  if ssh_vm 'test -f "$HOME/actions-runner/.runner" && test -f "$HOME/actions-runner/.credentials"'; then
    # 已注册时同样确保 unit 与仓库模板一致；绝不使用 --replace 自动替换现有凭据。
    scp -q "${ssh_options[@]}" -P "$(state_get ssh_port)" "$script_dir/templates/$runner_service" \
      "runner@127.0.0.1:/tmp/$runner_service"
    ssh_vm "sudo install -m 0644 /tmp/$runner_service /etc/systemd/system/$runner_service" \
      || die '已注册 Runner 的 systemd unit 更新失败。'
    ssh_vm "unlink /tmp/$runner_service; sudo systemctl daemon-reload; sudo systemctl enable --now $runner_service"
    runner_version="$(ssh_vm '"$HOME/actions-runner/bin/Runner.Listener" --version')"
    [[ "$runner_version" == 2.338.2 ]] || die '已注册 Runner 版本不是 2.338.2；不会自动替换注册。'
    printf 'runner_configured=true\nrunner_already_registered=true\n'
    return 0
  fi
  if ssh_vm 'test -e "$HOME/actions-runner/.runner" || test -e "$HOME/actions-runner/.credentials"'; then
    die 'VM 内存在不完整的 Runner 注册；为保护数据，不会自动删除或替换，请人工检查。'
  fi

  registration_token="$(cat)"
  [[ "$registration_token" =~ ^[A-Za-z0-9_]+$ ]] || die 'stdin 中不是有效的 GitHub Runner registration token。'
  remote_base="/tmp/sellyond-persistent-$(date +%s)-$$"
  remote_script="$remote_base-prepare.sh"
  remote_archive="$remote_base-runner.tar.gz"
  remote_unit="$remote_base-runner.service"

  # 引导脚本和 unit 不含 token；token 只通过后续 SSH stdin 进入 VM 的 0600 临时文件。
  cat > "$runtime_dir/prepare-runner-remote.sh" <<'REMOTE'
#!/usr/bin/env bash
set -euo pipefail
umask 077
archive="$1"
unit_source="$2"
repository_url="$3"
runner_name="$4"
service_name='sellyond-actions-runner.service'
token_file=''
node_wrapper=''

cleanup() {
  if [[ -n "$token_file" && -e "$token_file" ]]; then unlink "$token_file"; fi
  if [[ -n "$node_wrapper" && -e "$node_wrapper" ]]; then unlink "$node_wrapper"; fi
  for temporary_file in "$archive" "$unit_source" "$0"; do
    if [[ -e "$temporary_file" ]]; then unlink "$temporary_file"; fi
  done
}
trap cleanup EXIT

[[ "$HOME" == '/home/runner' ]] || { echo 'Runner 必须使用专用 runner HOME。' >&2; exit 2; }
[[ -f "$archive" && -f "$unit_source" ]] || exit 2
token_file="$(mktemp "$HOME/.runner-registration.XXXXXX")"
cat > "$token_file"
registration_token="$(cat "$token_file")"
[[ "$registration_token" =~ ^[A-Za-z0-9_]+$ ]] || { echo 'registration token 格式无效。' >&2; exit 2; }
unset registration_token

mkdir -p "$HOME/actions-runner"
tar -xzf "$archive" -C "$HOME/actions-runner"
cd "$HOME/actions-runner"
[[ ! -e .runner && ! -e .credentials ]] || { echo 'Runner 已注册或状态不完整。' >&2; exit 2; }

# 官方 config.sh 的 unattended token 只支持 argv；Node 父进程从 0600 文件读取后交给它。
# token 不进入远程 bash、ssh、scp、Node 父进程或宿主机 argv，Runner 输出按官方机制脱敏。
node_wrapper="$(mktemp "$HOME/.configure-runner.XXXXXX.cjs")"
cat > "$node_wrapper" <<'NODE'
const fs = require('node:fs')
const { spawnSync } = require('node:child_process')

const [tokenPath, repositoryUrl, runnerName] = process.argv.slice(2)
const token = fs.readFileSync(tokenPath, 'utf8').trim()
const argumentsList = [
  './config.sh', '--unattended',
  '--url', repositoryUrl,
  '--token', token,
  '--name', runnerName,
  '--work', '_work',
  '--labels', 'self-hosted,linux,x64,sellyond-lan-ci',
]
let result
try {
  result = spawnSync(argumentsList[0], argumentsList.slice(1), {
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
  env: { ...process.env, RUNNER_TRACKING_ID: '' },
  })
} finally {
  fs.unlinkSync(tokenPath)
}
if (result.error) {
  console.error('Runner config.sh 无法启动。')
  process.exit(1)
}
const output = `${result.stdout || ''}${result.stderr || ''}`.split(token).join('[REDACTED]')
process.stdout.write(output)
process.exit(result.status === null ? 1 : result.status)
NODE

node "$node_wrapper" "$token_file" "$repository_url" "$runner_name"
unlink "$token_file"
token_file=''
  chmod 0600 .runner .credentials
  [[ "$(./bin/Runner.Listener --version)" == '2.338.2' ]] || { echo 'Runner 版本不是 2.338.2。' >&2; exit 1; }

# 使用仓库中的 VM unit，保证 Restart=always 和 multi-user.target 开机启动均可审计。
sudo install -m 0644 "$unit_source" "/etc/systemd/system/$service_name"
sudo systemctl daemon-reload
sudo systemctl enable --now "$service_name"
systemctl is-active --quiet "$service_name"
./bin/Runner.Listener --version
REMOTE
  chmod 0600 "$runtime_dir/prepare-runner-remote.sh"
  scp -q "${ssh_options[@]}" -P "$(state_get ssh_port)" "$runner_archive" "runner@127.0.0.1:$remote_archive"
  scp -q "${ssh_options[@]}" -P "$(state_get ssh_port)" "$script_dir/templates/$runner_service" "runner@127.0.0.1:$remote_unit"
  scp -q "${ssh_options[@]}" -P "$(state_get ssh_port)" "$runtime_dir/prepare-runner-remote.sh" "runner@127.0.0.1:$remote_script"

  set +e
  printf '%s\n' "$registration_token" | ssh_vm_with_stdin \
    "bash '$remote_script' '$remote_archive' '$remote_unit' '$runner_repository_url' '$runner_name'"
  prepare_status=$?
  set -e
  unset registration_token
  [[ ! -e "$runtime_dir/prepare-runner-remote.sh" ]] || unlink "$runtime_dir/prepare-runner-remote.sh"
  (( prepare_status == 0 )) || die "Runner 注册失败（状态 $prepare_status）；token 未写入宿主机文件。"
  state_set runner_configured true
  printf 'runner_configured=true\nrunner_version=2.338.2\nrunner_labels=%s\nrunner_service=%s\n' \
    "$runner_labels" "$runner_service"
  printf '安全：该常驻 Runner 持续持有 Secrets 能力，仅限可信仓库和可信 PR。\n'
}

ensure_running_vm() {
  local ssh_status
  if managed_process_is_running; then
    set_ssh_context "$(state_get ssh_port)" "$ssh_key" "$known_hosts_file"
    if ssh_vm true >/dev/null 2>&1; then
      return 0
    fi
    die '常驻 VM 进程存在但 SSH 不可达；为保护磁盘，不会自动重启，请先检查 status。'
  fi
  start_vm
  set +e
  wait_for_ssh "$(state_get pid)" "$boot_timeout"
  ssh_status=$?
  set -e
  (( ssh_status == 0 )) || die '常驻 VM 启动后 SSH 仍不可达。'
}

# 通过 GitHub API 核对精确 Runner 名称；busy=false 且 VM 内无 Runner.Worker 才允许快照。
github_runner_state() {
  local require_online="$1" rows row id name busy status found=0
  command -v gh >/dev/null 2>&1 || die 'snapshot 需要已登录且具备 Actions read 权限的 gh。'
  rows="$(gh api --method GET "repos/${runner_repository_url#https://github.com/}/actions/runners?per_page=100" \
    --paginate --jq '.runners[] | [.id, .name, .busy, .status] | @tsv')"
  while IFS=$'\t' read -r id name busy status; do
    [[ "$name" == "$runner_name" ]] || continue
    found=$((found + 1))
    [[ "$busy" == false ]] || die "Runner $runner_name 正在执行任务，禁止快照。"
    if [[ "$require_online" == true ]]; then
      [[ "$status" == online ]] || die "Runner $runner_name 当前离线，禁止快照。"
    else
      [[ "$status" == online || "$status" == offline ]] || die "Runner $runner_name 状态异常：$status"
    fi
    printf 'runner_id=%s\nrunner_busy=%s\nrunner_status=%s\n' "$id" "$busy" "$status"
  done <<< "$rows"
  (( found == 1 )) || die "GitHub 上未找到唯一的 $runner_name；禁止快照。"
}

snapshot_vm() {
  local snapshot_image timestamp temporary_pid='' temporary_port temporary_key temporary_public_key
  local temporary_seed temporary_user_data temporary_meta temporary_disk temporary_overlay
  local temporary_log temporary_known_hosts remote_cleanup remote_cleanup_path ssh_status attempts=0
  local restart_required=false snapshot_succeeded=false
  snapshot_image="${SNAPSHOT_IMAGE:-$base_dir/images/noble-ci-persistent-$(date +%s)-$$.qcow2}"
  [[ "$snapshot_image" = /* ]] || die 'SNAPSHOT_IMAGE 必须是绝对路径。'
  [[ ! -e "$snapshot_image" ]] || die "快照输出已存在，拒绝覆盖：$snapshot_image" 2
  assert_no_jit
  ensure_running_vm
  github_runner_state true
  ssh_vm 'systemctl is-active --quiet sellyond-actions-runner.service' \
    || die 'VM 内 Runner service 未运行，禁止快照。'
  if ssh_vm "pgrep -f '[R]unner.Worker' >/dev/null 2>&1"; then
    die 'VM 内仍存在 Runner.Worker，禁止快照。'
  fi

  # 先停 Listener 阻止新任务进入，再复核 busy 和 Worker；检查与停机之间不会接收新任务。
  ssh_vm 'sudo systemctl stop sellyond-actions-runner.service'
  github_runner_state false
  if ssh_vm "pgrep -f '[R]unner.Worker' >/dev/null 2>&1"; then
    ssh_vm 'sudo systemctl start sellyond-actions-runner.service' || true
    die '停止 Listener 后仍发现 Runner.Worker，禁止快照。'
  fi
  stop_vm
  restart_required=true

  # 只读转换常驻盘到临时副本；清理动作发生在临时 VM，常驻盘和旧模板均不删除、不清洗。
  timestamp="$(date +%s)-$$"
  temporary_disk="$runtime_dir/snapshot-$timestamp.qcow2"
  temporary_overlay="$runtime_dir/snapshot-cleanup-$timestamp.qcow2"
  temporary_seed="$runtime_dir/snapshot-seed-$timestamp.img"
  temporary_user_data="$runtime_dir/snapshot-user-data-$timestamp"
  temporary_meta="$runtime_dir/snapshot-meta-data-$timestamp"
  temporary_key="$runtime_dir/snapshot-key-$timestamp"
  temporary_public_key="$temporary_key.pub"
  temporary_log="$log_dir/snapshot-$timestamp.log"
  temporary_known_hosts="$runtime_dir/snapshot-known-hosts-$timestamp"
  remote_cleanup_path="/tmp/sellyond-snapshot-clean-$timestamp.sh"
  remote_cleanup="$runtime_dir/snapshot-clean-$timestamp.sh"

  snapshot_cleanup() {
    local exit_status=$?
    if [[ -n "$temporary_pid" ]] && kill -0 "$temporary_pid" 2>/dev/null; then
      kill -TERM "$temporary_pid" 2>/dev/null || true
      wait "$temporary_pid" 2>/dev/null || true
    fi
    for temporary_file in "$temporary_disk" "$temporary_overlay" "$temporary_seed" \
      "$temporary_user_data" "$temporary_meta" "$temporary_key" "$temporary_public_key" \
      "$temporary_known_hosts" "$remote_cleanup"; do
      if [[ -e "$temporary_file" ]]; then unlink "$temporary_file"; fi
    done
    if [[ "$snapshot_succeeded" != true && "$restart_required" == true ]]; then
      printf '快照未完成，正在恢复常驻 VM。\n' >&2
      start_vm >/dev/null 2>&1 || printf '常驻 VM 自动恢复失败，请人工执行 start。\n' >&2
    fi
    exit "$exit_status"
  }
  trap snapshot_cleanup EXIT

  qemu-img convert -f qcow2 -O qcow2 "$disk_file" "$temporary_disk"
  qemu-img create -f qcow2 -F qcow2 -b "$temporary_disk" "$temporary_overlay" >/dev/null
  ssh-keygen -q -t ed25519 -N '' -C sellyond-snapshot-clean -f "$temporary_key"
  cat > "$temporary_user_data" <<USERDATA
#cloud-config
users:
  - name: runner
    groups: sudo
    sudo: ALL=(ALL) NOPASSWD:ALL
    shell: /bin/bash
    lock_passwd: true
    ssh_authorized_keys:
      - $(cat "$temporary_public_key")
ssh_pwauth: false
USERDATA
  printf 'instance-id: sellyond-snapshot-clean-%s\n' "$timestamp" > "$temporary_meta"
  cloud-localds "$temporary_seed" "$temporary_user_data" "$temporary_meta"
  temporary_port="$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')"

  nohup qemu-system-x86_64 -name "sellyond-persistent-snapshot-$timestamp" -accel kvm -machine q35 -cpu host \
    -smp 2 -m 2048 \
    -drive file="$temporary_overlay",if=virtio,format=qcow2 \
    -drive file="$temporary_seed",if=virtio,format=raw,readonly=on \
    -cdrom /usr/share/OVMF/OVMF_CODE_4M.fd \
    -netdev user,id=net0,hostfwd=tcp:127.0.0.1:"$temporary_port"-:22 \
    -device virtio-net-pci,netdev=net0 -display none \
    -serial file:"$temporary_log" -monitor none -no-reboot \
    >> "$temporary_log" 2>&1 < /dev/null 8>&- &
  temporary_pid=$!
  set_ssh_context "$temporary_port" "$temporary_key" "$temporary_known_hosts"
  set +e
  wait_for_ssh "$temporary_pid" "$boot_timeout"
  ssh_status=$?
  set -e
  (( ssh_status == 0 )) || die "快照清理 VM 的 SSH 启动失败（状态 $ssh_status）。"

  # 只清理 Runner 自有凭据、工作目录和诊断日志；不删除 runner HOME 下的其他用户数据。
  cat > "$remote_cleanup" <<'REMOTE'
#!/usr/bin/env bash
set -euo pipefail
[[ "$HOME" == '/home/runner' ]] || exit 2
sudo systemctl disable --now sellyond-actions-runner.service
sudo unlink /etc/systemd/system/sellyond-actions-runner.service
sudo systemctl daemon-reload
if pgrep -f '[R]unner.Worker' >/dev/null 2>&1; then
  echo '快照清理时仍有 Runner.Worker。' >&2
  exit 1
fi
for credential_file in .runner .credentials .credentials_rsaparams; do
  if [[ -e "$HOME/actions-runner/$credential_file" ]]; then
    unlink "$HOME/actions-runner/$credential_file"
  fi
done
for runner_directory in _work _diag; do
  if [[ -e "$HOME/actions-runner/$runner_directory" ]]; then
    rm -r --one-file-system -- "$HOME/actions-runner/$runner_directory"
  fi
done
if getent group sudo >/dev/null 2>&1; then gpasswd -d runner sudo || true; fi
sudo rm -f /etc/sudoers.d/90-cloud-init-users
: > "$HOME/.ssh/authorized_keys"
history -c
sudo cloud-init clean --logs
sudo rm -f /etc/ssh/ssh_host_*
sudo truncate -s 0 /etc/machine-id
sudo rm -f /var/lib/dbus/machine-id /var/lib/systemd/random-seed
REMOTE
  chmod 0600 "$remote_cleanup"
  scp -q "${ssh_options[@]}" -P "$temporary_port" "$remote_cleanup" "runner@127.0.0.1:$remote_cleanup_path"
  ssh_vm "bash '$remote_cleanup_path'" >/dev/null
  ssh_vm "unlink '$remote_cleanup_path'" >/dev/null 2>&1 || true
  ssh_vm 'sudo systemctl poweroff' >/dev/null 2>&1 || true
  while (( attempts * 2 < stop_timeout )); do
    kill -0 "$temporary_pid" 2>/dev/null || break
    sleep 1
    attempts=$((attempts + 1))
  done
  if kill -0 "$temporary_pid" 2>/dev/null; then
    kill -TERM "$temporary_pid" 2>/dev/null || true
    wait "$temporary_pid" 2>/dev/null || true
    die '快照清理 VM 未能正常 poweroff。'
  fi
  wait "$temporary_pid" 2>/dev/null || true
  temporary_pid=''

  # building 文件与目标同目录，校验后用硬链接原子发布；目标已存在时绝不覆盖。
  local building_file="$snapshot_image.building-$timestamp"
  qemu-img convert -f qcow2 -O qcow2 "$temporary_overlay" "$building_file"
  qemu-img check "$building_file" >/dev/null
  chmod 0644 "$building_file"
  ln "$building_file" "$snapshot_image"
  unlink "$building_file"
  snapshot_succeeded=true
  start_vm >/dev/null
  restart_required=false
  printf 'snapshot_created=%s\nrunner_idle_checked=true\ngithub_busy_checked=false\n' "$snapshot_image"
  printf '常驻 VM 已恢复；常驻盘和旧模板均未删除或覆盖。\n'
}

main() {
  local command_name="${1:-help}"
  [[ $# -le 1 ]] || die '只接受一个子命令。'
  case "$command_name" in
    help|-h|--help) usage; return 0 ;;
    start|stop|status|prepare-runner|snapshot) ;;
    *) usage >&2; die "未知子命令：$command_name" 2 ;;
  esac
  validate_settings
  require_commands
  mkdir -p "$base_dir" "$runtime_dir" "$log_dir"
  chmod 0700 "$runtime_dir"
  VM_LOCK_FILE="$base_dir/ci-vm.lock"
  acquire_vm_lock 8 "$VM_LOCK_FILE" || die '另一个 VM 或常驻 VM 管理操作正在进行。'
  case "$command_name" in
    start) start_vm ;;
    stop) stop_vm ;;
    status) status_vm ;;
    prepare-runner) prepare_runner ;;
    snapshot) snapshot_vm ;;
  esac
}

main "$@"
