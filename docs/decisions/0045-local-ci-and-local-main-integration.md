# ADR 0045：本机 CI 与本地 main 集成

> 状态说明：本 ADR 中的 200 固定 main 服务、分支临时服务和本地 PostgreSQL 约束继续有效。Worker E2E/build 步骤已由 Accepted [ADR 0054](0054-local-node-postgres-only-runtime.md) 移除。功能分支推送、PR QA 闭环由 ADR 0053 取代；VM 隔离仍由 ADR 0046 约束。

- 状态：部分由 [ADR 0046](0046-isolated-vm-for-local-ci.md) 与 [ADR 0053](0053-github-pr-qa-repair-loop.md) 取代；固定端口、本地 PostgreSQL 与 200 开发环境规则继续有效。
- 日期：2026-12-06
- 关联：[ADR 0041](0041-lan-only-ci-execution.md)、[ADR 0044](0044-local-postgres-development-and-test.md)、[AGENTS.md](../../AGENTS.md)、[200 服务器迁移记录](../runbooks/new-lan-ci-server.md)
- 取代范围：停止使用 GitHub Actions、LAN JIT Runner、服务器 Dispatcher/Health token 和远端 PR Check 作为开发测试与集成门禁；预发/生产打包部署暂不在本 ADR 范围内。

## 背景与问题

项目所有者调整了发布架构：200 是本地开发、测试和集成环境；开发者需要在同一台服务器上持续访问稳定的 main 服务，并能在功能分支启动互不冲突的临时服务。GitHub 只承担仓库托管，功能分支不推送远端，避免远端堆积短期分支。预发和正式环境的打包、发布流程另行设计。

原 ADR 0041 规定 GitHub Actions 负责任务队列并由 200 上的 JIT Runner 执行 CI，另有 Dispatcher、Health timer 和专用 token。该链路与新决定不一致，也把开发测试绑定到不再需要的远端调度服务。

## 考虑过的选项

1. 保留 GitHub Actions/自托管 JIT Runner：增加 GitHub API token、VM 和调度器维护，不符合“本地 CI、GitHub 仅托管仓库”的决定。
2. 所有服务都固定端口：功能分支会与 main 和其他分支争抢端口，无法稳定并行开发。
3. main 使用固定端口，功能分支自动分配 loopback 临时端口：main 保持可访问；分支服务彼此隔离，测试结束后随进程退出释放端口。

## 决策

1. 开发服务由 200 上的 `developer` 用户直接运行。自动化测试、类型检查、lint、构建及真实 E2E 由 `developer` 启动的一次性本地 KVM VM 执行；具体隔离、资源和 guestfwd 边界见 Accepted [ADR 0046](0046-isolated-vm-for-local-ci.md)。CI 仅连接该机 loopback 上专用 `sellyond_dev_test` PostgreSQL，只使用合成测试数据。
2. 本地 `main` 使用固定 Web `5173`、API `8787` 端口。`pnpm dev:main` 启动并监测两个服务，Web 可从服务器网络接口访问，API 只监听 loopback 并由 Web 代理请求。
3. 功能分支使用 `pnpm dev:branch` 启动独立服务；Web/API 端口由操作系统临时分配，服务仅代理到该分支自己的 API。分支从本地 main/worktree 元数据加载同一私有 `.env.local`，不复制或输出连接串。
4. `pnpm ci:local` 在当前本地分支依次执行锁文件依赖安装、自动化契约、Server 单元测试、类型检查、lint、构建、请求级 PostgreSQL 检查、Chromium 安装和带共享锁的真实 E2E。任一步失败立即退出，不执行 Git 操作。
5. 功能分支在本机完成 CI 后合并到本地 `main`；项目所有者通过固定 main 服务做人工验收。只有所有者验收后，才推送本地 `main` 到 GitHub；不推送功能分支、不以 GitHub Actions、PR Check、Issue 标签或远端自动合并作为本地验收的替代。
6. GitHub Actions 工作流、LAN JIT Runner、服务器 Dispatcher/Health 服务及相应 PAT 不属于当前开发/测试流程，不得启用或读取。已存在的凭证由项目所有者决定是否撤销；无需为本 ADR 新建任何 token。
7. 预发和正式环境的打包、验证、部署及其凭证稍后另行形成决策和脚本，本 ADR 不连接或配置这些环境。

## 理由

- 本机 CI 与开发服务共用同一真实 PostgreSQL 和依赖环境，减少远端调度层造成的状态差异。
- 固定 main 地址让项目所有者可以持续验证；临时分支端口隔离 main 和其他工作区。
- 仅推送验收后的 main，可减少 GitHub 上短期分支和远端自动化凭证。

## 影响、安全与迁移

- 200 宿主的开发服务与 CI 启动器身份固定为 `developer`；CI 要求该用户有 KVM 权限，但不要求 `ci-runner`、GitHub PAT 或 `sudo` 参与日常流程。
- 本地 `.env.local` 只从本地 main checkout 加载；任何连接目标不是 loopback 专用测试库时，本地启动和 CI 必须 fail closed。
- main Web 端口可在服务器网络接口访问；API 绑定 loopback，由 Web 反向代理；功能分支 Web 使用临时端口，API 同样绑定 loopback。
- 旧 ADR 0041、LAN CI runbook、Actions workflow 和 `ops/ci` JIT 实现保留为迁移历史/待清理资产，不代表当前启用状态。需要避免它们继续触发作业或误导日常操作。
- `ci-runner` 及旧 CI PAT 文件不参与新流程；项目所有者可在 GitHub 撤销旧 token，并在确认无其他依赖后清理私有文件。
- 本 ADR 不改变应用身份、组织租户授权、审计、数据保留和生产安全边界。
