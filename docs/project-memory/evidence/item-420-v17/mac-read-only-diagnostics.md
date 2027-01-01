# v17 Mac 只读诊断步骤

目标：确认诊断构建的安装版/`tauri dev` 实际加载的 bundle 与 Rust 命令，并只记录筛选实参、返回计数和本地表状态聚合。基线 v17 release 未启用 release Web Inspector，因此原 Option+Command+I 无效、右键菜单也没有 Inspector；新诊断源码增加 Tauri release `devtools` Cargo feature 和显式 IPC opener。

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

记录应用显示版本、是否安装版或 `tauri dev`、构建 SHA（由构建产物标签/构建记录确认）、每次请求输出的 command 与 allowlist 参数、返回 totalCount/itemCount/histogram。不要记录完整结果对象。

## 本地 SQLite 只读聚合

在 Mac 上从已知的应用数据目录定位当前 app database；路径只在本机命令环境使用，不贴入报告。使用 SQLite readonly URI，禁止执行任何写语句：

```sh
sqlite3 'file:/LOCAL/APP/DATA/APP.sqlite?mode=ro' \
  "SELECT status, ready_to_sell, count(*) FROM online_products WHERE organization_id='local' GROUP BY status, ready_to_sell ORDER BY status, ready_to_sell;"
sqlite3 'file:/LOCAL/APP/DATA/APP.sqlite?mode=ro' \
  "SELECT normalized_status, count(*) FROM channel_order_postings WHERE organization_id='local' GROUP BY normalized_status ORDER BY normalized_status;"
```

只回传两条聚合结果，不回传数据库路径、商品/订单行、raw_json、店铺标识或凭证。再对照 Rust SQL：在线商品在售为 `status='on_sale' OR ready_to_sell=1`，归档为 `status<>'on_sale' AND ready_to_sell=0`；订单全量 command 的 `status:null` 应使 count 与 list 都不附加状态过滤。

## 代码侧命令链与尚未验证部分

- 页面：`apps/web/src/features/ozon-online-products/index.tsx` `loadProducts` 从 status state 组 query；`apps/web/src/features/ozon-orders/index.tsx` `loadOrders` 从 tab state 组 query。
- 适配：`apps/web/src/lib/local-api-bridge.ts` 把商品 query status 原样传入 `online_products_list`；订单 `status=all` 被规范为 `status:null` 后传入 `ozon_orders_list`。
- IPC：`apps/web/src/lib/ipc-client.ts` 调用 `window.__TAURI__.core.invoke`；Rust command 在 `apps/desktop/src/business.rs` 注册至 `apps/desktop/src/lib.rs` 的 `generate_handler!`。
- 源码当前看不出订单全量为何在 v17 实机返回 0。未读取 Mac 个人库，未观察安装包 Web bundle/serde 真实序列化，也未在 Mac Tauri runtime 执行；上述步骤完成前不归因、不宣称真实路径通过。
