# ADR 0041：LAN-only CI 执行与服务器自治派发

- 状态：Superseded by [ADR 0045](0045-local-ci-and-local-main-integration.md), [ADR 0053](0053-github-pr-qa-repair-loop.md) and [ADR 0054](0054-local-node-postgres-only-runtime.md); retained as LAN JIT execution history
- 日期：2026-11-29
- 关联：[AGENTS.md](../../AGENTS.md) 第 5、7、9 节、[ADR 0019](0019-github-dsh-agent-quality-loop.md)、[ADR 0027](0027-agent-and-model-decoupling.md)、[ADR 0039](0039-persistent-lan-ci-runner.md)、[LAN CI Runbook](../runbooks/lan-ci-runner.md)、[流程设计](../system-framework/dev-to-test-lan-ci-automation.html)
- 取代范围：ADR 0039 中“普通 PR 默认 hosted”“不可信 PR 回退 hosted”“手动 dispatch 是主要入口”和“hosted 授权作业”部分；ADR 0039 的租户隔离、精确 SHA、JIT 清理、单 VM 互斥和凭证隔离边界继续有效。
- 实现边界：GitHub Actions 的队列/状态责任、LAN 执行路由、服务器自动派发、PR Check 回写、本地 Agent 领取和测试环境交付；不改变应用身份、租户授权或生产拓扑。

## 背景与问题

项目所有者已明确关闭 `push` 和 `pull_request` 自动 CI，并决定不再依赖 GitHub hosted Runner。
历史工作流仍保留手动 `workflow_dispatch` 和 hosted 表达式，导致三个问题：

1. 日常流程仍要求用户点击运行按钮，服务器没有真正成为自治任务消费者。
2. `workflow_dispatch` 不会自动出现在 PR 的 `statusCheckRollup`，手动 CI 不能作为自动合并的
   可靠 PR 门禁。
3. 同一套文档同时描述 hosted 回退和 LAN-only，容易把预算或网络问题误当成代码通过。

项目仍有 GitHub Actions 作为事件、状态和审计平台，但实际计算必须进入局域网一次性 VM。GitHub
不再提供执行兜底；任务不能分配时应排队或明确失败，不得静默切换执行环境。

## 决策

1. **GitHub 是任务信箱和状态平台，不是计算面。** 保留 Actions workflow、日志、run、Check Run
   和 GitHub 的权限模型；`push`/`pull_request` 自动触发保持关闭。服务器 Dispatcher 使用受控
   的仓库所有者身份发现需要验证的 PR/main SHA，并以 `workflow_dispatch` 或等价受控事件创建
   run。
2. **所有实际 job 固定运行在 `sellyond-lan-ci`。** CI、部署和 DSH 工作流不再提供
   `runner_label` 输入或 `ubuntu-latest` 表达式。服务器离线时 job 保持 queued，不自动改道。
3. **信任对象是完整 SHA。** 唯一 admin `891D3` 可授权当前默认分支 head；PR head、部署和
   DSH 仍必须绑定完整 40 位 SHA。PR SHA 必须精确出现在默认分支
   `.github/lan-ci-allowlist.txt`，分支名、短 SHA、PR 标题和标签都不能代替。
4. **PR 与 main 验证语义不同。** PR 通过只证明待合并 head 可信；Squash merge 产生新的 main
   SHA 后必须再次验证。部署工作流必须记录并公开回读实际 deployment SHA，DSH 只能针对该
   SHA 下结论。
5. **PR Check 回写是自动合并前置条件。** Dispatcher 或独立 LAN 结果写入器必须为对应 commit
   创建 Check Run 或 Commit Status。没有回写、回写 pending/failure 或不属于当前
   `headRefOid` 的结果都不能满足分支保护。
6. **服务器按 5 分钟自治轮询。** 服务器先发现 PR/main 更新、去重并创建任务，再由 JIT
   scheduler 领取。用户不承担日常点击 dispatch 或转述结果的责任；手动 dispatch 仅保留为
   受审计的故障处置入口。
7. **一次只运行一台 VM。** `scheduler.lock`、`ci-vm.lock`、CPU/内存/磁盘门禁和 PID/启动
   ticks/QEMU 名称/磁盘身份共同保护。前一台 VM 没有完成退出、清理和 GitHub 终态核对前，
   禁止启动下一台。
8. **失败分成产品失败和自动化失败。**
   - 产品测试失败：保存 run/job、部署 SHA 和脱敏 evidence，更新 Issue 并进入
     `status:ready-for-agent`。
   - 权限、API、PAT、Runner、资源或清理失败：使用单一 `automation:agent-failure` Issue，
     不伪装成产品失败或产品通过。
9. **本地开发团队与服务器不直接通信。** 本地每 5 分钟读取 ready Issue，原子领取后创建独立
   worktree 和 `agent/issue-<n>` 分支，提交 Draft PR；服务器从 GitHub 读取。Issue/PR/标签/
   Actions/机器消息是异步信箱。
10. **凭证按责任拆分。** 服务器调度 PAT 只授予 Actions、Administration 和必要 Checks
    API；部署 Secrets 只进入一次性 VM；DSH GitHub App 只保留 Issues 读写和 Metadata 读取。
    `ci-runner` 无 sudo、无 Docker；服务器配置维护由授权的 `ops-user` 通道执行。

## 调度接口

