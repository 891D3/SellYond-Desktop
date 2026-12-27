import assert from 'node:assert/strict'
import { test } from 'node:test'
import { countMissingExternalLineDetail, missingExternalLineDetailNotice } from '../apps/web/src/features/procurement-import/procurement-import-errors.ts'

test('无商品明细残行摘要按行号去重并生成统一中文提示', () => {
  assert.equal(countMissingExternalLineDetail([
    { rowNumber: 42, code: 'missing_external_line_detail' },
    { rowNumber: 42, code: 'order_goods_total_mismatch' },
    { rowNumber: 57, code: 'missing_external_line_detail' },
    { rowNumber: 58, code: 'invalid_quantity' },
  ]), 2)
  assert.equal(countMissingExternalLineDetail([{ rowNumber: 58, code: 'invalid_quantity' }]), 0)
  assert.equal(
    missingExternalLineDetailNotice(1),
    '检测到 1 行无商品明细，已跳过（可能为退货/退款订单或导出残行），请复核',
  )
})
