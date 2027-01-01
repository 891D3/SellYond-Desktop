#!/usr/bin/env bash
set -euo pipefail
umask 077

# 巡检器只读取宿主资源、已登记 VM 和 GitHub；不会终止进程、取消任务或改安全策略。
script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
base_dir="${BASE_DIR:-/opt/sellyond-actions-runner}"
state_dir="${HEALTH_STATE_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/sellyond-lan-ci-health}"
report_path="${HEALTH_REPORT_PATH:-$state_dir/status.json}"
report_script="${HEALTH_REPORTER_PATH:-$script_dir/report-lan-ci-health.mjs}"
deployed_sha="${DEPLOYED_SHA:-${GITHUB_SHA:-unknown}}"
repository="${GITHUB_REPOSITORY:-}"
vm_json_file="${VM_JSON_FILE:-$base_dir/vm.json}"
scheduler_state_file="${SCHEDULER_STATE_FILE:-$base_dir/scheduler-state.json}"
ci_vm_lock_file="${CI_VM_LOCK_FILE:-$base_dir/ci-vm.lock}"
scheduler_lock_file="${SCHEDULER_LOCK_FILE:-$base_dir/scheduler.lock}"
github_token_file="${GITHUB_TOKEN_FILE:-$base_dir/github-token}"
# Health 专用 token 文件；空表示未单独配置，回退到 GITHUB_TOKEN_FILE 兼容路径。
health_token_file="${LAN_CI_HEALTH_TOKEN_FILE:-}"
scheduler_service="${SCHEDULER_SERVICE_UNIT:-sellyond-jit-scheduler.service}"
scheduler_timer="${SCHEDULER_TIMER_UNIT:-sellyond-jit-scheduler.timer}"
dispatcher_service="${DISPATCHER_SERVICE_UNIT:-sellyond-lan-ci-dispatcher.service}"
dispatcher_timer="${DISPATCHER_TIMER_UNIT:-sellyond-lan-ci-dispatcher.timer}"
dispatcher_state_file="${DISPATCHER_STATE_FILE:-$base_dir/dispatcher-state.json}"
dispatcher_lock_file="${DISPATCHER_LOCK_FILE:-$base_dir/dispatcher.lock}"
proc_root="${HEALTH_PROC_ROOT:-/proc}"
if [[ ! "$deployed_sha" =~ ^([0-9a-f]{40}|unknown)$ ]]; then
  printf 'DEPLOYED_SHA 必须是 40 字符 commit SHA 或 unknown。\n' >&2
  exit 2
fi

# 生产只依赖 Bash、procps、coreutils、Node.js 和 curl；测试以临时目录替换外部状态。
for command_name in date mkdir mv cp ps pgrep readlink awk df grep find sort node; do
  if ! command -v "$command_name" >/dev/null 2>&1; then
    printf '缺少巡检依赖：%s\n' "$command_name" >&2
    exit 2
  fi
done
mkdir -p -- "$state_dir"

overall=ok
local_overall=ok
observations=()
failure_keys=()
log_probe=not_applicable
queue_waits='none'
scheduler_contract='none'
vm_identity_verified=false
github_run_rows='[]'
github_run_matches='[]'
github_run_observation='unknown'
scheduler_status='unknown'
ci_lock_state='unknown'
scheduler_lock_state='unknown'
dispatcher_contract='none'
dispatcher_lock_state='unknown'
dispatcher_status='unknown'
dispatcher_last_error=''
lan_runner_required=false
check_rows=()
alert_since_epoch=''

# 状态码对应正常、需关注、故障、观测降级；不会把观测降级误写成 Runner 故障。
record_check() {
  local name="$1" status="$2" summary="$3" key="${4:-}" effective_status="$2"
  # GitHub 观测缺失不是宿主故障；它单独分类，只有 Runner 注册缺失才算基础设施异常。
  if [[ "$name" == github_* && "$key" != github-runner ]]; then effective_status=ok; fi
  if [[ "$effective_status" == fail ]]; then
    if [[ "$local_overall" != critical ]]; then overall=critical; fi
    local_overall=critical
  elif [[ "$effective_status" == degraded ]]; then
    if [[ "$local_overall" == ok ]]; then overall=degraded; fi
    if [[ "$local_overall" == ok ]]; then local_overall=degraded; fi
  elif [[ "$effective_status" == warn ]]; then
    if [[ "$local_overall" == ok ]]; then overall=degraded; fi
    if [[ "$local_overall" == ok ]]; then local_overall=degraded; fi
  fi
  if [[ -n "$key" && "$effective_status" != ok ]]; then failure_keys+=("$key"); fi
  observations+=("${name}: ${status} - ${summary}")
  check_rows+=("${name}"$'\034'"${status}"$'\034'"${summary}")
}

