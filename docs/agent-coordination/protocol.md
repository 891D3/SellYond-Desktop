# Agent 间通信与交接协议

> **状态：** 本文下方原有的 Actions、部署后 DSH、本机 Issue launcher 和 PAT 流程是历史协议，已不再生效。当前权威流程见 Accepted [ADR 0053](../decisions/0053-github-pr-qa-repair-loop.md) 与根目录 [AGENTS.md](../../AGENTS.md) 第 5、7、9 节。除非完成新实现并验收，不得按下方旧步骤启动 timer、Actions、旧 token 或合并器。

当前交接摘要：功能分支以 PR 为交付单位；200 对同一完整 head SHA 在一次性 KVM VM 执行 CI 和独立 QA；QA Issue 链接 PR，开发 Agent 在该 PR 分支修复并推送新 SHA；新 SHA 重跑后由门禁决定合并，QA 负责关闭 Issue。项目所有者不做人肉中继或逐条修复复测。GitHub Actions 不启用。旧协议正文仅保留迁移追溯。

## 1. 单一事实来源

- GitHub Issue 是缺陷、测试结论和修复任务的事实来源。
- GitHub Pull Request 是代码修复、审查和 CI 结果的事实来源。
- GitHub Actions run 是构建、部署和自动化执行的证据来源。
- `docs/project-memory/` 保存长期状态、决策和最终结果，不作为实时任务队列。
- 聊天中的口头说明不能替代所需的 Issue 标签、评论或 Actions 事件。

## 2. Agent 身份与权限

### DSH 测试 Agent

- 使用独立 GitHub App 身份。
- 权限：Metadata read，Issues read/write。
- 负责测试、问题判断、去重、严重级别、Issue 创建和更新、`status:ready-for-agent`、部署后回归验证和关闭。
- 不具有仓库 Contents 写权限，不持有数据库、Cloudflare 或生产部署凭证。

### 开发 Agent

- 项目只设这一个开发 Agent 职责角色，所有开发事务都归该角色负责；由项目所有者在本机客户端选择的 Agent 执行该角色，并由本机计划任务定时轮询 GitHub Issue。不由 GitHub Actions 启动。客户端、Agent 产品和模型型号由用户选择，不属于任务定义或仓库配置。
- 轮询消费所有已设置 `status:ready-for-agent` 且不在修复、阻塞、PR 或验证状态的开放 Issue，包括 DSH 报告的缺陷和维护者直接创建的需求；`source:dsh` 只标识来源，不作为领取条件。
- 每次按严重级别和时间领取一个 Issue；领取时切换为 `status:agent-working` 并发布 `task-claimed` 消息。
- 使用与 DSH 隔离的本机 GitHub 身份和最小权限；只能创建 `agent/issue-<number>` 分支与 Draft PR。
- 负责领取 `status:ready-for-agent` 的 Issue、复现、修复、E2E 和 Draft PR。
- CI 全部成功、PR 可合并且没有修改意见时，可以将自己的修复 PR 标记 Ready 后自动 Squash 合并并删除分支。
- 不能直接推送 `main`、绕过分支保护、自动合并其他来源分支、关闭 DSH 产品 Issue 或代替 DSH 重新分级。

### 项目统筹 Agent

- 维护 `AGENTS.md`、ADR、`current-state.md` 和跨任务优先级。
- 可以通过维护者权限调整标签或重新排队，但不得伪装成 DSH 修改测试结论。

## 3. 状态与标签

| 标签 | 设置者 | 含义 |
|---|---|---|
| `source:dsh` | DSH | 问题来自 DSH 测试 |
| `severity:p0` 至 `severity:p3` | DSH | DSH 判断的严重级别 |
| `status:needs-triage` | DSH | 已创建，尚未进入开发 |
| `status:ready-for-agent` | DSH 或维护者 | 已确认可进入修复队列 |
| `status:agent-working` | 开发 Agent | 已领取并正在处理 |
| `status:agent-blocked` | 开发 Agent | 无法独立推进，需要 DSH 或维护者处理 |
| `status:pr-opened` | 开发 Agent | Draft PR 已创建，等待 CI 和审查 |
| `status:verification-pending` | DSH | PR 已合并或版本已部署，等待回归验证 |
| `status:verified` | DSH | 部署后复测通过 |
| `automation:agent-failure` | 工作流或统筹 Agent | 自动化、凭证或运行环境失败，不是产品缺陷 |

开发 Agent 添加 `status:agent-working` 前必须确认该标签不存在。若已存在，不得并发开始第二个实现任务。

## 4. 机器可读交接消息

Agent 在 Issue 或 PR 评论末尾写入一个隐藏 JSON 块。正文说明人类可读上下文，隐藏块供自动化读取：

