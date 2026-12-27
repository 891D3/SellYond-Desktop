import assert from 'node:assert/strict'
import { test } from 'node:test'
import { procurementReturnBadge } from '../apps/web/src/features/procurement-orders/procurement-return-status.ts'

test('采购状态栏仅为已确认的部分退货显示徽标，并保留关闭与全退优先级', () => {
  const base = { orderStatus: 'open', orderClosedBySource: false }
  assert.deepEqual(procurementReturnBadge({ ...base, sourceIsReturned: true, fullyReturned: false }), { label: '部分退货', variant: 'warning', testId: 'procurement-partial-return-badge' })
  assert.equal(procurementReturnBadge({ ...base, sourceIsReturned: false, fullyReturned: false }), null)
  assert.equal(procurementReturnBadge({ ...base, sourceIsReturned: null, fullyReturned: null }), null)
  assert.deepEqual(procurementReturnBadge({ ...base, sourceIsReturned: true, fullyReturned: true }), { label: '来源全退', variant: 'warning' })
  assert.deepEqual(procurementReturnBadge({ ...base, orderStatus: 'closed', sourceIsReturned: true, fullyReturned: false }), { label: '已关闭', variant: 'secondary' })
  assert.deepEqual(procurementReturnBadge({ ...base, orderClosedBySource: true, sourceIsReturned: true, fullyReturned: false }), { label: '已关闭', variant: 'secondary' })
})
