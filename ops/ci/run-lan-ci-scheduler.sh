#!/usr/bin/env bash
set -euo pipefail
set +x

# 服务器自治调度：只领取精确匹配 sellyond-lan-ci 的未分配 job，一次只运行一台 JIT VM。
script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
source "$script_dir/vm-common.sh"
base_dir="${BASE_DIR:-/opt/sellyond-actions-runner}"
repository="${RUNNER_REPOSITORY:-891D3/SellYond}"
repository_url="https://github.com/$repository"
export RUNNER_REPOSITORY="$repository"
runner_label='sellyond-lan-ci'

job_binding_label() {
  local run_id="$1" job_name="$2" suffix
  [[ "$run_id" =~ ^[1-9][0-9]*$ ]] || return 1
  case "$job_name" in
    Verify) suffix=verify ;;
    'Deploy Worker') suffix=deploy ;;
    'Run DSH deployment checks') suffix=dsh ;;
    *) return 1 ;;
  esac
  printf 'sellyond-run-%s-%s\n' "$run_id" "$suffix"
}
default_branch="${RUNNER_DEFAULT_BRANCH:-main}"
trusted_actor="${LAN_CI_TRUSTED_ACTOR:-891D3}"
token_file="${GITHUB_TOKEN_FILE:-$base_dir/github-token}"
allowlist_file="${LAN_CI_ALLOWLIST_FILE:-$base_dir/lan-ci-allowlist.txt}"
state_file="$base_dir/scheduler-state.json"
log_file="$base_dir/logs/scheduler-$(date +%s)-$$.log"
heartbeat_pid=''

die() {
  printf '错误：%s\n' "$1" >&2
  exit "${2:-1}"
}

usage() {
  cat <<'HELP'
用法：run-lan-ci-scheduler.sh run|status|help

  run      执行一次领取；systemd timer 每 5 分钟调用，运行期间由 scheduler.lock 互斥
  status   只读显示调度状态与 VM 互斥信息
  help     显示本说明

环境变量：
  BASE_DIR=/opt/sellyond-actions-runner
  RUNNER_REPOSITORY=891D3/SellYond
  RUNNER_DEFAULT_BRANCH=main
  LAN_CI_TRUSTED_ACTOR=891D3
  GITHUB_TOKEN_FILE=<已有 0600 文件>（默认 BASE_DIR/github-token）
  RUNNER_GROUP_ID=1
  VM_CPUS=4 VM_MEMORY_MIB=5734 VM_DISK_SIZE=16G
  VM_HOST_MEMORY_RESERVE_MIB=512 VM_HOST_DISK_RESERVE_MIB=5120
  LAN_CI_ALLOWLIST_FILE=<默认 BASE_DIR/lan-ci-allowlist.txt，内容取自默认分支>

安全边界：
  - 仅接匹配 sellyond-lan-ci 且 runner_name 为空的 queued/in_progress job。
  - workflow_dispatch/push/schedule 只接受指定所有者；自动部署和 DSH 只接受已知工作流。
  - 任务 SHA 必须等于当前默认分支 head，或精确出现在默认分支 allowlist。
  - GitHub token 从文件读入环境，不进入 argv、日志、仓库或 shell history。
  - 调度器持有 BASE_DIR/scheduler.lock；所有 VM 入口持有 BASE_DIR/ci-vm.lock。
  - 常驻 Runner 与 JIT 严禁并存；不可信 fork PR 必须由工作流独立门禁拦截。
  - 本脚本不修改服务器系统配置，不 sudo，不依赖 Mac 或 Orca。
HELP
}

state_get() {
  local key="$1"
  python3 - "$state_file" "$key" <<'PY'
import json
import sys

allowed = {
    "schema_version", "repository", "run_id", "job_id", "runner_id", "runner_name",
    "status", "claimed_at", "heartbeat_at", "updated_at", "instance_dir", "last_error",
}
try:
    with open(sys.argv[1], encoding="utf-8") as state_file:
        value = json.load(state_file).get(sys.argv[2], "")
except (OSError, ValueError, AttributeError):
    raise SystemExit(1)
print("true" if value is True else "false" if value is False else value)
PY
}

state_set() {
  python3 - "$state_file" "$@" <<'PY'
import datetime
import json
import os
import sys
import tempfile

allowed = {
    "schema_version", "repository", "run_id", "job_id", "runner_id", "runner_name",
    "status", "claimed_at", "heartbeat_at", "updated_at", "instance_dir", "last_error",
}
path, *pairs = sys.argv[1:]
if len(pairs) % 2:
    raise SystemExit(2)
state = {"schema_version": 1}
if os.path.exists(path):
    with open(path, encoding="utf-8") as state_file:
        state = json.load(state_file)
for key, value in zip(pairs[::2], pairs[1::2]):
    if key not in allowed:
        raise SystemExit(2)
    state[key] = value
state["schema_version"] = 1
state["updated_at"] = datetime.datetime.now(datetime.timezone.utc).isoformat()
descriptor, temporary_path = tempfile.mkstemp(prefix=".scheduler-state-", dir=os.path.dirname(path))
try:
    os.fchmod(descriptor, 0o600)
    with os.fdopen(descriptor, "w", encoding="utf-8") as temporary_file:
        json.dump(state, temporary_file, sort_keys=True)
        temporary_file.write("\n")
    os.replace(temporary_path, path)
finally:
    if os.path.exists(temporary_path):
        os.unlink(temporary_path)
PY
}

