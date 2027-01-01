import ExcelJS from 'exceljs'
import { TextDecoder } from 'node:util'

/** 1688 文件解析只保留采购所需字段，并限制输入尺寸与行数。 */
export const PROCUREMENT_IMPORT_MAX_BYTES = 10 * 1024 * 1024
export const PROCUREMENT_IMPORT_MAX_ROWS = 2_000

export type ProcurementImportLine = {
  rowNumber: number
  externalOrderId: string
  externalLineId: string
  supplierName: string
  sourceOrderStatus: string
  orderStatus: 'open' | 'closed'
  orderedAt: string | null
  paidAt: string | null
  logisticsCompany: string | null
  trackingNumber: string | null
  externalProductId: string
  externalSkuId: string
  productTitle: string
  specText: string | null
  supplierSkuCode: string | null
  model: string | null
  unitCode: string | null
  orderedQty: string
  unitPrice: string
  lineGoodsAmountRaw: string
  lineGoodsAmountNet: string
  goodsTotalAmount: string
  shippingFeeAmount: string
  sellerAdjustmentAmount: string
  implicitDiscountAmount: string
  paidTotalAmount: string
  partialRefundSuspected: boolean
  suspectedRefundDiffAmount: string
}

export type ProcurementImportIssue = { rowNumber: number; code: string }
export type ProcurementImportPreview = { lines: ProcurementImportLine[]; errors: ProcurementImportIssue[]; warnings: Array<{ externalOrderId: string; code: string; diffAmount: string }>; skippedClosedOrders: string[]; skippedClosedRows: Array<{ rowNumber: number; externalOrderId: string }>; rowCount: number; sourceSnapshotAvailable: false; sourceSnapshotNotice: string }

const column = { order: 1, supplier: 4, goods: 6, shipping: 7, adjustment: 8, paid: 9, status: 10, orderedAt: 11, paidAt: 12, title: 19, unitPrice: 20, quantity: 21, unit: 22, skuCode: 23, model: 24, offer: 25, sku: 26, skuCodePreferred: 28, pieceCount: 29, logistics: 31, tracking: 32 } as const

function cellText(value: unknown, columnName: string) {
  if (value === null || value === undefined) return ''
  if (typeof value === 'number') {
    if (['order', 'offer', 'sku', 'tracking', 'skuCode'].includes(columnName) && Math.abs(value) >= 1e15) {
      throw new Error('numeric_identifier_precision_loss')
    }
    if (!Number.isFinite(value)) throw new Error('invalid_cell_value')
  }
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'object' && 'formula' in value) throw new Error('formula_cell_not_supported')
  if (typeof value === 'object' && 'text' in value && typeof value.text === 'string') return value.text.trim()
  return String(value).trim()
}

function decimalMicros(value: unknown, required: boolean, code: string) {
  const text = cellText(value, '')
  if (!text) {
    if (required) throw new Error(code)
    return 0n
  }
  if (!/^-?\d+(?:\.\d{1,6})?$/.test(text)) throw new Error(code)
  const negative = text.startsWith('-')
  const [whole, fraction = ''] = text.replace(/^-/, '').split('.')
  const micros = BigInt(whole!) * 1_000_000n + BigInt((fraction + '000000').slice(0, 6))
  return negative ? -micros : micros
}

function money(micros: bigint) {
  const absolute = micros < 0n ? -micros : micros
  return `${micros < 0n ? '-' : ''}${absolute / 1_000_000n}.${String(absolute % 1_000_000n).padStart(6, '0')}`
}

function roundProduct(price: bigint, quantity: bigint) {
  const product = price * quantity
  return (product + 500_000n) / 1_000_000n
}

function excelDate(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null
  let milliseconds: number
  if (value instanceof Date) {
    milliseconds = Date.UTC(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate(), value.getUTCHours(), value.getUTCMinutes(), value.getUTCSeconds())
  } else if (typeof value === 'number' && Number.isFinite(value)) {
    milliseconds = Date.UTC(1899, 11, 30) + Math.round(value * 86_400_000)
  } else {
    const text = typeof value === 'string' ? value.trim() : ''
    const local = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(text)
    if (local) {
      milliseconds = Date.UTC(Number(local[1]), Number(local[2]) - 1, Number(local[3]), Number(local[4] ?? 0), Number(local[5] ?? 0), Number(local[6] ?? 0))
    } else {
      const parsed = text ? new Date(text) : null
      if (!parsed || Number.isNaN(parsed.getTime())) throw new Error('invalid_date')
      milliseconds = parsed.getTime()
      return parsed.toISOString()
    }
  }
  // 导出中的钟表时间按 Asia/Shanghai 解释，PostgreSQL 保存 UTC timestamptz。
  return new Date(milliseconds - 8 * 60 * 60 * 1000).toISOString()
}

