#!/usr/bin/env bash
set -euo pipefail
set +x
umask 0077

# Post-merge 只读静态审计使用独立命令和 Check 名称；精确验证先于锁与凭证读取。
if (($# != 4)) || [[ "$1" != '--pr' || ! "$2" =~ ^[1-9][0-9]*$ || ${#2} -gt 15 || "$3" != '--merge-sha' || ! "$4" =~ ^[a-f0-9]{40}$ ]]; then
  printf '%s\n' '参数必须严格使用 --pr <正整数> --merge-sha <40 位小写 SHA>。' >&2
  exit 2
fi

repo_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
state_root="${XDG_STATE_HOME:-$HOME/.local/state}/sellyond"
mkdir -p "$state_root"
chmod 0700 "$state_root"
lock_file="$state_root/github-pr-ci.lock"
exec flock --nonblock --exclusive --conflict-exit-code 75 "$lock_file" \
  node "$repo_root/scripts/github-post-merge-qa-poll.mjs" "$@"