reset_idle() {
  state_set run_id '' job_id '' runner_id '' runner_name '' instance_dir '' status idle last_error '' \
    heartbeat_at "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
}

github_api() {
  gh api --hostname github.com "$@"
}

github_token_available() {
  [[ -f "$token_file" && ! -L "$token_file" && -r "$token_file" ]] \
    || die "GitHub token 文件不存在、为链接或不可读：$token_file" 2
  [[ "$(python3 - "$token_file" <<'PYMODE'
import os
import stat
import sys

try:
    mode = stat.S_IMODE(os.lstat(sys.argv[1]).st_mode)
except OSError:
    raise SystemExit(1)
print(format(mode, "o"))
PYMODE
)" == 600 ]] \
    || die "GitHub token 文件权限必须为 0600：$token_file" 2
  IFS= read -r GITHUB_TOKEN < "$token_file" || die "GitHub token 文件为空：$token_file" 2
  [[ "$GITHUB_TOKEN" =~ ^[A-Za-z0-9_.~+/-]+$ && ${#GITHUB_TOKEN} -le 512 ]] \
    || die 'GitHub token 文件格式无效或超长。' 2
  export GITHUB_TOKEN
}

job_status() {
  local run_id="$1" job_id="$2" job_json
  job_json="$(github_api "repos/$repository/actions/jobs/$job_id")" || return 1
  jq -r --argjson run_id "$run_id" '
    if .run_id != $run_id then "invalid_run"
    else .status end' <<< "$job_json"
}

cancel_orphan() {
  local run_id="$1" job_id="$2" previous_status="${3:-}" run_json job_json jobs_json expected_label job_name
  [[ "$run_id" =~ ^[1-9][0-9]*$ && "$job_id" =~ ^[1-9][0-9]*$ ]] \
    || die '拒绝取消孤儿任务：run/job id 格式无效。' 4
  [[ "$previous_status" == queued ]] \
    || die "拒绝取消非 queued 孤儿任务（当前 $previous_status）；需人工核查。" 75
  if [[ -e "$base_dir/vm.pid" && ! -e "$base_dir/vm.json" ]]; then
    die '拒绝取消孤儿任务：存在无身份记录的 vm.pid。' 75
  fi
  jit_process_identity_absent \
    || die '拒绝取消孤儿任务：VM 身份仍存在或无法确认。' 75
  run_json="$(github_api "repos/$repository/actions/runs/$run_id" --jq .)" \
    || die '拒绝取消孤儿任务：无法读取 run 绑定。' 4
  job_json="$(github_api "repos/$repository/actions/jobs/$job_id" --jq .)" \
    || die '拒绝取消孤儿任务：无法读取 job 绑定。' 4
  expected_label="$(python3 - "$run_id" "$job_json" <<'PY'
import json
import sys

try:
    run_id = sys.argv[1]
    job = json.loads(sys.argv[2])
    if int(job.get("run_id", 0)) != int(run_id) or job.get("status") != "queued":
        raise SystemExit(1)
    if job.get("runner_id") not in (None, 0) or (job.get("runner_name") or ""):
        raise SystemExit(1)
    names = {"Verify": "verify", "Deploy Worker": "deploy", "Run DSH deployment checks": "dsh"}
    suffix = names.get(job.get("name"))
    if not suffix:
        raise SystemExit(1)
    labels = job.get("labels")
    if not isinstance(labels, list) or "sellyond-lan-ci" not in labels:
        raise SystemExit(1)
    expected = f"sellyond-run-{run_id}-{suffix}"
    print(expected if expected in labels else "")
except (ValueError, TypeError, AttributeError):
    raise SystemExit(1)
PY
  )" || die '拒绝取消孤儿任务：job/run、runner 或任务身份不匹配。' 4
  job_name="$(jq -r '.name // empty' <<< "$job_json")"
  printf '%s\n' "$run_json" | jq -e --argjson id "$run_id" '
    .id == $id
    and (.status == "queued" or .status == "in_progress")
    and (.path == ".github/workflows/ci.yml"
      or .path == ".github/workflows/deploy-cloudflare-preview.yml"
      or .path == ".github/workflows/dsh-post-deploy.yml")' >/dev/null \
    || die '拒绝取消孤儿任务：run id/status/workflow 不匹配。' 4
  jobs_json="$(github_api "repos/$repository/actions/runs/$run_id/jobs" --jq .)" \
    || die '拒绝取消孤儿任务：无法枚举同一 run 的 jobs。' 4
  printf '%s\n' "$jobs_json" | jq -e --argjson run_id "$run_id" --argjson job_id "$job_id" \
    --arg label "$expected_label" --arg job_name "$job_name" '
      .total_count == 1
      and (.jobs | length) == 1
      and .jobs[0].id == $job_id
      and .jobs[0].run_id == $run_id
      and .jobs[0].name == $job_name
      and .jobs[0].status == "queued"
      and .jobs[0].runner_id == null
      and (.jobs[0].runner_name // "") == ""
      and (.jobs[0].labels | index("sellyond-lan-ci")) != null
      and ($label == "" or (.jobs[0].labels | index($label)) != null)' >/dev/null \
    || die '拒绝取消孤儿任务：run 中 jobs 数量或 job 身份不匹配。' 4
  state_set heartbeat_at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" status cleaning last_error "recovering_orphan:$previous_status"
  github_api --method POST "repos/$repository/actions/runs/$run_id/cancel" --silent \
    || die "孤立 run $run_id（job $job_id）取消失败；下轮重试，不启动第二台 VM。" 4
  if [[ -f "$base_dir/vm.json" ]]; then
    jit_process_identity_absent \
      || die '孤儿 run 已取消，但 VM 进程仍存在或无法确认；保留 VM 状态供恢复。' 75
    local recorded_pid
    recorded_pid="$(jq -r '.pid // empty' "$base_dir/vm.json")"
    [[ "$recorded_pid" =~ ^[1-9][0-9]*$ && -f "$base_dir/vm.pid" \
      && "$(cat -- "$base_dir/vm.pid")" == "$recorded_pid" ]] \
      || die '孤儿 run 已取消，但 vm.json/vm.pid 不匹配；保留状态供人工核查。' 4
    unlink "$base_dir/vm.json"
    unlink "$base_dir/vm.pid"
  elif [[ -e "$base_dir/vm.pid" ]]; then
    die '孤儿 run 已取消，但存在无 vm.json 的 vm.pid；保留状态供人工核查。' 4
  fi
  reset_idle
  printf 'scheduler_orphan_recovered run_id=%s job_id=%s previous_status=%s binding=%s\n' "$run_id" "$job_id" "$previous_status" "${expected_label:-legacy_static_label}"
}

recover_active_state() {
  local status run_id job_id remote_status=''
  if [[ -e "$base_dir/vm.json" || -e "$base_dir/vm.pid" ]]; then
    run_id="$(state_get run_id 2>/dev/null || true)"
    job_id="$(state_get job_id 2>/dev/null || true)"
    [[ "$run_id" =~ ^[1-9][0-9]*$ && "$job_id" =~ ^[1-9][0-9]*$ ]] \
      || die '存在 VM 状态但调度状态缺少 run_id/job_id；拒绝自动删除，需人工核查。' 4
    if remote_status="$(job_status "$run_id" "$job_id")"; then
      case "$remote_status" in
        completed|failure|cancelled|timed_out|action_required|neutral|skipped|stale)
          printf '恢复：GitHub job 已终态（%s），清理本次 VM 状态；不删除实例目录。\n' "$remote_status" >&2
          if [[ -e "$base_dir/vm.pid" && ! -f "$base_dir/vm.json" ]]; then
            die '恢复：job 已终态但 vm.pid 缺少对应身份记录；保留状态供人工核查。' 75
          fi
          jit_process_identity_absent \
            || die '恢复：job 已终态但 VM 仍活动或身份无法确认；保留状态供人工核查。' 75
          local recorded_pid
          recorded_pid="$(jq -r '.pid // empty' "$base_dir/vm.json")"
          [[ "$recorded_pid" =~ ^[1-9][0-9]*$ && -f "$base_dir/vm.pid" \
            && "$(cat -- "$base_dir/vm.pid")" == "$recorded_pid" ]] \
            || die '恢复：job 已终态但 vm.json/vm.pid 不匹配；保留状态供人工核查。' 75
          unlink "$base_dir/vm.json"
          unlink "$base_dir/vm.pid"
          reset_idle
          return 0
          ;;
        queued|in_progress)
          if [[ "$remote_status" == queued ]] && jit_process_identity_absent; then
            cancel_orphan "$run_id" "$job_id" queued
            return 0
          fi
          die "恢复：job $run_id/$job_id 仍为 $remote_status 且 VM 身份仍存在或无法排除；不重复启动，请人工核查。" 75
          ;;
        invalid_run) die '恢复：job 与 state 记录的 run 不匹配；保留 VM 状态供人工核查。' 4 ;;
        *) die "恢复：无法确认 job $run_id/$job_id 状态（$remote_status），跳过启动。" 4 ;;
      esac
    fi
    die "恢复：GitHub API 查询失败，保留 VM 状态并跳过启动。" 4
  fi

  status="$(state_get status 2>/dev/null || true)"
  if [[ -z "$status" || "$status" == idle || "$status" == failed ]]; then
    if [[ -z "$status" || "$status" == idle ]]; then
      reset_idle
      return 0
    fi
    local failed_run_id failed_job_id failed_remote_status
    failed_run_id="$(state_get run_id 2>/dev/null || true)"
    failed_job_id="$(state_get job_id 2>/dev/null || true)"
    if [[ "$failed_run_id" =~ ^[1-9][0-9]*$ && "$failed_job_id" =~ ^[1-9][0-9]*$ ]] \
      && failed_remote_status="$(job_status "$failed_run_id" "$failed_job_id")"; then
      case "$failed_remote_status" in
        queued)
          if jit_process_identity_absent; then
            cancel_orphan "$failed_run_id" "$failed_job_id" queued
          else
            die '恢复：失败任务仍 queued 且无法证明旧 VM 已退出；拒绝重复启动。' 75
          fi
          ;;
        in_progress) die '恢复：失败任务仍 in_progress，保守等待，不自动取消或重复启动。' 75 ;;
        completed|failure|cancelled|timed_out|action_required|neutral|skipped|stale)
          printf '恢复：失败状态对应的 GitHub job 已终态（%s），清除本次 scheduler 状态；无 VM 状态文件，保留实例目录。\n' \
            "$failed_remote_status" >&2
          reset_idle
          return 0
          ;;
        invalid_run) die '恢复：失败状态绑定的 job 与 run 不匹配；保留状态供人工核查。' 4 ;;
        *) die "恢复：失败任务状态未知（$failed_remote_status），保留状态并跳过启动。" 4 ;;
      esac
    fi
    return 0
  fi
  run_id="$(state_get run_id)"
  job_id="$(state_get job_id)"
  [[ "$run_id" =~ ^[1-9][0-9]*$ && "$job_id" =~ ^[1-9][0-9]*$ ]] \
    || die '活动调度状态缺少 run_id/job_id；拒绝自动重置，需人工核查。' 4
  if remote_status="$(job_status "$run_id" "$job_id")"; then
    case "$remote_status" in
      queued)
        if jit_process_identity_absent; then
          cancel_orphan "$run_id" "$job_id" queued
        else
          die "恢复：job $run_id/$job_id 仍为 queued，但无法证明旧 VM 已退出；请人工核查。" 75
        fi
        ;;
      in_progress) die "恢复：job $run_id/$job_id 仍为 in_progress，保守等待，不自动取消或重复启动。" 75 ;;
      completed|failure|cancelled|timed_out|action_required|neutral|skipped|stale)
        printf '恢复：GitHub job 已终态（%s），清除本次 scheduler 状态；不删除实例目录。\n' \
          "$remote_status" >&2
        reset_idle
        return 0
        ;;
      invalid_run) die '恢复：job 与 state 记录的 run 不匹配；保留状态供人工核查。' 4 ;;
      *) die "恢复：job $run_id/$job_id 状态未知（$remote_status），保留状态并跳过启动。" 4 ;;
    esac
  else
    die "恢复：GitHub API 查询失败，保留调度状态并跳过启动。" 4
  fi
}