function splitCsv(source: string) {
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let quoted = false
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index]!
    if (quoted) {
      if (character === '"' && source[index + 1] === '"') { field += '"'; index += 1 }
      else if (character === '"') quoted = false
      else field += character
    } else if (character === '"' && field.length === 0) quoted = true
    else if (character === ',') { row.push(field); field = '' }
    else if (character === '\n' || character === '\r') {
      if (character === '\r' && source[index + 1] === '\n') index += 1
      row.push(field); field = ''
      if (row.some((cell) => cell !== '')) rows.push(row)
      row = []
    } else field += character
  }
  if (quoted) throw new Error('invalid_csv_quotes')
  if (field || row.length) { row.push(field); if (row.some((cell) => cell !== '')) rows.push(row) }
  return rows
}

function decodeCsv(bytes: Uint8Array) {
  const encodings = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
    ? ['utf-8'] : ['utf-8', 'gb18030']
  for (const encoding of encodings) {
    try { return new TextDecoder(encoding, { fatal: true }).decode(bytes).replace(/^\uFEFF/, '') } catch { /* 尝试明确支持的下一种编码。 */ }
  }
  throw new Error('unsupported_csv_encoding')
}

function validateXlsxArchive(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const minimum = Math.max(0, bytes.byteLength - 65_557)
  let eocd = -1
  for (let offset = bytes.byteLength - 22; offset >= minimum; offset -= 1) {
    if (view.getUint32(offset, true) === 0x06054b50) { eocd = offset; break }
  }
  if (eocd < 0) throw new Error('invalid_xlsx_archive')
  const entryCount = view.getUint16(eocd + 10, true)
  const directorySize = view.getUint32(eocd + 12, true)
  let offset = view.getUint32(eocd + 16, true)
  if (entryCount < 1 || entryCount > 256 || offset + directorySize > eocd) throw new Error('invalid_xlsx_archive')
  let uncompressedTotal = 0
  for (let index = 0; index < entryCount; index += 1) {
    if (offset + 46 > bytes.byteLength || view.getUint32(offset, true) !== 0x02014b50) throw new Error('invalid_xlsx_archive')
    const flags = view.getUint16(offset + 8, true)
    const compressedSize = view.getUint32(offset + 20, true)
    const uncompressedSize = view.getUint32(offset + 24, true)
    const nameLength = view.getUint16(offset + 28, true)
    const extraLength = view.getUint16(offset + 30, true)
    const commentLength = view.getUint16(offset + 32, true)
    const diskNumber = view.getUint16(offset + 34, true)
    if ((flags & 1) !== 0 || diskNumber !== 0 || compressedSize === 0xffffffff || uncompressedSize === 0xffffffff) throw new Error('invalid_xlsx_archive')
    uncompressedTotal += uncompressedSize
    if (uncompressedTotal > 64 * 1024 * 1024 || (uncompressedSize > 1024 * 1024 && compressedSize > 0 && uncompressedSize / compressedSize > 200)) {
      throw new Error('xlsx_archive_expansion_limit')
    }
    offset += 46 + nameLength + extraLength + commentLength
  }
  if (offset !== view.getUint32(eocd + 16, true) + directorySize) throw new Error('invalid_xlsx_archive')
}

function validateHeaders(headers: unknown[]) {
  const required: Array<[number, string]> = [
    [0, '订单编号'], [3, '卖家公司名'], [5, '货品总价(元)'], [6, '运费(元)'], [7, '涨价或折扣(元)'],
    [8, '实付款(元)'], [9, '订单状态'], [10, '订单创建时间'], [18, '货品标题'], [19, '单价(元)'],
    [20, '数量'], [24, 'Offer ID'], [25, 'SKU ID'], [28, '货品种类'],
  ]
  for (const [index, expected] of required) {
    if (cellText(headers[index], `header_${index + 1}`).toLocaleLowerCase() !== expected.toLocaleLowerCase()) throw new Error('invalid_1688_headers')
  }
}

function csvValue(row: string[], index: number) { return row[index] ?? '' }

