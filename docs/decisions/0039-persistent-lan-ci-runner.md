# ADR 0039：局域网可信 CI 门禁与服务器自治 JIT 调度

- 状态：Superseded for GitHub Actions/JIT Runner deployment by [ADR 0045](0045-local-ci-and-local-main-integration.md), [ADR 0053](0053-github-pr-qa-repair-loop.md) and [ADR 0054](0054-local-node-postgres-only-runtime.md); retained for reusable SHA, isolation and cleanup constraints
- 日期：2026-11-28
- 取代关系：执行路由、GitHub Actions、JIT 注册与 hosted 回退方案已退出当前运行路径；本文的精确 SHA、单 VM 互斥、临时环境清理和凭证隔离原则仅在与 ADR 0045/0053/0054 一致时继续参考。
- 关联：[AGENTS.md](../../AGENTS.md) 第 5、7、9 节、[ADR 0019](0019-github-dsh-agent-quality-loop.md)、[ADR 0027](0027-agent-and-model-decoupling.md)、[局域网 CI Runbook](../runbooks/lan-ci-runner.md)
- 实现边界：可信调度、执行环境和运维责任；不改变应用身份、租户授权或生产部署拓扑。

## 背景与问题

SellYond 的真实 E2E 需要 PostgreSQL、Playwright、Chromium 和仓库 Secrets。GitHub 托管 Runner
适合作为普通 PR 的默认环境，但局域网服务器已有可用资源，且用户不接受由 Mac 常驻承担
CI 基础设施。另一方面，self-hosted Runner 会持续接收仓库 Secrets；一旦不可信 fork PR 被
路由到该 Runner，攻击者即可通过测试代码读取 Secret 或攻击所在网络。

历史上采用过两种手工入口：手动 dispatch 选择 Runner，以及 PR 添加 `ci:lan-runner` 标签后
配合单任务 JIT VM。标签本身只表达维护者意图，不是可信证明；单任务 JIT 注册也不等于 VM
是一次性的。因此需要把“谁可信”“代码是否已审查”“任务在哪个环境执行”“服务器如何自主
领取任务”分开决策。

本 ADR 中的常驻 Runner 指持续在线、接收任务的 GitHub Runner；服务器自治 JIT 指服务器上的
定时调度器按需创建一次性 KVM VM，VM 内 Runner 消费一个任务后退出并销毁。两者都依赖
局域网服务器在线，但凭证暴露窗口和资源占用方式不同。

## 考虑过的方案

### A. 普通 PR 全部使用 GitHub 托管 Runner

- 优点：无需维护局域网服务器，环境由 GitHub 管理，不可信 fork 不会接触自有网络。
- 缺点：真实 E2E 时长和 hosted Runner 预算受外部配额影响；无法使用已批准的局域网资源。
- 适用：继续作为普通 PR 的默认执行方式，不承担自治 LAN 任务。

### B. Mac 常驻轮询或常驻 self-hosted Runner

- 优点：实现直接，服务器或服务启动后可立即接收任务。
- 缺点：与用户“不依赖 Mac 常驻”的要求冲突；Runner 长期在线扩大 Secrets 暴露窗口；
  常驻 VM 与 JIT VM 同时运行会争抢宿主机资源。
- 结论：不作为本次主方案。常驻 Runner 仅保留为后续可选项，启用前必须重新审查安全边界
  和资源互斥，不能把它写成已部署或已验收。

### C. 服务器定时自治调度 + 每任务一次性 JIT VM

- 服务器每 5 分钟查询已获授权的 LAN 任务；`flock` 保证同一宿主机最多一台任务 VM。
- 启动前检查 CPU、内存、磁盘、KVM 和模板；资源不足或已有 VM 时跳过本轮，不强行超卖。
- 为任务生成一次性 Runner 配置，启动独立写时磁盘和临时 SSH 密钥，执行 `Verify`。
- 记录 runner、run、job、head SHA、状态和时间；任务结束后清理 VM、磁盘、密钥和注册信息。
- systemd timer 负责调度，linger 保证维护者退出登录后服务仍可运行；Mac 仅负责联网时观察。
- 优点：服务器自治、凭证只在单任务 VM 内短暂存在、失败后可重试、最多一台 VM、无需 Mac。
- 代价：任务领取和启动存在最长约一个轮询周期的延迟；服务器离线时任务继续在 GitHub 排队；
  需要维护调度器、模板、告警和恢复流程。