# 单个 API 响应即可完成判定；筛选器自身维护 seen job，避免重复展开与 API 放大。
select_jobs() {
  { github_api "repos/$repository/actions/runs?status=queued" --paginate --jq '
    .workflow_runs[]
    | select(.event != "pull_request" or (.head_repository.full_name == "'"$repository"'"))
    | .id'
    github_api "repos/$repository/actions/runs?status=in_progress" --paginate --jq '
      .workflow_runs[]
      | select(.event != "pull_request" or (.head_repository.full_name == "'"$repository"'"))
      | .id'
    # GitHub 的 status=queued 列表可能漏掉 workflow_run 部署事件；按事件类型取未过滤列表，
    # 再在本地只保留活动中的预览部署 run，避免把已完成历史任务扩展成候选。
    github_api "repos/$repository/actions/runs?event=workflow_run" --paginate --jq '
      .workflow_runs[]
      | select(.status == "queued" or .status == "in_progress")
      | select(.path == ".github/workflows/deploy-cloudflare-preview.yml")
      | .id'
  } | python3 -c "$(cat <<'PYALL'
import json
import os
import subprocess
import sys

repository = os.environ["RUNNER_REPOSITORY"]
label = "sellyond-lan-ci"
run_ids = sorted({int(line) for line in sys.stdin if line.strip().isdigit()})
seen_jobs = set()
for run_id in run_ids:
    result = subprocess.run(
        ["gh", "api", "--hostname", "github.com", f"repos/{repository}/actions/runs/{run_id}/jobs", "--paginate", "--jq", ".jobs[] | @json"],
        capture_output=True, text=True, check=True,
    )
    for line in result.stdout.splitlines():
        if not line.strip():
            continue
        job = json.loads(line)
        if job.get("id") in seen_jobs:
            continue
        seen_jobs.add(job.get("id"))
        suffix = {"Verify": "verify", "Deploy Worker": "deploy", "Run DSH deployment checks": "dsh"}.get(job.get("name"))
        binding_label = f"sellyond-run-{run_id}-{suffix}" if suffix else ""
        if (job.get("status") == "queued" and label in job.get("labels", [])
                and not job.get("runner_name") and not job.get("runner_id")
                and int(job.get("run_id", 0)) == run_id):
            if not binding_label or binding_label not in job.get("labels", []):
                print(f"scheduler_blocked missing_run_job_binding run_id={run_id} job_id={job.get('id')}", file=sys.stderr)
                print(json.dumps({"blocked": "missing_run_job_binding", "run_id": run_id, "job_id": job.get("id")}))
                raise SystemExit(4)
            print(json.dumps({"run_id": run_id, "job_id": job["id"], "name": job["name"]}))
            raise SystemExit(0)
raise SystemExit(3)
PYALL
)"
}

