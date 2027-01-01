import assert from 'node:assert/strict'
import test from 'node:test'
import { formatProcurementOrderTime, sortProcurementOrdersByDate } from '../../src/features/procurement-orders/procurement-date.js'

test('采购时间格式化兼容早期桌面记录中的 Excel 日期序列', () => {
  const serial = (Date.UTC(2024, 1, 29, 11, 30) - Date.UTC(1899, 11, 30)) / 86_400_000
  assert.equal(formatProcurementOrderTime(String(serial)), '2024/02/29 11:30')
})

test('采购时间格式化保留 ISO 时间并安全忽略无效值', () => {
  assert.equal(formatProcurementOrderTime('2024-02-29T03:30:00.000Z'), '2024/02/29 11:30')
  assert.equal(formatProcurementOrderTime('not-a-date'), null)
  assert.equal(formatProcurementOrderTime(null), null)
})

test('桌面采购单按下单时间倒序，忽略更新时间并将无效时间稳定放末尾', () => {
  const serial = (Date.UTC(2024, 1, 29, 11, 30) - Date.UTC(1899, 11, 30)) / 86_400_000
  const orders = sortProcurementOrdersByDate([
    { orderNumber: 'PO-OLD', orderedAt: '2024-02-28T03:30:00.000Z', updatedAt: '2099-01-01T00:00:00.000Z' },
    { orderNumber: 'PO-NEW', orderedAt: '2024-03-01T03:30:00.000Z', updatedAt: '2000-01-01T00:00:00.000Z' },
    { orderNumber: 'PO-SERIAL', orderedAt: String(serial), updatedAt: '2000-01-01T00:00:00.000Z' },
    { orderNumber: 'PO-TIE-A', orderedAt: '2024-02-29T03:30:00.000Z' },
    { orderNumber: 'PO-TIE-B', orderedAt: '2024-02-29T03:30:00.000Z' },
    { orderNumber: 'PO-EMPTY', orderedAt: '' },
    { orderNumber: 'PO-INVALID', orderedAt: 'not-a-date' },
  ])
  assert.deepEqual(orders.map((order) => order.orderNumber), [
    'PO-NEW', 'PO-TIE-B', 'PO-TIE-A', 'PO-SERIAL', 'PO-OLD', 'PO-INVALID', 'PO-EMPTY',
  ])
})
