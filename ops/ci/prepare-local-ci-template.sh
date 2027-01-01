#!/usr/bin/env bash
set -euo pipefail
set +x

# 在仓库忽略目录中准备只含 OS/Node/Playwright 系统库的基础镜像。
repo_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
ci_root="$repo_root/.local-ci"
images="$ci_root/images"
instances="$ci_root/instances"
base="$images/noble-server-cloudimg-amd64.img"
template="$images/noble-local-ci-template.qcow2"
base_url='https://cloud-images.ubuntu.com/releases/noble/release-20261213/ubuntu-24.04-server-cloudimg-amd64.img'
base_sha='ce8aacfc51dca2628edf87901336f21d0443bb9961d8523e727f33d76c2c77e2'
node_version="$(node --version)"
pnpm_version="$(node -p "require('$repo_root/package.json').packageManager.split('@').at(-1)")"
prep=''
vm_pid=''

[[ "$node_version" =~ ^v22\.[0-9]+\.[0-9]+$ ]] || { echo 'VM 模板要求 Node.js 22。' >&2; exit 2; }
for tool in cloud-localds curl flock node qemu-img qemu-system-x86_64 python3 sha256sum ssh ssh-keygen; do
  command -v "$tool" >/dev/null 2>&1 || { printf '缺少 VM 模板工具：%s\n' "$tool" >&2; exit 2; }
done
[[ -r /dev/kvm && -w /dev/kvm ]] || { echo '当前用户没有 KVM 读写权限。' >&2; exit 2; }
[[ -r /usr/share/OVMF/OVMF_CODE_4M.fd && -r /usr/share/OVMF/OVMF_VARS_4M.fd ]] || { echo '缺少 OVMF UEFI 固件。' >&2; exit 2; }
mkdir -p "$images" "$instances"
exec 8>"$ci_root/vm.lock"
flock -n 8 || { echo '另一个本地 CI VM 正在运行。' >&2; exit 75; }
if [[ -f "$template" ]]; then echo 'local_ci_vm_template=ready'; exit 0; fi

if [[ ! -f "$base" ]]; then
  part="$base.part"
  unlink "$part" 2>/dev/null || true
  echo '下载 Ubuntu Noble cloud image（华为云国内镜像，无代理）'
  env -u HTTP_PROXY -u HTTPS_PROXY -u ALL_PROXY -u http_proxy -u https_proxy -u all_proxy \
    curl --noproxy '*' -fL --retry 3 --connect-timeout 15 --max-time 900 -o "$part" "$base_url"
  printf '%s  %s\n' "$base_sha" "$part" | sha256sum --check --status || { unlink "$part"; echo '镜像 SHA256 不匹配。' >&2; exit 1; }
  mv -- "$part" "$base"
fi
printf '%s  %s\n' "$base_sha" "$base" | sha256sum --check --status || { echo '现有镜像 SHA256 不匹配。' >&2; exit 1; }

umask 077
prep="$(mktemp -d "$instances/template.XXXXXX")"
ssh-keygen -q -t ed25519 -N '' -C sellyond-local-ci-template -f "$prep/id_ed25519"
public_key="$(cat "$prep/id_ed25519.pub")"
cat > "$prep/prepare.sh" <<PREPARE
#!/usr/bin/env bash
set -euo pipefail
set +x
export DEBIAN_FRONTEND=noninteractive
export COREPACK_NPM_REGISTRY=https://registry.npmmirror.com
node_version='$node_version'
pnpm_version='$pnpm_version'
cat > /etc/apt/sources.list.d/ubuntu.sources <<'SOURCES'
Types: deb
URIs: https://mirrors.huaweicloud.com/ubuntu/
Suites: noble noble-updates noble-backports noble-security
Components: main restricted universe multiverse
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg
SOURCES
apt-get update
apt-get install -y --no-install-recommends ca-certificates curl xz-utils tar gzip git build-essential python3 pkg-config \
  libnss3 libnspr4 libatk1.0-0t64 libatk-bridge2.0-0t64 libcups2t64 libdrm2 libxkbcommon0 \
  libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libgbm1 libasound2t64 libpango-1.0-0 \
  libcairo2 libatspi2.0-0t64 libx11-6 libxcb1 libxext6 libxrender1 libxtst6 libxi6 \
  libgtk-3-0t64 libgl1 libegl1 libvulkan1 fonts-noto-cjk fontconfig
fc-cache -fv
archive="node-\${node_version}-linux-x64.tar.xz"
mirror="https://cdn.npmmirror.com/binaries/node/\${node_version}"
env -u HTTP_PROXY -u HTTPS_PROXY -u ALL_PROXY -u http_proxy -u https_proxy -u all_proxy \
  curl --noproxy '*' -fL --retry 3 --connect-timeout 15 --max-time 300 -o "/tmp/\${archive}" "\${mirror}/\${archive}"
env -u HTTP_PROXY -u HTTPS_PROXY -u ALL_PROXY -u http_proxy -u https_proxy -u all_proxy \
  curl --noproxy '*' -fL --retry 3 --connect-timeout 15 --max-time 60 -o /tmp/node-SHASUMS256.txt "\${mirror}/SHASUMS256.txt"