jit_process_identity_absent() {
  local recorded_pid recorded_ticks recorded_name recorded_disk actual_ticks command_line wrapped
  if [[ ! -f "$base_dir/vm.json" ]]; then
    return 0
  fi
  read -r recorded_pid recorded_ticks recorded_name recorded_disk < <(python3 - "$base_dir/vm.json" <<'PY'
import json
import sys

try:
    with open(sys.argv[1], encoding="utf-8") as state_file:
        state = json.load(state_file)
    print(state["pid"], state["pid_start_ticks"], state["qemu_name"], state["disk"])
except (OSError, ValueError, KeyError, TypeError):
    raise SystemExit(1)
PY
  ) || return 1
  [[ "$recorded_pid" =~ ^[1-9][0-9]*$ && "$recorded_pid" != 1 ]] || return 1
  [[ -r "${VM_PROC_ROOT:-/proc}/$recorded_pid/stat" ]] || return 0
  actual_ticks="$(proc_start_ticks "$recorded_pid")" || return 1
  [[ "$actual_ticks" == "$recorded_ticks" ]] || return 0
  command_line="$(python3 - "${VM_PROC_ROOT:-/proc}/$recorded_pid/cmdline" <<'PY'
import sys

with open(sys.argv[1], "rb") as command_file:
    print("\n".join(part.decode(errors="replace") for part in command_file.read().split(b"\0") if part))
PY
  )" || return 1
  wrapped=$'\n'"$command_line"$'\n'
  [[ "$wrapped" == *$'\n-name\n'"$recorded_name"$'\n'* \
    && "$wrapped" == *$'\n-drive\nfile='"$recorded_disk"',if=virtio,format=qcow2'$'\n'* ]]
}

