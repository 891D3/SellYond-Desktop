#!/usr/bin/env bash
set -euo pipefail
base_dir="${BASE_DIR:-/opt/sellyond-actions-runner}"
runner_dir="$base_dir/runner-package"
archive="$runner_dir/actions-runner-linux-x64-2.338.2.tar.gz"
expected_hash=baebf204307bac6193480852732f0aba2ae97b6c5597c244f4d5558390147c40
mkdir -p "$runner_dir"
curl -fL --retry 3 --connect-timeout 15 \
  https://github.com/actions/runner/releases/download/v2.338.2/actions-runner-linux-x64-2.338.2.tar.gz \
  -o "$archive.download"
actual_hash=$(sha256sum "$archive.download" | awk '{print $1}')
if [[ "$actual_hash" != "$expected_hash" ]]; then
  echo 'runner 包摘要与 GitHub Release 不一致。' >&2
  exit 1
fi
mv "$archive.download" "$archive"
mkdir -p "$runner_dir/extracted"
tar -xzf "$archive" -C "$runner_dir/extracted"
printf 'runner_sha256=%s\n' "$actual_hash"
"$runner_dir/extracted/bin/Runner.Listener" --version
