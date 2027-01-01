#!/usr/bin/env bash
set -euo pipefail
set +x

# 在 200 宿主生成临时源码/密钥 seed，运行单台 KVM guest，并在退出后回收本轮磁盘。
repo_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
ci_root="$repo_root/.local-ci"
images="$ci_root/images"
instances="$ci_root/instances"
template="$images/noble-local-ci-template.qcow2"
cache_base="$ci_root/cache-v2.base.qcow2"
cpus="${SELLYOND_CI_VM_CPUS:-8}"
memory_mib="${SELLYOND_CI_VM_MEMORY_MIB:-8192}"
disk_size=16G
host_memory_reserve_mib=5120
host_disk_reserve_mib=5120
instance=''
vm_pid=''
vm_port=''
cache_next=''

[[ "$cpus" =~ ^[1-9][0-9]*$ && "$memory_mib" =~ ^[1-9][0-9]*$ ]] || {
  echo 'SELLYOND_CI_VM_CPUS 和 SELLYOND_CI_VM_MEMORY_MIB 必须为正整数。' >&2
  exit 2
}
for tool in base64 cloud-localds curl flock git nc node qemu-img qemu-io qemu-system-x86_64 python3 scp sha256sum ssh ssh-keygen tar; do
  command -v "$tool" >/dev/null 2>&1 || { printf '缺少本地 CI VM 工具：%s\n' "$tool" >&2; exit 2; }
done
[[ -r /dev/kvm && -w /dev/kvm ]] || { echo '当前 eric 用户没有 KVM 读写权限。' >&2; exit 2; }
[[ -r /usr/share/OVMF/OVMF_CODE_4M.fd && -r /usr/share/OVMF/OVMF_VARS_4M.fd ]] || { echo '缺少 OVMF UEFI 固件。' >&2; exit 2; }
[[ -n "${DATABASE_URL:-}" ]] || { echo '宿主缺少本机 CI DATABASE_URL。' >&2; exit 2; }
[[ -n "${SELLYOND_CI_BRANCH:-}" ]] || { echo '宿主缺少本机 CI 分支名。' >&2; exit 2; }
if [[ -n "${SELLYOND_CI_SOURCE_ARCHIVE:-}${SELLYOND_CI_HEAD_SHA:-}" ]]; then
  [[ -n "${SELLYOND_CI_SOURCE_ARCHIVE:-}" && "${SELLYOND_CI_HEAD_SHA:-}" =~ ^[a-fA-F0-9]{40}$ ]] || {
    echo 'PR CI 必须同时提供源码归档和完整 head SHA。' >&2
    exit 2
  }
  [[ -f "$SELLYOND_CI_SOURCE_ARCHIVE" && ! -L "$SELLYOND_CI_SOURCE_ARCHIVE" ]] || {
    echo 'PR CI 源码归档必须是常规文件，不能是符号链接。' >&2
    exit 2
  }
  is_pr_ci=true
else
  is_pr_ci=false
fi
cache_promote=false
if [[ "${SELLYOND_CI_CACHE_PROMOTE:-}" == '1' ]]; then
  current_branch="$(git -C "$repo_root" branch --show-current)"
  current_sha="$(git -C "$repo_root" rev-parse HEAD)"
  upstream_sha="$(git -C "$repo_root" rev-parse refs/remotes/origin/main 2>/dev/null || true)"
  worktree_status="$(git -C "$repo_root" status --porcelain --untracked-files=normal)"
  [[ "$is_pr_ci" == false && "$SELLYOND_CI_BRANCH" == main && "$current_branch" == main \
    && "$current_sha" =~ ^[a-fA-F0-9]{40}$ && "$current_sha" == "$upstream_sha" \
    && -z "$worktree_status" ]] || {
    echo '缓存预热只允许来自干净且精确同步 origin/main 的普通 CI。' >&2
    exit 2
  }
  cache_promote=true
fi

