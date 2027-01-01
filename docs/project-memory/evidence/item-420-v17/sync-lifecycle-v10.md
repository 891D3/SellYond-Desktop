# Item 420：同步错误持久化与运行恢复（v10）

## 已确认实现

- v9 schema 的 `sync_state` 没有 `error` 列，`sync_events` 没有 `message` 列；迁移 `010_sync_error_details.sql` 只添加这两个可空 TEXT 字段，旧行和历史事件保持不变。
- Tauri setup 在打开数据库并应用 migration 后、启动托盘调度器和开放 IPC 命令前调用 `recover_stale_sync_state`。当前进程内有同步时该函数不回收；否则在单个 SQLite transaction 中把组织 `local` 的遗留 `running` 行改为 `failed`，设置 `finished_at`、`error_code=interrupted_by_restart` 和简短安全说明，并追加失败事件，不清除 `last_success_at`。
- 商品/订单同步 command 的配置加载失败、blocking join 失败和正常 worker 失败都进入错误状态持久化；共同同步分别结束 `ozon_orders`、`ozon_products`，只有两者均成功才将 `ozon` 父状态标为 succeeded。父级和两个子源对设置页分别输出状态，商品与订单页面按各自 source 选取并显示脱敏错误摘要。
- 请求最多 4 次尝试，单次 reqwest 请求 20 秒，整轮 Ozon client deadline 30 分钟；商品与订单分页各有重复 cursor 检测和 20,000 页上限。错误包含可获得的 phase、method/path、HTTP status、API code/message、visibility/page、字段或必要对象 ID；错误经过凭证/授权式样遮蔽并限制为 1,024 字符。请求 headers 和完整响应/payload不写入状态表或事件。
- row upsert 仍由既有唯一键负责幂等：商品 `(organization_id,store_id,product_id)`，订单 `(organization_id,channel_account_id,posting_number)`。每条记录仍逐条提交；如果后续行/阶段失败，状态为 failed，但已经完成的行保留，重试会 upsert 这些行。当前测试验证完整重跑不增加重复行；没有宣称跨整轮事务回滚。

## PR #411 恢复实现核对

基线 `44c69b0afef0dbfa998a59e8d905c730719551a1` 的 `run().setup` 确实在 scheduler 前调用 `ozon::recover_stale_sync_state`，但调用结果被 `let _ =` 丢弃；该函数只更新当时查到的 `organization_id='local' AND status='running'` 行为 failed，写 `interrupted_on_restart`，没有 `finished_at`、详细 error 或恢复 event。源码里已有该启动入口，所以仅凭负责人描述的“重开后同一 source 仍 running”不能证明 setup 未执行：实际安装版 source/bundle、数据库路径、迁移/SQL 是否成功都需要实机确认。当前代码把恢复错误改为 setup fail closed，并在恢复 transaction 中追加带阶段标记的事件；当前 worker 没有收到可读的 `/tmp/sellyond-diag2.sqlite`，dump 事实仍仅为项目经理转述。

## 验证边界

- `cargo test --locked`：最终本轮 **86 passed / 0 failed**（Linux synthetic SQLite/HTTP fixtures；普通 Rust 测试，不是 Tauri runtime 或 Mac app kill/reopen 证据）。覆盖 v9→v10 数据保留、reopen 后 stale running recovery、活跃进程保护、错误脱敏/上限/成功重试清错且保留历史、聚合 child 状态、产品分页响应缺字段上下文、请求与整轮 deadline、重复 cursor、完整重复同步幂等以及逐行写入失败后保留部分写入并成功幂等重试。
- `apps/web/tests/unit/local-api-bridge-orders.test.ts`：**2 passed / 0 failed**；包含订单全量状态 fixture 与商品/订单 source 的错误摘要分流。
- `pnpm typecheck`：通过；`pnpm lint`：exit 0。lint 输出包含仓库已有 React effect/hook warnings；Table style lint 24 个负向 fixture 均按预期拒绝。
- `pnpm build`：server 和 web 构建通过；Vite 报告超过 500 kB chunk warning。
- `cargo fmt --check` 与 `cargo clippy --locked --all-targets -- -D warnings` 未能运行：当前 stable toolchain 未安装 rustfmt / clippy component，本任务没有安装工具链组件。
- 未连接负责人个人数据库、未调用真实 API/同步、未在 Mac 诊断构建运行，也未核验真实 dump；未执行发布构建、部署或远程推送。

## Mac 只读核查

一次负责人授权的正常手动同步有写入副作用；只在负责人决定后手动触发一次。完成后退出 app，从本机已确认的 app data DB 路径用 `mode=ro` 运行：

```sql
SELECT source,status,started_at,finished_at,last_success_at,error_code,error
FROM sync_state WHERE organization_id='local'
ORDER BY updated_at DESC LIMIT 8;

SELECT source,event_type,occurred_at,message
FROM sync_events WHERE organization_id='local'
ORDER BY occurred_at DESC LIMIT 12;
```

仅回传 source、status、时间、error_code 和脱敏错误的阶段/分页/HTTP/字段部分。不要回传 DB 路径、凭证、API headers、raw_json、商品/订单行。普通列表 command `online_products_list` / `ozon_orders_list` 的查询结果不是同步失败事件范围；这些字段不能解释订单 list=0。
