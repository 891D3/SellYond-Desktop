# ADR 0046：本地 CI 在一次性 VM 中隔离运行

- 状态：Accepted
- 日期：2026-12-06
- 关联：[ADR 0044](0044-local-postgres-development-and-test.md)、[ADR 0045](0045-local-ci-and-local-main-integration.md)、[200 服务器迁移记录](../runbooks/new-lan-ci-server.md)
- Worker/Hyperdrive 相关 CI 步骤由 Accepted [ADR 0054](0054-local-node-postgres-only-runtime.md) 取代。
- 取代范围：替代 ADR 0045 中“本地 CI 与 E2E 在宿主机直接运行”的执行隔离部分；本地分支/main 工作流、GitHub 仅托管仓库及人工验收后推送的约定继续有效。

## 背景与问题

项目所有者希望在 200 上继续使用本地 CI，同时通过 VM 隔离浏览器、构建脚本、测试进程与依赖安装，降低自动化任务影响宿主开发环境的可能性。200 已具备 KVM/QEMU；旧 LAN CI 也验证过一次性 VM 的启动、guestfwd 数据库通道及 SCRAM 认证，但其 GitHub JIT Runner、Scheduler、Dispatcher、Health 和 PAT 链路不再使用。

## 考虑过的选项

1. 在宿主机运行 E2E/CI：启动快，但自动化进程直接共享宿主 Node 运行时、依赖目录与进程空间。
2. 每次 `pnpm ci:local` 创建一次性本地 KVM VM：复用只读工具模板，工作磁盘按次创建；结束后关停并删除该次 overlay、seed 和源码包。
3. 常驻 VM：可保留依赖缓存，但会常驻占用内存/CPU，并需要维护 VM 生命周期。

## 决策

1. `pnpm dev:main` 和 `pnpm dev:branch` 仍在宿主机由 `developer` 启动，供日常开发和项目所有者人工验收；它们不在 VM 中。
2. `pnpm ci:local` 在 200 上启动一个一次性 KVM VM，并在 VM 内运行依赖安装、自动化契约与 Server 单元测试、类型检查、lint、应用构建、PostgreSQL 请求检查、Chromium 安装和完整 Playwright E2E。VM 启动、准备或验证失败时不得回退到宿主机执行。
3. VM 默认资源为 8 vCPU、8192 MiB RAM、16 GiB 写时工作盘 overlay。可通过本地 `SELLYOND_CI_VM_CPUS` 和 `SELLYOND_CI_VM_MEMORY_MIB` 上调资源；启动前必须检查 KVM 权限、CPU、VM 内存加至少 5120 MiB 宿主余量，以及磁盘余量，资源不足时拒绝启动。
4. VM 仅接收当前工作区的源码归档；归档排除 `.env.local`、其他 `.env` 私密文件、`node_modules`、`.git`、测试产物和 VM 运行目录。VM 不接收 GitHub token、部署凭证、SSH 私钥或宿主环境变量。
5. 本地 PostgreSQL 仍运行在宿主机，但 VM 只能经 QEMU `guestfwd` 访问 200 loopback 的 `sellyond_dev_test` 数据库/角色。宿主连接串经一次性权限受限 cloud-init seed 传入 guest，guest 启动时写入属主为 CI 用户、权限 0600 的 `/tmp` 文件，并在使用前删除；终端和日志不得输出连接串或密码。guest 映射地址不是公网或远程数据库，CI 仅对此 guestfwd 通道显式关闭 PostgreSQL TLS；不改变生产 TLS 配置。
6. 依赖与 Chromium 下载使用国内镜像直连，清除 HTTP(S)/ALL proxy 环境变量。CI 串行使用 E2E 锁；同一时刻只允许此流程启动的一台 VM。
7. `.local-ci/cache.qcow2` 保留 pnpm 内容寻址包缓存与 Playwright 浏览器缓存，供一次性 VM 复用；缓存盘不含源码、数据库连接串或 GitHub/部署凭证。每轮源码和 node_modules 仍只存在于临时工作盘。
8. GitHub Actions、JIT Runner、Dispatcher、Health、GitHub PAT、PR Check 和自动合并仍不属于本地 CI。VM 任务只在本机输出结果，不访问 GitHub API。
9. 所有者仍需在宿主机固定 main 服务完成人工验收；确认后才可推送本地 main。

## 理由

- 一次性 guest 为构建、浏览器、测试工具和临时依赖提供独立进程与磁盘环境，退出后不保留 VM 工作盘。
- 使用本机 PostgreSQL 的专用合成测试库，避免将本地验证重新引入远程数据库、GitHub runner 或云服务。
- 固定 main 服务始终留在宿主机，不因 CI VM 生命周期中断项目所有者的人工验收入口。

## 影响、安全与迁移

- 每次 CI 会增加 VM 启动时间；模板缓存操作系统和基础工具，独立缓存盘保留国内镜像下载的包与浏览器，不保存项目凭证或工作区。
- VM 通过 NAT 访问国内依赖镜像；guestfwd 仅额外开放到指定测试库的数据库协议通道，不映射宿主目录或 Docker socket。
- VM 隔离不能替代测试库租户隔离；E2E 仍仅使用合成账号、组织和数据。
- 若资源不足、VM 无法启动、数据库转发失败或清理状态无法确认，CI 明确失败并保留必要诊断，不回退宿主机、不启动第二台 VM。
- 旧 ADR 0045 保留其工作流与 GitHub 托管边界；执行隔离由本 ADR 更新。
