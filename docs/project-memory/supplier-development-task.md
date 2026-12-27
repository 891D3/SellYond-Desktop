# 供应商主数据开发任务

- 状态：实施清单草案；项目记录显示修复后的 006/007 已于 2026-11-24 按序手工执行并回报成功；本任务未连接数据库核实当前目标库 live 状态，故 live 状态待确认。

## 范围

- 以 `docs/system-framework/supplier-master-data-dev-handoff-v0.1.md` 为唯一范围依据。
- 原型源码：`apps/web/src/prototype/features/supplier-master-data/`。
- 正式实现：`apps/web/src/features/supplier-master-data/`。
- 后端复用 `CatalogService` 与现有 catalog 授权边界。
- 新增档案字段采用加法手工 SQL；不连接数据库、不执行迁移。
- 不包含表格导入入口、报价历史、采购单、评分、物理删除或额外业务字段。

## 实施拆分

1. 补充供应商档案级来源、税率、默认交期和状态迁移，保持报价级数据独立。
2. 扩展列表 API：受控分页、搜索、状态筛选和批量商品/SKU 汇总。
3. 增加组织内详情、创建、更新、停用/恢复 API，并写入审计。
4. 校验名称、URL、税率、整数交期和状态；保证名称幂等与跨租户拒绝。
5. 迁移原型 JSX/CSS 到正式功能目录，接入真实数据、权限、加载和错误状态。
6. 替换正式应用供应商页，保留商品建档供应商建议接口的兼容响应。
7. 覆盖商品自动建档、并发同名、分页、搜索、恢复、权限和跨租户 E2E。
8. 执行 typecheck、lint、build、串行 E2E，并完成 1440×900 原型对照。
9. 创建 Draft PR，等待 CI、维护者审阅和部署后 DSH 验证。

## 关键风险

- `supabase/manual/006-inventory-master-data.sql` 将 `catalog.view` / `catalog.edit` 的目录状态设为 `active`。项目的 [当前状态记录](./current-state.md) 与 [2026-11-24 迁移工作日志](./work-log/2026-11-24-fix-sql-006-partial-unique.md) 记载修复后的 006/007 已按序手工执行并回报成功；本任务未连接数据库，无法独立核实当前目标库 live 状态，该状态仍待确认。旧供应商交接文档中“当前为 planned”的描述与迁移及后续执行记录不一致，实施前应核对文档与目标环境；新增迁移必须可重复检查，不能回退既有权限。
- 现有 `GET /suppliers` 被商品建议和旧测试消费，扩展响应时必须保持兼容。
- 商品创建流程已经会按规范化名称创建/复用供应商，应复用并补齐，避免新建第二套链路。
- 原型 localStorage 与演示数据仅用于评审，正式页面不得保留为数据源。