# 双锁只观察 lslocks，不执行 flock，也不获取 VM 管理锁。
check_scheduler_contract() {
  local service_status timer_status service_file timer_file missing_dependencies=''
  local -a lock_columns=()
  local lock_path i
  local scheduler_lock_present=false ci_lock_present=false

  service_file="$scheduler_service"
  timer_file="$scheduler_timer"
  if [[ "$service_file" == /* && ! -f "$service_file" ]]; then
    missing_dependencies="${missing_dependencies}${missing_dependencies:+, }service-unit"
  fi
  if [[ "$timer_file" == /* && ! -f "$timer_file" ]]; then
    missing_dependencies="${missing_dependencies}${missing_dependencies:+, }timer-unit"
  fi
  if [[ ! -f "$scheduler_lock_file" || ! -f "$ci_vm_lock_file" ]]; then
    missing_dependencies="${missing_dependencies}${missing_dependencies:+, }lock-files"
  fi
  command -v lslocks >/dev/null 2>&1 || missing_dependencies="${missing_dependencies}${missing_dependencies:+, }lslocks-command"
  if [[ -n "${HEALTH_LOCKS_FIXTURE:-}" ]]; then
    lock_columns=(); while IFS= read -r lock_path; do [[ -n "$lock_path" ]] && lock_columns+=("$lock_path"); done < <(cat "$HEALTH_LOCKS_FIXTURE" 2>/dev/null)
  else
    lock_columns=(); while IFS= read -r lock_path; do [[ -n "$lock_path" ]] && lock_columns+=("$lock_path"); done < <(lslocks --noheadings --output PATH 2>/dev/null || true)
  fi
  set +u
  for i in "${lock_columns[@]}"; do
    lock_path="$i"
    if command -v readlink >/dev/null 2>&1; then lock_path="$(readlink -f -- "$i" 2>/dev/null || printf '%s' "$i")"; fi
    [[ "$lock_path" == "$scheduler_lock_file" ]] && scheduler_lock_present=true
    [[ "$lock_path" == "$ci_vm_lock_file" ]] && ci_lock_present=true
  done
  set -u

  if [[ -n "$missing_dependencies" ]]; then
    record_check scheduler_contract degraded "服务器 JIT 调度器契约尚未部署或不可观测：${missing_dependencies}。" scheduler-contract
    scheduler_contract='incomplete'
    return
  fi
  scheduler_contract='complete'
  if [[ -n "${HEALTH_SYSTEMD_STATUS_FIXTURE:-}" ]]; then
    service_status=(); while IFS= read -r i; do service_status+=("$i"); done < <(awk '$1 == "sellyond-jit-scheduler.service" {print $2; print $3; print $4}' "$HEALTH_SYSTEMD_STATUS_FIXTURE" 2>/dev/null)
    timer_status=(); while IFS= read -r i; do timer_status+=("$i"); done < <(awk '$1 == "sellyond-jit-scheduler.timer" {print $2; print $3; print $4}' "$HEALTH_SYSTEMD_STATUS_FIXTURE" 2>/dev/null)
  else
    service_status=(); while IFS= read -r i; do service_status+=("$i"); done < <(systemctl --user show "$scheduler_service" --property=ActiveState,SubState,Result --value 2>/dev/null)
    timer_status=(); while IFS= read -r i; do timer_status+=("$i"); done < <(systemctl --user show "$scheduler_timer" --property=ActiveState,SubState,Result 2>/dev/null)
  fi
  if (( ${#service_status[@]} < 3 )) || (( ${#timer_status[@]} < 3 )); then
    record_check scheduler_units degraded '无法读取用户级 JIT service/timer 状态；请检查 linger。' scheduler-units
  elif [[ "${timer_status[0]}" == active && "${timer_status[1]}" == waiting && "${service_status[2]}" == success && "${timer_status[2]}" == success ]] &&
    [[ ( "${service_status[0]}" == active && "${service_status[1]}" == running ) || ( "${service_status[0]}" == inactive && "${service_status[1]}" == dead ) ]]; then
    # oneshot 调度 service 在两次 timer 触发之间本就 inactive/dead/success，不是故障。
    record_check scheduler_units ok "用户级 JIT timer 正常等待；service=${service_status[0]}/${service_status[1]}/${service_status[2]}。"
  else
    record_check scheduler_units fail "JIT service=${service_status[0]}/${service_status[1]}/${service_status[2]}，timer=${timer_status[0]}/${timer_status[1]}/${timer_status[2]}。" scheduler-units
  fi

  if [[ -r "$scheduler_state_file" ]]; then
    record_check scheduler_state ok '调度状态文件可读，稍后核验任务身份与更新时间。'
  elif [[ -f "$scheduler_state_file" ]]; then
    record_check scheduler_state fail '调度状态文件不可读。' scheduler-state
  else
    record_check scheduler_state degraded '调度状态文件尚未生成。' scheduler-state
  fi

  if [[ "$ci_lock_present" == true ]]; then
    ci_lock_state='held'
    record_check ci_vm_lock ok 'ci-vm.lock 当前被进程持有。'
  elif [[ -f "$ci_vm_lock_file" ]]; then
    ci_lock_state='free'
    record_check ci_vm_lock ok 'ci-vm.lock 未持有，允许下一次调度。'
  else
    ci_lock_state='missing'
    record_check ci_vm_lock degraded 'ci-vm.lock 文件尚未创建。' scheduler-lock
  fi
  if [[ "$scheduler_lock_present" == true ]]; then
    scheduler_lock_state='held'
    record_check scheduler_lock ok 'scheduler.lock 当前被进程持有。'
  elif [[ -f "$scheduler_lock_file" ]]; then
    scheduler_lock_state='free'
    record_check scheduler_lock ok 'scheduler.lock 未持有。'
  else
    scheduler_lock_state='missing'
    record_check scheduler_lock degraded 'scheduler.lock 文件尚未创建。' scheduler-lock
  fi
}

# 只读检查 LAN Dispatcher 的用户级 units、单实例锁与状态文件；不查询 GitHub，也不写任何任务状态。
# 与 Dispatcher worker 的接口契约：
#   - 用户级 sellyond-lan-ci-dispatcher.service（Type=oneshot）+ .timer（每 5 分钟，Persistent=true）。
#   - BASE_DIR/dispatcher.lock：短暂存在的 JSON owner 文件，由 Dispatcher 通过原子 link 发布；
#     owner 字段 pid/start_token/pid_start_time/acquired_at。两次 timer 之间锁通常不存在，
#     只要 units 正常且状态新鲜即视为正常空闲，不得告警。巡检不使用 lslocks 行数判断单实例，
#     只在系统同时观察到其他进程持有同一路径时才判定违反单实例。
#   - BASE_DIR/dispatcher-state.json：每个 timer 周期开头原子重写（空闲也写），schema_version=1，
#     字段 schema_version/status/updated_at/target/purpose/head_sha/run_id/first_run_id/attempt/last_error；
#     status 取值 idle|dispatching|success|failed；last_error 始终是字符串（成功/idle 为空）。
check_dispatcher_contract() {
  local service_file timer_file missing_dependencies=''
  local -a lock_rows=()
  local row row_path observed_pid='' foreign_pid=''
  local service_status=() timer_status=()
  local dispatcher_probe_status=0 dispatcher_updated_at='' dispatcher_head_sha='' dispatcher_purpose='' dispatcher_run_id=''
  local dispatcher_target='' dispatcher_first_run_id='' dispatcher_attempt=''
  local owner_probe_status=0 owner_pid='' owner_start_time='' owner_cmdline='' proc_stat='' proc_start_time=''
  local now_epoch updated_epoch updated_age

  service_file="$dispatcher_service"
  timer_file="$dispatcher_timer"
  # 与 scheduler 同样只对绝对路径做单元文件存在性检查；生产使用单元名，由 systemctl 决定可观测性。
  if [[ "$service_file" == /* && ! -f "$service_file" ]]; then
    missing_dependencies="${missing_dependencies}${missing_dependencies:+, }service-unit"
  fi
  if [[ "$timer_file" == /* && ! -f "$timer_file" ]]; then
    missing_dependencies="${missing_dependencies}${missing_dependencies:+, }timer-unit"
  fi
  command -v lslocks >/dev/null 2>&1 || missing_dependencies="${missing_dependencies}${missing_dependencies:+, }lslocks-command"
  if [[ -n "$missing_dependencies" ]]; then
    record_check dispatcher_contract degraded "服务器 Dispatcher 契约尚未部署或不可观测：${missing_dependencies}。" dispatcher-units
    dispatcher_contract='incomplete'
    return
  fi
  dispatcher_contract='complete'

  # lslocks 输出 PATH 与 PID 两列；fixture 每行允许“PATH [PID]”，与 scheduler 的单列 fixture 兼容。
  # 这里只用于交叉核验 owner：owner 文件不是多 holder 锁，行数不参与判断。
  if [[ -n "${HEALTH_LOCKS_FIXTURE:-}" ]]; then
    lock_rows=(); while IFS= read -r row; do [[ -n "$row" ]] && lock_rows+=("$row"); done < <(cat "$HEALTH_LOCKS_FIXTURE" 2>/dev/null)
  else
    lock_rows=(); while IFS= read -r row; do [[ -n "$row" ]] && lock_rows+=("$row"); done < <(lslocks --noheadings --output PATH,PID 2>/dev/null || true)
  fi
  : # 占位：锁行在下方锁检查中按需解析

  if [[ -n "${HEALTH_SYSTEMD_STATUS_FIXTURE:-}" ]]; then
    service_status=(); while IFS= read -r i; do service_status+=("$i"); done < <(awk '$1 == "sellyond-lan-ci-dispatcher.service" {print $2; print $3; print $4}' "$HEALTH_SYSTEMD_STATUS_FIXTURE" 2>/dev/null)
    timer_status=(); while IFS= read -r i; do timer_status+=("$i"); done < <(awk '$1 == "sellyond-lan-ci-dispatcher.timer" {print $2; print $3; print $4}' "$HEALTH_SYSTEMD_STATUS_FIXTURE" 2>/dev/null)
  else
    service_status=(); while IFS= read -r i; do service_status+=("$i"); done < <(systemctl --user show "$dispatcher_service" --property=ActiveState,SubState,Result --value 2>/dev/null)
    timer_status=(); while IFS= read -r i; do timer_status+=("$i"); done < <(systemctl --user show "$dispatcher_timer" --property=ActiveState,SubState,Result --value 2>/dev/null)
  fi
  if (( ${#service_status[@]} < 3 )) || (( ${#timer_status[@]} < 3 )); then
    record_check dispatcher_units degraded '无法读取用户级 Dispatcher service/timer 状态；请检查 linger。' dispatcher-units
  elif [[ "${timer_status[0]}" == active && "${timer_status[1]}" == waiting && "${service_status[2]}" == success && "${timer_status[2]}" == success ]] &&
    [[ ( "${service_status[0]}" == active && "${service_status[1]}" == running ) || ( "${service_status[0]}" == inactive && "${service_status[1]}" == dead ) ]]; then
    # oneshot Dispatcher 在两次 timer 触发之间本就 inactive/dead/success，不是故障。
    record_check dispatcher_units ok "用户级 Dispatcher timer 正常等待；service=${service_status[0]}/${service_status[1]}/${service_status[2]}。"
  else
    record_check dispatcher_units fail "Dispatcher service=${service_status[0]}/${service_status[1]}/${service_status[2]}，timer=${timer_status[0]}/${timer_status[1]}/${timer_status[2]}。" dispatcher-units
  fi

  # dispatcher.lock 是通过原子 link 发布的 JSON owner 文件；两次 timer 之间通常不存在。
  # 锁不存在且 service 未运行：只要 units 正常就是正常空闲，不产生 warning/failure；
  # 状态过旧由下方 freshness 单独报告，不在这里重复计数。
  if [[ ! -f "$dispatcher_lock_file" ]]; then
    dispatcher_lock_state='missing'
    if [[ "${service_status[0]:-}" == active ]]; then
      record_check dispatcher_lock fail 'Dispatcher service 正在运行，但 dispatcher.lock 不存在。' dispatcher-lock
    else
      record_check dispatcher_lock ok 'dispatcher.lock 不存在，Dispatcher 处于空闲窗口。'
    fi
  else
    dispatcher_lock_state='held'
    # 严格解析 owner JSON：pid 正整数、start_token 非空字符串、pid_start_time 非负整数、acquired_at 为合法时间。
    owner_probe="$(node -e '
      const fs = require("node:fs")
      let value
      try { value = JSON.parse(fs.readFileSync(process.argv[1], "utf8")) } catch { process.exit(2) }
      if (typeof value !== "object" || value === null || Array.isArray(value)) process.exit(3)
      if (!Number.isInteger(value.pid) || value.pid <= 0) process.exit(4)
      if (typeof value.start_token !== "string" || !value.start_token) process.exit(5)
      if (!Number.isInteger(value.pid_start_time) || value.pid_start_time < 0) process.exit(6)
      if (typeof value.acquired_at !== "string" || !value.acquired_at || Number.isNaN(Date.parse(value.acquired_at))) process.exit(7)
      process.stdout.write(JSON.stringify({ pid: value.pid, pid_start_time: value.pid_start_time, acquired_at: value.acquired_at }))
    ' "$dispatcher_lock_file" 2>/dev/null)" && owner_probe_status=$? || owner_probe_status=$?
    if (( owner_probe_status != 0 )); then
      dispatcher_lock_state='invalid'
      record_check dispatcher_lock fail 'dispatcher.lock 不是合法的 JSON owner 文件（pid/start_token/pid_start_time/acquired_at）。' dispatcher-lock
    else
      owner_pid="$(node -e 'process.stdout.write(String(JSON.parse(process.argv[1]).pid))' "$owner_probe")"
      owner_start_time="$(node -e 'process.stdout.write(String(JSON.parse(process.argv[1]).pid_start_time))' "$owner_probe")"
      # owner 进程必须存活且可核验。
      if [[ ! -d "$proc_root/$owner_pid" || ! -r "$proc_root/$owner_pid/cmdline" ]]; then
        record_check dispatcher_lock fail "dispatcher.lock owner 进程（PID ${owner_pid}）不存在或不可核验，可能是残留锁。" dispatcher-lock
      else
        owner_cmdline=''
        while IFS= read -r -d '' part; do owner_cmdline+=" ${part}"; done < "$proc_root/$owner_pid/cmdline" || true
        if [[ "$owner_cmdline" != *dispatcher* ]]; then
          record_check dispatcher_lock fail "dispatcher.lock owner 不是 Dispatcher 进程：PID ${owner_pid}，疑似 PID 复用。" dispatcher-lock
        else
          # pid_start_time 必须与 /proc/<pid>/stat 第 22 字段一致；comm 可能含空格，先剥到最后一个 ')' 之后再取第 20 列。
          proc_stat="$(cat "$proc_root/$owner_pid/stat" 2>/dev/null || true)"
          proc_start_time="$(awk '{print $20}' <<< "${proc_stat#*) }")"
          if [[ ! "$proc_start_time" =~ ^[0-9]+$ || "$proc_start_time" != "$owner_start_time" ]]; then
            record_check dispatcher_lock fail "dispatcher.lock owner 的 pid_start_time=${owner_start_time} 与 /proc/${owner_pid}/stat 第 22 字段（${proc_start_time:-未知}）不一致，疑似 PID 复用。" dispatcher-lock
          else
            # owner 文件不是多 holder 锁；但若系统同时观察到其他进程持有同一路径，仍属单实例故障。
            foreign_pid=''
            set +u
            for row in "${lock_rows[@]}"; do
              row_path="$(awk '{print $1}' <<< "$row")"
              if command -v readlink >/dev/null 2>&1; then row_path="$(readlink -f -- "$row_path" 2>/dev/null || printf '%s' "$row_path")"; fi
              [[ "$row_path" == "$dispatcher_lock_file" ]] || continue
              observed_pid="$(awk '{print $2}' <<< "$row")"
              [[ "$observed_pid" =~ ^[1-9][0-9]*$ ]] || continue
              if [[ "$observed_pid" != "$owner_pid" ]]; then foreign_pid="$observed_pid"; break; fi
            done
            set -u
            if [[ -n "$foreign_pid" ]]; then
              record_check dispatcher_lock fail "除 owner（PID ${owner_pid}）外还观察到进程 ${foreign_pid} 持有 dispatcher.lock，违反单实例约束。" dispatcher-lock
            else
              record_check dispatcher_lock ok "dispatcher.lock owner 为单一 Dispatcher 进程（PID ${owner_pid}，start_time ${owner_start_time}）。"
            fi
          fi
        fi
      fi
    fi
  fi

  # 状态文件检查：缺失/不可读/schema 非法/时间过旧/字段不一致，均按严重度报告；空闲且新鲜时静默。
  if [[ ! -r "$dispatcher_state_file" ]]; then
    if [[ -f "$dispatcher_state_file" ]]; then
      record_check dispatcher_state fail 'dispatcher-state.json 不可读。' dispatcher-state
    else
      record_check dispatcher_state degraded 'dispatcher-state.json 尚未生成。' dispatcher-state
    fi
    return
  fi
  dispatcher_probe="$(node -e '
    const fs = require("node:fs")
    const value = JSON.parse(fs.readFileSync(process.argv[1], "utf8"))
    if (value.schema_version !== 1) process.exit(2)
    for (const key of ["updated_at", "status", "target", "purpose", "head_sha", "last_error"]) {
      if (typeof value[key] !== "string") process.exit(3)
    }
    if (!value.updated_at || Number.isNaN(Date.parse(value.updated_at))) process.exit(7)
    if (!["idle", "dispatching", "success", "failed"].includes(value.status)) process.exit(5)
    for (const key of ["run_id", "first_run_id"]) {
      if (value[key] !== null && value[key] !== undefined && (!Number.isInteger(value[key]) || value[key] <= 0)) process.exit(6)
    }
    if (!Number.isInteger(value.attempt) || value.attempt < 0) process.exit(8)
    process.stdout.write(JSON.stringify({
      status: value.status,
      updated_at: value.updated_at,
      target: value.target,
      head_sha: value.head_sha,
      purpose: value.purpose,
      run_id: value.run_id === null || value.run_id === undefined ? "" : String(value.run_id),
      first_run_id: value.first_run_id === null || value.first_run_id === undefined ? "" : String(value.first_run_id),
      attempt: String(value.attempt),
      last_error: value.last_error.slice(0, 200),
    }))
  ' "$dispatcher_state_file" 2>/dev/null)" && dispatcher_probe_status=$? || dispatcher_probe_status=$?
  if (( dispatcher_probe_status != 0 )); then
    record_check dispatcher_state degraded 'dispatcher-state.json 不符合 schema_version=1 或字段类型契约。' dispatcher-state
    return
  fi
  dispatcher_status="$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).status)' "$dispatcher_probe")"
  dispatcher_updated_at="$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).updated_at)' "$dispatcher_probe")"
  dispatcher_head_sha="$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).head_sha)' "$dispatcher_probe")"
  dispatcher_purpose="$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).purpose)' "$dispatcher_probe")"
  dispatcher_run_id="$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).run_id)' "$dispatcher_probe")"
  dispatcher_target="$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).target)' "$dispatcher_probe")"
  dispatcher_first_run_id="$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).first_run_id)' "$dispatcher_probe")"
  dispatcher_attempt="$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).attempt)' "$dispatcher_probe")"
  dispatcher_last_error="$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).last_error)' "$dispatcher_probe")"

  # Dispatcher 契约要求每个 timer 周期都重写 updated_at（空闲也写）；超过 20 分钟即视为轮询停止。
  now_epoch="$(date +%s)"
  updated_epoch="$(node -e 'process.stdout.write(String(Math.floor(Date.parse(process.argv[1]) / 1000)))' "$dispatcher_updated_at" 2>/dev/null || echo 0)"
  if [[ ! "$updated_epoch" =~ ^[0-9]+$ ]] || (( updated_epoch == 0 || updated_epoch > now_epoch + 300 )); then
    record_check dispatcher_state fail 'Dispatcher updated_at 时间戳无效或明显来自未来。' dispatcher-freshness
  elif (( now_epoch - updated_epoch > 20 * 60 )); then
    updated_age=$((now_epoch - updated_epoch))
    record_check dispatcher_state fail "Dispatcher 状态已 ${updated_age} 秒未更新，超过 20 分钟；定时轮询可能已停止。" dispatcher-freshness
  else
    updated_age=$((now_epoch - updated_epoch))
    record_check dispatcher_state ok "Dispatcher 状态=${dispatcher_status}，updated_at 年龄 ${updated_age} 秒。"
  fi

  # last_error 非空必须报告：failed 属于故障；其他状态下残留也降级提醒，避免静默丢错。
  if [[ "$dispatcher_status" == failed ]]; then
    if [[ -z "$dispatcher_last_error" ]]; then
      record_check dispatcher_last fail 'Dispatcher 已记录失败，但 last_error 为空。' dispatcher-last-error
    else
      record_check dispatcher_last fail "Dispatcher 已记录失败：${dispatcher_last_error}" dispatcher-last-error
    fi
  elif [[ -n "$dispatcher_last_error" ]]; then
    record_check dispatcher_last degraded "Dispatcher 状态 ${dispatcher_status} 仍保留 last_error：${dispatcher_last_error}" dispatcher-last-error
  else
    record_check dispatcher_last ok 'Dispatcher 没有未恢复的 last_error。'
  fi

  # head_sha/purpose/run_id 基础一致性：轮次刚开始的 dispatching 允许空 target 字段
  #（真实 Dispatcher 取锁后先写空 dispatching，目标确定后才填入），只拒绝明确非法值；
  # 非 dispatching 状态同样只拒绝明确非法值，空闲字段为空是正常契约。
  if [[ -n "$dispatcher_head_sha" && ! "$dispatcher_head_sha" =~ ^[0-9a-f]{40}$ ]]; then
    record_check dispatcher_state degraded "head_sha 非法（必须是空字符串或完整 40 位小写 SHA）：${dispatcher_head_sha}。" dispatcher-state
  elif [[ -n "$dispatcher_purpose" && "$dispatcher_purpose" != pr-verify && "$dispatcher_purpose" != main-verify && "$dispatcher_purpose" != preview-deploy && "$dispatcher_purpose" != post-deploy-dsh ]]; then
    record_check dispatcher_state degraded "purpose 非法：${dispatcher_purpose}。" dispatcher-state
  elif [[ -n "$dispatcher_run_id" && ! "$dispatcher_run_id" =~ ^[1-9][0-9]*$ ]]; then
    record_check dispatcher_state degraded "run_id 非法：${dispatcher_run_id}。" dispatcher-state
  fi
}

check_scheduler_contract
check_dispatcher_contract

disk_info="$(df -Pk -- "$base_dir" 2>&1)" || disk_info=''
if [[ -z "$disk_info" ]]; then
  record_check disk fail '无法读取宿主工作目录磁盘。' host-disk
else
  read -r disk_free_kib disk_total_kib disk_percent < <(awk 'NR==2 {print $4, $2, $5}' <<< "$disk_info")
  if [[ ! "$disk_free_kib" =~ ^[0-9]+$ || ! "$disk_total_kib" =~ ^[0-9]+$ || "$disk_total_kib" == 0 ]]; then
    record_check disk degraded '磁盘输出格式无法识别。' host-disk
  elif (( disk_total_kib < 20 * 1024 * 1024 || disk_free_kib < 5 * 1024 * 1024 )); then
    record_check disk fail "工作目录容量或可用空间不足：总计 ${disk_total_kib} KiB，可用 ${disk_free_kib} KiB。" host-disk
  elif (( disk_free_kib * 100 < disk_total_kib * 10 )); then
    record_check disk warn "可用磁盘低于 10%：可用 ${disk_free_kib} KiB，使用率 ${disk_percent}。" host-disk
  else
    record_check disk ok "可用 ${disk_free_kib} KiB，使用率 ${disk_percent}。"
fi
fi

if [[ -r "$proc_root/meminfo" ]]; then
  mem_total_kib=''
  mem_available_kib=''
  if [[ -n "${HEALTH_MEMINFO_FILE:-}" ]]; then
    mem_total_kib="$(awk '/^MemTotal:/ {print $2}' "$HEALTH_MEMINFO_FILE")"
    mem_available_kib="$(awk '/^MemAvailable:/ {print $2}' "$HEALTH_MEMINFO_FILE")"
  elif command -v awk >/dev/null 2>&1; then
    mem_total_kib="$(awk '/^MemTotal:/ {print $2}' "$proc_root/meminfo")"
    mem_available_kib="$(awk '/^MemAvailable:/ {print $2}' "$proc_root/meminfo")"
  fi
else
  mem_total_kib=''
  mem_available_kib=''
  if [[ -n "${HEALTH_MEMINFO_FILE:-}" ]]; then
    mem_total_kib="$(awk '/^MemTotal:/ {print $2}' "$HEALTH_MEMINFO_FILE")"
    mem_available_kib="$(awk '/^MemAvailable:/ {print $2}' "$HEALTH_MEMINFO_FILE")"
  elif command -v free >/dev/null 2>&1; then
    mem_total_kib="$(awk '/MemTotal:/ {print $2}' <<< "$(free -k 2>/dev/null || true)")"
    mem_available_kib="$(awk '/Mem:/ {print $7}' <<< "$(free -k 2>/dev/null || true)")"
  fi
fi
if [[ ! "$mem_total_kib" =~ ^[0-9]+$ || ! "$mem_available_kib" =~ ^[0-9]+$ || "$mem_total_kib" == 0 ]]; then
  record_check memory degraded '无法识别宿主内存容量。' host-memory
elif (( mem_total_kib < 6 * 1024 * 1024 || mem_available_kib < 1024 * 1024 )); then
  record_check memory fail "宿主内存不足：总计 ${mem_total_kib} KiB，可用 ${mem_available_kib} KiB。" host-memory
else
  record_check memory ok "可用 ${mem_available_kib} / ${mem_total_kib} KiB。"
fi

if [[ "${KVM_DEVICE:-/dev/kvm}" == /dev/kvm && -c /dev/kvm && -r /dev/kvm && -w /dev/kvm ]]; then
  record_check kvm ok '/dev/kvm 可读写。'
elif [[ "${KVM_DEVICE:-/dev/kvm}" == /dev/kvm ]]; then
  record_check kvm fail '/dev/kvm 不存在或当前用户不可读写。' host-kvm
elif [[ -r "$KVM_DEVICE" ]]; then
  record_check kvm ok '测试 KVM 设备可读。'
else
  record_check kvm fail '测试 KVM 设备不可读。' host-kvm
fi

pid_file="${VM_PID_FILE:-$base_dir/vm.pid}"
expected_pid=''
expected_pid_start=''
expected_disk=''
expected_qemu_name=''
expected_run_id=''
expected_job_id=''
expected_instance_dir=''
if [[ -f "$pid_file" ]]; then
  expected_pid="$(head -n 1 -- "$pid_file" 2>/dev/null || true)"
  if [[ ! "$expected_pid" =~ ^[1-9][0-9]*$ ]]; then
    record_check vm_pid fail 'VM PID 文件不是有效 PID。' vm-pid
    expected_pid=''
  fi
fi

vm_pids=()
while IFS= read -r candidate; do
  [[ "$candidate" =~ ^[1-9][0-9]*$ ]] && vm_pids+=("$candidate")
done < <(pgrep -f '(^|/)qemu-system-[^ ]+.*-name[ =]sellyond-ci-vm-[0-9]+' 2>/dev/null || true)

vm_healthy=false
vm_state='idle'
instance_dir=''
vm_port=''
runner_service_checked=false
if [[ -n "$expected_pid" ]]; then
  if (( ${#vm_pids[@]} != 1 )) || [[ "${vm_pids[0]:-}" != "$expected_pid" ]]; then
    if (( ${#vm_pids[@]} > 1 )); then
      record_check vm_pid fail "发现 ${#vm_pids[@]} 台 sellyond-ci-vm QEMU，违反单 VM 约束。" vm-pid
    else
      record_check vm_pid fail '登记的 QEMU PID 缺失或与 sellyond-ci-vm 进程身份不一致。' vm-pid
    fi
  elif ! ps -p "$expected_pid" -o pid= >/dev/null 2>&1; then
    record_check vm_pid fail '登记的 QEMU PID 无法访问。' vm-pid
  else
  process_start="$(awk '{print $22}' "$proc_root/$expected_pid/stat" 2>/dev/null || true)"
    executable="${HEALTH_QEMU_EXE:-}"
    if [[ -z "$executable" ]]; then executable="$(readlink -f -- "/proc/$expected_pid/exe" 2>/dev/null || true)"; fi
    if [[ ! "${executable##*/}" =~ ^qemu-system- ]]; then
      record_check vm_pid fail 'PID 文件指向的进程不是 QEMU。' vm-pid
    else
    if [[ -r "$vm_json_file" ]]; then
      vm_identity_probe="$(node -e '
        const fs = require("node:fs")
        const value = JSON.parse(fs.readFileSync(process.argv[1], "utf8"))
        if (value.pid !== Number(process.argv[2])) process.exit(3)
        if (!Number.isInteger(value.pid_start_ticks) || value.pid_start_ticks <= 0) process.exit(4)
        if (typeof value.qemu_name !== "string" || !/^sellyond-ci-vm-[0-9]+$/.test(value.qemu_name)) process.exit(5)
        if (typeof value.disk !== "string" || !value.disk.endsWith("/disk.qcow2")) process.exit(6)
        if (typeof value.instance_dir !== "string" || !/\/instances\/jit-[0-9]+-[0-9]+$/.test(value.instance_dir)) process.exit(7)
        const path = require("node:path")
        const base = path.resolve(process.argv[3])
        const instance = path.resolve(value.instance_dir)
        if (path.dirname(instance) !== path.join(base, "instances")) process.exit(8)
        if (!/^jit-[0-9]+-[0-9]+$/.test(path.basename(instance)) || path.basename(instance).split("-").at(-1) !== process.argv[2]) process.exit(8)
        if (instance + "/disk.qcow2" !== require("node:path").resolve(value.disk)) process.exit(8)
        process.stdout.write(String(value.pid_start_ticks))
      ' "$vm_json_file" "$expected_pid" "$base_dir" 2>/dev/null)" && vm_identity_status=$? || vm_identity_status=$?
      if (( vm_identity_status != 0 )) || [[ ! "$vm_identity_probe" =~ ^[1-9][0-9]*$ ]]; then
        record_check vm_identity fail 'vm.json 身份字段无效或与 PID/实例路径不一致。' vm-identity
      elif [[ ! "$process_start" =~ ^[0-9]+$ || "$process_start" != "$vm_identity_probe" ]]; then
        record_check vm_identity fail 'vm.json 的 PID 启动时刻与当前进程不一致，可能已复用 PID。' vm-identity
      else
        expected_pid_start="$vm_identity_probe"
        expected_disk="$(node -e 'const fs=require("node:fs");process.stdout.write(JSON.parse(fs.readFileSync(process.argv[1],"utf8")).disk)' "$vm_json_file")"
        expected_qemu_name="$(node -e 'const fs=require("node:fs");process.stdout.write(JSON.parse(fs.readFileSync(process.argv[1],"utf8")).qemu_name)' "$vm_json_file")"
        expected_run_id="$(node -e 'const fs=require("node:fs");process.stdout.write(String(JSON.parse(fs.readFileSync(process.argv[1],"utf8")).run_id ?? ""))' "$vm_json_file")"
        expected_job_id="$(node -e 'const fs=require("node:fs");process.stdout.write(String(JSON.parse(fs.readFileSync(process.argv[1],"utf8")).job_id ?? ""))' "$vm_json_file")"
        expected_instance_dir="$(node -e 'const fs=require("node:fs");process.stdout.write(JSON.parse(fs.readFileSync(process.argv[1],"utf8")).instance_dir)' "$vm_json_file")"
        process_args="$(ps -p "$expected_pid" -o args= 2>/dev/null || true)"
        if [[ "$process_args" != *"-name $expected_qemu_name"* || "$process_args" != *"file=$expected_disk"* ]]; then
          record_check vm_identity fail 'QEMU 进程名或写时磁盘路径与 vm.json 不一致。' vm-identity
        elif [[ ! -f "$expected_disk" || ! -r "$expected_disk" ]]; then
          record_check vm_identity fail 'vm.json 指向的写时磁盘不存在或不可读。' vm-identity
        else
          record_check vm_identity ok "QEMU PID ${expected_pid}、启动时刻、名称和磁盘路径全部匹配。"
          vm_identity_verified=true
          vm_healthy=true
          vm_state=running
          if [[ -z "$instance_dir" ]]; then instance_dir="$expected_instance_dir"; fi
        fi
      fi
    elif [[ -f "$vm_json_file" ]]; then
      record_check vm_identity fail 'vm.json 不可读，无法验证活动 VM 身份。' vm-identity
    else
      record_check vm_identity fail '存在 vm.pid 但缺少 vm.json 身份契约。' vm-identity
    fi
    fi
  fi
elif (( ${#vm_pids[@]} > 0 )); then
  record_check vm_pid fail '发现 sellyond-ci-vm QEMU 进程，但没有有效的 VM PID 文件。' vm-pid
elif [[ -f "$pid_file" ]]; then
  record_check vm_pid ok 'PID 文件无效，当前没有运行中的 CI VM。'
else
  record_check vm_pid ok '没有运行中的 CI VM（单任务 JIT 模式允许空闲）。'
fi

# 兼容 run-jit-vm.sh 的临时实例元数据；不扫描用户目录，也不读取 cloud-init 用户数据。
instance_root="$base_dir/instances"
if [[ -d "$instance_root" ]]; then
  while IFS= read -r -d '' metadata_file; do
    if [[ ! -f "$metadata_file" || ! -r "$metadata_file" ]]; then continue; fi
    instance_name="$(basename -- "$(dirname -- "$metadata_file")")"
    if [[ ! "$instance_name" =~ ^jit-[0-9]+-[0-9]+$ ]]; then continue; fi
    instance_id="$(sed -n '1s/^instance-id: //p' -- "$metadata_file" 2>/dev/null || true)"
    if [[ ! "$instance_id" =~ ^sellyond-ci-[0-9]+-[0-9]+$ ]]; then
      record_check vm_metadata degraded "实例 ${instance_name} 的 meta-data 格式无效。" vm-metadata
      continue
    fi
    if [[ "$vm_identity_verified" == true && "$expected_instance_dir" == "$(dirname -- "$metadata_file")" && "sellyond-ci-vm-${instance_id##*-}" != "$expected_qemu_name" ]]; then
      record_check vm_metadata degraded 'vm.json 实例目录与 meta-data 中的 QEMU 身份不一致。' vm-metadata
      continue
    fi
    vm_name="sellyond-ci-vm-${instance_id##*-}"
    matched_pid=''
    for candidate in "${vm_pids[@]}"; do
      args="$(ps -p "$candidate" -o args= 2>/dev/null || true)"
      if [[ "$args" == *"-name $vm_name"* ]]; then matched_pid="$candidate"; break; fi
    done
    candidate_dir="$(dirname -- "$metadata_file")"
    if [[ -z "$matched_pid" ]]; then
      # 正在启动或 trap 清理的实例可能短暂没有进程，不立刻判故障。
      record_check vm_instance warn "实例 ${instance_name} 暂未匹配运行中的 QEMU。" vm-instance
      continue
    fi
    record_check vm_instance ok "实例 ${instance_name} 匹配 QEMU PID ${matched_pid}。"
    if [[ "$vm_healthy" != true ]]; then
      vm_healthy=true
      vm_state=running
    fi
    if [[ -z "$instance_dir" ]]; then
      instance_dir="$candidate_dir"
      runner_service_checked=false
      if [[ ! -f "$instance_dir/id_ed25519" ]]; then
        record_check vm_ssh degraded "实例 ${instance_name} 缺少临时 SSH 私钥。" vm-ssh
        vm_healthy=false
        continue
      fi
      port_text="$(ps -p "$matched_pid" -o args= 2>/dev/null || true)"
      if [[ "$port_text" =~ hostfwd=tcp:127\.0\.0\.1:([0-9]+)-:22 ]]; then
        vm_port="${BASH_REMATCH[1]}"
      fi
      if [[ -z "$vm_port" ]]; then
        record_check vm_ssh degraded "实例 ${instance_name} 未提供回环 SSH 端口。" vm-ssh
        vm_healthy=false
      else
        ssh_args=(-i "$instance_dir/id_ed25519" -p "$vm_port" -o BatchMode=yes -o ConnectTimeout=3
          -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile="$state_dir/known_hosts" -o LogLevel=ERROR)
        if [[ -n "${HEALTH_SSH_STATUS:-}" ]]; then ssh_status="$HEALTH_SSH_STATUS"; fi
        set +e
        if [[ -z "${HEALTH_SSH_STATUS:-}" ]]; then
          ssh "${ssh_args[@]}" runner@127.0.0.1 'systemctl is-active --quiet actions-runner.service' >/dev/null 2>&1
          ssh_status=$?
        fi
        set -e
        if (( ssh_status == 0 )); then
          record_check runner_service ok 'VM SSH 可达，actions-runner.service 活跃。'
          runner_service_checked=true
        else
          record_check runner_service fail 'VM SSH 不可达或 actions-runner.service 不活跃。' runner-service
          vm_healthy=false
        fi
      fi
    fi
  done < <(find "$instance_root" -mindepth 2 -maxdepth 2 -type f -name meta-data -print0 2>/dev/null || true)
fi

# 保留启动和 trap 清理的宽限期，避免把数秒内的状态转换误报为故障。
if [[ "$vm_healthy" == true && "$runner_service_checked" != true ]]; then
  if [[ -n "$instance_dir" && -f "$instance_dir/id_ed25519" ]]; then
    port_text="$(ps -p "$expected_pid" -o args= 2>/dev/null || true)"
    if [[ "$port_text" =~ hostfwd=tcp:127\.0\.0\.1:([0-9]+)-:22 ]]; then
      vm_port="${BASH_REMATCH[1]}"
      ssh_args=(-i "$instance_dir/id_ed25519" -p "$vm_port" -o BatchMode=yes -o ConnectTimeout=3
        -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile="$state_dir/known_hosts" -o LogLevel=ERROR)
      set +e
      if [[ -n "${HEALTH_SSH_STATUS:-}" ]]; then ssh_status="$HEALTH_SSH_STATUS"; else ssh "${ssh_args[@]}" runner@127.0.0.1 'systemctl is-active --quiet actions-runner.service' >/dev/null 2>&1; ssh_status=$?; fi
      set -e
      if (( ssh_status == 0 )); then
        record_check runner_service ok 'VM SSH 可达，actions-runner.service 活跃。'
      else
        record_check runner_service fail 'VM SSH 不可达或 actions-runner.service 不活跃。' runner-service
        vm_healthy=false
      fi
    fi
  fi
fi

if [[ -s "$pid_file" || -f "$vm_json_file" || -n "$expected_pid" ]]; then
  if [[ "$vm_healthy" != true ]]; then
    record_check runner_service degraded '存在 VM 身份文件但当前 VM 尚未达到可检查状态。' runner-service
  elif [[ "$vm_identity_verified" == true && ! -f "$instance_dir/meta-data" ]]; then
    record_check vm_instance degraded 'vm.json 实例目录缺少 meta-data。' vm-instance
  fi
elif (( ${#vm_pids[@]} > 1 )); then
  record_check vm_instance fail "发现 ${#vm_pids[@]} 台 sellyond-ci-vm QEMU，违反单 VM 约束。" vm-single-instance
elif (( ${#vm_pids[@]} == 0 )); then
  record_check runner_service ok '当前没有健康运行的 CI VM，Runner 服务检查不适用。'
fi

# 只扫描当前 VM 的串口日志；上一任务的历史错误不会永久触发告警。
runner_log_count=0
log_dir="$base_dir/logs"
if [[ -d "$log_dir" ]]; then
  while IFS= read -r -d '' runner_log; do
    log_vm_id="$(basename -- "$runner_log")"
    log_vm_id="${log_vm_id#jit-}"
    log_vm_id="${log_vm_id%.log}"
    if [[ -z "$expected_instance_dir" || "$expected_qemu_name" != "sellyond-ci-vm-$log_vm_id" ]]; then continue; fi
    (( runner_log_count += 1 ))
    if [[ ! -r "$runner_log" ]]; then
      record_check runner_log degraded '最近 Runner 诊断日志不可读。' runner-log
      continue
    fi
    log_probe=checked
    local_counts="$(grep -Eic 'TLS handshake timeout|connect to [^ ]+ failed|OOMKilled|out of memory|kernel: Out of memory|I/O error|EXT[234]-fs error|Buffer I/O error|read-only file system|No space left on device' "$runner_log" 2>/dev/null || true)"
    log_counts="${local_counts:-0}"
    if [[ ! "$log_counts" =~ ^[0-9]+$ ]]; then
      record_check runner_log degraded 'Runner 日志关键词扫描结果无效。' runner-log
    elif (( log_counts > 0 )); then
      record_check runner_log fail "最近 Runner 日志命中 ${log_counts} 条连接、内存或磁盘错误（仅计数，不输出原文）。" runner-log
    else
      record_check runner_log ok '最近 Runner 日志未命中连接、内存或磁盘错误。'
    fi
  done < <(find "$log_dir" -maxdepth 1 -type f -name 'jit-*.log' -print0 2>/dev/null)
fi
if (( runner_log_count == 0 )); then
  record_check runner_log ok '没有需要检查的当前任务 Runner 日志。'
fi

api_reachable=false
github_report_needed=false

# 先判定本地故障；即便 token 缺失，也不会把 GitHub 观测缺失当作 Runner 故障。
if [[ "$overall" == critical || "$overall" == degraded ]]; then github_report_needed=true; fi
checks_json="$(printf '%s\n' "${check_rows[@]}" | node -e '
  let text = ""
  process.stdin.setEncoding("utf8")
  for await (const chunk of process.stdin) text += chunk
  const checks = text.trimEnd().split("\n").filter(Boolean).map((row) => {
    const [name, status, summary] = row.split("\u001c")
    return { name, status, summary }
  })
  process.stdout.write(JSON.stringify(checks))
')"

write_report() {
  local report_json report_temp now_text failure_json observation_json
  now_text="$(date -u +'%Y-%m-%dT%H:%M:%SZ')"
  failure_json="$(printf '%s\n' ${failure_keys[@]+"${failure_keys[@]}"} | node -e '
    let text = ""
    process.stdin.setEncoding("utf8")
    for await (const chunk of process.stdin) text += chunk
    const keys = [...new Set(text.split("\n").filter(Boolean))].sort()
    process.stdout.write(JSON.stringify(keys))
  ')"
  observation_json="$(printf '%s\n' "${observations[@]}" | node -e '
    let text = ""
    process.stdin.setEncoding("utf8")
    for await (const chunk of process.stdin) text += chunk
    process.stdout.write(JSON.stringify(text.trimEnd()))
  ')"
  report_temp="${report_path}.$$"
  report_json="$(node -e '
    const [now, overall, repository, sha, checks, failures, observations, apiReachable, tokenConfigured, token, logProbe, queueWaits, state, instance, pid, identity, scheduler, schedulerStatus, ciLock, schedulerLock, runObservation, dispatcher, dispatcherLock, dispatcherStatus, dispatcherLastError] = process.argv.slice(1)
    const report = {
      schemaVersion: 1,
      observedAt: now,
      overall,
      repository,
      deployedSha: sha,
      checks: JSON.parse(checks),
      failureKeys: JSON.parse(failures),
      observations,
      github: { apiReachable: apiReachable === "true", tokenAvailable: token === "true", tokenConfigured: tokenConfigured === "true" },
      runnerLogProbe: logProbe,
      queuedRunWaits: queueWaits,
      vm: { state, instanceDir: instance || null, qemuPid: pid ? Number(pid) : null, identityVerified: identity === "true" },
      scheduler: { contract: scheduler, status: schedulerStatus, ciVmLock: ciLock, schedulerLock, runObservation },
      dispatcher: { contract: dispatcher, lock: dispatcherLock, status: dispatcherStatus, lastError: dispatcherLastError || "" },
    }
    process.stdout.write(JSON.stringify(report))
  ' "$now_text" "$overall" "${GITHUB_REPOSITORY:-}" "$deployed_sha" "$checks_json" "$failure_json" "$observation_json" \
    "$api_reachable" "$github_token_configured" "$token_available" \
    "$log_probe" "$queue_waits" "$vm_state" "$instance_dir" "$expected_pid" "$vm_identity_verified" \
    "$scheduler_contract" "$scheduler_status" "$ci_lock_state" "$scheduler_lock_state" "$github_run_observation" \
    "$dispatcher_contract" "$dispatcher_lock_state" "$dispatcher_status" "$dispatcher_last_error")"
  mv -f -- "$report_temp" "$report_path" 2>/dev/null || printf '%s\n' "$report_json" > "$report_path"
}

failure_json="$(printf '%s\n' ${failure_keys[@]+"${failure_keys[@]}"} | node -e '
  let text = ""
  process.stdin.setEncoding("utf8")
  for await (const chunk of process.stdin) text += chunk
  const keys = [...new Set(text.split("\n").filter(Boolean))].sort()
  process.stdout.write(JSON.stringify(keys))
')"

# 读取单个 token 文件：只接受 0600/0400，内容只进入内存变量，不进 argv、日志或报告。
read_token_file() {
  local token_path="$1" token_permissions=''
  [[ -f "$token_path" && -r "$token_path" ]] || return 1
  token_permissions="$(stat -c '%a' "$token_path" 2>/dev/null)" || return 1
  [[ "$token_permissions" == 600 || "$token_permissions" == 400 ]] || return 1
  loaded_github_token="$(head -n 1 -- "$token_path")" || return 1
  [[ -n "$loaded_github_token" && "$loaded_github_token" != *$'\r'* ]] || return 1
  [[ "$loaded_github_token" != *$'\n'* && "$loaded_github_token" != *'"'* && "$loaded_github_token" != *'\'* ]]
}

# token 只进入进程环境和 HTTP 请求头；这里及后续调用都不会把它放进 argv 或报告。
# 优先级：显式 GH_TOKEN/GITHUB_TOKEN（测试接缝/CI 注入）> LAN_CI_HEALTH_TOKEN_FILE
# Health 专用文件 > GITHUB_TOKEN_FILE 兼容回退（与 scheduler 共用时必须有 Issues 权限）。
# 专用文件存在但权限过宽时 fail closed，不静默回退到其他 token。
read_github_token() {
  loaded_github_token=''
  if [[ -n "${GH_TOKEN:-${GITHUB_TOKEN:-}}" ]]; then
    loaded_github_token="${GH_TOKEN:-${GITHUB_TOKEN}}"
    return 0
  fi
  if [[ -n "$health_token_file" ]]; then
    if [[ -e "$health_token_file" ]]; then
      read_token_file "$health_token_file"
      return
    fi
  elif [[ -e "$github_token_file" ]]; then
    read_token_file "$github_token_file"
    return
  fi
  read_token_file "$github_token_file"
}

token_available=false
github_token_configured=false
if read_github_token; then
  token_available=true
  github_token_configured=true
elif [[ -n "${GH_TOKEN:-${GITHUB_TOKEN:-}}" || -e "$github_token_file" ]]; then
  github_token_configured=true
fi

github_probe() {
  local endpoint="$1" query="${2:-}" response_file="$state_dir/github-response.json"
  local error_file="$state_dir/github-error.log" token_value=''
  read_github_token || return 3
  if [[ -n "${HEALTH_GITHUB_MODE:-}" ]]; then
    case "$HEALTH_GITHUB_MODE" in
      unavailable) return 2 ;;
      forbidden) return 4 ;;
      online|malformed) cp -- "$HEALTH_GITHUB_FIXTURE" "$response_file"; return 0 ;;
      *) return 2 ;;
    esac
  fi
  token_value="$loaded_github_token"
  local curl_args=(--silent --show-error --connect-timeout 5 --max-time 15 --config -
    --output "$response_file"
    --write-out '%{http_code}')
  if [[ -n "${GITHUB_API_URL:-}" ]]; then curl_args+=(--proto '=https' --tlsv1.2); fi
  set +e
  http_code="$(printf 'header = "Authorization: Bearer %s"\nheader = "Accept: application/vnd.github+json"\nheader = "X-GitHub-Api-Version: 2022-11-28"\n' "$token_value" |
    curl "${curl_args[@]}" "${GITHUB_API_URL:-https://api.github.com}${endpoint}${query}" 2>"$error_file")"
  curl_status=$?
  set -e
  if (( curl_status != 0 )); then return 2; fi
  if [[ "$http_code" == 200 ]]; then return 0; fi
  if [[ "$http_code" == 401 || "$http_code" == 403 ]]; then return 4; fi
  return 2
}

repository="${GITHUB_REPOSITORY:-}"
if [[ -z "$repository" ]]; then
  record_check github_api degraded '未设置 GITHUB_REPOSITORY，跳过 GitHub 在线观测。' github-config
elif [[ ! "$repository" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]]; then
  record_check github_api degraded 'GITHUB_REPOSITORY 格式无效，跳过 GitHub 在线观测。' github-config
elif [[ "$token_available" != true ]]; then
  record_check github_api degraded '未配置 token；本地健康检查已完成，Runner 在线与队列状态未知。' github-token
else
  if github_probe "/repos/$repository/actions/runners" '?per_page=100'; then
    api_reachable=true
    runner_probe="$(node -e '
      const fs = require("node:fs")
      const data = JSON.parse(fs.readFileSync(process.argv[1], "utf8"))
      if (!Array.isArray(data.runners)) process.exit(2)
      const runners = data.runners.filter((item) => item.status === "online" && (item.labels ?? []).some((label) => label.name === "sellyond-lan-ci"))
      process.stdout.write(String(runners.some((runner) => runner.busy === true) ? 1 : 0))
    ' "$state_dir/github-response.json" 2>/dev/null)" && runner_status=$? || runner_status=$?
    if [[ "$vm_identity_verified" == true || "$scheduler_status" == starting || "$scheduler_status" == running || "$scheduler_status" == cleaning ]]; then
        lan_runner_required=true
      elif (( ${#vm_pids[@]} > 0 )); then
        lan_runner_required=true
      fi
    if [[ "$runner_probe" =~ ^[01]$ ]]; then
        if [[ "$lan_runner_required" == true && "$runner_probe" == 1 ]]; then
          record_check github_runner ok '活动 JIT 任务需要 Runner，API 确认匹配 Runner 在线。'
        elif [[ "$lan_runner_required" == true ]]; then
          record_check github_runner degraded '活动 JIT 任务尚未在 Runner API 上线，继续观察。' github-runner-transient
        else
          record_check github_runner ok '没有活动 VM 或 JIT 运行状态；历史 online/offline Runner 不参与健康判断。'
        fi
    else
      record_check github_api degraded 'Runner API 响应格式无法识别。' github-api
    fi
  else
    api_status=$?
    if (( api_status == 4 )); then
      record_check github_api degraded 'GitHub token 无权或失效；Runner 在线状态未知。' github-auth
    else
      record_check github_api degraded 'GitHub API 或宿主网络不可达；Runner 在线状态未知。' github-network
    fi
  fi

  if [[ "$api_reachable" == true ]]; then
    if [[ -n "${HEALTH_GITHUB_MODE:-}" && "$HEALTH_GITHUB_MODE" != malformed ]]; then
      cp -- "$HEALTH_GITHUB_FIXTURE" "$state_dir/github-runs-queued.json"
      cp -- "$HEALTH_GITHUB_FIXTURE" "$state_dir/github-runs-in_progress.json"
    else
      set +e
      github_probe "/repos/$repository/actions/runs" '?status=queued&per_page=100'
      queued_status=$?
      if (( queued_status == 0 )); then
        cp -- "$state_dir/github-response.json" "$state_dir/github-runs-queued.json"
      fi
      github_probe "/repos/$repository/actions/runs" '?status=in_progress&per_page=100'
      active_status=$?
      if (( active_status == 0 )); then
        cp -- "$state_dir/github-response.json" "$state_dir/github-runs-in_progress.json"
      fi
      set -e
      if (( queued_status != 0 || active_status != 0 )); then
        record_check github_api degraded 'queued/in_progress API 不可达；Runner 在线结论保留。' github-network
      fi
    fi
    queue_json="$(node -e '
      const fs = require("node:fs")
      const statuses = ["queued", "in_progress"]
      const runs = []
      for (const status of statuses) {
        const data = JSON.parse(fs.readFileSync(`${process.argv[1]}-${status}.json`, "utf8"))
        if (!Array.isArray(data.workflow_runs)) process.exit(2)
        runs.push(...data.workflow_runs.filter((run) => run.status === status))
      }
      process.stdout.write(JSON.stringify(runs))
    ' "$state_dir/github-runs" 2>/dev/null)" || queue_json=''
    if [[ -n "$queue_json" ]]; then
      github_run_rows="$queue_json"
      record_check run_queue ok 'queued/in_progress API 可读；LAN 任务在取得 JIT 身份后单独判定。'
    else
      record_check github_api degraded 'Workflow runs API 响应格式无法识别。' github-runs
    fi
  fi
fi

  if [[ "$vm_identity_verified" == true && "$ci_lock_state" != held ]]; then
    record_check vm_lock degraded '活动 VM 身份有效，但 lslocks 暂未显示 ci-vm.lock 持有者。' vm-lock
  elif [[ "$vm_identity_verified" == true ]]; then
    record_check vm_lock ok '活动 VM 持有 ci-vm.lock。'
  fi

# GitHub 仅确认 Runner 当前 online；JIT 模式空闲时 offline 是正常状态。
scheduler_state_loaded=false
scheduler_run_id=''
scheduler_job_id=''
scheduler_heartbeat_at=''
scheduler_instance_dir=''
scheduler_last_error=''
scheduler_runner_name=''
if [[ -r "$scheduler_state_file" ]]; then
  scheduler_probe="$(node -e '
    const fs = require("node:fs")
    const value = JSON.parse(fs.readFileSync(process.argv[1], "utf8"))
    if (value.schema_version !== 1) process.exit(2)
    for (const key of ["repository", "status"]) {
      if (typeof value[key] !== "string" || !value[key]) process.exit(3)
    }
    if (!["idle", "queued", "claimed", "starting", "running", "cleaning", "failed"].includes(value.status)) process.exit(5)
    const active = ["queued", "claimed", "starting", "running", "cleaning"].includes(value.status)
    if (value.status === "idle" || value.status === "failed") {
      for (const key of ["run_id", "job_id", "runner_id"]) {
        if (![null, undefined, 0, ""].includes(value[key]) && (!Number.isInteger(value[key]) || value[key] <= 0)) process.exit(4)
      }
      if (typeof value.runner_name !== "string") process.exit(6)
    } else if (active) {
      for (const key of ["run_id", "job_id", "runner_id"]) {
        if (!Number.isInteger(value[key]) || value[key] <= 0) process.exit(4)
      }
      if (typeof value.runner_name !== "string" || !value.runner_name) process.exit(6)
    }
    for (const key of ["claimed_at", "heartbeat_at", "updated_at"]) {
      if (!Number.isFinite(Date.parse(value[key]))) process.exit(7)
    }
    process.stdout.write(JSON.stringify({
      run_id: value.run_id ?? null, job_id: value.job_id ?? null, status: value.status,
      repository: value.repository, heartbeat_at: value.heartbeat_at,
      instance_dir: typeof value.instance_dir === "string" ? value.instance_dir : "",
      runner_name: value.runner_name ?? "",
      last_error: typeof value.last_error === "string" ? value.last_error.slice(0, 200) : "",
    }))
  ' "$scheduler_state_file" 2>/dev/null)" && scheduler_probe_status=$? || scheduler_probe_status=$?
  if (( scheduler_probe_status != 0 )); then
    record_check scheduler_state degraded 'scheduler-state.json 不符合 schema_version=1 或字段类型契约。' scheduler-state
  else
    scheduler_state_loaded=true
    scheduler_status="$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).status)' "$scheduler_probe")"
    scheduler_run_id="$(node -e 'const value=JSON.parse(process.argv[1]);process.stdout.write(value.run_id === null ? "" : String(value.run_id))' "$scheduler_probe")"
    scheduler_job_id="$(node -e 'const value=JSON.parse(process.argv[1]);process.stdout.write(value.job_id === null ? "" : String(value.job_id))' "$scheduler_probe")"
    scheduler_runner_name="$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).runner_name)' "$scheduler_probe")"
    scheduler_heartbeat_at="$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).heartbeat_at)' "$scheduler_probe")"
    scheduler_instance_dir="$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).instance_dir)' "$scheduler_probe")"
    scheduler_last_error="$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).last_error)' "$scheduler_probe")"
    record_check scheduler_state ok "调度状态=${scheduler_status}，run=${scheduler_run_id:-none}，job=${scheduler_job_id:-none}。"
  fi
fi

if [[ "$scheduler_state_loaded" == true ]]; then
  state_repository="$(node -e 'process.stdout.write(JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")).repository)' "$scheduler_state_file")"
  if [[ "$state_repository" != "$repository" ]]; then
    record_check scheduler_state fail "调度状态仓库 ${state_repository} 与巡检仓库 ${repository} 不一致。" scheduler-repository
  fi
    if [[ -n "$scheduler_instance_dir" && "$scheduler_instance_dir" != "$instance_dir" && ( "$scheduler_status" == running || "$scheduler_status" == cleaning || "$scheduler_status" == starting ) ]]; then
    record_check scheduler_state fail '调度状态 instance_dir 与当前 vm.json 实例目录不一致。' scheduler-instance
  fi
  now_epoch="$(date +%s)"
  heartbeat_epoch="$(node -e 'process.stdout.write(String(Math.floor(Date.parse(process.argv[1]) / 1000)))' "$scheduler_heartbeat_at" 2>/dev/null || echo 0)"
  if [[ ! "$heartbeat_epoch" =~ ^[0-9]+$ ]] || (( heartbeat_epoch == 0 || heartbeat_epoch > now_epoch + 300 )); then
    record_check scheduler_state fail '调度 heartbeat 时间戳无效或明显来自未来。' scheduler-heartbeat
  else
    heartbeat_age=$((now_epoch - heartbeat_epoch))
    case "$scheduler_status" in
      idle)
        if (( heartbeat_age > 20 * 60 )); then
          record_check scheduler_state fail "空闲调度 heartbeat 已过期 ${heartbeat_age} 秒。" scheduler-heartbeat
        else
          record_check scheduler_state ok "空闲调度 heartbeat 年龄 ${heartbeat_age} 秒。"
        fi
        ;;
      queued|claimed)
      if [[ "$vm_identity_verified" == true ]]; then
          record_check scheduler_state fail "调度状态 ${scheduler_status} 不应存在已验证的活动 VM。" scheduler-vm-state
        else
          record_check scheduler_state ok "调度状态 ${scheduler_status}，等待领取或启动任务。"
        fi
        ;;
      running|cleaning)
        if [[ -n "$scheduler_last_error" ]]; then
          record_check scheduler_state fail '调度仍处于运行/清理状态，但已记录 last_error。' scheduler-last-error
        elif (( heartbeat_age > 180 )); then
          record_check scheduler_state fail "运行/清理状态 heartbeat 已过期 ${heartbeat_age} 秒。" scheduler-heartbeat
        else
          record_check scheduler_state ok "运行/清理 heartbeat 年龄 ${heartbeat_age} 秒。"
        fi
        ;;
      starting)
        if (( heartbeat_age > 180 )); then
          record_check scheduler_state fail "VM 启动状态 heartbeat 已过期 ${heartbeat_age} 秒。" scheduler-heartbeat
        else
          record_check scheduler_state ok "调度正在启动 VM，heartbeat 年龄 ${heartbeat_age} 秒。"
        fi
        ;;
      failed)
        record_check scheduler_state fail "调度器已记录失败：${scheduler_last_error:-未提供错误摘要}" scheduler-last-error
        ;;
      *)
        record_check scheduler_state fail "非预期调度状态：${scheduler_status}。" scheduler-state
        ;;
    esac
  fi
fi

if [[ "$github_run_rows" != '[]' ]]; then
  printf '%s\n' "$github_run_rows" > "$state_dir/github-run-matches.json"
fi

if [[ "$api_reachable" == true && "$scheduler_state_loaded" == true && "$scheduler_run_id" =~ ^[1-9][0-9]*$ ]]; then
  matching_run="$(node -e '
    const fs = require("node:fs")
    const runs = JSON.parse(fs.readFileSync(process.argv[1], "utf8"))
    const state = JSON.parse(fs.readFileSync(process.argv[2], "utf8"))
    const run = runs.find((item) => item.id === state.run_id)
    if (!run) process.exit(3)
    process.stdout.write(JSON.stringify({ id: run.id, status: run.status, jobs_url: run.jobs_url ?? "" }))
  ' "$state_dir/github-run-matches.json" "$scheduler_state_file" 2>/dev/null)" || matching_run=''
  if [[ -z "$matching_run" ]]; then
    record_check scheduler_job degraded '调度状态中的 run 未出现在 queued/in_progress API 结果。' scheduler-job-observation
  else
    matched_status="$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).status)' "$matching_run")"
    jobs_url="$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).jobs_url)' "$matching_run")"
    case "$scheduler_status" in
      idle)
        if [[ "$matched_status" == queued || "$matched_status" == in_progress ]]; then
          record_check scheduler_job fail "调度状态为 idle，但 run ${scheduler_run_id} 仍为 ${matched_status}。" scheduler-job-stale
        else
          record_check scheduler_job ok "idle 调度对应 run ${scheduler_run_id} 已结束。"
        fi
        ;;
      running|cleaning)
        if [[ "$matched_status" != in_progress ]]; then
          record_check scheduler_job fail "调度状态为 ${scheduler_status}，但 run ${scheduler_run_id} 状态为 ${matched_status}。" scheduler-job-finished
        elif [[ "$vm_identity_verified" != true ]]; then
          record_check scheduler_job fail "run ${scheduler_run_id} 正在执行，但没有通过身份验证的 JIT VM。" scheduler-vm-missing
        else
          record_check scheduler_job ok "run ${scheduler_run_id} 正在执行，唯一 JIT VM 身份有效。"
        fi
        ;;
      *)
        record_check scheduler_job fail "调度状态 ${scheduler_status} 无法与 run ${scheduler_run_id} 安全关联。" scheduler-job-state
        ;;
    esac
    if [[ -n "$jobs_url" && "$matched_status" == in_progress ]]; then
      set +e
      github_probe "$jobs_url" '?per_page=100'
      jobs_probe_status=$?
      set -e
      if (( jobs_probe_status == 0 )); then
        job_probe="$(node -e '
          const fs = require("node:fs")
          const data = JSON.parse(fs.readFileSync(process.argv[1], "utf8"))
          if (!Array.isArray(data.jobs)) process.exit(2)
          const job = data.jobs.find((item) => item.id === Number(process.argv[2]))
          if (!job) process.exit(3)
          process.stdout.write(JSON.stringify({ status: job.status, runner_name: job.runner_name ?? "", labels: job.labels ?? [] }))
        ' "$state_dir/github-response.json" "$scheduler_job_id" 2>/dev/null)" && job_probe_status=$? || job_probe_status=$?
        if (( job_probe_status != 0 )); then
          record_check scheduler_job degraded '无法从 jobs API 核验调度 job_id。' scheduler-job-observation
        else
          job_status="$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).status)' "$job_probe")"
          runner_name="$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).runner_name)' "$job_probe")"
    if [[ "$job_status" == in_progress && ( "$runner_name" == "$scheduler_runner_name" || "$runner_name" == "$expected_qemu_name" ) ]]; then
            record_check scheduler_job ok "job ${scheduler_job_id} 与 Runner ${runner_name} 匹配。"
    elif [[ "$job_status" == queued && ( "$scheduler_status" == queued || "$scheduler_status" == claimed || "$scheduler_status" == starting ) ]]; then
      record_check scheduler_job ok "job ${scheduler_job_id} 仍在 queued，调度状态 ${scheduler_status} 正常。"
          elif [[ "$job_status" == in_progress ]]; then
            record_check scheduler_job fail "job ${scheduler_job_id} 的 Runner 身份与调度状态不匹配。" scheduler-job-runner
          elif [[ "$scheduler_status" == running || "$scheduler_status" == cleaning ]]; then
            record_check scheduler_job fail "job ${scheduler_job_id} 已结束（${job_status}），VM 可能未及时退出。" scheduler-vm-leaked
          fi
        fi
      else
        record_check scheduler_job degraded 'jobs API 暂不可达，保留已有 run 观测。' scheduler-job-observation
      fi
    fi
  fi
