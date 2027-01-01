#!/usr/bin/env bash
set -euo pipefail
set +x

# 在每轮新建的 guest 工作盘中解包本次源码并启动受控 CI 步骤。
workspace="$HOME/workspace/SellYond"
unpack_root="$HOME/workspace/source-unpack"
[[ -f /tmp/sellyond-database-url && -f /tmp/sellyond-ci-branch && -f /tmp/sellyond-ci-head-sha ]] || {
  echo 'VM seed 缺少本地 CI 运行配置。' >&2
  exit 2
}
head_sha="$(cat /tmp/sellyond-ci-head-sha)"
if [[ -n "$head_sha" && ! "$head_sha" =~ ^[a-fA-F0-9]{40}$ ]]; then
  echo 'VM seed 中的 PR head SHA 格式无效。' >&2
  exit 2
fi
mkdir -m 0700 -p "$workspace" "$unpack_root"
# 先原样解包，再依据 package.json 识别根目录；兼容 GitHub 带目录前缀及根路径归档。
tar -xzf /tmp/sellyond-ci-source.tar.gz -C "$unpack_root"
if [[ -f "$unpack_root/package.json" ]]; then
  source_root="$unpack_root"
else
  shopt -s nullglob dotglob
  archive_roots=("$unpack_root"/*)
  shopt -u nullglob dotglob
  if [[ "${#archive_roots[@]}" -ne 1 || ! -d "${archive_roots[0]}" || ! -f "${archive_roots[0]}/package.json" ]]; then
    echo 'CI 源码归档中无法唯一定位含 package.json 的仓库根目录。' >&2
    exit 2
  fi
  source_root="${archive_roots[0]}"
fi
cp -a "$source_root/." "$workspace/"
[[ -f "$workspace/package.json" ]] || {
  echo 'CI 源码归档缺少 package.json。' >&2
  exit 2
}
unlink /tmp/sellyond-ci-source.tar.gz
git -C "$workspace" init --quiet --initial-branch=main
git -C "$workspace" -c user.name='SellYond Local CI' -c user.email='ci@localhost' \
  commit --quiet --allow-empty -m 'CI source snapshot'

export DATABASE_URL="$(cat /tmp/sellyond-database-url)"
export SELLYOND_CI_BRANCH="$(cat /tmp/sellyond-ci-branch)"
export SELLYOND_CI_HEAD_SHA="$head_sha"
unlink /tmp/sellyond-database-url
unlink /tmp/sellyond-ci-branch
unlink /tmp/sellyond-ci-head-sha
export SELLYOND_LOCAL_CI_VM_GUEST=1
export COREPACK_NPM_REGISTRY=https://registry.npmmirror.com
# QEMU guestfwd 是到宿主本机 PostgreSQL 的受控明文转发，不对外开放数据库端口。
export DATABASE_SSL=disable
pnpm config set store-dir /ci-cache/pnpm-store
export PLAYWRIGHT_BROWSERS_PATH=/ci-cache/playwright

cd "$workspace"
if [[ -n "$head_sha" ]]; then
  export SELLYOND_CI_SOURCE_ROOT="$workspace"
  node "$HOME/workspace/ci-runner/scripts/local-ci.mjs" --guest
else
  node scripts/local-ci.mjs --guest
fi