## 决策

1. **主方案采用 C：服务器自治 JIT 调度。** 常驻 Runner 不纳入本次实施；如未来启用，必须先
   停止 JIT 调度器并确认没有任务 VM，再单独记录决策和验收结果。
2. **普通 PR 默认 `ubuntu-latest`。** `push`、`workflow_call` 和未显式请求 LAN 的 dispatch
   同样使用 hosted Runner。PR 并发按 PR 编号隔离，仅 PR 新提交取消旧 PR run，不设置全局组。
3. **可信 PR 必须同时满足以下条件才输出 `sellyond-lan-ci`：**
   - 仓库精确等于 `891D3/SellYond`，事件为 `pull_request`；
   - PR head repo 与仓库相同，原生 actor 等于 PR 作者，作者不是 Bot；
   - PR 带 `ci:lan-runner` 标签，且该标签由维护者添加；
   - 当前 job 的 `GITHUB_TOKEN` 可查询并确认作者具有 `admin`、`maintain` 或 `write` 权限；
   - head 是完整 40 位 commit SHA，并精确存在于**默认分支**的
     `.github/lan-ci-allowlist.txt`。
4. **allowlist 是代码审查记录，不是作者名清单。** 文件按行保存已审查提交的完整 SHA，空行和
   `#` 注释行忽略。新增提交必须先审查代码、测试和依赖变更，再由维护者提交 allowlist 更新；
   推送新 head 后旧 SHA 自动失效。PR 修改自己分支上的 allowlist 不影响当前授权。文件缺失、
   空内容、非法 Base64、非法 UTF-8 或非法行均 fail closed，不忽略错误后继续授权。
5. **两类失败必须区分：**
   - 不可信 PR（fork、非维护者、未知 SHA、actor 不匹配、未知仓库）明确输出 hosted，
     不进入 LAN 等待队列，也不生成基础设施告警；
   - 本地条件已满足可信候选，但权限、默认分支或 allowlist API 无法确认时，授权作业明确
     失败，不输出 LAN，也不回退 hosted；由现有故障登记流程创建或复用单一
     `automation:agent-failure` Issue；hosted 作业未启动步骤的超时/无法分配只能由 GitHub 或
     服务器外部巡检发现。
6. **授权作业与执行作业分离。** 仅显式请求 LAN 的 PR/dispatch 在 `ubuntu-latest` 运行 2 分钟
   授权作业，不执行 PR head 代码、不注入业务 Secrets；它只检出 PR base SHA/其他事件
   `github.sha` 的受信 reporter 且不持久化凭证，`Verify` 只消费其输出。授权步骤失败时
   `Verify` 跳过，不能把基础设施故障伪装成 hosted 通过。授权作业的 Issues 写权限仅用于
   登记故障，Verify 不持有该权限；步骤启动前的 hosted 故障由外部巡检负责。
7. **手动 dispatch 仅限仓库维护者。** 只有 `GITHUB_ACTOR` 经 API 确认有写权限且输入精确等于
   `sellyond-lan-ci` 时才允许 LAN；其他字符串回退 hosted。dispatch 不出现在 PR 分支保护检查
   列表中，不能替代真实 PR 验收。
8. **服务器离线不自动改道。** 已授权的 LAN `Verify` 保持 GitHub `queued` / `waiting` 状态，
   由服务器恢复后的下一轮调度领取；巡检只告警，不修改工作流或切换 Runner。
9. **Verify 硬超时为 45 分钟。** 61 个 E2E 已约 18.4 分钟，余量用于依赖安装、下载和用例
   增长；用例增长不能成为取消硬上限的理由。LAN 的 15 秒 E2E 断言和 60 秒媒体请求超时保留，
   hosted 保持原默认断言和 30 秒媒体超时。

## 安全影响

- self-hosted Runner 不得接收不可信 fork PR；可信门禁是路由前置条件，Runner group/label
  的访问范围是第二层防护，不能替代代码级校验。
- `ci:lan-runner` 标签、作者显示名、PR 标题和分支名都不能单独授权。必须使用服务端可验证的
  actor、仓库权限、head repo 和精确 head SHA。
- JIT VM 不挂载宿主机目录；宿主机调度账号无 sudo、无 Docker socket 权限，只加入 `kvm`。
  VM 内临时 sudo 随 VM 销毁，模板不保存 Runner 注册信息或 SSH 授权。
