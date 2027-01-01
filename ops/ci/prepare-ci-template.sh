#!/usr/bin/env bash
set -euo pipefail

base_dir="${BASE_DIR:-/opt/sellyond-actions-runner}"
image_file="${BASE_IMAGE:-$base_dir/images/noble-server-cloudimg-amd64.img}"
output_image="${OUTPUT_IMAGE:-$base_dir/images/noble-ci-template.qcow2}"
instance_dir="$base_dir/instances/template-prep-$(date +%s)-$$"
disk_file="$instance_dir/ci-template.qcow2"
seed_file="$instance_dir/seed.img"
log_file="$instance_dir/serial.log"
user_data="$instance_dir/user-data"
meta_data="$instance_dir/meta-data"
vm_pid=''
vm_port=''
ssh_ready=false

cleanup() {
  # 只删除本次制作目录中的临时密钥、种子盘和写时磁盘，不清理其他任务。
  if [[ -d "$instance_dir" ]]; then
    for file in ci-template.qcow2 seed.img user-data meta-data id_ed25519 id_ed25519.pub; do
      if [[ -f "$instance_dir/$file" ]]; then
        unlink "$instance_dir/$file"
      fi
    done
    rmdir "$instance_dir" 2>/dev/null || true
  fi
  if [[ -n "$vm_pid" ]]; then
    kill "$vm_pid" 2>/dev/null || true
    wait "$vm_pid" 2>/dev/null || true
  fi
}
trap cleanup EXIT

umask 077
mkdir -p "$instance_dir"
ssh-keygen -q -t ed25519 -N '' -C template-prep -f "$instance_dir/id_ed25519"
cat > "$user_data" <<USERDATA
#cloud-config
users:
  - name: runner
    groups: sudo
    sudo: ALL=(ALL) NOPASSWD:ALL
    shell: /bin/bash
    lock_passwd: true
    ssh_authorized_keys:
      - $(cat "$instance_dir/id_ed25519.pub")
ssh_pwauth: false
runcmd:
  - |
    cat > /usr/local/bin/prepare-ci-template <<'PREPARE'
    #!/usr/bin/env bash
    set -euo pipefail
    export DEBIAN_FRONTEND=noninteractive
    apt-get update
    apt-get install -y ca-certificates curl git jq unzip tar gzip build-essential python3 pkg-config \
      libnss3 libnspr4 libatk1.0-0t64 libatk-bridge2.0-0t64 libcups2t64 libdrm2 \
      libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libgbm1 libasound2t64 \
      libpango-1.0-0 libcairo2 libatspi2.0-0t64 libx11-6 libxcb1 libxext6 libxrender1 \
      libxtst6 libxi6 libgtk-3-0t64 libgl1 libegl1 libvulkan1
    curl -fsSL https://deb.nodesource.com/setup_24.x -o /tmp/nodesource-setup.sh
    bash /tmp/nodesource-setup.sh
    apt-get install -y nodejs
    corepack enable
    COREPACK_NPM_REGISTRY=https://registry.npmmirror.com corepack prepare pnpm@12.6.0 --activate
    node --version
    test "$(pnpm --version)" = "12.6.0"
    PREPARE
    chmod 0755 /usr/local/bin/prepare-ci-template
    /usr/local/bin/prepare-ci-template > /var/log/prepare-ci-template.log 2>&1
    touch /var/lib/cloud/instance/ci-template-ready
USERDATA
printf 'instance-id: sellyond-ci-template-%s\n' "$$" > "$meta_data"
cloud-localds "$seed_file" "$user_data" "$meta_data"
qemu-img create -f qcow2 -F qcow2 -b "$image_file" "$disk_file" 12G
vm_port=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')

qemu-system-x86_64 -name sellyond-ci-template-prep -accel kvm -machine q35 -cpu host \
  -smp "${VM_CPUS:-2}" -m "${VM_MEMORY_MIB:-4096}" \
  -drive file="$disk_file",if=virtio,format=qcow2 \
  -drive file="$seed_file",if=virtio,format=raw,readonly=on \
  -cdrom /usr/share/OVMF/OVMF_CODE_4M.fd \
  -netdev user,id=net0,hostfwd=tcp:127.0.0.1:"$vm_port"-:22 \
  -device virtio-net-pci,netdev=net0 -display none \
  -serial file:"$log_file" -monitor none -no-reboot &
vm_pid=$!

ssh_options=(-i "$instance_dir/id_ed25519" -p "$vm_port" -o BatchMode=yes -o ConnectTimeout=3 \
  -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR)
for attempt in $(seq 1 90); do
  if ssh "${ssh_options[@]}" runner@127.0.0.1 true >/dev/null 2>&1; then
    ssh_ready=true
    break
  fi
  if ! kill -0 "$vm_pid" 2>/dev/null; then
    echo '模板虚拟机启动失败。' >&2
    tail -n 60 "$log_file" >&2 || true
    exit 1
  fi
  sleep 2
done

printf 'template_prepare_started dir=%s port=%s\n' "$instance_dir" "$vm_port"
for attempt in $(seq 1 360); do
  if ssh "${ssh_options[@]}" runner@127.0.0.1 test -f /var/lib/cloud/instance/ci-template-ready >/dev/null 2>&1; then
    ssh "${ssh_options[@]}" runner@127.0.0.1 'node --version; pnpm --version; test -f /var/log/prepare-ci-template.log; tail -n 20 /var/log/prepare-ci-template.log'
    # 模板内不保留制作阶段的临时登录密钥，避免后续 VM 复用它。
    ssh "${ssh_options[@]}" runner@127.0.0.1 'sudo cloud-init clean --logs; sudo find /etc/ssh -name "ssh_host_*" -delete; sudo truncate -s 0 /etc/machine-id; sudo rm -f /var/lib/dbus/machine-id /var/lib/systemd/random-seed /var/lib/cloud/instance/ci-template-ready; : > "$HOME/.ssh/authorized_keys"; history -c; sudo poweroff'
    wait "$vm_pid" || true
    vm_pid=''
    qemu-img convert -f qcow2 -O qcow2 "$disk_file" "$output_image"
    printf 'ci_template_created\n'
    exit 0
  fi
  if ! kill -0 "$vm_pid" 2>/dev/null; then
    echo '模板虚拟机在准备完成前退出。' >&2
    tail -n 80 "$log_file" >&2 || true
    exit 1
  fi
  sleep 2
done

echo 'CI 模板准备超时。' >&2
exit 124
