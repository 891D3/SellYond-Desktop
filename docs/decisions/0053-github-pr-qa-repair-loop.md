# ADR 0053：GitHub PR QA 与修复闭环

- 状态：Accepted
- 日期：2026-12-07
- 取代：ADR 0045 中“功能分支仅本地存在、合入本地 main 后由所有者验收再推送”的集成流程；不改变 ADR 0046 的一次性 KVM VM 隔离和资源配置。

## 背景与问题

项目所有者希望 QA 通过 GitHub 复核每次开发变更，并让 QA 发现的问题进入自动修复和复测闭环。项目所有者不参与每个 Issue 的修复、复测或合并过程。200 服务器仍是唯一开发/测试执行环境；GitHub 负责 PR、Issue、状态与审计，不运行代码或测试。

## 考虑过的选项

1. 继续本地合入 main 后再推送：QA 看不到待测分支，问题不能以 PR SHA 为单位闭环。
2. 启用 GitHub Actions 执行 CI/QA：与 200 本地执行及 VM 隔离目标冲突，并扩大仓库凭证和云端执行边界。
3. 让 200 上受控协调器消费 PR，并在一次性 VM 中对精确 SHA 执行 CI 和独立 QA：GitHub 保留协作和审计能力，代码执行留在 200。

## 决策

1. 功能开发在独立 worktree/分支完成。开发 Agent 可先运行本地 `pnpm ci:local` 作为提交前检查，再把功能分支推送到 GitHub 并创建 Draft PR；不先合入本地 main。PR 是 QA、修复和最终集成的交付单位，修复完成后删除远端短期分支。
2. 200 上的受信任协调器轮询 PR，取得完整 40 位 head SHA，并对该 SHA 创建不可变源码输入。权威 `pnpm ci:local` 和独立 QA 均在一次性 KVM VM 中运行。VM 的资源、合成数据库边界、GitHub 凭证隔离和清理要求继续遵循 ADR 0046。CI/QA 为访问本机 PostgreSQL 测试库，可以从 200 宿主 `.env.local` 读取 `DATABASE_URL`；宿主必须校验其仅指向 loopback 的 `sellyond_dev_test` 数据库/角色，再通过 guestfwd 和本轮一次性 0600 seed 传入 VM。VM 仅获得该测试库连接凭证；任何 GitHub App、SSH、部署或其他主机凭证都不得进入 VM。
3. CI 与 QA 分别把结果写到被测 PR 的精确 head SHA。只有最新 head SHA 的必需 CI、QA 状态均成功，PR 可合并且没有待处理 QA 缺陷时，自动化才可将 PR 标记 Ready 并以 Squash 合入 GitHub `main`。head SHA 变化后，旧结果不再满足门禁，必须对新 SHA 重新验证。状态写入或 SHA 核验失败时 fail closed，不合并。
4. 独立 QA 角色维护版本化测试章程，负责复现、去重、严重级别、Issue 创建/更新、验收标准和回归关闭。Issue 报告记录环境、测试 SHA、复现步骤、期望/实际结果和证据；新执行证据记录 200 CI/QA 任务标识及对应 SHA，不依赖 GitHub Actions。
5. QA 发现的问题链接到所属 PR。开发 Agent 从该 PR 的当前 head SHA 创建/更新修复 worktree，并把修复提交推回同一 PR 分支；每次更新均触发新 SHA 的 CI 与 QA。开发 Agent 不关闭 QA Issue。只有 QA 复测通过后才标记 verified 并关闭 Issue。复现失败或基础设施故障应附证据并交由 QA/维护者判断，不得伪装成通过。
6. 合并成功后，200 的同步器把 GitHub `main` 快进同步到本地 canonical checkout，再重启或更新固定 main 服务并核对 SHA/健康。若本地出现非预期提交或状态无法证明快进安全，停止自动同步并报告阻塞，不重置或覆盖本地改动。
7. GitHub Actions 不启用；不得恢复旧 JIT Runner、Actions workflow 或部署后自动发布链。GitHub 是代码评审、Issue 协作、精确 SHA 状态和合并门禁的控制平面；200 是代码执行与测试平面。预发/正式打包部署另行决策。
8. 旧 `/opt/sellyond-actions-runner/github-token`、`/opt/sellyond-dispatcher/github-token`、`/home/sellyond-runner/.config/sellyond-lan-ci/health-token` 属于旧架构，不能未经权限复核直接复用。尤其不得把带 Administration 写权限的身份授予新协调器。新身份按 CI 状态写入、QA Issue 管理、开发 PR 分支写入分别配置最小权限；不同角色凭证隔离、可撤销、不可互相替代。凭证内容不得进入仓库、日志或 VM。

## 理由

- PR 和精确 head SHA 让 QA 能验证实际待合并代码，修复及复测始终围绕同一交付单元闭环。
- 200 本地协调与一次性 VM 保留已有代码执行隔离，不把未经审查的 PR 代码或密钥交给 GitHub-hosted runner。
- 独立 QA 继续拥有测试结论和 Issue 生命周期；开发 Agent 负责修复；所有者无需做人肉消息中继或逐条复测。

## 影响、安全与迁移

- 本 ADR 只接受目标流程，不表示相关轮询器、QA 客户端、Check/Status 写入器、自动合并器、main 同步器或新凭证已经部署。启用前必须分别实现并在 200 验证故障关闭行为。
- GitHub 分支规则须要求精确 SHA 的 CI 与 QA 两项状态；禁止管理员绕过、强推 main 和未经门禁的合并。具体状态名、App 权限、轮询幂等、租约、重试/超时、审计及并发策略属于实施前必须明确的细节。
- Issue、PR 描述、提交、源码和测试输出均为不可信输入。PR 代码只能在一次性 VM 中运行；VM 无 GitHub、SSH、部署凭证或宿主文件系统访问。为运行真实 E2E，VM 可读取经宿主严格校验的专用本机合成测试库 `DATABASE_URL`；该角色/数据库不得存放真实用户、店铺或生产数据。任何其他宿主凭证不得注入。
- 自动修复 Agent 只能更新获分配 PR 的工作分支；不能推送或强推 `main`，不能更改保护规则，不能关闭 QA Issue。
- ADR 0045 继续约束 200 固定 main 服务、分支临时服务及本地 PostgreSQL；其中本地合入/所有者逐条验收/验收后推送规则由本 ADR 取代。ADR 0046 继续约束 VM 执行环境。
