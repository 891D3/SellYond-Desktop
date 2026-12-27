# SellYond 桌面应用（M1）

本目录提供 Tauri v2 桌面入口，复用 `apps/web` 的 Vite 开发服务器与生产构建。运行桌面壳前，从仓库根目录安装已有 pnpm workspace 依赖；开发时使用 Tauri CLI 执行 `tauri dev`，打包时执行 `tauri build`。

自动更新端点暂指向 GitHub Releases 的 `latest.json`。`tauri.conf.json` 中的 updater `pubkey` 是明确占位值，等待项目所有者配置 minisign **公钥** 后替换。签名私钥只能作为受控 CI secret `TAURI_SIGNING_PRIVATE_KEY` 提供，可选密码使用 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`；私钥不得写入仓库或工作区。没有这两个签名 secret 时，发布工作流只进行未签名的打包检查，不创建 Release。

桌面应用在 Tauri `app_data_dir` 下创建 `config.json`、`sellyond.sqlite3`、`media/products/ozon`、`imports`、`labels` 与 `logs`。SQLite 使用 rusqlite bundled，不依赖系统 SQLite；启动时开启 WAL、外键约束和 5000ms busy timeout，并按 `schema_migrations` 事务式初始化 M1 的 22 张业务表。所有连接操作通过进程内互斥锁串行。

`config_get_masked` 只返回脱敏的 `****xxxx` 字段；`config_save_ozon_store` 接受 Ozon 店铺配置但不会把密钥放进 IPC 响应或日志；`mcp_rotate_token` 只保存随机 token 的 SHA-256 和末四位；`db_health` 返回 PRAGMA 与迁移版本。macOS 配置文件权限为 `0600`。

`import_bundle` 接受包含 `manifest.json` 和 `data.jsonl` 的受控业务 bundle，按表名白名单事务式导入，重复主键跳过，并报告行数与金额对账。只导入业务表，不导入身份、邀请、RBAC、OAuth 或历史 collector token 数据。`scripts/export-preprod-to-bundle.mjs` 使用只读 PostgreSQL 事务和固定 SELECT 清单导出 bundle；此实现任务未执行该脚本，也未连接预发或生产环境。
