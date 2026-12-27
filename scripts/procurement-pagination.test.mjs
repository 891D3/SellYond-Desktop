import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  PROCUREMENT_PAGE_SIZE_OPTIONS,
  formatProcurementSyncTime,
  procurementOrderRangeText,
  procurementPaginationItems,
  procurementSyncMetaText,
} from '../apps/web/src/features/procurement-orders/procurement-pagination.ts'

test('采购分页同步摘要对缺失或无效时间显示尚未同步，有效时间保持 MM/DD HH:mm', () => {
  assert.equal(formatProcurementSyncTime(null), '尚未同步')
  assert.equal(formatProcurementSyncTime(undefined), '尚未同步')
  assert.equal(formatProcurementSyncTime('not-a-date'), '尚未同步')
  assert.equal(procurementSyncMetaText(null), '上次同步：尚未同步')
  const localTimestamp = new Date(2026, 11, 17, 9, 5).toISOString()
  assert.equal(formatProcurementSyncTime(localTimestamp), '12/17 09:05')
  assert.equal(procurementSyncMetaText(localTimestamp), '上次同步：12/17 09:05 · 已同步')
})

test('采购分页订单序号连续时保留 Ozon 区间，拆单不连续时只列出当前页实际订单', () => {
  assert.deepEqual(PROCUREMENT_PAGE_SIZE_OPTIONS, [10, 20, 50, 100])
  assert.equal(procurementOrderRangeText({ totalOrders: 0, pageOrderRanks: [] }), '第 0–0 笔，共 0 笔')
  assert.equal(procurementOrderRangeText({ totalOrders: 12, pageOrderRanks: [10, 11, 12] }), '第 10–12 笔，共 12 笔')
  assert.equal(procurementOrderRangeText({ totalOrders: 8, pageOrderRanks: [5] }), '第 5–5 笔，共 8 笔')
  assert.equal(procurementOrderRangeText({ totalOrders: 8, pageOrderRanks: [8, 3, 4, 5] }), '第 3、4、5、8 笔，共 8 笔')
  assert.equal(procurementOrderRangeText({ totalOrders: 10, pageOrderRanks: [3, 6, 7, 8] }), '第 3、6、7、8 笔，共 10 笔')
  assert.deepEqual(procurementPaginationItems(1, 1), [1])
  assert.deepEqual(procurementPaginationItems(3, 5), [1, 2, 3, 4, 5])
  assert.deepEqual(procurementPaginationItems(2, 10), [1, 2, 3, 4, 'ellipsis', 10])
  assert.deepEqual(procurementPaginationItems(6, 10), [1, 'ellipsis', 5, 6, 7, 'ellipsis', 10])
  assert.deepEqual(procurementPaginationItems(9, 10), [1, 'ellipsis', 7, 8, 9, 10])
})
