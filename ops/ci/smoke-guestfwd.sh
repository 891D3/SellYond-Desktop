#!/usr/bin/env bash
set -euo pipefail
set +x

# 在已有 CI 模板上启动一台短期 VM，只验证 guestfwd 能收到宿主 PostgreSQL 协议响应。
# 此 smoke 不注入数据库密码、GitHub JIT 配置或任何业务数据。
base_dir="${BASE_DIR:-/opt/sellyond-actions-runner}"
image_file="${TEMPLATE_IMAGE:-$base_dir/images/noble-ci-template.qcow2}"
lock_file="$base_dir/ci-vm.lock"

for command in cloud-localds flock nc pgrep qemu-img qemu-system-x86_64 scp ssh ssh-keygen; do
  command -v "$command" >/dev/null 2>&1 || {
    printf '缺少 guestfwd smoke 命令：%s\n' "$command" >&2
    exit 2
  }
done
[[ -r "$image_file" ]] || { echo 'CI 模板不存在或不可读。' >&2; exit 2; }
[[ -e /dev/kvm && -r /dev/kvm && -w /dev/kvm ]] || {
  echo '当前执行账号没有可用的 KVM 权限。' >&2
  exit 2
}

# 使用与 JIT 相同的 VM 锁，并在发现任何不确定状态时 fail closed。
exec 8>"$lock_file"
flock -n 8 || { echo '另一个 VM 任务正在运行。' >&2; exit 75; }
for state_file in "$base_dir/vm.json" "$base_dir/vm.pid" "$base_dir/persistent/runtime/vm.json"; do
  [[ ! -e "$state_file" ]] || {
    printf '存在 VM 状态文件，拒绝启动 smoke：%s\n' "$state_file" >&2
    exit 3
  }
done
if pgrep -f '^qemu-system-x86_64' >/dev/null; then
  echo '检测到其他 QEMU VM，拒绝并发启动 smoke。' >&2
  exit 3
fi

# 该诊断 VM 使用 2 vCPU/2 GiB；为宿主保留至少 512 MiB 和 5 GiB 磁盘空间。
host_cpus="$(getconf _NPROCESSORS_ONLN)"
host_memory_mib="$(awk '$1 == "MemAvailable:" { print int($2 / 1024); found=1; exit } END { if (!found) exit 1 }' /proc/meminfo)"
host_disk_mib="$(df -Pm "$base_dir" | awk 'NR == 2 { print $4 }')"
if (( host_cpus < 2 || host_memory_mib < 2560 || host_disk_mib < 17408 )); then
  echo '宿主机当前资源不足以安全启动 guestfwd smoke VM。' >&2
  exit 3
fi