/** 解析 XLSX 的真实合并关系与 CSV 的标准列布局；不把敏感的买家字段放进结果。 */
export async function parseProcurementImport(fileName: string, bytes: Uint8Array): Promise<ProcurementImportPreview> {
  if (bytes.byteLength === 0 || bytes.byteLength > PROCUREMENT_IMPORT_MAX_BYTES) throw new Error('invalid_file_size')
  const extension = fileName.toLowerCase().split('.').at(-1)
  const rawRows: unknown[][] = []
  if (extension === 'xlsx') {
    if (bytes[0] !== 0x50 || bytes[1] !== 0x4b) throw new Error('invalid_xlsx_signature')
    validateXlsxArchive(bytes)
    const workbook = new ExcelJS.Workbook()
    await workbook.xlsx.load(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer)
    const worksheet = workbook.worksheets[0]
    if (!worksheet) throw new Error('missing_worksheet')
    if (worksheet.rowCount > PROCUREMENT_IMPORT_MAX_ROWS + 1 || worksheet.columnCount < 32) throw new Error('invalid_sheet_shape')
    validateHeaders(Array.from({ length: 50 }, (_, index) => worksheet.getRow(1).getCell(index + 1).value))
    for (let row = 1; row <= worksheet.rowCount; row += 1) {
      rawRows.push(Array.from({ length: 32 }, (_, index) => worksheet.getRow(row).getCell(index + 1).value))
    }
  } else if (extension === 'csv') {
    const csv = splitCsv(decodeCsv(bytes))
    if (csv.length > PROCUREMENT_IMPORT_MAX_ROWS + 1 || (csv[0]?.length ?? 0) < 32) throw new Error('invalid_sheet_shape')
    validateHeaders(csv[0] ?? [])
    rawRows.push(...csv)
  } else throw new Error('unsupported_file_type')

  if (rawRows.length < 2) throw new Error('empty_import_file')
  const lines: ProcurementImportLine[] = []
  const errors: ProcurementImportIssue[] = []
  const lineKeyRows = new Map<string, number[]>()
  const orderData = new Map<string, { goods: bigint; shipping: bigint; adjustment: bigint; paid: bigint; pieceCount: number | null }>()
  const rawAmounts = new Map<number, bigint>()
  const warnings: Array<{ externalOrderId: string; code: string; diffAmount: string }> = []
  const skippedClosedOrders: string[] = []
  const skippedClosedRows: Array<{ rowNumber: number; externalOrderId: string }> = []
  let orderId = ''
  let orderValues: { supplier: string; status: string; orderStatus: 'open' | 'closed'; orderedAt: string | null; paidAt: string | null; goods: bigint; shipping: bigint; adjustment: bigint; paid: bigint; pieceCount: number | null } | null = null
  const orderLineRanges = new Map<string, { startIndex: number; rowNumbers: number[] }>()

  for (let index = 1; index < rawRows.length; index += 1) {
    const cells = rawRows[index]!
    const rowNumber = index + 1
    const read = (number: number, _name: string) => extension === 'xlsx' ? cells[number - 1] : csvValue(cells as string[], number - 1)
    try {
      const idCell = read(column.order, 'order')
      const nextId = cellText(idCell, 'order')
      if (nextId && (nextId !== orderId || !orderValues)) {
        orderValues = null
        orderId = nextId
        const status = cellText(read(column.status, 'status'), 'status')
        const pieceText = cellText(read(column.pieceCount, 'pieceCount'), 'pieceCount')
        orderValues = {
          supplier: cellText(read(column.supplier, 'supplier'), 'supplier'), status,
          orderStatus: status.includes('交易关闭') ? 'closed' : 'open',
          orderedAt: excelDate(read(column.orderedAt, 'orderedAt')),
          paidAt: excelDate(read(column.paidAt, 'paidAt')),
          goods: decimalMicros(read(column.goods, 'goods'), true, 'invalid_goods_total'),
          shipping: decimalMicros(read(column.shipping, 'shipping'), false, 'invalid_shipping_fee'),
          adjustment: decimalMicros(read(column.adjustment, 'adjustment'), false, 'invalid_seller_adjustment'),
          paid: decimalMicros(read(column.paid, 'paid'), true, 'invalid_paid_total'),
          pieceCount: pieceText && Number.isInteger(Number(pieceText)) ? Number(pieceText) : null,
        }
        orderData.set(orderId, { goods: orderValues.goods, shipping: orderValues.shipping, adjustment: orderValues.adjustment, paid: orderValues.paid, pieceCount: orderValues.pieceCount })
        orderLineRanges.set(orderId, { startIndex: lines.length, rowNumbers: [] })
        if (orderValues.orderStatus === 'closed') skippedClosedOrders.push(orderId)
      } else if (!nextId && !orderValues) throw new Error('missing_external_order_id')
      if (!orderValues || !orderId) throw new Error('missing_external_order_id')
      if (orderValues.orderStatus === 'closed') { skippedClosedRows.push({ rowNumber, externalOrderId: orderId }); continue }

      const offer = cellText(read(column.offer, 'offer'), 'offer')
      const sku = cellText(read(column.sku, 'sku'), 'sku')
      const title = cellText(read(column.title, 'title'), 'title')
      const quantityCell = read(column.quantity, 'quantity')
      const quantityText = cellText(quantityCell, 'quantity')
      // 1688 退货/退款订单导出残行只带订单编号与订单级字段，商品明细四列全空；
      // 单独归类并继续隔离，不自动关闭订单，也不推断为退货。
      if (nextId && !offer && !sku && !title && !quantityText) throw new Error('missing_external_line_detail')
      const quantity = decimalMicros(quantityCell, true, 'invalid_quantity')
      const unitPrice = decimalMicros(read(column.unitPrice, 'unitPrice'), true, 'invalid_unit_price')
      if (!offer || !sku) throw new Error('missing_external_line_identity')
      if (!/^[0-9]{6,20}$/.test(offer) || !/^[0-9]{6,20}$/.test(sku)) throw new Error('invalid_external_line_identity')
      if (quantity <= 0n) throw new Error('invalid_quantity')
      if (unitPrice < 0n) throw new Error('invalid_unit_price')
      if (title.length === 0 || title.length > 500) throw new Error('invalid_product_title')
      if (!orderValues.supplier || orderValues.supplier.length > 200) throw new Error('invalid_supplier_name')
      const lineKey = `${orderId}:${offer}:${sku}`
      const seenRows = lineKeyRows.get(lineKey) ?? []
      seenRows.push(rowNumber)
      lineKeyRows.set(lineKey, seenRows)
      const rawAmount = roundProduct(unitPrice, quantity)
      const spec = /(?:规格型号|规格|颜色|尺码)\s*[:：]\s*(.+)$/u.exec(title)?.[1]?.trim() ?? null
      const supplierSku = cellText(read(column.skuCodePreferred, 'skuCode'), 'skuCode') || cellText(read(column.skuCode, 'skuCode'), 'skuCode') || null
      const line: ProcurementImportLine = {
        rowNumber, externalOrderId: orderId, externalLineId: lineKey, supplierName: orderValues.supplier,
        sourceOrderStatus: orderValues.status, orderStatus: orderValues.orderStatus,
        orderedAt: orderValues.orderedAt, paidAt: orderValues.paidAt,
        logisticsCompany: cellText(read(column.logistics, 'logistics'), 'logistics') || null,
        trackingNumber: cellText(read(column.tracking, 'tracking'), 'tracking') || null,
        externalProductId: offer, externalSkuId: sku, productTitle: title, specText: spec,
        supplierSkuCode: supplierSku, model: cellText(read(column.model, 'model'), 'model') || null,
        unitCode: cellText(read(column.unit, 'unit'), 'unit') || null,
        orderedQty: money(quantity), unitPrice: money(unitPrice), lineGoodsAmountRaw: money(rawAmount),
        lineGoodsAmountNet: '0.000000', goodsTotalAmount: money(orderValues.goods),
        shippingFeeAmount: '0.000000', sellerAdjustmentAmount: money(orderValues.adjustment),
        implicitDiscountAmount: '0.000000', paidTotalAmount: money(orderValues.paid),
        partialRefundSuspected: false, suspectedRefundDiffAmount: '0.000000',
      }
      lines.push(line)
      rawAmounts.set(rowNumber, rawAmount)
      orderLineRanges.get(orderId)!.rowNumbers.push(rowNumber)
    } catch (error) {
      errors.push({ rowNumber, code: error instanceof Error ? error.message : 'invalid_import_row' })
    }
  }

  for (const rows of lineKeyRows.values()) {
    if (rows.length > 1) for (const rowNumber of rows) errors.push({ rowNumber, code: 'duplicate_external_line_identity' })
  }
  for (const [id, range] of orderLineRanges) {
    const matchingLines = lines.slice(range.startIndex).filter((line) => line.externalOrderId === id)
    if (!matchingLines.length) continue
    const first = matchingLines[0]!
    const sourceOrder = orderData.get(id)
    if (!sourceOrder) continue
    if (sourceOrder.pieceCount === null || sourceOrder.pieceCount <= 0 || sourceOrder.pieceCount !== matchingLines.length) {
      errors.push(...matchingLines.map((line) => ({ rowNumber: line.rowNumber, code: 'order_item_count_mismatch' })))
    }
    const goodsRaw = matchingLines.reduce((total, line) => total + rawAmounts.get(line.rowNumber)!, 0n)
    const goodsDiff = sourceOrder.goods - goodsRaw
    const partialRefund = sourceOrder.pieceCount !== null && sourceOrder.pieceCount > 0 && sourceOrder.pieceCount === matchingLines.length && goodsRaw > 0n && goodsDiff > 50_000n
    if ((goodsRaw <= 0n && sourceOrder.goods !== 0n) || goodsRaw - sourceOrder.goods > 50_000n || (goodsDiff > 50_000n && !partialRefund)) {
      errors.push(...matchingLines.map((line) => ({ rowNumber: line.rowNumber, code: 'order_goods_total_mismatch' })))
    }
    if (partialRefund) {
      warnings.push({ externalOrderId: id, code: 'order_goods_total_partial_refund_suspected', diffAmount: money(goodsDiff) })
      for (const line of matchingLines) { line.partialRefundSuspected = true; line.suspectedRefundDiffAmount = money(goodsDiff) }
    }
    const implicit = sourceOrder.goods + sourceOrder.shipping + sourceOrder.adjustment - sourceOrder.paid
    const effectiveShipping = sourceOrder.paid >= sourceOrder.shipping
      ? sourceOrder.shipping
      : sourceOrder.goods + sourceOrder.shipping > 0n
        ? (sourceOrder.paid * sourceOrder.shipping + (sourceOrder.goods + sourceOrder.shipping) / 2n) / (sourceOrder.goods + sourceOrder.shipping)
        : 0n
    const effectiveGoods = partialRefund
      ? (sourceOrder.shipping + sourceOrder.adjustment === 0n && implicit <= 0n ? goodsRaw : sourceOrder.paid - effectiveShipping)
      : sourceOrder.paid - effectiveShipping
    const totalRaw = goodsRaw
    let allocated = 0n
    const largest = matchingLines.reduce((max, line) => rawAmounts.get(line.rowNumber)! > rawAmounts.get(max.rowNumber)! ? line : max, first)
    for (const line of matchingLines) {
      const raw = rawAmounts.get(line.rowNumber)!
      const proportionalShare = sourceOrder.goods === 0n ? 0n : (effectiveGoods * raw + sourceOrder.goods / 2n) / sourceOrder.goods
      const share = totalRaw === 0n ? 0n : partialRefund
        ? (sourceOrder.shipping + sourceOrder.adjustment === 0n && implicit <= 0n ? raw : proportionalShare > raw ? raw : proportionalShare)
        : (effectiveGoods * raw + totalRaw / 2n) / totalRaw
      line.lineGoodsAmountNet = money(share)
      line.shippingFeeAmount = money(matchingLines[0] === line ? (partialRefund ? sourceOrder.shipping : effectiveShipping) : 0n)
      line.implicitDiscountAmount = money(implicit > 0n ? implicit : 0n)
      allocated += share
    }
    if (largest && totalRaw > 0n && !partialRefund) {
      const currentMicros = decimalMicros(largest.lineGoodsAmountNet, true, 'invalid_line_goods_net')
      largest.lineGoodsAmountNet = money(currentMicros + effectiveGoods - allocated)
    }
    if (totalRaw === 0n && effectiveGoods !== 0n) {
      errors.push(...matchingLines.map((line) => ({ rowNumber: line.rowNumber, code: 'order_goods_total_mismatch' })))
    }
  }

  const errorRows = new Set(errors.map((issue) => issue.rowNumber))
  return {
    lines: lines.filter((line) => !errorRows.has(line.rowNumber) && line.orderStatus !== 'closed'),
    errors: errors.sort((left, right) => left.rowNumber - right.rowNumber),
    warnings,
    skippedClosedOrders: [...new Set(skippedClosedOrders)],
    skippedClosedRows,
    rowCount: rawRows.length - 1,
    sourceSnapshotAvailable: false,
    sourceSnapshotNotice: '当前文件样本未提供可确认的来源收货/退货字段；不推断收货状态，已有快照状态会保留。',
  }
}