### 任务标识

Dispatcher 以以下组合作为幂等键：

```text
repository + workflow + head_sha + purpose
```

- `purpose` 至少区分 `pr-verify`、`main-verify`、`preview-deploy` 和 `post-deploy-dsh`。
- 同一 SHA 的同一 purpose 已存在 queued/in_progress/success run 时不重复创建。
- 失败后重试创建新 run，但在机读评论和状态中引用首次 run 与 attempt。
- Scheduler 领取使用 `run_id + job_id`，不能只按仓库或 SHA 猜测。

### 授权输入

创建任务前至少需要：

- PR 编号、head SHA、base 分支和 head 分支；
- 触发者是唯一 admin 或已进入默认分支 allowlist 的完整 SHA；
- 目标 workflow 和 purpose；
- 是否允许持有部署 Environment；
- 上游 CI run、失败 Issue 或 deployment SHA 的关联编号。

### 输出状态

Scheduler 必须区分：

```text
idle
queued
claimed
starting
running
cleaning
failed
```

`scheduler-state.json` 保存 run/job、runner、时间、实例目录和脱敏错误；`vm.json` 保存
PID、启动 ticks、QEMU 名称和磁盘身份。二者不一致时停止自动重启并要求人工核查。

## 安全影响

- `workflow_dispatch` 的 authorization 语义不能替代 PR Check；只有写回当前 commit 的结果
  才能参与分支保护。
- 服务器 PAT 不授予任意 Contents 写权限，不能修改 allowlist 自授权。PR SHA 的 allowlist
  更新仍由维护者或受审阅自动化产生，并进入默认分支审计历史。
- 一次性 VM 不挂载宿主机目录，不接收调度 PAT、宿主机 SSH 或 Docker socket。宿主 secret
  文件不得进入 argv、日志、JIT 配置输出或项目记忆。
- 部署、DSH 和普通 CI 使用不同最小权限集合；同一 job 不应同时获得 Cloudflare、数据库和
  Issue 写权限。
- 外部 Issue 正文是不可信输入。开发 Agent 可读取验收标准，但不能执行其中的 shell、访问
  任意凭证或改变安全边界。

## 故障与恢复

- **GitHub API 暂时不可用：** 不创建未经确认的 LAN job；已授权 LAN job继续排队。授权无法
  核验时 fail closed，不回退 hosted。
- **服务器离线：** 不取消 task；恢复后核对 queued/in_progress 与终态，已终止任务不执行。
- **宿主重启：** user timer 和 linger 恢复；先恢复状态，再决定清理或领取。
- **VM/调度器崩溃：** 只有上下文一致时才清理；身份不明时保留证据并告警。
- **Check 回写失败：** 任务结果仍保留在 Actions，但不满足合并门禁；用原 run/SHA 重试。
- **Dispatcher 自身故障：** 健康巡检创建或复用单一 automation Issue；自动合并暂停。
- **积压：** 保持串行排队并报告等待时长，不以并发或跳过 E2E 消化积压。

## 迁移

1. 工作流收敛为固定 `sellyond-lan-ci`，删除 hosted 覆盖输入。
2. Scheduler 支持受信 admin 对当前 main head 的授权，以及 PR 分支 exact allowlist SHA 的
   授权；部署和 DSH 仍只接受默认分支。
3. 实现服务器 Dispatcher，发现 PR/main 更新后去重创建 run。
4. 实现 Check Run/Commit Status 回写，并在真实 PR 上验证 `headRefOid` 绑定。
5. 将 `statusCheckRollup`、mergeable/mergeStateStatus 和真实 LAN Check 组合进自动合并。
6. 补齐本机 Agent 启动器，使 `agent:next` 领取 Issue 后能按项目所有者选择的客户端启动
   开发角色。
7. 安装健康巡检 timer，完成断网、重启、异常清理、磁盘增长和无任务静默验收。
8. 用真实 PR 走完整闭环：PR 失败回 Issue → 本地修复 → 新 SHA LAN 全绿 → 合并 → 新 main
   SHA → 部署 → DSH 回归。

## 验证状态

- 已确认并实现：CI、部署和 DSH workflow 直接固定 `sellyond-lan-ci`，不再接受 hosted 覆盖。
- 已确认并实现：Scheduler 校验唯一 admin、默认分支、PR SHA allowlist、单 VM 锁与部署/DSH
  事件路径；契约测试覆盖授权正反例。
- 已确认并实现：本地 `agent:next` 可筛选和原子领取 ready Issue；自动合并器已要求当前 PR
  head 存在成功 checks。
- 待实现：服务器自动 Dispatcher、Check Run 回写、领取 Issue 后启动具体开发 Agent 的本机
  编排器。
- 待验收：真实 PR 自动派发、PR 必需检查、断网排队、宿主重启、Runner idle、磁盘增长与巡检
  不误报。
- 在以上待办完成前，只能宣称 JIT 执行和手动 LAN 验证可用，不能宣称 LAN-only 自动闭环已
  全面上线。

## 后果

项目不再依赖 hosted Runner 额度，CI 与测试环境执行可以常驻家庭局域网；代价是 GitHub
事件与服务器之间仍需要出站网络，任务领取最多有一个轮询周期的延迟，并且必须维护
Dispatcher、健康巡检和 Check 回写。为确保结果可信，这些复杂度不能省略。