expected="\$(awk -v name="\${archive}" '\$2 == name {print \$1}' /tmp/node-SHASUMS256.txt)"
[[ "\$expected" =~ ^[0-9a-f]{64}\$ ]] || { echo 'Node.js 镜像校验和缺失。' >&2; exit 1; }
printf '%s  %s\n' "\$expected" "/tmp/\${archive}" | sha256sum --check --status
mkdir -p /opt/node
tar -xJf "/tmp/\${archive}" -C /opt/node --strip-components=1
for bin in node npm npx corepack; do ln -sf "/opt/node/bin/\$bin" "/usr/local/bin/\$bin"; done
corepack enable --install-directory /usr/local/bin
COREPACK_NPM_REGISTRY=https://registry.npmmirror.com corepack prepare "pnpm@\${pnpm_version}" --activate
test "\$(node --version)" = "\${node_version}"
test "\$(pnpm --version)" = "\${pnpm_version}"
unlink "/tmp/\${archive}"
unlink /tmp/node-SHASUMS256.txt
PREPARE
chmod 0700 "$prep/prepare.sh"
printf 'instance-id: sellyond-local-ci-template-%s\n' "$$" > "$prep/meta-data"

cat > "$prep/user-data" <<USERDATA
#cloud-config
users:
  - name: ci
    groups: [adm]
    sudo: "ALL=(ALL) NOPASSWD: /usr/sbin/poweroff"
    shell: /bin/bash
    lock_passwd: true
    ssh_authorized_keys:
      - $public_key
ssh_pwauth: false
write_files:
  - path: /usr/local/sbin/prepare-local-ci-template
    owner: root:root
    permissions: '0700'
    content: |
$(sed 's/^/      /' "$prep/prepare.sh")
runcmd:
  - [bash, -lc, '/usr/local/sbin/prepare-local-ci-template > /var/log/prepare-local-ci-template.log 2>&1 && touch /var/lib/cloud/instance/local-ci-template-ready']
USERDATA
cloud-localds "$prep/seed.img" "$prep/user-data" "$prep/meta-data"
qemu-img create -f qcow2 -F qcow2 -b "$base" "$prep/disk.qcow2" 16G >/dev/null
vm_port="$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')"

cleanup() {
  local code=$? file
  if [[ -n "$vm_pid" ]] && kill -0 "$vm_pid" 2>/dev/null; then
    kill -TERM "$vm_pid" 2>/dev/null || true
    for _ in $(seq 1 15); do kill -0 "$vm_pid" 2>/dev/null || break; sleep 1; done
    if kill -0 "$vm_pid" 2>/dev/null; then kill -KILL "$vm_pid" 2>/dev/null || true; fi
    wait "$vm_pid" 2>/dev/null || true
  fi
  if [[ -n "$prep" && -d "$prep" ]]; then
    for file in disk.qcow2 seed.img user-data meta-data id_ed25519 id_ed25519.pub prepare.sh serial.log OVMF_VARS.fd; do
      [[ ! -f "$prep/$file" ]] || unlink "$prep/$file"
    done
    rmdir "$prep" 2>/dev/null || true
  fi
  return "$code"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
cp /usr/share/OVMF/OVMF_VARS_4M.fd "$prep/OVMF_VARS.fd"
chmod 0600 "$prep/OVMF_VARS.fd"
qemu-system-x86_64 -name sellyond-local-ci-template -accel kvm -machine q35 -cpu host -smp 4 -m 6144 \
  -drive file="$prep/disk.qcow2",if=virtio,format=qcow2 -drive file="$prep/seed.img",if=virtio,format=raw,readonly=on \
  -drive if=pflash,format=raw,readonly=on,file=/usr/share/OVMF/OVMF_CODE_4M.fd \
  -drive if=pflash,format=raw,file="$prep/OVMF_VARS.fd" \
  -object rng-random,id=ci-rng,filename=/dev/urandom -device virtio-rng-pci,rng=ci-rng \
  -netdev "user,id=net0,hostfwd=tcp:127.0.0.1:$vm_port-:22" \
  -device virtio-net-pci,netdev=net0 -display none -serial file:"$prep/serial.log" -monitor none -no-reboot &
vm_pid=$!
ssh_options=(-i "$prep/id_ed25519" -p "$vm_port" -o BatchMode=yes -o ConnectTimeout=3 -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR)
for attempt in $(seq 1 90); do
  if ssh "${ssh_options[@]}" ci@127.0.0.1 true >/dev/null 2>&1; then break; fi
  kill -0 "$vm_pid" 2>/dev/null || { echo '模板 VM 意外退出。' >&2; exit 1; }
  sleep 2
done
for attempt in $(seq 1 900); do
  if ssh "${ssh_options[@]}" ci@127.0.0.1 test -f /var/lib/cloud/instance/local-ci-template-ready >/dev/null 2>&1; then
    ssh "${ssh_options[@]}" ci@127.0.0.1 ': > "$HOME/.ssh/authorized_keys"; sudo cloud-init clean --logs; sudo truncate -s 0 /etc/machine-id; sudo unlink /var/lib/dbus/machine-id 2>/dev/null || true; for key in /etc/ssh/ssh_host_*; do [ ! -f "$key" ] || sudo unlink "$key"; done; sudo poweroff' >/dev/null 2>&1 || true
    wait "$vm_pid" || true
    vm_pid=''
    qemu-img convert -f qcow2 -O qcow2 "$prep/disk.qcow2" "$template"
    chmod 0444 "$template"
    echo 'local_ci_vm_template=ready'
    exit 0
  fi
  kill -0 "$vm_pid" 2>/dev/null || { echo '模板 VM 准备失败。' >&2; tail -n 60 "$prep/serial.log" >&2 || true; exit 1; }
  sleep 2
done
echo '模板 VM 准备超时。' >&2
tail -n 60 "$prep/serial.log" >&2 || true
exit 124
