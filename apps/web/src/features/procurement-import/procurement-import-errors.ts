/** 导入问题只包含 Excel 真实行号与稳定错误码，便于预览和入库结果复用同一套统计。 */
export type ProcurementImportIssue = { rowNumber: number; code: string }

/** 统计被归类为无商品明细残行的行数；同一行即使出现多条问题也只计一次。 */
export function countMissingExternalLineDetail(errors: readonly ProcurementImportIssue[]): number {
  return new Set(errors.filter((error) => error.code === 'missing_external_line_detail').map((error) => error.rowNumber)).size
}

/** 生成无商品明细残行的统一中文提示，供预览错误隔离区与入库结果反馈共同展示。 */
export function missingExternalLineDetailNotice(count: number): string {
  return `检测到 ${count} 行无商品明细，已跳过（可能为退货/退款订单或导出残行），请复核`
}