validate_runner_metadata() {
  local group_id="${RUNNER_GROUP_ID:-1}" owner_type runner_groups
  command -v jq >/dev/null 2>&1 || die '缺少 jq，无法验证 Runner group/label 元数据。' 2
  [[ "$group_id" =~ ^[1-9][0-9]*$ ]] || die 'RUNNER_GROUP_ID 必须是正整数。' 2
  runner_groups="$(github_api "repos/$repository/actions/runner-groups" 2>/dev/null || true)"
  if jq -e --arg label "$runner_label" --argjson group_id "$group_id" '
      any(.runner_groups[]?;
        .id == $group_id
        and (.name == "Default" or .visibility == "all")
        and any(.labels[]?; .name == $label))' <<< "$runner_groups" >/dev/null 2>&1; then
    return 0
  fi
  owner_type="$(jq -r '.owner.type // empty' <<< "$(github_api "repos/$repository")")"
  # 用户私有仓库的 runner group 元数据端点可能不存在；必须确认 Actions 已启用。
  # 后续领取逻辑仍会逐 job 校验精确 label，不会把普通 hosted job 送到 LAN Runner。
  local actions_permissions
  actions_permissions="$(github_api "repos/$repository/actions/permissions")"
  jq -e '.enabled == true and (.allowed_actions == "all" or .allowed_actions == "local_only")' \
    <<< "$actions_permissions" >/dev/null \
    || die '仓库未启用可领取的 Actions，拒绝启动 JIT Runner。' 4
  if [[ "$owner_type" == "Organization" ]]; then
    die 'Runner group/label 元数据不匹配 sellyond-lan-ci；请检查仓库设置，不从历史 Runner 猜测 ID。' 4
  fi
}

allowlist_contains() {
  local expected="$1"
  python3 - "$allowlist_file" "$expected" <<'PY'
import sys

path, expected = sys.argv[1], sys.argv[2].lower()
with open(path, encoding="utf-8") as allowlist:
    for line in allowlist:
        entry = line.strip()
        if not entry or entry.startswith("#"):
            continue
        if len(entry) != 40 or any(character not in "0123456789abcdefABCDEF" for character in entry):
            raise SystemExit(1)
        if entry.lower() == expected:
            raise SystemExit(0)
raise SystemExit(1)
PY
}

