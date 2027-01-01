#!/usr/bin/env bash
set -euo pipefail
set +x

# 每轮启动前用两个独立 qcow2 覆盖层证明：写入只留在写入者覆盖层。
repo_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
probe_root="$repo_root/.local-ci/instances"
mkdir -p "$probe_root"
probe_dir="$(mktemp -d "$probe_root/cache-isolation.XXXXXX")"
cleanup() {
  local file
  for file in base.qcow2 first.qcow2 second.qcow2 promoted.qcow2; do
    [[ ! -f "$probe_dir/$file" ]] || unlink "$probe_dir/$file"
  done
  rmdir "$probe_dir" 2>/dev/null || true
}
trap cleanup EXIT
chmod 0700 "$probe_dir"

qemu-img create -q -f qcow2 "$probe_dir/base.qcow2" 16M
chmod 0400 "$probe_dir/base.qcow2"
qemu-img create -q -f qcow2 -F qcow2 -b "$probe_dir/base.qcow2" "$probe_dir/first.qcow2"
qemu-img create -q -f qcow2 -F qcow2 -b "$probe_dir/base.qcow2" "$probe_dir/second.qcow2"

qemu-io -f qcow2 -c 'write -P 0xa5 0 4096' "$probe_dir/first.qcow2" >/dev/null
qemu-io -r -f qcow2 -c 'read -P 0xa5 0 4096' "$probe_dir/first.qcow2" >/dev/null
qemu-io -r -f qcow2 -c 'read -P 0x00 0 4096' "$probe_dir/second.qcow2" >/dev/null
qemu-io -r -f qcow2 -c 'read -P 0x00 0 4096' "$probe_dir/base.qcow2" >/dev/null
qemu-img convert -q -f qcow2 -O qcow2 "$probe_dir/first.qcow2" "$probe_dir/promoted.qcow2"
chmod 0400 "$probe_dir/promoted.qcow2"
qemu-io -r -f qcow2 -c 'read -P 0xa5 0 4096' "$probe_dir/promoted.qcow2" >/dev/null
echo 'local_ci_cache_overlay_isolation=verified'
