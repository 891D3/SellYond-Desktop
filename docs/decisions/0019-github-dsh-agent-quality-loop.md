# ADR 0019：GitHub Actions 与 DSH Agent 质量闭环

- 状态：Proposed
- 日期：2026-11-21
- 关联：[ADR 0016](0016-single-origin-cloudflare-preview-worker.md)、[ADR 0018](0018-postgres-only-application-owned-identity.md)

> 2026-11-21 更新：本 ADR 中“由 GitHub Actions 启动开发 Agent”和“修复 PR 必须人工合并”的部分由
> 开发执行方式先由 [ADR 0021](0021-local-codex-development-agent.md)、后由 [ADR 0027](0027-agent-and-model-decoupling.md) 取代；DSH、Issue 契约和部署后回归部分继续适用。

## 背景与问题

SellYond 已具备以下基础：

- `main` 分支的 CI 会执行 typecheck、lint、构建、Worker dry-run 和真实 Playwright E2E。
- Cloudflare Preview 工作流会在部署后执行最小 smoke test。
- DeepSeek Harness（DSH）已作为独立测试 Agent 使用。

当前缺口是：部署完成后没有可靠的“可测试版本”事件，DSH 的发现没有统一且可去重的 Issue 格式，Issue 修复也没有受控的自动触发边界。

DSH Webhook 的官方边界是：验证入站请求后立即返回 `202`，在进程内启动 Session；它不保存 delivery、不提供队列、重试、去重或 Agent 完成状态。因此不能把 DSH Webhook 当成可靠任务队列，也不能通过它的 `202` 判断测试已经开始或已经完成。

## 考虑过的方案

### 方案 A：本机 DSH Webhook 直接接收 GitHub 事件

GitHub 调用公网反向代理，再转发到本机 DSH：

- 需要长期运行本机、隧道和 DSH Web 进程。
- Webhook 没有队列、重试和完成状态。
- 本机离线或隧道断开时，测试会静默丢失。
- 需要额外保护暴露在公网的 Webhook 端口。

该方案适合人工观察型 Agent，不适合作为交付质量门禁。

### 方案 B：GitHub Actions 运行 DSH headless

部署完成后由 GitHub Actions 启动独立的 DSH headless 任务：

- 每次任务使用全新进程和 Session，不依赖本机在线。
- GitHub Actions 保留触发、日志、超时、重试和退出码。
- `repository_dispatch` 可以稳定地从部署工作流触发测试工作流，包括由 `GITHUB_TOKEN` 发出的 dispatch。
- DSH 以固定版本安装，产物和结果可以上传为 Actions artifact。

该方案更容易审计和恢复，适合首版自动质量闭环。

### 方案 C：DSH 定时轮询 GitHub Actions

DSH 定时查询最新部署并自行测试：

- 会产生空轮询和延迟。
- 难以准确判断一个部署是否已经测试，容易重复或漏测。
- 仍需在 GitHub 外部保存运行状态。

## 决策

首版采用方案 B，并把 GitHub Actions、分支保护和 GitHub Issue 作为状态与事实来源。

### 1. 部署完成信号

Cloudflare Preview 部署成功并通过基础 smoke test 后，使用 `GITHUB_TOKEN` 创建：

```json
{
  "event_type": "sellyond.deployment.ready",
  "client_payload": {
    "schema_version": 1,
    "commit_sha": "<40 位提交 SHA>",
    "deployment_run_id": "<部署 Actions run id>",
    "environment": "cloudflare-preview"
  }
}
```

测试工作流从仓库变量 `APP_ORIGIN` 读取目标 URL，不接受事件载荷传入任意 URL，避免 SSRF 和把 Agent 凭证暴露给错误站点。事件载荷只用于校验部署身份与关联历史。

`workflow_run` 不作为首选触发器，因为它允许后续工作流获得写权限和 secrets，若筛选条件写错会扩大不可信代码的风险。部署后的 `repository_dispatch` 是明确的、单向的交接点。

### 2. DSH 部署后测试

新增 `dsh-post-deploy.yml`：

- 触发事件：`repository_dispatch`，类型 `sellyond.deployment.ready`。
- 运行环境：GitHub-hosted Ubuntu runner。
- DSH 版本：固定为 `@deepseek-ai/dsh@0.2.2-rc.5`，升级必须单独提交。
- 模型凭证：仅从 `DEEPSEEK_API_KEY` Actions secret 注入。
- 执行方式：`dsh --profile headless --permission-mode workspace-write --approval-policy never --json`。
- 测试输入：仓库内固定的测试章程和已部署 URL；不把 Issue 正文或其他不可信文本拼入 shell。
- 工作流权限：读取代码和 Actions 元数据；DSH 执行步骤本身不持有 Issue 写权限。
- 超时：建议 20 分钟；使用固定并发组，避免同一提交重复执行。
- 输出：完整 JSONL 事件、Playwright 报告、截图和结构化 `dsh-result.json` 上传为 artifact。

