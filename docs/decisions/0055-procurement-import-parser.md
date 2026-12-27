# ADR 0055：1688 采购导入解析器

- 状态：Accepted
- 日期：2026-12-15

## 背景与问题

1688 买家订单导出为 XLSX 时包含多列纵向合并、Excel 1900 日期和可能超过 JavaScript 安全整数范围的外部标识。系统需要读取工作簿单元格和合并信息，同时限制不可信归档的大小，并保留金额六位小数。项目原有依赖中没有 XLSX 解析库。

## 考虑过的选项

1. ExcelJS：提供 XLSX 单元格、合并范围、日期和工作簿处理能力；Node.js API 可直接读取缓冲区。
2. SheetJS `xlsx`：生态成熟，但当前 registry 元数据所示包版本和维护/安全状态不适合作为本次未进一步评估的直接选择。
3. 自行解析 OOXML ZIP/XML：减少依赖，但需维护 ZIP、关系、共享字符串、日期样式、合并区和 CSV 之外的格式边界。

## 选择及理由

选择 `exceljs@4.4.0`，作为 `@sellyond/server` 的精确版本依赖。ExcelJS 能直接暴露工作表合并单元格，避免用通用 XML 解析代码重新实现工作簿语义。CSV 使用 Node.js `TextDecoder` 与小型 CSV 状态解析，不增加第二个解析依赖。

安装时 `pnpm` 输出仓库 supply-chain policy 校验通过；registry 元数据显示版本 `4.4.0`、MIT 许可证、最后修改日期 `2024-12-20`。`pnpm-lock.yaml` 为包记录完整性值：`sha512-XctvKaEMaj1Ii9oDOqbW/6e1gXknSY4g/aLCDicOXqBE4M0nRWkUu0PTp++UPNzoFY12BNHMfs/VadKIS6llvg==`。锁文件还固定其完整传递依赖树。安装器提示 `fstream`、`glob@7`、`inflight`、`rimraf` 与 `uuid@8` 等弃用传递依赖；ExcelJS 更新较旧是已知维护风险，后续升级前应重新评估 XLSX 维护状态和替代品。

## 影响与代价

- API 新增一个直接 XLSX 运行时依赖及其锁定传递依赖；部署不需要额外环境变量。
- 上传限制为 10 MiB、2,000 行、256 个 ZIP 成员、64 MiB 展开大小，并拒绝高压缩比 XLSX 归档；公式单元格不接受。
- 外部标识先按文本读取；数字型 16 位及以上标识逐行报错。金额以微单位整数运算，避免浮点累加。

## 安全与迁移影响

依赖只在服务端解析用户上传内容，不执行工作簿公式、不持久化买家地址或身份字段。迁移由负责人审阅并手工执行，Agent 不应用数据库迁移。依赖及完整性由 `pnpm-lock.yaml` 固定。