host_cpus="$(nproc)"
host_memory_mib="$(awk '$1 == "MemAvailable:" { print int($2 / 1024); found=1; exit } END { if (!found) exit 1 }' /proc/meminfo)"
host_disk_mib="$(df -Pm "$repo_root" | awk 'NR == 2 { print $4 }')"
required_memory_mib=$((memory_mib + host_memory_reserve_mib))
required_disk_mib=$((16 * 1024 + 8 * 1024 + host_disk_reserve_mib))
if [[ "$cache_promote" == true ]]; then required_disk_mib=$((required_disk_mib + 8 * 1024)); fi
(( host_cpus >= cpus )) || { printf 'VM 要求 %s vCPU，宿主仅有 %s 个逻辑 CPU。\n' "$cpus" "$host_cpus" >&2; exit 3; }
(( host_memory_mib >= required_memory_mib )) || {
  printf 'VM 要求 %s MiB 并保留宿主 %s MiB；当前可用 %s MiB。\n' "$memory_mib" "$host_memory_reserve_mib" "$host_memory_mib" >&2
  exit 3
}
(( host_disk_mib >= required_disk_mib )) || { echo '宿主磁盘余量不足以创建 CI 工作盘与依赖缓存。' >&2; exit 3; }

mkdir -p "$instances" "$images"
if [[ ! -f "$template" ]]; then bash ops/ci/prepare-local-ci-template.sh; fi
[[ -r "$template" ]] || { echo '本地 CI VM 模板不可读。' >&2; exit 2; }
exec 8>"$ci_root/vm.lock"
flock -n 8 || { echo '另一个本地 CI VM 正在运行。' >&2; exit 75; }
if [[ ! -e "$cache_base" ]]; then
  qemu-img create -f qcow2 "$cache_base" 8G >/dev/null
fi
[[ -f "$cache_base" && ! -L "$cache_base" ]] || { echo '只读缓存基盘必须是普通文件。' >&2; exit 2; }
chmod 0400 "$cache_base"
# 历史 cache.qcow2 由旧 runner 以可写方式共享，视为不可信输入且不再挂载。
bash ops/ci/test-cache-overlay-isolation.sh

umask 077
instance="$(mktemp -d "$instances/run.XXXXXX")"
chmod 0700 "$instance"