authorize_lan_job() {
  local run_id="$1" job_id="$2" run_json job_json head_sha event actor permission run_path current_main_sha job_name binding_label
  [[ -f "$allowlist_file" && ! -L "$allowlist_file" && -r "$allowlist_file" ]] \
    || die '缺少默认分支 allowlist 文件，拒绝领取 LAN job。' 4
  run_json="$(github_api "repos/$repository/actions/runs/$run_id")" \
    || die '无法读取 run 元数据，拒绝领取 LAN job。' 4
  job_json="$(github_api "repos/$repository/actions/jobs/$job_id" --jq .)" \
    || die '无法读取 job 元数据，拒绝领取 LAN job。' 4
  job_name="$(jq -r '.name // empty' <<< "$job_json")" \
    || die 'job 名称无效，拒绝领取 LAN job。' 4
  binding_label="$(job_binding_label "$run_id" "$job_name" 2>/dev/null || true)"
  [[ -n "$binding_label" ]] \
    || die 'job 没有已登记的唯一绑定 label，拒绝领取 LAN job。' 4
  printf '%s\n' "$job_json" | jq -e --argjson run_id "$run_id" --argjson job_id "$job_id" \
    --arg base_label "$runner_label" --arg binding_label "$binding_label" '
      .id == $job_id and .run_id == $run_id and .status == "queued"
      and (.runner_id == null or .runner_id == 0)
      and (.runner_name // "") == ""
      and (.labels | index($base_label)) != null
      and (.labels | index($binding_label)) != null' >/dev/null \
    || die 'job id/run id/唯一 label 或 queued runner 绑定不匹配，拒绝领取 LAN job。' 4
  read -r event head_sha actor run_path < <(python3 - "$run_json" <<'PY'
import json
import sys

try:
    run = json.loads(sys.argv[1])
    actor = (run.get("triggering_actor") or run.get("actor") or {}).get("login", "")
    print(run.get("event", ""), run.get("head_sha", ""), actor, run.get("path", ""))
except (ValueError, TypeError, AttributeError):
    raise SystemExit(1)
PY
  ) || die 'run/job 元数据格式无效，拒绝领取 LAN job。' 4
  local head_branch
  head_branch="$(printf '%s\n' "$run_json" | jq -r '.head_branch // empty')" \
    || die 'run 分支元数据无效，拒绝领取 LAN job。' 4
  [[ "$head_branch" =~ ^[A-Za-z0-9._/-]+$ ]] \
    || die 'run 分支名格式无效，拒绝领取 LAN job。' 4
  [[ "$head_sha" =~ ^[0-9a-f]{40}$ ]] \
    || die 'run 缺少完整 head SHA，拒绝领取 LAN job。' 4
  [[ "$actor" == 'github-actions[bot]' || "$actor" =~ ^[A-Za-z0-9][A-Za-z0-9-]{0,38}$ ]] \
    || die '触发者登录名无效，拒绝领取 LAN job。' 4

  # 手动或直接事件必须由项目所有者发起；自动部署和 DSH 只允许仓库内固定的
  # workflow_run/repository_dispatch 交接路径，避免任意带 label 的作业获得 Secrets。
  case "$event:$run_path" in
    workflow_dispatch:.github/workflows/ci.yml|\
    workflow_dispatch:.github/workflows/deploy-cloudflare-preview.yml|\
    workflow_dispatch:.github/workflows/dsh-post-deploy.yml|\
    push:.github/workflows/ci.yml|\
    schedule:.github/workflows/ci.yml)
      [[ "$actor" == "$trusted_actor" ]] \
        || die "事件 ${event} 的触发者 ${actor} 不是指定所有者 ${trusted_actor}，拒绝领取 LAN job。" 4
      permission="$(printf '%s\n' "$(github_api "repos/$repository/collaborators/$actor/permission")" | jq -r '.permission // empty')" \
        || die '项目所有者权限查询失败，拒绝领取 LAN job。' 4
      [[ "$permission" == admin ]] \
        || die "触发者权限不是 admin（${permission}），拒绝领取 LAN job。" 4
      ;;
    workflow_run:.github/workflows/deploy-cloudflare-preview.yml)
      ;;
    repository_dispatch:.github/workflows/dsh-post-deploy.yml)
      [[ "$actor" == 'github-actions[bot]' ]] \
        || die "DSH repository_dispatch 触发者必须是 github-actions[bot]（当前 ${actor}），拒绝领取 LAN job。" 4
      ;;
    *)
      die "事件 ${event:-未知}、工作流 ${run_path:-未知} 或触发者组合不允许领取 LAN job。" 4
      ;;
  esac

  # push/schedule、部署和 DSH 都代表已合并的默认分支版本；只允许当前默认分支
  # head 或显式 allowlist。CI 则允许受信所有者按 PR 分支发起，但该 SHA 必须先在
  # 默认分支 allowlist 中经过代码审查。不能把 feature 分支当成部署来源。
  if [[ "$event:$run_path" == 'workflow_dispatch:.github/workflows/ci.yml' \
    && "$head_branch" != "$default_branch" ]]; then
    allowlist_contains "$head_sha" \
      || die 'PR CI 的 head SHA 不在默认分支 allowlist 中，拒绝领取 LAN job。' 4
  else
    [[ "$head_branch" == "$default_branch" ]] \
      || die "非 CI 任务只能来自默认分支 ${default_branch}（当前 ${head_branch}），拒绝领取。" 4
    # 精确 allowlist 本身已是人工审查后的授权依据。先在本地判定命中，
    # 可避免现有最小权限 token 无法读取 branches API 时阻断已审查的 main SHA；
    # 未命中时仍回退到 GitHub 返回的当前默认分支 head，不降低动态 head 的校验。
    if ! allowlist_contains "$head_sha"; then
      current_main_sha="$(github_api "repos/$repository/branches/$default_branch" --jq '.commit.sha // empty')" \
        || die '无法读取默认分支 head，拒绝领取 LAN job。' 4
      [[ "$current_main_sha" =~ ^[0-9a-f]{40}$ ]] \
        || die '默认分支 head 格式无效，拒绝领取 LAN job。' 4
      [[ "$head_sha" == "$current_main_sha" ]] \
        || die 'head SHA 既不等于当前默认分支 head，也不在 allowlist 中，拒绝领取 LAN job。' 4
    fi
  fi
  # 目标 job 已含与 JIT runner 相同的 run/job 唯一 label，其他并发入队任务无法抢领。
  printf 'scheduler_authorized run_id=%s job_id=%s binding_label=%s sha=%s event=%s path=%s\n' \
    "$run_id" "$job_id" "$binding_label" "$head_sha" "$event" "$run_path" >&2
}