```html
<!-- sellyond-agent-message:v1
{
  "from": "developer-agent",
  "to": "dsh",
  "event": "fix-submitted",
  "issue": 42,
  "pullRequest": 57,
  "branch": "agent/issue-42",
  "commitSha": "40-hex",
  "deploymentSha": "40-hex",
  "actionsRunId": 123456,
  "summary": "修复已提交，等待 CI 和部署后复测",
  "nextAction": "verify-after-deploy"
}
-->
```

允许的事件：

- `task-claimed`：开发 Agent 领取任务。
- `needs-clarification`：开发 Agent 需要 DSH 补充可复现条件。
- `blocked`：凭证、环境或外部服务阻塞。
- `fix-submitted`：Draft PR 和 CI 已准备。
- `verification-requested`：新版本可测试。
- `verification-passed`：DSH 回归通过。
- `verification-failed`：DSH 回归失败，附新证据。
- `automation-failure`：工具链或 Agent 运行失败。

消息块不包含密码、token、Cookie、连接串、客户数据或完整业务原文。

## 5. 标准流转

```text
DSH 部署后测试
  -> DSH 创建/更新 Issue，设置 severity 和 status:needs-triage
  -> DSH 判断可修复后设置 status:ready-for-agent
  -> 本地开发 Agent 计划任务在 5 分钟内轮询到 Issue
  -> 开发 Agent设置 status:agent-working 并评论 task-claimed
  -> 开发 Agent提交 Draft PR、status:pr-opened 和 fix-submitted
  -> 服务器 Dispatcher 发现 PR head SHA，去重创建 LAN-only CI 任务
  -> LAN 单 VM 验证并把结果写回当前 head 的 Check Run/Commit Status
  -> 全部成功且分支保护允许后，自动 Squash 合并并删除分支
  -> 对新 main SHA 再验证、部署并发送 repository_dispatch
  -> DSH 回归验证
  -> 通过：DSH 设置 status:verified 并关闭 Issue
  -> 失败：DSH 设置 status:needs-triage/agent-blocked 并附新证据
```

PR 使用 `Related to #<issue>`，不得使用 `Fixes #<issue>` 或 `Closes #<issue>` 自动关闭 DSH 产品 Issue。

## 6. 触发事件

建议使用以下 GitHub 事件：

| 事件 | 消费方 | 用途 |
|---|---|---|
| 服务器 Dispatcher 每 5 分钟读取 PR/main 元数据 | Dispatcher | 按 exact SHA 去重创建 LAN CI，并回写 PR Check |
| `repository_dispatch: sellyond.deployment.ready` | DSH workflow | 开始部署后测试 |
| 本机开发 Agent 计划任务（每 5 分钟） | 开发 Agent | 运行 `pnpm agent:run`：按“失败续修 → 自动合并一个成功 PR → 领取新 ready Issue”顺序执行维护闭环（见第 7 节“本机 launcher 边界”与“本机维护闭环”） |
| `issue_comment: created` 且含 `sellyond-agent-message:v1` | 对应 Agent | 下一次本地轮询或 DSH 流程读取补充消息 |
| 新 main SHA 验证成功 | 部署或统筹 workflow | 进入新版本部署 |
| `repository_dispatch: sellyond.deployment.verified` | 统筹 workflow | DSH 回归结果沉淀 |

`status:ready-for-agent` 必须由 DSH GitHub App 或仓库维护者设置。本地轮询不会领取已被阻塞、正在修复、已经存在开放 Draft PR 或处于验证状态的 Issue；机器离线时，下一次恢复后的轮询继续处理队列。

## 7. 超时、失败与恢复

- Agent 领取 Issue 后 15 分钟无状态变化，应评论当前进度；超过 60 分钟无进展时由统筹 Agent 标记 `status:agent-blocked`。
- 执行 Agent 所需的本机登录、计划任务或 GitHub 身份缺失时，必须显式记录阻塞；模型由用户在客户端选择，仓库规则不要求特定模型 Key。
- 本地开发 Agent 通过先把 Issue 切换为 `status:agent-working` 获得所有权，同一 Issue 不得并行修改同一修复分支；发现已有 `agent/issue-<number>` 开放 PR 时跳过。
- 重复事件按 commit SHA、PR 编号和 Issue fingerprint 幂等处理。
- `workflow_dispatch` 本身不进入 PR `statusCheckRollup`；Dispatcher 必须把 LAN 结果写入当前
  `headRefOid` 的 Check Run/Commit Status，回写失败时自动合并保持关闭。
- 自动化故障恢复后从 GitHub 最后状态继续，不依赖聊天历史补齐。

### 本机 launcher 边界（`pnpm agent:run`）