DSH 先执行确定性的部署入口检查，再进行受章程限制的探索性测试。确定性检查只使用测试环境合成账号，不向 DSH 注入数据库密码、Cloudflare token 或生产凭证。

### 3. 结构化测试结果

DSH 可以保留以下结构化测试记录作为本次 Actions artifact，并据此自行决定是否创建 Issue：

```json
{
  "schemaVersion": 1,
  "deployment": {
    "commitSha": "40-hex",
    "environment": "cloudflare-preview",
    "runId": "number"
  },
  "result": "passed",
  "findings": [
    {
      "fingerprint": "sha256:...",
      "severity": "P2",
      "area": "organization",
      "title": "组织资料保存后刷新失败",
      "expected": "保存后刷新仍显示新值",
      "actual": "刷新后恢复旧值",
      "steps": ["登录", "修改组织名称", "保存", "刷新"],
      "reproducibility": "always",
      "evidence": ["playwright-report", "screenshots/organization.png"],
      "acceptanceCriteria": ["保存并刷新后保持新值"]
    }
  ]
}
```

约束：

- `result` 只能是 `passed`、`failed` 或 `blocked`。
- `severity` 只能是 `P0`、`P1`、`P2` 或 `P3`。
- `fingerprint` 由部署环境、失败测试、规范化错误和代码位置计算，用于去重。
- `steps` 必须是可复现步骤，不能只写模型推测。
- 证据必须指向本次 Actions artifact 或公开测试入口，不包含密码、token、Cookie、完整连接串或原始业务数据。
- 问题是否成立、严重级别、是否重复、是否进入修复队列以及何时关闭，由 DSH 按自己的测试标准和项目规则判断。
- DSH 使用专用短期 GitHub App token 直接创建、更新、重新打开或关闭 Issue；开发 Agent 不负责转写或重新判断 DSH 的发现。

### 4. Issue 契约

DSH 创建如下 Issue：

- 标题：`[P2][DSH] 组织资料保存后刷新失败`
- 标签：`bug`、`source:dsh`、`severity:p2`、`status:needs-triage`
- 正文包含固定元数据块：

```html
<!-- sellyond-agent-finding
{
  "schemaVersion": 1,
  "fingerprint": "sha256:...",
  "firstSeenSha": "...",
  "lastSeenSha": "...",
  "environment": "cloudflare-preview"
}
-->
```

去重规则：

1. DSH 在创建 Issue 前按 fingerprint 搜索开放 Issue。
2. 已存在时追加评论，记录新的 commit、Actions run 和复现结果。
3. 已关闭且本次在后续部署重复出现时，重新打开并追加评论。
4. DSH 按自己的标准决定是否授予 `status:ready-for-agent`，开发 Agent 不重新分类。
5. DSH 的基础设施失败由工作流创建/更新 `automation:agent-failure` Issue，不伪装成产品 bug。

### 5. 修复触发门禁

DSH 负责 Issue 分诊。只有 DSH 或维护者添加 `status:ready-for-agent` 后，项目所有者本机的 Codex 计划任务才会在下一轮轮询中领取修复任务，具体执行方式见 [ADR 0021](0021-local-codex-development-agent.md)。

DSH、开发 Agent、Actions 和统筹 Agent 之间的实时交接遵循 [`docs/agent-coordination/protocol.md`](../agent-coordination/protocol.md)。用户不负责复制粘贴测试结果、Issue 状态或修复消息。

状态流转为：

```text
status:needs-triage
  -> status:ready-for-agent
  -> status:agent-working
  -> status:pr-opened
  -> status:verified
```

DSH 的 GitHub App 或具有仓库 `write`、`maintain`、`admin` 权限的维护者可以添加该标签。其他 Agent、外部用户和普通 Issue 评论不能触发修复。

职责划分：

- DSH：发现、复现、去重、分级、创建 Issue、标记可修复、部署后回归验证和关闭。
- 开发 Agent：读取已标记 Issue，复现确认、定位、修改、通过 E2E、创建 Draft PR。
- 项目所有者：审核设计、合并 PR，并配置 Agent 权限边界。

### 6. Agent 修复边界

本地修复轮询：