# 从临时运行目录创建起就注册清理，打包或校验早期失败也会回收源码和 SSH 密钥。
cleanup() {
  local code=$? file
  if [[ -n "$vm_pid" ]] && kill -0 "$vm_pid" 2>/dev/null; then
    kill -TERM "$vm_pid" 2>/dev/null || true
    for _ in $(seq 1 15); do kill -0 "$vm_pid" 2>/dev/null || break; sleep 1; done
    if kill -0 "$vm_pid" 2>/dev/null; then kill -KILL "$vm_pid" 2>/dev/null || true; fi
    wait "$vm_pid" 2>/dev/null || true
  fi
  if [[ -n "$instance" && -d "$instance" ]]; then
    for file in source-files source.tar.gz database-url user-data meta-data seed.img disk.qcow2 cache-overlay.qcow2 id_ed25519 id_ed25519.pub serial.log OVMF_VARS.fd; do
      [[ ! -f "$instance/$file" ]] || unlink "$instance/$file"
    done
    rmdir "$instance" 2>/dev/null || true
  fi
  if [[ -n "$cache_next" && -f "$cache_next" ]]; then unlink "$cache_next"; fi
  return "$code"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

cp /usr/share/OVMF/OVMF_VARS_4M.fd "$instance/OVMF_VARS.fd"
chmod 0600 "$instance/OVMF_VARS.fd"
ssh-keygen -q -t ed25519 -N '' -C sellyond-local-ci-run -f "$instance/id_ed25519"

# 使用 Git 跟踪/非忽略文件清单打包，避免把 .env.local、node_modules 或 ignored 运行产物带入 guest。
if [[ "$is_pr_ci" == true ]]; then
  archive_size="$(stat -c '%s' "$SELLYOND_CI_SOURCE_ARCHIVE")"
  [[ "$archive_size" =~ ^[0-9]+$ ]] && (( archive_size > 0 && archive_size <= 524288000 )) || {
    echo 'PR CI 源码归档必须非空且不超过 500 MiB。' >&2
    exit 2
  }
  cp -- "$SELLYOND_CI_SOURCE_ARCHIVE" "$instance/source.tar.gz"
else
  while IFS= read -r -d '' path; do
    [[ -e "$repo_root/$path" ]] && printf '%s\0' "$path"
  done < <(git -C "$repo_root" ls-files --cached --others --exclude-standard -z) > "$instance/source-files"
  tar --create --gzip --file "$instance/source.tar.gz" --directory "$repo_root" --null \
    --no-recursion --exclude=.git --exclude=node_modules --exclude=.local-ci \
    --exclude=.env --exclude='.env.*' --exclude=.ci-smoke-source.tar.gz \
    --exclude=test-results --exclude=playwright-report --files-from="$instance/source-files"
fi
archive_size="$(stat -c '%s' "$instance/source.tar.gz")"
[[ "$archive_size" =~ ^[0-9]+$ ]] && (( archive_size <= 524288000 )) || {
  echo 'CI 源码归档超过 500 MiB。' >&2
  exit 2
}
python3 "$repo_root/ops/ci/scan-local-ci-archive.py" "$instance/source.tar.gz"

# 复用项目校验器把宿主 loopback URL 收窄到 guestfwd 的固定地址；只写 0600 临时文件。
DATABASE_URL="$DATABASE_URL" node ops/ci/local-test-database.mjs "$instance/database-url"
database_url_b64="$(base64 --wrap=0 "$instance/database-url")"
branch_b64="$(printf '%s' "$SELLYOND_CI_BRANCH" | base64 --wrap=0)"
head_sha_b64="$(printf '%s' "${SELLYOND_CI_HEAD_SHA:-}")"
head_sha_b64="$(printf '%s' "$head_sha_b64" | base64 --wrap=0)"
public_key="$(cat "$instance/id_ed25519.pub")"
printf 'instance-id: sellyond-local-ci-%s\n' "$(date +%s)-$$" > "$instance/meta-data"
cat > "$instance/user-data" <<USERDATA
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
  - path: /tmp/sellyond-database-url
    owner: ci:ci
    permissions: '0600'
    encoding: b64
    content: $database_url_b64
  - path: /tmp/sellyond-ci-branch
    owner: ci:ci
    permissions: '0600'
    encoding: b64
    content: $branch_b64
  - path: /tmp/sellyond-ci-head-sha
    owner: ci:ci
    permissions: '0600'
    encoding: b64
    content: $head_sha_b64
runcmd:
  - |
    set -e
    cache_disk=/dev/disk/by-id/virtio-ci-cache
    if ! blkid "\$cache_disk" >/dev/null 2>&1; then mkfs.ext4 -F -L sellyond-ci-cach "\$cache_disk"; fi
    mkdir -p /ci-cache
    mount "\$cache_disk" /ci-cache
    chown ci:ci /ci-cache
    touch /run/sellyond-local-ci-ready
USERDATA
unset database_url_b64 branch_b64 head_sha_b64
unset DATABASE_URL SELLYOND_CI_BRANCH SELLYOND_CI_HEAD_SHA SELLYOND_CI_SOURCE_ARCHIVE
cloud-localds "$instance/seed.img" "$instance/user-data" "$instance/meta-data"
qemu-img create -f qcow2 -F qcow2 -b "$template" "$instance/disk.qcow2" "$disk_size" >/dev/null
vm_port="$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')"

qemu-img create -f qcow2 -F qcow2 -b "$cache_base" "$instance/cache-overlay.qcow2" >/dev/null
qemu-system-x86_64 -name sellyond-local-ci -accel kvm -machine q35 -cpu host \
  -smp "$cpus" -m "$memory_mib" \
  -drive file="$instance/disk.qcow2",if=virtio,format=qcow2 \
  -drive file="$instance/seed.img",if=virtio,format=raw,readonly=on \
  -drive id=ci-cache,file="$instance/cache-overlay.qcow2",if=none,format=qcow2 \
  -device virtio-blk-pci,drive=ci-cache,serial=ci-cache \
  -drive if=pflash,format=raw,readonly=on,file=/usr/share/OVMF/OVMF_CODE_4M.fd \
  -drive if=pflash,format=raw,file="$instance/OVMF_VARS.fd" \
  -object rng-random,id=ci-rng,filename=/dev/urandom -device virtio-rng-pci,rng=ci-rng \
  -netdev "user,id=net0,hostfwd=tcp:127.0.0.1:$vm_port-:22,guestfwd=tcp:${SELLYOND_GUEST_DB_HOST:-127.0.0.1}:5432-cmd:nc 127.0.0.1 5432" \
  -device virtio-net-pci,netdev=net0 -display none -serial file:"$instance/serial.log" \
  -monitor none -no-reboot &
vm_pid=$!

ssh_options=(-i "$instance/id_ed25519" -p "$vm_port" -o BatchMode=yes -o ConnectionAttempts=1 -o ConnectTimeout=2 \
  -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR)
scp_options=(-i "$instance/id_ed25519" -P "$vm_port" -o BatchMode=yes -o ConnectionAttempts=1 -o ConnectTimeout=2 \
  -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR)
echo 'local_ci_vm_phase=waiting_for_ssh'
for attempt in $(seq 1 90); do
  if ssh "${ssh_options[@]}" ci@127.0.0.1 true >/dev/null 2>&1; then break; fi
  kill -0 "$vm_pid" 2>/dev/null || { echo '本地 CI VM 意外退出。' >&2; tail -n 40 "$instance/serial.log" >&2 || true; exit 1; }
  if (( attempt % 10 == 0 )); then printf 'local_ci_vm_ssh_wait_seconds=%s\n' "$((attempt * 3))"; fi
  sleep 2
done
if ! ssh "${ssh_options[@]}" ci@127.0.0.1 true >/dev/null 2>&1; then
  echo '本地 CI VM SSH 启动超时。' >&2
  exit 124
fi
echo 'local_ci_vm_phase=waiting_for_guest_setup'
guest_ready=false
for attempt in $(seq 1 90); do
  if ssh "${ssh_options[@]}" ci@127.0.0.1 'test -f /run/sellyond-local-ci-ready' >/dev/null 2>&1; then
    guest_ready=true
    break
  fi
  kill -0 "$vm_pid" 2>/dev/null || { echo '本地 CI VM 在 guest 初始化时意外退出。' >&2; tail -n 40 "$instance/serial.log" >&2 || true; exit 1; }
  if (( attempt % 10 == 0 )); then printf 'local_ci_vm_guest_setup_wait_seconds=%s\n' "$((attempt * 3))"; fi
  sleep 2
done
[[ "$guest_ready" == true ]] || { echo '本地 CI VM guest 初始化超时。' >&2; exit 124; }
echo 'local_ci_vm_guest_setup=ready'
scp -q "${scp_options[@]}" "$instance/source.tar.gz" ci@127.0.0.1:/tmp/sellyond-ci-source.tar.gz
if [[ "$is_pr_ci" == true ]]; then
  # PR 归档可能早于 CI runner；将宿主可信编排器单独放入 guest，测试内容仍来自精确 SHA 归档。
  ssh "${ssh_options[@]}" ci@127.0.0.1 'mkdir -p /home/ci/workspace/ci-runner/scripts /home/ci/workspace/ci-runner/ops/ci'
  scp -q "${scp_options[@]}" "$repo_root/scripts/local-ci.mjs" \
    ci@127.0.0.1:/home/ci/workspace/ci-runner/scripts/local-ci.mjs
  scp -q "${scp_options[@]}" "$repo_root/ops/ci/local-test-database.mjs" \
    ci@127.0.0.1:/home/ci/workspace/ci-runner/ops/ci/local-test-database.mjs
fi
set +e
ssh "${ssh_options[@]}" ci@127.0.0.1 'bash -s' < "$repo_root/ops/ci/run-local-ci-guest.sh"
ci_status=$?
set -e
ssh "${ssh_options[@]}" ci@127.0.0.1 'sudo /usr/sbin/poweroff' >/dev/null 2>&1 || true
if [[ -n "$vm_pid" ]]; then
  wait "$vm_pid" 2>/dev/null || true
  vm_pid=''
fi
if (( ci_status != 0 )); then
  echo "本地 CI VM 退出码：$ci_status" >&2
  exit "$ci_status"
fi
if [[ "$cache_promote" == true ]]; then
  cache_next="$ci_root/cache-v2.base.next.$$.qcow2"
  qemu-img convert -f qcow2 -O qcow2 "$instance/cache-overlay.qcow2" "$cache_next"
  qemu-img check -f qcow2 "$cache_next" >/dev/null
  chmod 0400 "$cache_next"
  mv -f -- "$cache_next" "$cache_base"
  cache_next=''
  echo 'local_ci_cache_trusted_base=refreshed_from_main'
fi
echo 'local_ci_vm_cleanup=complete'