execute_job() {
  local selected="$1" run_id job_id job_name runner_name binding_label
  run_id="$(python3 -c 'import json,sys; print(json.loads(sys.stdin.read())["run_id"])' <<< "$selected")"
  job_id="$(python3 -c 'import json,sys; print(json.loads(sys.stdin.read())["job_id"])' <<< "$selected")"
  job_name="$(python3 -c 'import json,sys; print(json.loads(sys.stdin.read())["name"])' <<< "$selected")"
  [[ "$run_id" =~ ^[1-9][0-9]*$ && "$job_id" =~ ^[1-9][0-9]*$ ]] \
    || die '选中 job 的字段不安全，拒绝注册。' 4
  binding_label="$(job_binding_label "$run_id" "$job_name")" \
    || die '选中 job 没有已登记的唯一绑定 label，拒绝注册。' 4
  validate_runner_metadata
  runner_name="sellyond-lan-jit-${run_id}-${job_id}"
  local now
  now="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  state_set run_id "$run_id" job_id "$job_id" runner_id '' runner_name "$runner_name" \
    status claimed claimed_at "$now" heartbeat_at "$now" last_error ''

  # 原始 JSON 经 SSH stdin 送入 run-jit-vm.sh；不落宿主机 token/config 文件，不进入 argv。
  local jit_config
  jit_config="$(github_api --method POST "repos/$repository/actions/runners/generate-jitconfig" \
    --input - --jq . <<JSON
{"name":"$runner_name","runner_group_id":${RUNNER_GROUP_ID:-1},"labels":["self-hosted","linux","x64","$runner_label","$binding_label"],"work_folder":"_work"}
JSON
)" || { state_set status failed last_error jitconfig_failed; die '生成 JIT config 失败；未启动 VM。' 4; }
  # GitHub 的响应同时包含新 Runner 的数字 ID 和一次性 JIT 配置；只提取 ID，
  # 配置继续通过 stdin 交给 JIT 脚本，避免把敏感内容写入 argv 或状态文件。
  local runner_id
  runner_id="$(printf '%s\n' "$jit_config" | python3 -c '
import json
import sys

try:
    runner_id = json.load(sys.stdin)["runner"]["id"]
except (KeyError, TypeError, ValueError):
    raise SystemExit(1)
if not isinstance(runner_id, int) or runner_id <= 0:
    raise SystemExit(1)
print(runner_id)
')" || { state_set status failed last_error invalid_jitconfig; die 'JIT config 响应缺少有效 Runner ID；未启动 VM。' 4; }
  state_set status starting runner_id "$runner_id"
  printf 'scheduler_claimed run_id=%s job_id=%s runner_id=%s runner_name=%s\n' \
    "$run_id" "$job_id" "$runner_id" "$runner_name"
  set +e
  start_heartbeat
  # JIT 脚本会阻塞到任务结束；进入 running 后，heartbeat 持续证明调度器仍存活。
  state_set status running
  printf '%s\n' "$jit_config" | env -u GITHUB_TOKEN -u GH_TOKEN BASE_DIR="$base_dir" \
    JIT_RUN_ID="$run_id" JIT_JOB_ID="$job_id" SCHEDULER_PID="$$" \
    VM_CPUS="${VM_CPUS:-4}" VM_MEMORY_MIB="${VM_MEMORY_MIB:-5734}" VM_DISK_SIZE=16G \
    bash "${JIT_SCRIPT_OVERRIDE:-$script_dir/run-jit-vm.sh}" >> "$log_file" 2>&1
  local vm_status=$?
  set -e
  unset jit_config
  state_set status cleaning heartbeat_at "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  stop_heartbeat
  local final_status='failed'
  if (( vm_status == 0 )); then
    final_status="$(job_status "$run_id" "$job_id" || true)"
    case "$final_status" in
      completed|failure|cancelled|timed_out|action_required|neutral|skipped|stale) ;;
      *) final_status=failed ;;
    esac
  fi
  if [[ -f "$base_dir/vm.json" ]]; then
    JIT_JOB_STATUS="$final_status" python3 - "$base_dir/vm.json" <<'PYSTATE'
import datetime
import json
import os
import sys

with open(sys.argv[1], encoding="utf-8") as state_file:
    state = json.load(state_file)
state["status"] = "finished" if os.environ["JIT_JOB_STATUS"] == "completed" else "failed"
state["job_status"] = os.environ["JIT_JOB_STATUS"]
state["updated_at"] = datetime.datetime.now(datetime.timezone.utc).isoformat()
with open(sys.argv[1], "w", encoding="utf-8") as state_file:
    json.dump(state, state_file)
    state_file.write("\n")
PYSTATE
  fi
  if [[ -f "$base_dir/vm.json" || -f "$base_dir/vm.pid" ]]; then
    printf '调度结束但 vm.pid 仍存在；为防 PID 复用不自动杀进程，请人工核查。\n' >&2
    state_set status cleaning last_error "vm_state_requires_review:$vm_status"
    die 'JIT 退出后未完成 VM 状态清理。' 4
  fi
  if [[ "$final_status" == completed ]]; then
    reset_idle
    printf 'scheduler_job_finished run_id=%s job_id=%s result=completed\n' "$run_id" "$job_id"
  else
    state_set status failed last_error "job_ended:$final_status:jit_exit:$vm_status"
    printf '告警：run %s job %s 未成功完成（%s，JIT 退出 %s）。\n' \
      "$run_id" "$job_id" "$final_status" "$vm_status" >&2
    return 4
  fi
}