- JIT 配置通过 SSH 标准输入或权限 `0600` 文件传递，不进入命令行参数、日志或 shell 历史。
  任务结束后 `.runner`、`.credentials`、工作目录、临时密钥和实例磁盘必须清理。
- 服务器 GitHub token 使用仅限本仓库的 fine-grained PAT，最小权限为 Actions read、
  Administration write；只保存在 VM 外的服务器受保护文件中，不提交仓库。运行任务的 VM
  不需要该调度 token，只接收单次 JIT 配置和该 job 允许的 Secrets。
- 仓库 Secret 只能使用合成测试数据库和测试 OSS；Runner 所在网络不得由此获得生产数据库、
  云管理控制台或宿主机管理接口访问权。
- 内网地址、token、JIT 原始配置和客户数据不得进入 Git、Issue、日志或项目记忆。

## 资源限制与故障恢复

- 宿主机建议 4 vCPU / 8 GiB / 至少 40 GiB 可用磁盘；任务 VM 为 4 vCPU / 6 GiB。
- `flock` 单 VM 锁与启动前资源检查必须同时生效；不通过并行启动多个 JIT VM 来消化积压。
- JIT VM 与常驻 VM 严格互斥。未来启用常驻模式前必须 `stop` 调度器、等待任务结束并确认
  没有 QEMU 任务进程，不能仅停止 timer 就启动常驻 Runner。
- 服务器重启后由 systemd timer 和 linger 恢复巡检/调度；调度器先恢复状态记录，再根据
  GitHub 终态决定重试或清理，不盲目复用旧 JIT 配置。
- 断网时任务在 GitHub 排队。恢复后重新查询状态，已取消/完成的任务不启动 VM，仍排队的任务
  按原顺序领取。资源不足时保留排队并告警，不降低 VM 规格或跳过真实 E2E。
- Runner/VM 异常退出时，先取消或等待 GitHub job 终态，再回收本次资源；超过 45 分钟硬上限
  的 job 由 GitHub 终止。巡检不删除无法确认归属的进程或目录。
- 正常巡检保持静默；持续异常按固定标题创建或复用**一个** `automation:agent-failure`
  Issue，记录 run/job、脱敏错误、时间和恢复动作，不重复刷屏。
- hosted 授权作业最多 2 分钟，也存在无法分配或超时的预算风险；这属于基础设施故障，
  workflow 只能登记已启动步骤的失败；无法分配、checkout 前失败或整体超时须由 GitHub 或
  服务器外部巡检发现并登记，不得把 LAN 检查静默改成 hosted。

## 迁移与回滚

1. 先合入可信门禁、契约测试和本 ADR；在默认分支维护 allowlist。没有精确 SHA 的 PR 继续
   使用 hosted，不因标签自动进入 LAN。
2. 在服务器安装并核验模板、Runner 包、systemd 模板、调度器和巡检器；配置
   `sellyond-lan-ci` Runner group/label 和最小权限 token。
3. 启用 timer 与 linger 前，用真实 PR 验证授权成功、JIT 领取、真实 E2E、清理和断网恢复。
4. 如调度器或门禁引入故障，可暂停服务器 timer 并停止领取新任务；普通 PR 仍由 hosted
   验证。若需撤销 LAN 路由，移除维护者 allowlist 条目即可让对应 SHA 回到 hosted，不需要
   删除可信门禁代码。
5. 如需回滚到纯 hosted，暂停调度器、取消或等待已排队 LAN run、确认无任务 VM，再在后续
   受审阅变更中调整工作流。不得在有 Secrets 的任务运行时直接撤销 Runner 或删除状态目录。

## 验证状态

- 已完成：工作流 YAML 解析、门禁契约测试、45 分钟硬超时和并发/时限配置检查。
- 已完成：2026-11-27 手工 JIT 在 4 vCPU / 6 GiB VM 上完成真实 `Verify`，59/59 E2E；
  这是 JIT 执行方式的历史证据，不是自治调度器已部署的证据。
- 待完成：服务器自治调度器、systemd timer/linger、常驻备选互斥和真实 PR 端到端验收。
- 待完成：真实服务器断网恢复、宿主机重启、Runner idle、磁盘增长和巡检不误报验收。

上述待办未完成前，不得把自治 JIT 调度或常驻 Runner 写成生产可用。
