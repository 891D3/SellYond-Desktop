# SellYond 当前状态

> 由项目统筹 Agent 维护的快照，最后更新：2026-12-07。

## 阶段

系统框架 MVP 实施阶段。当前建设登录、组织与成员、Admin/Member 权限、菜单与个人配置、MCP 接入和可延展的 SaaS 基础结构；具体跨境电商业务工作流尚未开始。

## 已确认

- Web、API、MCP 主语言为 TypeScript，采用 pnpm workspace、React + Vite、Hono、MCP TypeScript SDK v2、PostgreSQL 与 Playwright。
- 200（`127.0.0.1`）开发/测试使用服务器本机 Node.js、React/Vite 与 PostgreSQL；专用测试数据库/角色是 loopback `127.0.0.1:5432/sellyond_dev_test`，仅存合成数据。当前流程不依赖 Supabase 服务或远程数据库凭证，边界见 Accepted [ADR 0044](../decisions/0044-local-postgres-development-and-test.md) 与 [ADR 0054](../decisions/0054-local-node-postgres-only-runtime.md)。应用自有身份、会话、组织授权、审计和 OAuth 见 [ADR 0018](../decisions/0018-postgres-only-application-owned-identity.md)。
- 开发 Web 可经 200 的 LAN 地址访问；API 写请求在开发环境要求 Origin 与代理转发 Host 精确匹配，生产仍严格匹配固定 `APP_ORIGIN`。见 Accepted [ADR 0051](../decisions/0051-lan-development-origin-validation.md)。
- 200 开发/测试仅使用本机 Vite、Node.js API 与 PostgreSQL；Cloudflare Worker、Hyperdrive 和 Supabase 服务均已从当前运行路径移除。应用自有身份、组织授权、审计与 MCP OAuth 继续有效。见 Accepted [ADR 0054](../decisions/0054-local-node-postgres-only-runtime.md)。预发/生产待另行决策。
- 组织角色为 Admin / Member，不设 Owner；每个组织必须有 1–3 名活跃 Admin。SystemManager 仅授予项目所有者，只管理组织启停元数据，不得读取或修改租户业务数据。
- 固定 Admin/Member 下的权限由[能力目录 v1](../system-framework/role-capability-catalog-v0.1.md)细化：Admin 核心能力受保护，Member 业务能力由 Admin 在目录内配置；能力变更服务端即时生效，并受数据库触发器保护。见 Accepted [ADR 0022](../decisions/0022-configurable-organization-roles.md)。
- 已有业务数据或审计引用的组织、成员关系和角色不得物理删除，只能停用。
- 组织资料包含名称、网站、说明与基础偏好，不包含默认语言/时区；成员首版只做列表、角色调整和停用。
- UI 唯一视觉与通用组件标准为 COSS UI，采用其官方默认样式、变体和组件组合；页面 CSS 只处理应用与业务布局。外壳信息架构保留桌面优先并支持移动端。见 [ADR 0025](../decisions/0025-coss-default-visual-system.md)。
- 登录/注册页铺满视口；桌面为品牌/表单双栏，窄屏为单栏；表单内容宽度为表单栏的 50%（桌面）/68%（窄屏），继续遵循 COSS `sm` 控件尺寸。见 Accepted [ADR 0049](../decisions/0049-auth-control-width-final-refinement.md) 与 [ADR 0047](../decisions/0047-fullscreen-authentication-layout.md)。
- 认证页品牌与表单组合居中，宽屏两区实际间距较全屏等分布局减少约 50%；窄屏仍为单栏。见 Accepted [ADR 0052](../decisions/0052-auth-brand-form-spacing.md)。
- 组织资料的官方网站字段接受 `www.example.com` 等裸域名，保存时默认补为 HTTPS；仅接受 HTTP(S)，无效值在字段旁提示。
- 注册成功后的首次登录固定进入工作台；后续登录仍遵循 URL 深链与个人默认页。见 Accepted [ADR 0050](../decisions/0050-registration-first-login-workbench.md)。
- 每项实质功能提交前必须通过真实 E2E；测试使用固定合成账号和组织，不删除历史记录。
- 200 开发/测试闭环采用 Accepted [ADR 0053](../decisions/0053-github-pr-qa-repair-loop.md)：功能 worktree 推送 GitHub PR；200 对 PR 精确 SHA 在一次性 KVM VM 执行本地 Node/PostgreSQL CI 与独立 QA；问题由开发 Agent 在同一 PR 分支修复并复测，门禁通过后自动合入 GitHub main，再安全快进同步 200 本地 main。固定端口、本地 PostgreSQL 和 VM 资源边界继续遵循 ADR 0045/0046/0054。
- ADR 0053 是已接受的目标设计。PR 精确 SHA 轮询、一次性 VM CI 和 CI Check 回写已实机验证；PR #208 的 CI 与本地 QA 通过记录对应 SHA `3b6f683d4d04e4694c94de7a0232cfa04a3fa212`，#209/#210 随后已关闭。新 SHA `a4d55f90a37a673e38b52bec07404abaaaf3d73f` 的 CI 已通过，但独立 QA 仍阻塞：仓库没有 QA poller，未验证 QA App Check、Issue 写回或 Merge Gate。后续每次 head 改变都必须按新 SHA 重跑 CI 与 QA。自动 QA 派发、门禁合并和合并后本地 main 安全同步仍未验收。GitHub Actions 保持禁用，旧 LAN Scheduler/Dispatcher/Health token 不属于新流程，不得复用。
- 项目所有者已创建并安装 `SellYond-200-CI`、`SellYond-200-QA`、`SellYond-200-Merge-Gate` 三个 GitHub App，范围均为 `891D3/SellYond`；三个 Webhook Active 均未勾选，事件订阅细项未核验，当前流程使用轮询。
- 200 的三份 App 私钥已通过私有路径配置探针；三个 App 的安装发现及最小权限 token 检查通过，凭证未输出。自动 QA 派发、Merge Gate 与 main 同步仍未完成实机验收。
- 新增固定仓库范围的 GitHub App API 客户端：分页读取开放 PR、校验 PR 完整 head SHA/main base、按精确 SHA 写 CI/QA Check Run，并从目标 SHA 下载受限源码归档。
- `pnpm ci:github:poll` 的一次轮询按 PR+SHA 幂等发现、校验 SHA、下载归档、串行调度单台 VM 并回写 CI Check；统一 `flock` 锁和 VM 环境白名单已实现。PR #208 的本地 QA 通过仍仅对应 SHA `3b6f683d4d04e4694c94de7a0232cfa04a3fa212`；新 SHA `a4d55f90a37a673e38b52bec07404abaaaf3d73f` 仅有 CI 成功记录，独立 QA 尚无结果。更早 PR #191/#193 的 Worker E2E 失败是旧运行路径历史结果，不代表当前 Node/PostgreSQL 流程；该路径见 [ADR 0054](../decisions/0054-local-node-postgres-only-runtime.md)。
- 宿主 PR 归档预检现使用资源受限的 tar 流式扫描，限制累计/单文件大小、成员数、路径长度及解析进程 CPU/地址空间，并继续拒绝路径穿越、链接和特殊文件。VM 缓存改用只读 backing image 加每轮丢弃的 qcow2 overlay；旧可写 `cache.qcow2` 不再挂载。只有干净且精确同步 `origin/main` 的本地 main CI 在全项通过后才会推广本轮缓存覆盖层为新的只读基盘，PR 写入永不推广。

