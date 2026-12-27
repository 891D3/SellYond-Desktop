# SellYond

SellYond 是面向跨境电商业务的多租户工作系统。当前阶段搭建系统框架，包含应用自有身份、组织与成员权限、审计和 MCP OAuth。开发与测试在 `127.0.0.1` 使用本机 Node.js、React/Vite 和 PostgreSQL；数据库为 loopback `127.0.0.1:5432` 上专用的 `sellyond_dev_test`，仅使用合成数据。当前路径无需 Supabase、Cloudflare Worker、Wrangler、Hyperdrive 或远程数据库凭证。GitHub 用于仓库、PR、QA Issue 和状态审计。架构边界见 Accepted [ADR 0044](docs/decisions/0044-local-postgres-development-and-test.md)、[ADR 0045](docs/decisions/0045-local-ci-and-local-main-integration.md)、[ADR 0046](docs/decisions/0046-isolated-vm-for-local-ci.md) 与 [ADR 0054](docs/decisions/0054-local-node-postgres-only-runtime.md)。

## 本地开发

在 200 仓库根目录的私有 `.env.local` 配置本机测试库：

在该文件中设置标准 PostgreSQL `DATABASE_URL`，指向 `127.0.0.1:5432/sellyond_dev_test`，并将 `DATABASE_SSL` 设为 `disable`。

不要把真实用户、店铺或生产数据放入开发/测试库。密码、会话密钥和 Ozon 加密密钥只保存在被忽略的 `.env.local`，不要写入仓库或日志。

```sh
pnpm dev:main
pnpm dev:branch
```

`pnpm dev:main` 提供固定 Web `5173` 和 Node API `8787`；`pnpm dev:branch` 为分支服务分配临时端口。API 健康检查为 `/health`，MCP Streamable HTTP 入口为 `/mcp`。

数据库只接受标准 PostgreSQL `DATABASE_URL`。应用自行实现身份、会话、组织授权、审计和 OAuth，不依赖数据库厂商的 Auth 或 Data API。仓库中 `supabase/manual/` 的现存文件是历史 PostgreSQL schema SQL 记录；目录名不表示当前需要 Supabase 服务或凭证。

## 本地 CI 与 E2E

```sh
pnpm ci:local
```

`pnpm ci:local` 和 PR 完整 SHA 的 CI 都在一次性 KVM VM 中顺序执行锁定依赖安装、自动化契约与 Server 单元测试、类型检查、lint、Node/Web 构建、数据库请求检查、Chromium 安装和真实 Playwright E2E。宿主先校验 `DATABASE_URL` 必须指向 200 loopback 的 `sellyond_dev_test` 数据库/角色，再通过 guestfwd 提供给 VM；VM 内再次校验目标。测试只使用合成数据，拒绝预发或生产数据库。VM 结束后回收本轮工作盘；E2E 只启动本机 Vite 与 Node API。

Playwright 首次运行前可执行 `pnpm exec playwright install chromium`。单项检查可运行 `pnpm test:automation`、`pnpm typecheck`、`pnpm lint`、`pnpm build`、`pnpm check:ephemeral-api`。

## GitHub 协作

GitHub 用于仓库、PR、QA Issue 与状态审计。手动运行 `pnpm ci:github:poll` 时，200 轮询器使用仅留在受信任宿主的 GitHub App 凭证访问 PR/Check API，并为 PR 当前完整 SHA 启动一次性 KVM CI；该凭证不传入 VM。轮询 timer 目前停用。日常开发、本地 CI 与 VM 数据库测试不需要 Supabase、Cloudflare 或远程数据库凭证。GitHub Actions 不运行产品 CI、部署或 E2E；预发和生产架构及打包流程仍未决定。

PR #208 的 CI 和本地 QA 通过记录对应此前应用代码 SHA `3b6f683d4d04e4694c94de7a0232cfa04a3fa212`，不代表后续文档提交 `d56dadf` 或更新后的 SHA 已验证；head SHA 改变后必须重跑。自动 QA 派发、合并门禁和合并后本地 `main` 同步仍待验收。自治轮询 timer 目前停用，因此不要把目标流程误认为已全自动运行。

更多约定见 [AGENTS.md](AGENTS.md)、[200 本地 CI runbook](docs/runbooks/new-lan-ci-server.md) 与 [项目记忆](docs/project-memory/README.md)。