umask 077
instance_dir="$(mktemp -d "$base_dir/instances/guestfwd-smoke.XXXXXX")"
vm_pid=''
cleanup() {
  local attempt exit_status=$?
  if [[ -n "$vm_pid" ]] && kill -0 "$vm_pid" 2>/dev/null; then
    kill -TERM "$vm_pid" 2>/dev/null || true
    for attempt in $(seq 1 15); do
      kill -0 "$vm_pid" 2>/dev/null || break
      sleep 1
    done
    if kill -0 "$vm_pid" 2>/dev/null; then
      echo 'smoke VM 未能确认退出；保留临时目录供运维检查。' >&2
      return 0
    fi
    wait "$vm_pid" 2>/dev/null || true
  fi

  if (( exit_status != 0 )) && [[ -f "$instance_dir/serial.log" ]]; then
    printf 'guestfwd smoke failed with exit=%s; recent VM serial output follows:\n' "$exit_status" >&2
    tail -n 40 "$instance_dir/serial.log" >&2 || true
  fi

  # 只删除本次唯一实例目录中的明确文件，不扫描或清理其他 VM 任务。
  for file in disk.qcow2 seed.img user-data meta-data id_ed25519 id_ed25519.pub pg-startup-check.py serial.log; do
    [[ ! -f "$instance_dir/$file" ]] || unlink "$instance_dir/$file"
  done
  rmdir "$instance_dir" 2>/dev/null || true
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

ssh-keygen -q -t ed25519 -N '' -C sellyond-guestfwd-smoke -f "$instance_dir/id_ed25519"
public_key="$(cat "$instance_dir/id_ed25519.pub")"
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
USERDATA
printf 'instance-id: sellyond-guestfwd-smoke-%s\n' "$$" > "$instance_dir/meta-data"
cat > "$instance_dir/pg-startup-check.py" <<'PYTHON'
import os
import socket
import struct


def receive(sock, count):
    chunks = bytearray()
    while len(chunks) < count:
        part = sock.recv(count - len(chunks))
        if not part:
            raise RuntimeError("PostgreSQL closed the guestfwd socket early")
        chunks.extend(part)
    return bytes(chunks)


parameters = (
    b"user\0sellyond_dev_test\0"
    b"database\0sellyond_dev_test\0"
    b"client_encoding\0UTF8\0\0"
)
body = struct.pack("!I", 196608) + parameters
packet = struct.pack("!I", len(body) + 4) + body
with socket.create_connection(("${SELLYOND_GUEST_DB_HOST:-127.0.0.1}", 5432), timeout=5) as connection:
    connection.settimeout(5)
    connection.sendall(packet)
    header = receive(connection, 5)
    message_type = header[:1]
    length = struct.unpack("!I", header[1:])[0]
    message_body = receive(connection, length - 4)
    if message_type != b"R" or len(message_body) < 4:
        raise RuntimeError("No PostgreSQL authentication response received")
    print("guestfwd PostgreSQL startup protocol: ok")
PYTHON

cloud-localds "$instance_dir/seed.img" "$instance_dir/user-data" "$instance_dir/meta-data"
qemu-img create -q -f qcow2 -F qcow2 -b "$image_file" "$instance_dir/disk.qcow2" 12G
vm_port="$(python3 -c 'import os
import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')"

# guestfwd 目标与 JIT 启动器保持一致：VM 的 ${SELLYOND_GUEST_DB_HOST:-127.0.0.1}:5432 转发至宿主 loopback。
qemu-system-x86_64 -name "sellyond-guestfwd-smoke-$$" -accel kvm -machine q35 -cpu host \
  -smp 2 -m 2048 \
  -drive file="$instance_dir/disk.qcow2",if=virtio,format=qcow2 \
  -drive file="$instance_dir/seed.img",if=virtio,format=raw,readonly=on \
  -cdrom /usr/share/OVMF/OVMF_CODE_4M.fd \
  -netdev "user,id=net0,hostfwd=tcp:127.0.0.1:$vm_port-:22,guestfwd=tcp:${SELLYOND_GUEST_DB_HOST:-127.0.0.1}:5432-cmd:nc 127.0.0.1 5432" \
  -device virtio-net-pci,netdev=net0 -display none \
  -serial file:"$instance_dir/serial.log" -monitor none -no-reboot &
vm_pid=$!

ssh_options=(-i "$instance_dir/id_ed25519" -p "$vm_port" -o BatchMode=yes -o ConnectTimeout=3 \
  -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR)
ssh_ready=false
for attempt in $(seq 1 90); do
  if ssh "${ssh_options[@]}" runner@127.0.0.1 true >/dev/null 2>&1; then
    ssh_ready=true
    break
  fi
  if ! kill -0 "$vm_pid" 2>/dev/null; then
    echo 'guestfwd smoke VM 在 SSH 就绪前退出。' >&2
    tail -n 40 "$instance_dir/serial.log" >&2 || true
    exit 1
  fi
  sleep 2
done
if [[ "$ssh_ready" != true ]]; then
  echo 'guestfwd smoke VM SSH 启动超时。' >&2
  tail -n 40 "$instance_dir/serial.log" >&2 || true
  exit 124
fi

scp -i "$instance_dir/id_ed25519" -P "$vm_port" -o BatchMode=yes \
  -o ConnectTimeout=3 -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
  -o LogLevel=ERROR "$instance_dir/pg-startup-check.py" runner@127.0.0.1:/tmp/pg-startup-check.py
echo 'guestfwd smoke VM SSH ready'
ssh "${ssh_options[@]}" runner@127.0.0.1 'python3 /tmp/pg-startup-check.py'
echo 'guestfwd smoke VM completed; temporary disk, seed, and SSH key will be removed'
