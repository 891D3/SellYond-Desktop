#!/usr/bin/env bash
set -euo pipefail
set +x
umask 0077

# 手工单轮 QA 只接受固定顺序的 PR 与小写完整 SHA；验证先于凭证读取和 API 调用。
if (($# != 4)) || [[ "$1" != '--pr' || ! "$2" =~ ^[1-9][0-9]*$ || ${#2} -gt 15 || "$3" != '--sha' || ! "$4" =~ ^[a-f0-9]{40}$ ]]; then
  printf '%s\n' '参数必须严格使用 --pr <正整数> --sha <40 位小写 SHA>。' >&2
  exit 2
fi

# QA 与 CI 共用唯一锁，避免同时访问同一 PR/测试资源；本入口不配置 timer。
repo_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
state_root="${XDG_STATE_HOME:-$HOME/.local/state}/sellyond"
mkdir -p "$state_root"
chmod 0700 "$state_root"
lock_file="$state_root/github-pr-ci.lock"
exec flock --nonblock --exclusive --conflict-exit-code 75 "$lock_file" \
  node "$repo_root/scripts/github-pr-qa-poll.mjs" "$@"
