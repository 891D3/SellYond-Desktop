# v17 Mac 只读诊断步骤

目标：确认诊断构建的安装版/`tauri dev` 实际加载的 bundle 与 Rust 命令，并只记录筛选实参、返回计数和本地表状态聚合。基线 v17 release 未启用 release Web Inspector，因此原 Option+Command+I 无效、右键菜单也没有 Inspector；新诊断源码增加 Tauri release `devtools` Cargo feature 和显式 IPC opener。

## 构建版本与商品 SQL 语义

- 截图 6/7/8 的原始 Mac 版本与本次提供截图 9 的诊断版，负责人标识为公开 build `5d25d80` / 私有 source SHA `151bb0116ee1eedd7f596be67ab1ea53b4ab71ff`。该构建的商品查询筛选按持久化 `status`：在售 `status='on_sale'`，归档 `status='off_sale'`，未知 `status IN ('pending','unknown')`；`ready_to_sell` 不再作为 SQL 兜底条件。
- 再早的候选 `68ecc88fb3452f3e623d1d164876fb7f5be9b561` 是旧逻辑：在售 `(status='on_sale' OR ready_to_sell=1)`，归档 `(status<>'on_sale' AND ready_to_sell=0)`，未知仅 `status='unknown'`。不要用这套旧 SQL 解释 151bb011 或之后诊断构建的 UI 过滤结果。
- 当前未推送的 Mac 诊断 source candidate 为 `04e9276d4157edf366fc6007632e158f49c31e1e`；其 SQL status 条件仍与 151bb011 相同，另包含本地归档缺库存和价格缺字段保护。负责人重编译时应记录实际 bundle/source SHA；若不是此 SHA，先按实际构建匹配对应代码。

## 诊断构建与入口

- 锁文件解析的 Tauri 版本为 2.13.1。`open_devtools()` 在 release 需要 Tauri `devtools` feature；`tauri.conf.json` 的普通 window flags 不会替代该 feature 或调用入口。
- 诊断源码编译后，在 SellYond Desktop WebView 按 **Option+Command+I** 打开 Web Inspector。快捷键只调用无参 `diagnostics_open_devtools`，不会读取、记录或上传页面数据。
- 负责人按仓库现行 macOS 构建命令和命名重编译诊断构建；不要用本 Linux 产物冒充 Mac 验证。查看窗口标题/关于信息，并从构建记录确认 source SHA 和包版本。
- Web Inspector 打开后，在 Console 再执行下方 allowlist wrapper；不要点同步、不要导出数据、不要复制商品/订单行或凭证。

## 应用内 IPC 观测

在 v17 Mac 应用的 WebView DevTools Console 运行下列包装器，然后分别打开在线商品并选择“在售”“归档”，再打开订单并选择“全部订单”。它只记录 allowlist 参数和聚合计数，原样返回命令结果，不修改数据：

```js
const tauriCore = window.__TAURI__.core;
const originalInvoke = tauriCore.invoke.bind(tauriCore);
tauriCore.invoke = async (command, args) => {
  const watched = command === 'online_products_list' || command === 'ozon_orders_list';
  const safeArgs = watched && args ? Object.fromEntries(
    ['status', 'offset', 'limit', 'mappingStatus', 'mapping_status'].flatMap((key) =>
      Object.hasOwn(args, key) ? [[key, args[key]]] : []),
  ) : undefined;
  if (watched) console.info('v17-ipc-request', { command, args: safeArgs });
  const result = await originalInvoke(command, args);
  if (watched && result && typeof result === 'object') {
    const rows = Array.isArray(result.items) ? result.items : [];
    const histogram = {};
    for (const row of rows) {
      const key = command === 'online_products_list'
        ? `${row.status}|ready_to_sell=${Boolean(row.readyToSell)}`
        : String(row.status ?? 'NULL');
      histogram[key] = (histogram[key] ?? 0) + 1;
    }
    console.info('v17-ipc-result', {
      command,
      totalCount: result.totalCount ?? null,
      itemCount: rows.length,
      histogram,
      offset: result.offset ?? null,
      limit: result.limit ?? null,
    });
  }
  return result;
};
```

## 同步失败后的只读 SQLite 诊断

