import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import ExcelJS from 'exceljs'
import { parseProcurementImport } from './procurement-import-parser.js'

const fixture = (name: string) => resolve(fileURLToPath(new URL('../../../tests/fixtures/procurement/', import.meta.url)), name)

test('synthetic 1688 XLSX restores merged orders, exact identifiers, Excel dates, and paid amount allocations', async () => {
  const bytes = await readFile(fixture('1688-ac1-synthetic.xlsx'))
  const parsed = await parseProcurementImport('synthetic.xlsx', bytes)
  assert.equal(parsed.rowCount, 49)
  assert.equal(parsed.lines.length, 44)
  assert.equal(parsed.skippedClosedOrders.length, 2)
  assert.deepEqual(parsed.errors, [])
  assert.equal(parsed.sourceSnapshotAvailable, false)
  assert.match(parsed.sourceSnapshotNotice, /未提供可确认的来源收货\/退货字段/)
  assert.equal(new Set(parsed.lines.map((line) => line.externalOrderId)).size, 8)
  assert.match(parsed.lines[0]?.externalOrderId ?? '', /^SYNTH-ORDER-/)
  assert.match(parsed.lines[0]?.externalProductId ?? '', /^900000000\d+$/)
  assert.match(parsed.lines[0]?.externalSkuId ?? '', /^900000000\d+$/)
  assert.match(parsed.lines[0]?.orderedAt ?? '', /^2027-01-\d{2}T/)
  assert.equal(typeof parsed.lines[0]?.lineGoodsAmountNet, 'string')
  assert.equal(typeof parsed.lines[0]?.shippingFeeAmount, 'string')
  assert.equal(typeof parsed.lines[0]?.paidTotalAmount, 'string')
  assert.equal(typeof parsed.lines[0]?.implicitDiscountAmount, 'string')
  assert.equal(typeof parsed.lines[0]?.supplierSkuCode, 'string')
  const byOrder = new Map<string, typeof parsed.lines>()
  for (const line of parsed.lines) byOrder.set(line.externalOrderId, [...(byOrder.get(line.externalOrderId) ?? []), line])
  assert.equal([...byOrder.values()].filter((lines) => lines[0]?.orderStatus === 'closed').length, 0)
  const discountOrders = [...byOrder.values()].filter((lines) => Number(lines[0]?.implicitDiscountAmount) > 0)
  assert.ok(discountOrders.length > 0 && discountOrders.length < byOrder.size)
  for (const lines of byOrder.values()) {
    const net = lines.reduce((sum, line) => sum + Number(line.lineGoodsAmountNet), 0)
    const fee = lines.reduce((sum, line) => sum + Number(line.shippingFeeAmount), 0)
    assert.equal((net + fee).toFixed(6), lines[0]?.paidTotalAmount)
  }
})

test('duplicate Offer ID + SKU ID pairs in one order invalidate both rows and do not merge them', async () => {
  const bytes = await readFile(fixture('1688-duplicate-row-key-synthetic.xlsx'))
  const parsed = await parseProcurementImport('duplicate.xlsx', bytes)
  assert.equal(parsed.rowCount, 49)
  assert.equal(parsed.lines.length, 47)
  assert.deepEqual(parsed.errors.filter((issue) => issue.code === 'duplicate_external_line_identity'), [
    { rowNumber: 3, code: 'duplicate_external_line_identity' },
    { rowNumber: 4, code: 'duplicate_external_line_identity' },
  ])
})

test('row with order id but empty item columns is isolated as missing_external_line_detail', async () => {
  const build = async (overrides: Record<number, string | number>) => {
    const workbook = new ExcelJS.Workbook()
    const worksheet = workbook.addWorksheet('synthetic')
    const headers = Array.from({ length: 50 }, (_, index) => `Synthetic column ${index + 1}`)
    Object.assign(headers, { 0: '订单编号', 3: '卖家公司名', 5: '货品总价(元)', 6: '运费(元)', 7: '涨价或折扣(元)', 8: '实付款(元)', 9: '订单状态', 10: '订单创建时间', 18: '货品标题', 19: '单价(元)', 20: '数量', 24: 'Offer ID', 25: 'SKU ID', 28: '货品种类' })
    worksheet.addRow(headers)
    const row = worksheet.addRow([])
    const values: Record<number, string | number> = {
      1: '9800000000000001234', 4: 'Synthetic supplier', 6: 8, 7: 0, 8: 0, 9: 8, 10: '等待卖家发货',
      11: '2026-12-13 11:27:33', 19: 'Synthetic product', 20: 8, 21: 1, 25: '1044064936001', 26: '6288617970001', 28: '1',
      ...overrides,
    }
    for (const [column, value] of Object.entries(values)) row.getCell(Number(column)).value = value
    return new Uint8Array(await workbook.xlsx.writeBuffer())
  }

  const residue = await parseProcurementImport('residue.xlsx', await build({ 19: '', 21: '', 25: '', 26: '' }))
  assert.equal(residue.rowCount, 1)
  assert.equal(residue.lines.length, 0)
  assert.deepEqual(residue.errors, [{ rowNumber: 2, code: 'missing_external_line_detail' }])

  const emptyQuantity = await parseProcurementImport('empty-quantity.xlsx', await build({ 21: '' }))
  assert.equal(emptyQuantity.lines.length, 0)
  assert.deepEqual(emptyQuantity.errors, [{ rowNumber: 2, code: 'invalid_quantity' }])
})