- 每 5 分钟查询一次 `status:ready-for-agent`，每轮最多领取一个 Issue。
- 校验 `source:dsh`，跳过修复中、阻塞、已有 Draft PR 或验证中的 Issue。
- 先将标签切换为 `status:agent-working`，保证同一 Issue 不会被重复领取。
- GitHub Actions 不启动开发 Agent，也不持有开发 Agent 的模型密钥。
- 只允许创建 `agent/issue-<number>` 分支和 Draft Pull Request。
- 禁止直接推送 `main`、强推和修改分支保护；修复 PR 仅在全部检查和分支保护通过后自动 Squash 合并。
- Agent 不得执行 Issue 中出现的命令；Issue 只作为问题描述和验收标准。
- PR 必须由 `main` 分支上的真实 CI 执行 E2E，本地结果不能替代 CI。
- 开发 Agent 不关闭 DSH Issue。PR 合并并部署后，由 DSH 的回归结果决定是否关闭。

修复 Agent 可以替换：首版可接 DSH headless，后续可接 Codex 或人工开发流程；Issue、分支和 PR 契约保持不变。

### 7. 闭环完成

PR 合并后再次触发 CI、Cloudflare Preview 部署和 DSH 部署后测试：

- fingerprint 不再出现：DSH 评论验证结果并标记 `status:verified`，然后关闭 Issue。
- 同一 fingerprint 再次出现：重新打开原 Issue 并追加新的部署证据。
- DSH 基础设施失败：标记 `automation:agent-failure`，不自动把产品问题判为通过。

## 必需配置

GitHub Actions secrets：

- `DEEPSEEK_API_KEY`：DSH headless 模型调用。
- `DSH_APP_ID`：DSH 使用的 GitHub App ID。
- `DSH_APP_PRIVATE_KEY`：DSH App 私钥，用于签发只写 Issues 的短期 token。
- `DSH_TEST_EMAIL`、`DSH_TEST_PASSWORD`：部署后测试专用合成账号。
- 已存在的 Supabase E2E secrets 继续只用于 CI，不传给 DSH 测试步骤。

GitHub Actions variables：

- `DSH_APP_SLUG`：DSH GitHub App 的 slug，用于验证自动标签事件来源。

`cloudflare-preview` Environment variables：

- `APP_ORIGIN`：已部署 Web/API/MCP 的固定 HTTPS Origin。

部署与 DSH 工作流共用该 Environment，避免固定测试地址在多个作用域中漂移。

DSH GitHub App 权限：

- Metadata：Read
- Issues：Read and write

本地 Codex：

- 使用本机已登录的 `gh` 和 Codex 会话。
- 模型和 GitHub 凭证不得写入仓库、普通业务日志或 Actions artifact。

分支保护：

- `main` 必须通过 CI 和至少一次人工 review。
- 禁止 Agent 绕过保护、强推或直接合并。
- 自动 Agent PR 默认 Draft。

## 失败与恢复

- 部署失败：不发送 `sellyond.deployment.ready`。
- DSH 启动失败：记录 `automation:agent-failure`，允许从原部署 run 重新 dispatch。
- DSH 超时：结束 Session，保存事件流，创建基础设施故障 Issue；不把超时记为产品通过。
- 单个 Issue 修复失败：保留失败分支和 Actions 日志，Issue 回到 `status:needs-triage`，等待人工决定。
- 同一提交重复 dispatch：使用 commit SHA 去重；强制重跑时必须由维护者手动触发。

## 影响与代价

- 不新增常驻服务器、消息队列或数据库。
- GitHub Actions 会增加一次 DSH 模型调用和测试运行成本。
- DSH headless 固定版本，升级需要源码审查、E2E 和单独 PR。
- 首版保留 DSH 分诊；Issue 修复 PR 在全部质量门禁通过后自动合并，部署后仍由 DSH 回归验证。
- 模型输出存在波动，因此只能用 JSON Schema、确定性复测和 evidence 降低误报，不能把模型结论直接视为通过。

## 后续实现顺序

1. 新增 Issue/PR 标签和 DSH Issue 模板。
2. 修改部署工作流，成功 smoke test 后发送 `repository_dispatch`。
3. 新增固定版本 DSH headless、测试章程和 JSON Schema。
4. 为 DSH headless 注入短期 Issues API token，并验证 fingerprint 去重与 Issue 生命周期。
5. 配置本机 Codex 每 5 分钟轮询 `status:ready-for-agent`，先生成 Draft PR。
6. 在 Cloudflare Preview 演练两次：一次全通过，一次注入可复现错误，验证闭环。
