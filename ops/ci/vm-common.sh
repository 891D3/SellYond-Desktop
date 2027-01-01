#!/usr/bin/env bash

# VM 入口共享的锁与资源门禁；被其他脚本 source，不直接执行。
VM_LOCK_FILE="${VM_LOCK_FILE:-/opt/sellyond-actions-runner/ci-vm.lock}"

vm_lock_busy() {
  printf '另一台 SellYond VM 或其管理操作正在进行；为保护约 8 GiB 宿主机，拒绝并发启动。\n' >&2
  return 75
}

acquire_vm_lock() {
  case "$1" in
    8) exec 8>"$2" || return 1 ;;
    9) exec 9>"$2" || return 1 ;;
    *) return 2 ;;
  esac
  if ! command flock -n "$1"; then
    vm_lock_busy
    return 75
  fi
}

host_memory_available_mib() {
  local proc_root="${VM_PROC_ROOT:-/proc}"
  awk '$1 == "MemAvailable:" { print int($2 / 1024); found = 1; exit } END { if (!found) exit 1 }' \
    "$proc_root/meminfo"
}

host_cpu_count() {
  local detected
  if [[ -n "${VM_HOST_CPUS_OVERRIDE:-}" ]]; then
    [[ "$VM_HOST_CPUS_OVERRIDE" =~ ^[1-9][0-9]*$ ]] || return 1
    printf '%s\n' "$VM_HOST_CPUS_OVERRIDE"
    return 0
  fi
  # 不同平台可能缺少 getconf，或返回空值/undefined；只有正整数才可直接使用。
  if detected="$(getconf _NPROCESSORS_ONLN 2>/dev/null)" \
    && [[ "$detected" =~ ^[1-9][0-9]*$ ]]; then
    printf '%s\n' "$detected"
    return 0
  fi
  python3 -c 'import os; print(os.cpu_count() or 0)'
}