start_heartbeat() {
  stop_heartbeat
  (
    while true; do
      sleep "${SCHEDULER_HEARTBEAT_SECONDS:-60}"
      state_set heartbeat_at "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    done
  ) &
  heartbeat_pid=$!
}

stop_heartbeat() {
  if [[ -n "$heartbeat_pid" ]]; then
    kill "$heartbeat_pid" 2>/dev/null || true
    wait "$heartbeat_pid" 2>/dev/null || true
    heartbeat_pid=''
  fi
}

trap stop_heartbeat EXIT

run_once() {
  [[ "$repository" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || die 'RUNNER_REPOSITORY 格式无效。' 2
  [[ "$base_dir" = /* ]] || die 'BASE_DIR 必须是绝对路径。' 2
  command -v gh >/dev/null 2>&1 || die '缺少 gh 命令。' 2
  mkdir -p "$base_dir" "$base_dir/logs"
  chmod 0700 "$base_dir"
  acquire_vm_lock 9 "$base_dir/scheduler.lock" || exit $?
  assert_vm_lock_available "$base_dir" || exit $?
  github_token_available
  validate_runner_metadata
  recover_active_state
  local persistent_status=0
  persistent_vm_active "$base_dir" || persistent_status=$?
  if (( persistent_status == 0 )); then
    printf 'scheduler_blocked persistent_vm_running\n'
    return 0
  fi
  if (( persistent_status == 2 )); then
    die '常驻 VM 状态无法确认；先运行 manage-persistent-vm.sh status。' 4
  fi
  VM_DISK_SIZE=16G VM_CPUS="${VM_CPUS:-4}" VM_MEMORY_MIB="${VM_MEMORY_MIB:-5734}" \
    assert_vm_resources "$base_dir" || exit $?
  local selected
  set +e
  selected="$(select_jobs)"
  local selection_status=$?
  set -e
  if (( selection_status == 3 )); then
    printf 'scheduler_idle no_matching_unassigned_job\n'
    return 0
  fi
  if (( selection_status == 4 )); then
    local blocked_run_id blocked_job_id
    read -r blocked_run_id blocked_job_id < <(python3 - "$selected" <<'PYBLOCKED'
import json,sys
value=json.loads(sys.argv[1])
print(value.get("run_id", ""), value.get("job_id", ""))
PYBLOCKED
    ) || true
    if [[ "$blocked_run_id" =~ ^[1-9][0-9]*$ && "$blocked_job_id" =~ ^[1-9][0-9]*$ ]]; then
      state_set run_id "$blocked_run_id" job_id "$blocked_job_id" status failed last_error missing_run_job_binding
    else
      state_set status failed last_error missing_run_job_binding
    fi
    die '旧版 workflow queued job 缺少 run/job 唯一绑定 label；拒绝领取，等待对应 PR rebase 到新 workflow 后重派。' 4
  fi
  (( selection_status == 0 )) || die '查询 GitHub 候选任务失败；未启动 VM。' 4
  [[ -n "$selected" ]] || die 'GitHub 返回了无效候选任务。' 4
  local selected_run_id selected_job_id
  read -r selected_run_id selected_job_id < <(python3 - "$selected" <<'PY'
import json
import sys

job = json.loads(sys.argv[1])
print(job["run_id"], job["job_id"])
PY
  ) || die '候选任务格式无效，拒绝领取。' 4
  authorize_lan_job "$selected_run_id" "$selected_job_id"
  state_set status queued
  # 领取状态落盘后才生成 JIT；重启后先核对旧 job，再继续，不会同时启动两台 VM。
  execute_job "$selected"
}

status() {
  local status='missing'
  if [[ -f "$state_file" ]]; then
    status="$(state_get status)"
    printf 'scheduler_status=%s\n' "$status"
    python3 - "$state_file" <<'PY'
import json
import sys

with open(sys.argv[1], encoding="utf-8") as state_file:
    state = json.load(state_file)
for key in ("repository", "run_id", "job_id", "runner_id", "runner_name", "claimed_at",
            "heartbeat_at", "updated_at", "instance_dir", "last_error"):
    print(f"{key}={state.get(key, '')}")
PY
  else
    printf 'scheduler_status=%s\n' "$status"
  fi
  printf 'vm_lock=%s\nscheduler_lock=%s\n' "$base_dir/ci-vm.lock" "$base_dir/scheduler.lock"
  printf 'heartbeat_interval_seconds=%s\nheartbeat_timeout_seconds=%s\n' \
    "${SCHEDULER_HEARTBEAT_SECONDS:-60}" "${SCHEDULER_HEARTBEAT_TIMEOUT_SECONDS:-180}"
  printf 'vm_pid_file=%s\nvm_state_file=%s\n' "$base_dir/vm.pid" "$base_dir/vm.json"
  printf '互斥：JIT 与常驻 VM 严禁并存；常驻 Runner 只可用于可信仓库，不可信 fork PR 由独立门禁拦截。\n'
}

main() {
  local command_name="${1:-help}"
  [[ $# -le 1 ]] || die '只接受一个子命令。' 2
  case "$command_name" in
    run) run_once ;;
    status) status ;;
    help|-h|--help) usage ;;
    *) usage >&2; die "未知子命令：$command_name" 2 ;;
  esac
}

main "$@"
