#!/usr/bin/env bash
set -euo pipefail

# 在隔离 VM 中清理已制作好的模板，宿主机不需要 sudo，也不会启动任务代码。
base_dir="${BASE_DIR:-/opt/sellyond-actions-runner}"
source_image="${SOURCE_IMAGE:-$base_dir/images/noble-ci-template.qcow2}"
output_image="${OUTPUT_IMAGE:-$base_dir/images/noble-ci-template-clean.qcow2}"
instance_dir="$base_dir/instances/template-clean-$(date +%s)-$$"
log_file="$base_dir/logs/template-clean-$(date +%s)-$$.log"
vm_pid=''
vm_port=''

if [[ ! -f "$source_image" ]]; then
  echo "模板不存在：$source_image" >&2
  exit 2
fi
if [[ -e "$output_image" ]]; then
  echo "输出文件已存在，请先指定新的 OUTPUT_IMAGE：$output_image" >&2
  exit 2
fi

cleanup() {
  if [[ -n "$vm_pid" ]]; then
    kill "$vm_pid" 2>/dev/null || true
    wait "$vm_pid" 2>/dev/null || true
  fi
  # 仅移除本次制作目录中的临时文件，不触碰其他运行实例。
  for file in disk.qcow2 seed.img user-data meta-data id_ed25519 id_ed25519.pub; do
    if [[ -f "$instance_dir/$file" ]]; then
      unlink "$instance_dir/$file"
    fi
  done
  rmdir "$instance_dir" 2>/dev/null || true
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

umask 077
mkdir -p "$instance_dir" "$base_dir/logs"
ssh-keygen -q -t ed25519 -N '' -C template-clean -f "$instance_dir/id_ed25519"
public_key=$(cat "$instance_dir/id_ed25519.pub")

# 临时密钥只注入本次写时磁盘，清理完成后随实例目录一起删除。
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
printf 'instance-id: sellyond-template-clean-%s\n' "$$" > "$instance_dir/meta-data"
cloud-localds "$instance_dir/seed.img" "$instance_dir/user-data" "$instance_dir/meta-data"
qemu-img create -f qcow2 -F qcow2 -b "$source_image" "$instance_dir/disk.qcow2" 16G
vm_port=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')

qemu-system-x86_64 -name "sellyond-template-clean-$$" -accel kvm -machine q35 -cpu host \
  -smp 2 -m 2048 \
  -drive file="$instance_dir/disk.qcow2",if=virtio,format=qcow2 \
  -drive file="$instance_dir/seed.img",if=virtio,format=raw,readonly=on \
  -cdrom /usr/share/OVMF/OVMF_CODE_4M.fd \
  -netdev user,id=net0,hostfwd=tcp:127.0.0.1:"$vm_port"-:22 \
  -device virtio-net-pci,netdev=net0 \
  -display none -serial file:"$log_file" -monitor none -no-reboot &
vm_pid=$!

ssh_options=(-i "$instance_dir/id_ed25519" -p "$vm_port" -o BatchMode=yes \
  -o ConnectTimeout=3 -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
  -o LogLevel=ERROR)
ssh_ready=false
for attempt in $(seq 1 90); do
  if ssh "${ssh_options[@]}" runner@127.0.0.1 true >/dev/null 2>&1; then
    ssh_ready=true
    break
  fi
  if ! kill -0 "$vm_pid" 2>/dev/null; then
    echo '清理虚拟机启动失败。' >&2
    tail -n 60 "$log_file" >&2 || true
    exit 1
  fi
  sleep 2
done
if [[ "$ssh_ready" != true ]]; then
  echo '清理虚拟机 SSH 启动超时。' >&2
  exit 124
fi

# cloud-init 会保留首次启动写入的授权公钥，必须显式清空；host key 和 machine-id 也需重置。
ssh "${ssh_options[@]}" runner@127.0.0.1 'node --version; pnpm --version; sudo cloud-init clean --logs; sudo find /etc/ssh -name "ssh_host_*" -delete; sudo truncate -s 0 /etc/machine-id; sudo rm -f /var/lib/dbus/machine-id /var/lib/systemd/random-seed; : > "$HOME/.ssh/authorized_keys"; history -c; sudo poweroff'
wait "$vm_pid" || true
vm_pid=''

# 合并写时层并校验镜像，得到不依赖原模板的干净只读基线。
qemu-img convert -f qcow2 -O qcow2 "$instance_dir/disk.qcow2" "$output_image"
chmod 0644 "$output_image"
qemu-img check "$output_image"
printf 'clean_template=%s\n' "$output_image"