fi

github_run_matches="$github_run_rows"
github_run_observation=checked

lan_jobs_file="$state_dir/lan-queued-jobs.json"
lan_jobs_probe_status=0
printf '[]\n' > "$lan_jobs_file"
if [[ "$api_reachable" == true ]]; then
  while IFS= read -r run_url; do
    [[ -n "$run_url" ]] || continue
    set +e
    github_probe "$run_url" '?per_page=100'
    probe_status=$?
    set -e
    if (( probe_status != 0 )); then
      lan_jobs_probe_status=1
      continue
    fi
    probe_jobs="$(node -e '
      const fs = require("node:fs")
      const data = JSON.parse(fs.readFileSync(process.argv[1], "utf8"))
      if (!Array.isArray(data.jobs)) process.exit(2)
      const queued = data.jobs.filter((job) => job.status === "queued" && job.name === "Verify" && (job.labels ?? []).some((label) => (typeof label === "string" ? label : label.name) === "sellyond-lan-ci"))
      process.stdout.write(JSON.stringify(queued.map((job) => ({ run_id: job.run_id, job_id: job.id, created_at: job.created_at, started_at: job.started_at, run_url: job.run_url ?? "" }))))
    ' "$state_dir/github-response.json" 2>/dev/null)" || probe_jobs=''
    if [[ -z "$probe_jobs" ]]; then
      lan_jobs_probe_status=1
      continue
    fi
    previous_jobs="$(cat "$lan_jobs_file")"
    merged_jobs="$(node -e '
      const previous = JSON.parse(process.argv[1])
      const current = JSON.parse(process.argv[2])
      const byKey = new Map(current.map((item) => [item.job_id, item]))
      for (const item of previous) if (!byKey.has(item.job_id)) byKey.set(item.job_id, item)
      process.stdout.write(JSON.stringify([...byKey.values()]))
    ' "$previous_jobs" "$probe_jobs")"
    printf '%s\n' "$merged_jobs" > "$lan_jobs_file"
  done < <(printf '%s\n' "$github_run_rows" | node -e '
    let text = ""
    process.stdin.setEncoding("utf8")
    for await (const chunk of process.stdin) text += chunk
    for (const run of JSON.parse(text)) console.log(run.jobs_url ?? "")
  ')
fi
lan_queue_count=0
lan_oldest_wait=0
now_epoch="$(date +%s)"
while IFS= read -r job_row; do
  [[ -n "$job_row" ]] || continue
  lan_queue_count=$((lan_queue_count + 1))
  job_created="$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).created_at ?? "")' "$job_row")"
  job_epoch="$(node -e 'process.stdout.write(String(Math.floor(Date.parse(process.argv[1]) / 1000)))' "$job_created" 2>/dev/null || echo 0)"
  if [[ "$job_epoch" =~ ^[0-9]+$ ]] && (( job_epoch > 0 && now_epoch - job_epoch > lan_oldest_wait )); then
    lan_oldest_wait=$((now_epoch - job_epoch))
  fi
done < <(node -e 'const fs=require("node:fs");for (const job of JSON.parse(fs.readFileSync(process.argv[1], "utf8"))) console.log(JSON.stringify(job))' "$lan_jobs_file")
queue_waits="lan_queued=${lan_queue_count};oldest_seconds=${lan_oldest_wait}"
if (( lan_jobs_probe_status != 0 )); then
  record_check run_queue degraded 'LAN queued job 观测不完整，等待下次 API 重试。' github-jobs-observation
elif (( lan_queue_count > 0 )); then
  lan_runner_required=true
  if (( lan_oldest_wait > 20 * 60 )); then
    record_check run_queue fail "LAN Verify queued 最长等待 ${lan_oldest_wait} 秒，超过 20 分钟宽松阈值；不会取消 workflow timeout-minutes。" run-queue
  else
    record_check run_queue ok "LAN Verify queued ${lan_queue_count} 个，最长等待 ${lan_oldest_wait} 秒。"
  fi
  if [[ "$runner_probe" != 1 ]]; then
    record_check github_runner degraded '存在 LAN Verify queued job，Runner API 尚未确认匹配 Runner 在线。' github-runner-observation
  else
    record_check github_runner ok 'LAN Verify queued job 已有匹配的在线 Runner。'
  fi
else
  record_check run_queue ok "LAN Verify queued ${lan_queue_count} 个，最长等待 ${lan_oldest_wait} 秒。"
fi

checks_json="$(printf '%s\n' "${check_rows[@]}" | node -e '
  let text = ""
  process.stdin.setEncoding("utf8")
  for await (const chunk of process.stdin) text += chunk
  const checks = text.trimEnd().split("\n").filter(Boolean).map((row) => {
    const [name, status, summary] = row.split("\u001c")
    return { name, status, summary }
  })
  process.stdout.write(JSON.stringify(checks))
')"
observation_json="$(printf '%s\n' "${observations[@]}" | node -e '
  let text = ""
  process.stdin.setEncoding("utf8")
  for await (const chunk of process.stdin) text += chunk
  process.stdout.write(JSON.stringify(text.trimEnd()))
')"
# 恢复仅依赖宿主检查；GitHub 暂时不可达不会误触发“Runner 已恢复”。
if [[ "$local_overall" == ok ]]; then overall=ok; fi
# Issue 生命周期状态独立保存，确保恢复只关闭本次确实上报成功的同一个 Issue。
previous_state=ok
previous_keys='[]'
previous_deployed_sha=''
previous_issue_reported=false
previous_issue_number=''
previous_alert_since=''
if [[ -r "$state_dir/alert-state.json" ]]; then
  previous_state="$(node -e 'const fs=require("node:fs");const value=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));process.stdout.write(value.overall ?? "ok")' "$state_dir/alert-state.json" 2>/dev/null || echo unknown)"
  previous_keys="$(node -e 'const fs=require("node:fs");const value=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));process.stdout.write(JSON.stringify(value.failureKeys ?? []))' "$state_dir/alert-state.json" 2>/dev/null || echo '[]')"
  previous_deployed_sha="$(node -e 'const fs=require("node:fs");const value=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));process.stdout.write(value.deployedSha ?? "")' "$state_dir/alert-state.json" 2>/dev/null || true)"
  previous_issue_reported="$(node -e 'const fs=require("node:fs");const value=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));process.stdout.write(value.issueReported === true ? "true" : "false")' "$state_dir/alert-state.json" 2>/dev/null || echo false)"
  previous_issue_number="$(node -e 'const fs=require("node:fs");const value=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));process.stdout.write(String(value.issueNumber ?? ""))' "$state_dir/alert-state.json" 2>/dev/null || true)"
  previous_alert_since="$(node -e 'const fs=require("node:fs");const value=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));process.stdout.write(String(value.alertSince ?? ""))' "$state_dir/alert-state.json" 2>/dev/null || true)"
fi

now_epoch="$(date +%s)"
if [[ "$overall" != ok ]]; then
  if [[ -z "$previous_alert_since" || "$previous_state" == ok ]]; then
    alert_since_epoch="$now_epoch"
  elif [[ "$previous_alert_since" =~ ^[0-9]+$ ]] && (( previous_alert_since <= now_epoch )); then
    alert_since_epoch="$previous_alert_since"
  else
    alert_since_epoch="$now_epoch"
  fi
  alert_age_seconds=$((now_epoch - alert_since_epoch))
  if (( alert_age_seconds < 20 * 60 )); then
    record_check alert_debounce degraded "异常持续 ${alert_age_seconds} 秒，未满 20 分钟；仅本地记录。" alert-debounce
  else
    record_check alert_debounce ok "异常已持续 ${alert_age_seconds} 秒，允许通知或更新 Issue。"
  fi
else
  alert_age_seconds=0
  record_check alert_debounce ok '本次巡检正常，不发送通知。'
fi
failure_json="$(printf '%s\n' ${failure_keys[@]+"${failure_keys[@]}"} | node -e '
  let text = ""
  process.stdin.setEncoding("utf8")
  for await (const chunk of process.stdin) text += chunk
  const keys = [...new Set(text.split("\n").filter(Boolean))].sort().filter((key) => key !== "alert-debounce")
  process.stdout.write(JSON.stringify(keys))
')"

issue_action=skipped
if (( alert_age_seconds >= 20 * 60 )) && [[ "$github_report_needed" == true && "$token_available" == true && -n "$repository" && "$repository" != 'owner/repository' ]]; then
  if [[ "$previous_issue_reported" != true ]] || [[ "$previous_keys" != "$failure_json" ]] || [[ "$previous_deployed_sha" != "$deployed_sha" ]]; then
    set +e
    GH_TOKEN="$loaded_github_token" node "$report_script" > "$state_dir/github-report.out" 2> "$state_dir/github-report.err" <<REPORT
$(node -e '
  const [repository, sha, overall, checks, failures, observations, timestamp] = process.argv.slice(1)
  process.stdout.write(JSON.stringify({
    schemaVersion: "1", repository, deployedSha: sha, overall,
    checks: JSON.parse(checks), failureKeys: JSON.parse(failures), observations,
    deployment: { host: require("node:os").hostname(), deployedSha: sha },
    observedAt: Number(timestamp),
  }))
' "$repository" "$deployed_sha" "$overall" "$checks_json" "$failure_json" "$observation_json" "$(date +%s)000")
REPORT
    reporter_status=$?
    set -e
    if (( reporter_status == 0 )); then
      issue_action="$(cat "$state_dir/github-report.out")"
      issue_number="$(sed -n 's/.*issue=\([0-9][0-9]*\).*/\1/p' "$state_dir/github-report.out" | tail -n 1)"
      if [[ ! "$issue_number" =~ ^[1-9][0-9]*$ ]]; then
        record_check github_issue degraded 'Issue 上报未返回有效编号。' github-issue
      else
        node -e 'const fs=require("node:fs");fs.writeFileSync(process.argv[1], JSON.stringify({number:Number(process.argv[2])}))' \
          "$state_dir/open-issue.json" "$issue_number"
        previous_issue_reported=true
        previous_issue_number="$issue_number"
      fi
      observations+=("github_issue: reported - ${issue_action}。")
    else
      issue_action=failed
      record_check github_issue fail 'Issue 上报失败（reporter 非零退出或 token 无 Issues 权限）；保留本地状态等待重试，不能算告警成功。' github-issue
      observations+=('github_issue: failed - 上报失败，保留本地状态等待下次重试。')
    fi
  else
    issue_action=deduplicated
    observations+=('github_issue: deduplicated - 故障集合和版本未变，复用开放 Issue。')
  fi
elif [[ "$overall" == ok && ( "$previous_state" == degraded || "$previous_state" == critical ) && "$token_available" == true && -n "$repository" && "$previous_issue_reported" == true ]]; then
  set +e
  issue_number="$previous_issue_number"
  GH_TOKEN="$loaded_github_token" node "$report_script" "$issue_number" > "$state_dir/github-report.out" 2> "$state_dir/github-report.err" <<REPORT
$(node -e '
  const [repository, sha, checks, observations, timestamp] = process.argv.slice(1)
  process.stdout.write(JSON.stringify({
    schemaVersion: "1", repository, deployedSha: sha, overall: "degraded", failureKeys: ["health-recovered"],
    checks: JSON.parse(checks), observations,
    deployment: { host: require("node:os").hostname(), deployedSha: sha }, observedAt: Number(timestamp),
  }))
' "$repository" "$deployed_sha" "$checks_json" "$observation_json" "$(date +%s)000")
REPORT
  reporter_status=$?
  set -e
  if (( reporter_status == 0 )); then
    issue_action="$(cat "$state_dir/github-report.out")"
    observations+=("github_issue: recovered - ${issue_action}。")
    mv -f -- "$state_dir/open-issue.json" "$state_dir/last-closed-issue.json"
    previous_state=ok
    previous_keys='[]'
    previous_issue_reported=false
    previous_issue_number=''
  else
    issue_action=failed
    record_check github_issue fail '恢复关闭失败（reporter 非零退出或 token 无 Issues 权限）；保留故障状态等待重试。' github-issue
    observations+=('github_issue: recovery-failed - 保留故障状态等待重试。')
  fi
fi

if [[ "$overall" != ok || "$previous_state" != ok || "$previous_issue_reported" == true ]]; then
  checks_json="$(printf '%s\n' "${check_rows[@]}" | node -e '
    let text = ""
    process.stdin.setEncoding("utf8")
    for await (const chunk of process.stdin) text += chunk
    process.stdout.write(JSON.stringify(text.trimEnd().split("\n").filter(Boolean).map((row) => {
      const [name, status, summary] = row.split("\u001c")
      return { name, status, summary }
    })))
  ')"
  observation_json="$(printf '%s\n' "${observations[@]}" | node -e '
    let text = ""
    process.stdin.setEncoding("utf8")
    for await (const chunk of process.stdin) text += chunk
    process.stdout.write(JSON.stringify(text.trimEnd()))
  ')"
  alert_temp="$state_dir/alert-state.$$.json"
  node -e '
    const fs = require("node:fs")
    const [path, overall, keys, sha, issueReported, issueNumber, alertSince] = process.argv.slice(1)
    fs.writeFileSync(path, JSON.stringify({
      overall, failureKeys: JSON.parse(keys), deployedSha: sha,
      issueReported: issueReported === "true", issueNumber: issueNumber || null,
      alertSince: Number(alertSince) || null,
    }) + "\n")
  ' "$alert_temp" "$overall" "$failure_json" "$deployed_sha" "$previous_issue_reported" "$previous_issue_number" "$alert_since_epoch"
  mv -f -- "$alert_temp" "$state_dir/alert-state.json"
elif [[ -r "$state_dir/alert-state.json" ]]; then
  node -e 'const fs=require("node:fs");const path=process.argv[1];const value=JSON.parse(fs.readFileSync(path,"utf8"));fs.writeFileSync(path,JSON.stringify({overall:"ok",failureKeys:[],deployedSha:process.argv[2],issueReported:false,issueNumber:null,alertSince:null})+"\n")' "$state_dir/alert-state.json" "$deployed_sha"
fi

write_report
status_line="$(printf '%s\n' "${observations[@]}" | grep '^github_issue:' | tail -n 1 || true)"
if [[ "$overall" == ok ]]; then
  if [[ "$api_reachable" == true ]]; then
    printf 'LAN CI healthy: scheduler=%s; dispatcher=%s; vm=%s; queue_wait=%s\n' "$scheduler_status" "$dispatcher_status" "$vm_state" "$queue_waits"
  else
    printf 'LAN CI healthy: scheduler=%s; dispatcher=%s; vm=%s; github=unknown; queue_wait=%s\n' "$scheduler_status" "$dispatcher_status" "$vm_state" "$queue_waits"
  fi
else
  printf 'LAN CI %s: scheduler=%s; dispatcher=%s; vm=%s; github=%s; queue_wait=%s\n' \
    "$overall" "$scheduler_status" "$dispatcher_status" "$vm_state" "$api_reachable" "$queue_waits" >&2
  if (( alert_age_seconds >= 20 * 60 )); then
    printf '%s\n' "${observations[@]}" >&2
  fi
fi

# 退出码表示本次巡检结论；systemd 不会因失败码自动执行任何修复动作。
case "$overall" in
  ok) exit 0 ;;
  degraded) exit 1 ;;
  critical) exit 2 ;;
esac