test('numeric identifiers with 16 or more digits are rejected before precision loss can persist', async () => {
  const workbook = new ExcelJS.Workbook()
  const worksheet = workbook.addWorksheet('synthetic')
  const headers = Array.from({ length: 50 }, (_, index) => `Synthetic column ${index + 1}`)
  Object.assign(headers, { 0: '订单编号', 3: '卖家公司名', 5: '货品总价(元)', 6: '运费(元)', 7: '涨价或折扣(元)', 8: '实付款(元)', 9: '订单状态', 10: '订单创建时间', 18: '货品标题', 19: '单价(元)', 20: '数量', 24: 'Offer ID', 25: 'SKU ID', 28: '货品种类' })
  worksheet.addRow(headers)
  const row = worksheet.addRow([])
  row.getCell(1).value = 1234567890123456
  row.getCell(4).value = 'Synthetic supplier'
  row.getCell(6).value = 1
  row.getCell(9).value = 1
  row.getCell(10).value = '等待卖家发货'
  row.getCell(19).value = 'Synthetic product'
  row.getCell(20).value = 1
  row.getCell(21).value = 1
  row.getCell(25).value = '1044064936001'
  row.getCell(26).value = '6288617970001'
  const bytes = new Uint8Array(await workbook.xlsx.writeBuffer())
  const parsed = await parseProcurementImport('unsafe-id.xlsx', bytes)
  assert.equal(parsed.lines.length, 0)
  assert.deepEqual(parsed.errors, [{ rowNumber: 2, code: 'numeric_identifier_precision_loss' }])
})

test('CSV preview handles quoted commas and preserves the same six-decimal payment cap', async () => {
  const headers = Array.from({ length: 50 }, (_, index) => `Synthetic column ${index + 1}`)
  Object.assign(headers, { 0: '订单编号', 3: '卖家公司名', 5: '货品总价(元)', 6: '运费(元)', 7: '涨价或折扣(元)', 8: '实付款(元)', 9: '订单状态', 10: '订单创建时间', 18: '货品标题', 19: '单价(元)', 20: '数量', 24: 'Offer ID', 25: 'SKU ID', 28: '货品种类' })
  const row = Array.from({ length: 50 }, () => '')
  Object.assign(row, { 0: '9800000000000001234', 3: 'Synthetic supplier', 5: '8.000000', 6: '6.000000', 7: '0', 8: '11', 9: '等待买家确认收货', 10: '2026-12-13 11:27:33', 18: 'Synthetic, quoted product', 19: '8', 20: '1', 21: '件', 22: '-9.24', 24: '1044064936001', 25: '6288617970001', 28: '1' })
  const escape = (value: string) => /[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value
  const csv = [headers, row].map((cells) => cells.map((value) => escape(String(value))).join(',')).join('\r\n')
  const parsed = await parseProcurementImport('synthetic.csv', new TextEncoder().encode(csv))
  assert.equal(parsed.rowCount, 1)
  assert.equal(parsed.errors.length, 0)
  assert.equal(parsed.lines[0]?.productTitle, 'Synthetic, quoted product')
  assert.equal(parsed.lines[0]?.orderedAt, '2026-12-13T03:27:33.000Z')
  assert.equal(parsed.lines[0]?.lineGoodsAmountNet, '5.000000')
  assert.equal(parsed.lines[0]?.shippingFeeAmount, '6.000000')
})

test('a matching positive piece count with a lower retained goods total is warned as a suspected partial refund', async () => {
  const workbook = new ExcelJS.Workbook()
  const worksheet = workbook.addWorksheet('synthetic')
  const headers = Array.from({ length: 50 }, (_, index) => `Synthetic column ${index + 1}`)
  Object.assign(headers, { 0: '订单编号', 3: '卖家公司名', 5: '货品总价(元)', 6: '运费(元)', 7: '涨价或折扣(元)', 8: '实付款(元)', 9: '订单状态', 10: '订单创建时间', 18: '货品标题', 19: '单价(元)', 20: '数量', 24: 'Offer ID', 25: 'SKU ID', 28: '货品种类' })
  worksheet.addRow(headers)
  const row = worksheet.addRow([])
  const cells: Record<number, string | number> = { 1: '3316623458214084282', 4: 'Synthetic supplier', 6: 20, 7: 0, 8: 0, 9: 8, 10: '等待买家确认收货', 19: 'Synthetic item', 20: 8, 21: 1, 25: '1044064936001', 26: '6288617970001', 29: 1 }
  for (const [column, value] of Object.entries(cells)) row.getCell(Number(column)).value = value
  const parsed = await parseProcurementImport('refund.xlsx', new Uint8Array(await workbook.xlsx.writeBuffer()))
  assert.deepEqual(parsed.errors, [])
  assert.deepEqual(parsed.warnings, [{ externalOrderId: '3316623458214084282', code: 'order_goods_total_partial_refund_suspected', diffAmount: '12.000000' }])
  assert.equal(parsed.lines[0]?.goodsTotalAmount, '20.000000')
  assert.equal(parsed.lines[0]?.paidTotalAmount, '8.000000')
  assert.equal(parsed.lines[0]?.lineGoodsAmountNet, '3.200000')
  assert.equal(parsed.lines[0]?.partialRefundSuspected, true)
})