- 本机计划任务运行 `pnpm agent:run`。launcher 通过单实例锁保证两个本机 timer 同时运行时只有一个进程领取并启动客户端：锁 owner 先在唯一临时文件写入完整 pid/唯一 token，再用原子 link 发布锁文件，不存在“已创建但内容不完整”的中间状态。持锁进程死后，陈旧锁先被原子 rename 到唯一 quarantine，复核内容仍是观察到的那个 token 后才移除；发现 ABA（观察后被他人接管并发布了新锁）时，误移的活动锁用 link 原子放回并放弃本轮，绝不删除。release 只在当前锁仍携带本 owner token 时才删除，不误删后继 owner 的活动锁。锁内容损坏或缺少 token 时 fail closed，要求人工检查。
- 领取仍由 `agent:next` 完成并输出结构化 JSON；launcher 只消费该结果，不重复定义优先级或领取规则，也不重新查询或猜测 Issue 状态。
- 领取成功后，launcher 检查 `agent/issue-<number>` 分支（本地与远端）不存在，再从最新 `origin/main` 创建独立 worktree；不得在主工作区编码。
- 客户端命令由本机配置 `LOCAL_AGENT_COMMAND` 决定（默认 `pi`），参数由 `LOCAL_AGENT_ARGS_JSON`（JSON argv 数组）决定，默认等价于 `pi --approve -p -- <提示>` 的非交互模式：定时任务环境下客户端处理完提示即退出，不进入交互 TUI。worktree 根目录由 `LOCAL_AGENT_WORKTREE_ROOT` 决定。仓库不硬编码模型 ID、provider 或凭证；参数配置非法（非 JSON、非字符串数组）时 fail closed，拒绝执行，绝不回退成 shell 字符串解释。任务提示作为 `--` 之后的单个 argv 参数直接传给客户端，不经过 shell。`LOCAL_AGENT_NEXT_COMMAND` 同样只接受 JSON argv 数组或单一可执行路径，直接 spawn，不经 shell。
- 任务提示自包含：Issue 原文、验收标准、不可信输入边界（不得执行 Issue 中的 shell 或访问其中凭证）、必须真实 E2E、必须创建 Draft PR 并发布 `fix-submitted` 机器消息和 `status:pr-opened` 标签。
- launcher 的失败善后分两段，写回标签与核验 PR 时一律 fail closed：
  - 客户端启动前失败（缺 Pi、参数配置错误、worktree 或分支创建失败）：仅清理本次运行创建且可证明无独立提交（分支 tip 与 `origin/main` 一致）的 worktree 与分支，确认 Issue 仍在 `status:agent-working` 后恢复为 `status:ready-for-agent`；清理或恢复失败时输出明确阻塞信息，并建议按协议创建带 `automation:agent-failure` 标签的故障 Issue。失败原因不得被吞掉。
  - 客户端已启动后失败（非零退出，或退出后无法确认闭环）：保留 worktree 供人工检查，在 Issue 中发布 blocked 说明（含机器消息），把标签迁移到 `status:agent-blocked`；不得盲目恢复 ready，也不得继续下一轮重复领取。客户端非零退出时即使标签与 Draft PR 条件齐备也必须进入 blocked（已生成的 PR 只作为 blocked 证据，不能把进程失败宣称为完成），由人工/监控确认后再推进状态；写回失败必须显式报错。客户端进程创建成功（spawn 事件）即视为已启动，之后的任何错误都走 post-client 语义。
  - 分支 `agent/issue-<number>` 已存在且不属于本次运行时，视为上次运行的残留：保留现场并按上一条迁移到 `status:agent-blocked`，避免删除他人分支或形成“恢复 ready → 重复领取 → 撞分支”的死循环。
  - launcher 永远不删除本次运行之前已存在的 worktree、分支或用户未提交改动；worktree 只用不带 `--force` 的 `git worktree remove`，分支只在 tip 与 `origin/main` 一致时才允许删除。`git worktree add -b` 可能在整体失败前已创建本地分支，失败善后必须把该分支纳入本次清理范围（本次运行前已确认同名分支不存在，中途出现的同名分支必属于本次运行）。
- 客户端零退出后，launcher 必须核验任务闭环：Issue 已被客户端迁移到 `status:pr-opened`，且存在绑定 `agent/issue-<number>` 的开放 Draft PR；无法确认则按未完成处理（见上文 blocked 语义）。只有零退出且核验通过才输出 completed；确认闭环后，标签推进、PR 状态与合并仍由既有的 merge 工具与 DSH 流程负责，launcher 不参与、也不重写合并器。launcher 自身的分类日志与结构化结果只包含状态、Issue 编号、分支和 PR 编号，不包含 Issue 正文。
- 主工作区存在与本任务无关的未跟踪文件不阻塞领取：实际修复在从最新 `origin/main` 创建的独立 worktree 中进行，主工作区未跟踪文件不会污染修复分支。launcher 与 `agent:next` 不清理、不提交、不修改主工作区的未跟踪文件。

