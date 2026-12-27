# ADR 0021：本地 Codex 计划任务承担开发 Agent

- 状态：Superseded by [ADR 0027](0027-agent-and-model-decoupling.md)
- 日期：2026-11-21
- 关联：[ADR 0019](0019-github-dsh-agent-quality-loop.md)、[ADR 0020](0020-cloudflare-worker-api-hyperdrive-validation.md)

## 背景与问题

DSH 由部署后的 GitHub Actions 启动，负责发现问题并创建或更新 Issue。项目所有者决定不继续用 GitHub Actions 启动开发 Agent，所有代码修复都应由本地 Codex 执行。

GitHub Actions 无法唤醒本机 Codex，也不等同于当前本地 Agent。如果只依赖标签事件，本机离线、事件遗漏或输出延迟时还缺少补偿机制。

## 考虑过的方案

### 方案 A：GitHub Actions 启动云端 Codex

- 本机离线时仍可执行。
- 需要开发 Agent GitHub App 和模型 API Key。
- 启动的是云端独立实例，不是项目所有者的本地 Codex。

### 方案 B：本地 Codex 计划任务轮询 GitHub

- GitHub Issue 继续作为唯一任务队列。
- 每 5 分钟查询 `status:ready-for-agent`，领取后创建 worktree、修复、测试并提交 Draft PR。
- 本机离线时暂停，下一次恢复后的轮询继续扫描，不会永久丢失待修复 Issue。
- GitHub Actions 不需要持有开发 Agent 的模型密钥。

### 方案 C：GitHub Webhook 推送到本地

- 可以即时唤醒。
- 需要长期在线、隧道、可靠重试和额外公网暴露面，不适合当前个人项目规模。

## 决策

采用方案 B。

- 删除 `.github/workflows/agent-fix-issue.yml` 及仅供该工作流使用的开发 Agent 脚本。
- 本地计划任务每 5 分钟运行 `pnpm agent:next`，使用本机 `gh` 登录读取 Issue。
- 只领取带 `source:dsh` 和 `status:ready-for-agent`，且没有 `status:agent-working`、`status:agent-blocked`、`status:pr-opened`、`status:verification-pending` 或 `status:verified` 的开放 Issue。
- 每轮最多领取一个 Issue，优先 `severity:p0` 至 `severity:p3`，同级按创建时间和 Issue 编号排序。
- 领取时移除 `status:ready-for-agent`、添加 `status:agent-working`，并发布 `task-claimed` 消息。
- 修复从最新 `origin/main` 创建独立 worktree 和 `agent/issue-<number>` 分支。
- 完成并验证后推送分支、创建 Draft PR、更新 Issue 为 `status:pr-opened` 并发布 `fix-submitted` 消息。
- GitHub Actions 全部成功、`mergeable=MERGEABLE`、`mergeStateStatus=CLEAN` 且没有待处理修改意见后，标记 PR Ready，以 Squash 方式自动合并并删除远端修复分支。
- 无法安全复现或受到配置阻塞时添加 `status:agent-blocked` 并记录原因，不自动关闭产品 Issue。
- 自动合并不使用管理员权限、不绕过检查，也不适用于非 `agent/issue-<number>` 分支；合并部署后继续由 DSH 回归。

## 影响

- 本机离线时开发 Agent 不运行，自动修复最多有一个轮询周期的延迟。
- 不消耗 GitHub Actions 的 Codex 执行额度，也不在云端保存开发 Agent 模型密钥。
- GitHub Issue、标签、评论和 Draft PR 仍是 Agent 间共享事实来源。
- 本地计划任务必须继续遵守最小改动、真实 E2E、租户隔离和禁止直接修改 `main` 的规则；只有通过全部门禁的 Issue 修复 PR 可以自动合并。

## 验证

- `pnpm agent:next` 在无待修复 Issue 时输出 `{"status":"empty"}` 并保持静默。
- 有任务时输出被领取 Issue 的 JSON，供本地 Codex 创建 worktree 并继续修复。
- `pnpm test:automation` 覆盖队列筛选、严重级别排序、阻塞标签和 PR 排除规则。