适用于包含 v10 migration 的新诊断源码，且数据库已成功应用 v10 migration；负责人应从其实际构建记录核对完整 source SHA。v9 及更早数据库只有 `sync_state.error_code`、`sync_events.details_json`，没有 `sync_state.error` / `sync_events.message`；旧构建失败时无法从 SQLite 还原详细错误。v10 增加这两个 TEXT 字段，保存脱敏、限长的阶段/分页/HTTP 信息；不保存请求 headers、整条 API payload 或商品/订单明细。

商品同步有写入副作用：会按外部响应逐行 upsert 商品，并可能缓存图片。只有在负责人已决定执行一次正常手动同步后才点击一次；不要为诊断重复同步或清理记录。运行完成后，退出应用，再用 SQLite `mode=ro` 连接检查最近来源状态与事件。下面查询只读，不输出任何业务行：

```sh
sqlite3 'file:/LOCAL/APP/DATA/APP.sqlite?mode=ro' \
  "SELECT source,status,started_at,finished_at,last_success_at,error_code,error FROM sync_state WHERE organization_id='local' ORDER BY updated_at DESC LIMIT 8;"
sqlite3 'file:/LOCAL/APP/DATA/APP.sqlite?mode=ro' \
  "SELECT source,event_type,occurred_at,message FROM sync_events WHERE organization_id='local' ORDER BY occurred_at DESC LIMIT 12;"
```

实际 Rust 错误已写入本地库前经过脱敏并截断；仍应在本机查看，不贴出数据库路径或任何凭证。只回传来源、状态、时间、错误码，以及 `error` / `message` 中的阶段、HTTP 状态、字段名和分页号；若字段中出现任何凭证或业务行内容，勿回传原文，改报“含敏感内容已省略”。`sync_events.details_json` 仅是有限阶段标记，不包含请求 payload。同步外的列表查询错误（例如 `online_products_list`、`ozon_orders_list`）不写入这些同步错误字段，不能用同步事件解释 list 返回 0。

目前没有可靠的 DevTools wrapper 观测证据；先前尝试的 invoke wrappers 没有输出，不能假设安装版 command 解构绑定或 Console error handler 的行为。负责人应记录显示版本、安装版/`tauri dev`、构建 source SHA 和实际触发的同步按钮，再做一次手动同步后查询上述持久状态。不要重复安装/重置/同步以追逐旧失败。

## 本地 SQLite 只读聚合

在 Mac 上从已知的应用数据目录定位当前 app database；路径只在本机命令环境使用，不贴入报告。使用 SQLite readonly URI，禁止执行任何写语句：

```sh
sqlite3 'file:/LOCAL/APP/DATA/APP.sqlite?mode=ro' \
  "SELECT status, ready_to_sell, count(*) FROM online_products WHERE organization_id='local' GROUP BY status, ready_to_sell ORDER BY status, ready_to_sell;"
sqlite3 'file:/LOCAL/APP/DATA/APP.sqlite?mode=ro' \
  "SELECT normalized_status, count(*) FROM channel_order_postings WHERE organization_id='local' GROUP BY normalized_status ORDER BY normalized_status;"
```

只回传两条聚合结果，不回传数据库路径、商品/订单行、raw_json、店铺标识或凭证。对 151bb011/04e9276d 构建，Rust 查询按 `status='on_sale'`、`status='off_sale'`、`status IN ('pending','unknown')` 分组过滤；`ready_to_sell` 仅作为聚合诊断字段，不参与 query fallback。旧候选 68ecc88 的 SQL 已在上节单独标明。订单全量 command 的 `status:null` 应使 count 与 list 都不附加状态过滤。

## 代码侧命令链与尚未验证部分

- 页面：`apps/web/src/features/ozon-online-products/index.tsx` `loadProducts` 从 status state 组 query；`apps/web/src/features/ozon-orders/index.tsx` `loadOrders` 从 tab state 组 query。
- 适配：`apps/web/src/lib/local-api-bridge.ts` 把商品 query status 原样传入 `online_products_list`；订单 `status=all` 被规范为 `status:null` 后传入 `ozon_orders_list`。
- IPC：`apps/web/src/lib/ipc-client.ts` 调用 `window.__TAURI__.core.invoke`；Rust command 在 `apps/desktop/src/business.rs` 注册至 `apps/desktop/src/lib.rs` 的 `generate_handler!`。
- 源码当前看不出订单全量为何在 v17 实机返回 0。未读取 Mac 个人库，未观察安装包 Web bundle/serde 真实序列化，也未在 Mac Tauri runtime 执行；上述步骤完成前不归因、不宣称真实路径通过。