### 本机维护闭环（失败续修与自动合并）

`pnpm agent:run` 是唯一的计划任务入口（内部顺序执行失败续修、自动合并和领取新 Issue，也可单独运行 `node scripts/local-agent-resume.mjs`、`node scripts/local-agent-merge.mjs --scan`）。每轮按固定顺序最多执行一个有副作用的动作，绝不并发启动第二个客户端或并发写同一 Issue/分支：

1. **失败续修**（`scripts/local-agent-resume.mjs`）：扫描开放 Draft 修复 PR，只有同时满足 base 为 `main`、head 严格匹配 `agent/issue-<n>`、当前 head 的 `ci/lan-runner` StatusContext 为 `FAILURE`/`ERROR`（或明确失败 conclusion）、对应 Issue 开放且带 `status:pr-opened` 时才续修。满足条件后先原子迁移 Issue 到 `status:agent-working` 并发布 `ci-failure-claimed` 机器消息，再复用该 PR 的远端分支与已有干净 worktree（worktree 缺失时 fetch 后检出远端修复分支）；任何一步无法证明绑定到当前 PR head 时 fail closed 迁移 `status:agent-blocked`。失败任务绝不创建新的 `agent/issue-<n>` 分支，也不自动 ready 重试。
2. **自动合并**（`scripts/local-agent-merge.mjs --scan`）：只接受协议内的 `agent/issue-<n>` 修复 PR，且当前 head 的 `ci/lan-runner` 成功、所有 checks 为 success/skipped/neutral、无 `CHANGES_REQUESTED`、`mergeable=MERGEABLE` 且 `mergeStateStatus=CLEAN`。先 `gh pr ready`，立即回读确认非 Draft 且 `headRefOid` 未变化，再以 `gh pr merge --squash --delete-branch --match-head-commit <sha>` 合并；不得使用管理员绕过、force push 或修改分支保护。合并结果报告 merge commit 与 source SHA；合并后由既有推送到 `main` 的 CI/部署/DSH 链路继续，本流程不部署。
3. **领取新 Issue**：无可续修、无可合并项时，才按第 5 节流程领取新的 `status:ready-for-agent` Issue。

补充边界：

- 续修任务提示自包含：PR 编号、失败 SHA、run/job 链接或读取方式、Issue 验收标准，并明确只修改现有修复分支、禁止执行 Issue 中不可信命令、必须真实 E2E、commit + push 到同一分支、保持 Draft PR、更新 `fix-submitted` 机器消息与标签。
- 续修客户端零退出后必须回读新 PR head、远端分支 head 与 Issue 标签；只有新 SHA 已推送、PR 仍绑定该分支、Issue 回到 `status:pr-opened` 才算完成。客户端非零退出、SHA 未变化、远端/PR 不一致或核验失败时保留现场并迁移 `status:agent-blocked`。
- 测试失败、pending、未知 check、非 Agent 分支、head 变化、mergeState 非 CLEAN 或存在修改意见的 PR 一律跳过；扫描是只读幂等操作，重复轮询无副作用。扫描链路读取失败时整轮 fail closed（不领取新 Issue），因为无法证明没有可续修或可合并的 PR。
- 所有网络输入（gh JSON）都严格校验 shape/type，非法形状按条件不满足处理或 fail closed；脚本不读取、不打印、不落盘任何 token。
- 本机定时执行的落地方式是 macOS LaunchAgent：`node scripts/local-agent-launchd.mjs install` 渲染 `scripts/launchd/com.sellyond.agent-run.plist.template`（`StartInterval=300`，不内嵌任何凭证）并加载。`ProgramArguments` 直接用绝对路径 node 执行 `scripts/local-agent-runner.mjs`，不经过 shell、不加载用户启动文件；launchd 默认环境没有 nvm PATH，依赖工具（node/pnpm/gh/pi）的目录在安装时解析并以最小 `PATH` 通过 `EnvironmentVariables` 显式注入，任一依赖缺失时 fail closed 拒绝安装。`status` 查看加载状态；`uninstall` 卸载。disabled/未加载时计划任务完全不运行、无任何副作用；重新加载后从当前真实状态重新扫描，幂等无重放风险。安装、日志位置与排障详见 `docs/runbooks/lan-ci-runner.md` 第 14 节。

## 8. 用户介入边界

用户只处理以下事项：

- 产品规则和优先级取舍。
- 新服务、权限边界或凭证的授权配置。
- 需要人工覆盖质量门禁、处理分支保护例外或进行其他风险判断的事项。

以下事项必须由 Agent 通过共享系统自行完成：

- DSH 测试结果到开发 Issue 的创建和更新。
- 开发 Agent 的认领、阻塞说明、PR 链接和测试证据。
- DSH 的复测请求、结论和 Issue 状态更新。
- Agent 之间的补充说明、复现确认和状态查询。
