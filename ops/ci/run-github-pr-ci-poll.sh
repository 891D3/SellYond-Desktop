#!/usr/bin/env bash
set -euo pipefail
set +x
umask 0077

# Exact-target invocations accept only one ordered, paired selector; all other
# values fail before the trusted Node process reads credentials or calls GitHub.
if (($# != 0)); then
  if (($# != 4)) || [[ "$1" != '--pr' || ! "$2" =~ ^[1-9][0-9]*$ || "$3" != '--sha' || ! "$4" =~ ^[[:xdigit:]]{40}$ ]]; then
    printf '%s\n' '参数必须为空，或严格使用 --pr <正整数> --sha <40 位 SHA>。' >&2
    exit 2
  fi
fi

# 每五分钟可由 systemd timer 调用；同一时刻只允许一个 PR CI 调度进程。
repo_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
state_root="${XDG_STATE_HOME:-$HOME/.local/state}/sellyond"
mkdir -p "$state_root"
chmod 0700 "$state_root"
lock_file="$state_root/github-pr-ci.lock"

# 75 表示已有轮询/VM 占用锁，systemd 将其视为本轮正常跳过。
exec flock --nonblock --exclusive --conflict-exit-code 75 "$lock_file" \
  node "$repo_root/scripts/github-pr-ci-poll.mjs" "$@"