## 当前实现

- `apps/web` 使用 React + Vite，通过同源 `/api/*` 使用 Sellyond 自有会话。
- LAN HTTP 属于非安全上下文，不能使用 `crypto.randomUUID()`；Web 端临时标识通过兼容生成器提供，避免商品主数据等页面初始化崩溃。见 [2026-12-06 LAN 商品页白屏修复](./work-log/2026-12-06-lan-product-white-screen.md)。
- 本地 `pnpm dev:main` 固定提供 Web `5173`、API `8787`；`pnpm dev:branch` 为功能分支分配临时端口。`pnpm ci:local` 由宿主检查资源并启动 8 vCPU、8192 MiB、16 GiB 工作盘的一次性 KVM VM；CI 步骤在 guest 内顺序运行，缓存盘通过只读基盘和每轮一次性覆盖层隔离。
- Ozon 店铺连接和在线商品基础能力已随 PR [#182](https://github.com/891D3/SellYond/pull/182) 合入 `e5acdca`；当前 follow-up PR 让商品同步按页后台执行，并把官方详情中的商品名、图片、创建时间与状态写入既有表。无新增 SQL。PR 的 LAN CI、main SHA 验证及测试环境重同步仍待完成。
- 正式 Web 功能框架已完成 COSS 组件与视觉规范重构：主题与布局 CSS 已分离，组织选择器/个人菜单已改为 COSS 组件；完整 E2E 21/21 通过。详见 [2026-11-23 COSS UI 功能框架重构](./work-log/2026-11-23-coss-ui-functional-framework-refactor.md)。
- 主原型（`docs/prototypes/main/main.html`，源码 `apps/web/src/prototype/`）已按功能拆分，外壳与商品主数据原型基本定稿；导航、页面名称、无组织切换器、菜单默认收起、个人菜单、工作台引导与深链见 Accepted [ADR 0026](../decisions/0026-prototype-navigation-and-shell-adjustments.md)。开发交接见 [原型开发交接 v0.1](../system-framework/prototype-dev-handoff-v0.1.md)；`pnpm test:e2e:locked` 24/24 通过。
- 最近一轮原型样式、工作台双状态与开发指引变更已随 PR [#88](https://github.com/891D3/SellYond/pull/88) Squash 合入 `main`（`51bf5a6`）；CI 全部通过，含真实 E2E。改动包括工作台四步引导/看板、Onest 字体栈、控件尺寸与加载反馈 ADR、商品表单修整及覆盖外壳/工作台/商品主数据的开发指引。
- 工作台对照 2026-11-24 原型时移除了正式页面额外的通用“个人业务工作空间 / 工作台”页头，正式版仍按组织状态只展示引导或看板之一，不呈现原型评审说明和演示控制；标题、引导文案及顶部文字层级已按后续批注修正，详见[标题层级对齐](./work-log/2026-11-25-workbench-heading-parity.md)与[顶部文字样式调整](./work-log/2026-11-25-workbench-topbar-copy.md)。
- 正式侧栏品牌副标题已按原型居中并采用弱化小字；一级菜单统一使用 COSS 侧栏按钮，二级菜单恢复层级竖线，并以 E2E 几何断言验证一级文案对齐、行高一致、竖线对齐分组图标。详见[侧栏品牌与导航对齐](./work-log/2026-11-25-shell-sidebar-alignment.md)。
- 侧栏分组首次挂载和深链进入时默认收起；页签切换与浏览器导航不再自动改变分组开合状态，只有用户点击一级菜单才改变。见 Accepted [ADR 0035](../decisions/0035-sidebar-menu-state-independent-from-tabs.md)。
- 顶栏与侧栏头像旁的双行身份文字已缩小到头像直径以内；顶栏补上底部分割线，页签贴近顶栏并保留 4px 顶部间距，主内容滚动保留但隐藏可见滚动条。侧栏导航已上移，使其上沿与页签底边对齐；一级菜单和账户箭头统一为 10px。E2E 覆盖文字/头像高度、导航/页签对齐、箭头尺寸、分割线和滚动条样式，详见[头像文字与页签间距调整](./work-log/2026-11-25-workbench-avatar-and-tabs.md)。
- 侧栏折叠按钮改用 ghost 变体，不显示外框，保留 32px 交互框和更大的触控命中区；品牌副标题上移以缩小与字标间距。控件例外见 [ADR 0034](../decisions/0034-compact-sidebar-toggle.md)。
- 商品列表分页使用 COSS Pagination 组件，左侧显示商品数与 SKU 总数，中间居中显示页码，右侧显示当前结果范围；每页数量固定为 20，不展示额外选择器。详见[商品分页原型细节修正](./work-log/2026-11-25-pagination-prototype-refinement.md)及[三栏布局校准](./work-log/2026-11-25-catalog-pagination-centering.md)。
- 商品资料状态统一使用 COSS Badge：资料完整映射 `success`，待补资料映射 `warning`；状态底色和文字颜色由 COSS 主题令牌提供。详见[资料状态徽标映射](./work-log/2026-11-25-product-status-badge-variants.md)。
- 商品表格前两列的表头与单元格均固定在上层；由 COSS Table 内置容器独占横向滚动，外层仅裁切圆角。冻结表头与普通表头共用不透明背景和 muted 图层，避免滚动标题透字且底色一致；内部编码列偏移按首列实际外宽设置为 20rem，并通过滚动前后边界断言。列表文字及分页两侧统计文字为 12px。正式页样式类独立于原型页。详见[商品列表原型对齐](./work-log/2026-11-25-product-table-prototype-alignment.md)及[冻结列遮挡修正](./work-log/2026-11-25-sticky-table-header-occlusion.md)。
- 商品列表缺图时使用用户提供的 `.loading-321` 圆形形变动画占位符；静态图片保持原样，减少动态效果偏好下禁用动画。详见[无图占位动画](./work-log/2026-11-25-product-image-placeholder-animation.md)。
- 页面与数据读取状态统一使用中心 COSS Spinner 加双层轨道和环绕点动画，并保留实时状态文字；系统偏好减少动态效果时会停止动画。详见[数据加载动画反馈](./work-log/2026-11-25-loading-status-animation.md)。
- 商品主数据原型、外壳调整与开发交接已随 PR [#46](https://github.com/891D3/SellYond/pull/46) Squash 合入 `main`（`80a5543`）；合并前已移植上游 #32–#37、#43、#44、#47、#48，`pnpm test:e2e:locked` 31/31 通过、CI Verify 通过，详见 [合并与品牌更新](./work-log/2026-11-23-merge-upstream-and-auth-brand.md)。
- 全系统字体栈为 Onest → 苹方 → 微软雅黑（`apps/web/src/coss.css`）；主题级字体例外见 [ADR 0027](../decisions/0027-system-font-onest.md)。
- `apps/server` 的 Hono 应用由 Node.js adapter 运行，正常服务使用 `pg.Pool`；独立的请求级连通性诊断可创建并关闭单个 `pg.Client`。
- 身份、会话、密码哈希、组织与成员服务、MCP OAuth 与审计已由应用代码实现；Supabase Auth、PostgREST、Storage、RLS 函数和 Custom Access Token Hook 已退出运行路径。
- `/mcp` 使用应用自签发的 opaque Bearer token，只开放不读取业务数据的 `system_status`；支持 PKCE、授权码、令牌刷新、撤销和普通 Web Cookie 拒绝。
- Cloudflare Worker、Wrangler、Hyperdrive 与 Supabase 托管服务已退出当前开发/测试运行路径；旧部署与迁移材料只作为历史记录。
- 手工建表脚本为 [`004-postgres-only-schema.sql`](../../supabase/manual/004-postgres-only-schema.sql)。
- 角色能力配置脚本为 [`005-role-capabilities.sql`](../../supabase/manual/005-role-capabilities.sql)，已由用户手工执行；能力目录 17 项，其中 7 项 active、10 项 planned。
- 商品主数据脚本 [`006-inventory-master-data.sql`](../../supabase/manual/006-inventory-master-data.sql) 与 [`007-supplier-offer-tax-rate.sql`](../../supabase/manual/007-supplier-offer-tax-rate.sql) 已由用户于 2026-11-24 按 004 → 005 → 006 → 007 顺序手工执行（PR #64 修复后的版本）；006 首版含不合法的 `UNIQUE ... WHERE` 写法，已改为部分/表达式唯一索引。001–003 属于 ADR 0018 前的旧方案，不再执行。
- Issue #68 的 PR [#69](https://github.com/891D3/SellYond/pull/69) 已合入 `d20ff9a`、部署并由 DSH 验证通过；Issue #68 已关闭。部署、DSH Actions 均成功（run `45293624878`、`45293753520`）。
- Issue #50 正在独立 worktree `agent/issue-50` 实施，按主原型重构正式应用框架；本地 `pnpm test:e2e:locked` 40/40 通过，尚未创建 PR。

## 配置

本地开发、Node API、CI 和 E2E 从本地 main checkout 的忽略文件 `.env.local` 使用标准 `DATABASE_URL`，严格限制为 loopback 上的 `sellyond_dev_test` 数据库/角色。凭证不进入仓库或日志。200 的 PR 协调器只把校验后的专用测试库连接交给一次性 VM；GitHub App、SSH 和部署凭证不进入 VM。预发和正式环境由项目所有者另行准备，连接配置尚未创建。

## 验证状态

- 2026-12-06 前基于 Supabase 的 GitHub Actions/远程 E2E 验证仅为历史结果，不代表当前 200 本机 PostgreSQL 路径。
- `sellyond` schema 已由用户手工创建，12 张业务表全部启用 RLS；`anon`、`authenticated`、`service_role` 均无 schema USAGE 和表级授权。
- `pnpm test:e2e` 已 14/14 通过，覆盖真实 PostgreSQL、登录、组织权限、MCP OAuth、刷新与撤销。
- `pnpm check:ephemeral-api` 在真实 PostgreSQL 上验证连续请求可以创建并释放短生命周期数据库客户端。
- 本地 Wrangler + Local Hyperdrive 的公开 smoke、登录、Cookie 会话和组织读取属于旧架构历史结果，不再作为当前运行路径。
- 2026-11-22 新增角色能力目录与配置页面后，`pnpm typecheck`、`pnpm lint`、`pnpm build`、`pnpm test:automation` 28/28 全部通过。
- ADR 0054 后的无 Worker 本机 E2E/CI 已在 PR #208 的此前应用代码 SHA `3b6f683d4d04e4694c94de7a0232cfa04a3fa212` 上重新验收；后续 head SHA 不继承该结果。更早旧 Worker 结果仅作历史记录，当前运行路径见 [ADR 0054](../decisions/0054-local-node-postgres-only-runtime.md)。
- 2026-12-06 本机 PostgreSQL 功能 E2E 曾在候选 worktree 68/68 通过；新入口与架构契约随后在 canonical `main` 重新验收。
- 2026-12-06 宿主机复核：Toast 断言等待时序修正后，canonical main 的 `pnpm test:e2e:locked` 68/68 通过；结束时 API 子进程输出 `ELIFECYCLE` teardown 诊断，Playwright 汇总成功。该过渡期结果不作为 ADR 0046 的 VM 验收。
- 2026-12-06 VM 版 `pnpm ci:local` 曾通过旧架构基线；当时包含 Worker dry-run。该历史结果不代表当前 ADR 0054 的运行路径。
- 2026-12-06 认证页间距复核后再次通过完整 `pnpm ci:local`；Playwright 68/68，E2E 用时 2.9 分钟。认证页 E2E 验证桌面内容宽度 50%、移动端 68%，桌面品牌实际边界与表单字段间距不超过 60 CSS px。
- 2026-12-07 ADR 0054 切换后最终 `pnpm ci:local` 全通过：自动化 149/149、Server 单元测试 16/16、类型检查、lint、Node/Web 构建、guestfwd PostgreSQL 请求检查及 Chromium 安装，Playwright E2E 67/67（2.8 分钟）；一次性 VM 清理完成。E2E 只启动本机 Node API 与 Vite。退出时 Node API teardown 输出 `ELIFECYCLE` 诊断，但 Playwright 和 CI 总退出码均为 0。
- 2026-12-07 PR #208 SHA `3b6f683d4d04e4694c94de7a0232cfa04a3fa212` 的一次性 KVM CI 全通过：自动化 116/116、Server 单测 16/16、类型检查、lint、Node/Web 构建、guestfwd 数据库检查和 Playwright E2E 67/67（2.8 分钟）；`SellYond LAN CI` Check Run 对应该 SHA 且结论 success，VM 清理完成。宿主恶意归档与缓存覆盖层隔离/推广探针均通过。本地 QA Agent 随后完成该 SHA 复测，#209/#210 已标记 verified 并关闭。PR #208 SHA `a4d55f90a37a673e38b52bec07404abaaaf3d73f` 的 `SellYond LAN CI` Check Run 于 2026-12-07 06:50 UTC 完成且结论 success，报告 E2E 67/67；未报告该 SHA 的独立 QA App Check 或 Issue 写回，仓库也没有 QA poller，故独立 QA、Issue 写回与 Merge Gate 仍未通过验收。任何后续 head SHA 都必须单独运行 CI，并完成独立 QA。
- 资源实测：guest 配置 8 vCPU、8192 MiB、16 GiB overlay；E2E 高峰 QEMU 进程 RSS 约 5.9 GiB，宿主当时约 10 GiB 可用内存，CPU 观测约 1.8 个逻辑核，没有证据表明当前规格需要上调。pnpm/Chromium 缓存盘实际占用约 1.25 GiB；完成后确认 QEMU 和本轮临时实例均已清理。
- 2026-12-06 分支开发服务实测：临时分支的 Web/API 分别使用动态端口，Web 返回 HTTP 200、API health 为 `status=ok`/`database=ok`；Ctrl-C 后临时端口释放，固定 main 的 5173/8787 服务继续健康。
- 2026-12-06 固定 main 浏览器冒烟：实际页面标题为“登录 SellYond”，邮箱/密码输入与创建账户入口正常呈现；未使用凭证登录。项目所有者的人工产品验收仍待完成。
- 固定 main 服务在本次复核时已重启并将保持运行；复核 Web `http://127.0.0.1:5173/` 返回 HTTP 200，API `http://127.0.0.1:8787/health` 返回 `status=ok`、`database=ok`，供项目所有者验收。

## 下一步

1. PR #208 当前 SHA `a4d55f90a37a673e38b52bec07404abaaaf3d73f` 的 CI 已成功；独立 QA、QA App Check、Issue 写回和 Merge Gate 仍阻塞，仓库没有 QA poller。任何后续 head SHA 都必须重新完成精确 SHA CI 与独立 QA；不得沿用旧 SHA 的检查结果。
2. 在轮询 timer 保持停用的前提下，完成 Merge Gate 与本地 main 安全快进同步的实机闭环验收；自治轮询是否恢复按项目所有者授权执行。
3. 预发/正式打包发布流程另行制定；不沿用历史 RDS Supabase、Cloudflare Worker 或日本 VPS 拓扑提案。