host_disk_available_mib() {
  python3 - "$1" <<'PY'
import os
import sys

statistics = os.statvfs(sys.argv[1])
override = os.environ.get("VM_DISK_AVAILABLE_MIB_OVERRIDE")
print(int(override) if override else statistics.f_bavail * statistics.f_frsize // (1024 * 1024))
PY
}

vm_disk_size_mib() {
  local size="${VM_DISK_SIZE:-16G}"
  [[ "$size" =~ ^([1-9][0-9]*)([GM])$ ]] || return 1
  if [[ "${BASH_REMATCH[2]}" == G ]]; then
    printf '%s\n' "$((BASH_REMATCH[1] * 1024))"
  else
    printf '%s\n' "${BASH_REMATCH[1]}"
  fi
}

assert_vm_resources() {
  local base_dir="$1" vm_cpus="${VM_CPUS:-4}" vm_memory_mib="${VM_MEMORY_MIB:-6144}"
  local host_cpus available_memory available_disk required_disk
  local memory_reserve="${VM_HOST_MEMORY_RESERVE_MIB:-1024}"
  local disk_reserve="${VM_HOST_DISK_RESERVE_MIB:-5120}"
  [[ "$vm_cpus" =~ ^[1-9][0-9]*$ ]] || { printf '错误：VM_CPUS 必须是正整数。\n' >&2; return 2; }
  [[ "$vm_memory_mib" =~ ^[1-9][0-9]*$ ]] || { printf '错误：VM_MEMORY_MIB 必须是正整数。\n' >&2; return 2; }
  [[ "$memory_reserve" =~ ^[0-9]+$ && "$disk_reserve" =~ ^[0-9]+$ ]] || {
    printf '错误：宿主机资源预留必须是非负整数 MiB。\n' >&2
    return 2
  }
  host_cpus="$(host_cpu_count)" || { printf '告警：无法读取宿主机 CPU 数量，跳过启动。\n' >&2; return 3; }
  available_memory="$(host_memory_available_mib)" || {
    printf '告警：无法读取 MemAvailable，跳过启动。\n' >&2
    return 3
  }
  available_disk="$(host_disk_available_mib "$base_dir")" || {
    printf '告警：无法读取 BASE_DIR 可用磁盘，跳过启动。\n' >&2
    return 3
  }
  required_disk="$(vm_disk_size_mib)" || { printf '错误：VM_DISK_SIZE 必须类似 16G 或 16384M。\n' >&2; return 2; }
  required_disk=$((required_disk + disk_reserve))

  printf 'vm_resource_gate=cpus:%s/%s memory_mib:%s/%s disk_mib:%s/%s\n' \
    "$host_cpus" "$vm_cpus" "$available_memory" "$((vm_memory_mib + memory_reserve))" \
    "$available_disk" "$required_disk"
  if (( host_cpus < vm_cpus )); then
    printf '告警：宿主机 CPU 不足（%s < %s），跳过启动。\n' "$host_cpus" "$vm_cpus" >&2
    return 3
  fi
  if (( available_memory < vm_memory_mib + memory_reserve )); then
    printf '告警：可用内存不足（%s MiB，需 %s MiB 含预留），跳过启动。\n' \
      "$available_memory" "$((vm_memory_mib + memory_reserve))" >&2
    return 3
  fi
  if (( available_disk < required_disk )); then
    printf '告警：可用磁盘不足（%s MiB，需 %s MiB 含虚拟盘和预留），跳过启动。\n' \
      "$available_disk" "$required_disk" >&2
    return 3
  fi
}

# 从 Linux /proc/<pid>/stat 读取启动时刻。comm 位于括号中且允许空格和右括号，
# 因此必须从最后一个右括号分隔符之后解析第 22 字段，避免 PID 复用时误认进程。
proc_start_ticks() {
  local pid="$1" proc_root="${2:-${VM_PROC_ROOT:-/proc}}" stat_line remainder
  [[ "$pid" =~ ^[1-9][0-9]*$ && -r "$proc_root/$pid/stat" ]] || return 1
  IFS= read -r stat_line < "$proc_root/$pid/stat" || return 1
  remainder="${stat_line##*) }"
  [[ "$remainder" != "$stat_line" ]] || return 1
  printf '%s\n' "$remainder" | awk 'NF >= 20 && $20 ~ /^[1-9][0-9]*$/ { print $20; found = 1 } END { if (!found) exit 1 }'
}

# 判断常驻 VM 是否仍在运行。返回 0 表示确认存活，1 表示确认未运行，
# 2 表示状态文件损坏或无法读取。调用方对 2 必须保守处理，不能启动第二台 VM。
persistent_vm_active() {
  local base_dir="$1" state="$1/persistent/runtime/vm.json"
  local pid ticks name disk command_line wrapped proc_root="${VM_PROC_ROOT:-/proc}"
  [[ -f "$state" ]] || return 1
  IFS=$'\t' read -r pid ticks name disk < <(python3 - "$state" <<'PY'
import json
import sys

try:
    with open(sys.argv[1], encoding="utf-8") as state_file:
        state = json.load(state_file)
    print("\t".join(str(state[key]) for key in ("pid", "pid_start_ticks", "qemu_name", "disk")))
except (OSError, ValueError, KeyError, TypeError):
    raise SystemExit(1)
PY
  ) || return 2
  [[ "$pid" =~ ^[1-9][0-9]*$ && "$pid" != 1 && "$ticks" =~ ^[1-9][0-9]*$ ]] || return 2
  # stat 不存在说明进程已经退出；启动时刻不同说明 PID 被复用，旧 VM 已不存在。
  [[ -r "$proc_root/$pid/stat" ]] || return 1
  [[ "$(proc_start_ticks "$pid" "$proc_root" 2>/dev/null || true)" == "$ticks" ]] || return 1
  command_line="$(python3 - "$proc_root/$pid/cmdline" <<'PY'
import sys

try:
    with open(sys.argv[1], "rb") as command_file:
        print("\n".join(part.decode(errors="replace") for part in command_file.read().split(b"\0") if part))
except OSError:
    raise SystemExit(1)
PY
  )" || return 2
  wrapped=$'\n'"$command_line"$'\n'
  [[ -n "$name" && -n "$disk" ]] || return 2
  [[ "$wrapped" == *$'\n-name\n'"$name"$'\n'* \
    && "$wrapped" == *$'\n-drive\nfile='"$disk"',if=virtio,format=qcow2'$'\n'* ]]
}

# 调度器只在领取前探测 VM 锁，探测后立即关闭 FD；真正启动仍由 JIT 持锁。
assert_vm_lock_available() {
  local base_dir="$1"
  acquire_vm_lock 8 "$base_dir/ci-vm.lock" || return $?
  flock -u 8
}
