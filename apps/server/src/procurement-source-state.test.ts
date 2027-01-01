import assert from 'node:assert/strict'
import { test } from 'node:test'
import { projectProcurementOrderStatus, projectProcurementSourceState, type ProcurementSourceState } from './procurement-source-state.js'

const unknownState: ProcurementSourceState = {
  sourceIsReceived: null, sourceIsReturned: null, sourceReturnedQty: null,
  sourceReceiptStatus: null, sourceReturnStatus: null,
}

test('unmapped source receipt/return remains unknown and does not infer not received', () => {
  const projected = projectProcurementSourceState({
    sourceIsReceived: null, sourceIsReturned: null, sourceReturnedQty: null,
    sourceReceiptStatus: null, sourceReturnStatus: null,
  }, '5.000000', false)

  assert.equal(projected.actualReceivedQty, null)
  assert.equal(projected.receiptKnowledge, 'unknown')
  assert.equal(projected.fullyReturned, null)
})

test('normalized source state derives actual received quantity and distinguishes partial from full return', () => {
  const partial = projectProcurementSourceState({
    sourceIsReceived: true, sourceIsReturned: true, sourceReturnedQty: '2.000000',
    sourceReceiptStatus: 'received', sourceReturnStatus: 'partial',
  }, '5.000000', false)
  const full = projectProcurementSourceState({
    sourceIsReceived: true, sourceIsReturned: true, sourceReturnedQty: '5.000000',
    sourceReceiptStatus: 'received', sourceReturnStatus: 'full',
  }, '5.000000', false)

  assert.equal(partial.actualReceivedQty, '3')
  assert.equal(partial.fullyReturned, false)
  assert.equal(full.actualReceivedQty, '0')
  assert.equal(full.fullyReturned, true)
})

test('source-closed order projects zero actual received quantity', () => {
  const projected = projectProcurementSourceState({
    sourceIsReceived: null, sourceIsReturned: null, sourceReturnedQty: null,
    sourceReceiptStatus: null, sourceReturnStatus: null,
  }, '5.000000', true)
  assert.equal(projected.actualReceivedQty, '0')
  assert.equal(projected.orderClosedBySource, true)
})

test('order closes only when source is closed or every normalized line is fully returned', () => {
  const returned: ProcurementSourceState = { sourceIsReceived: true, sourceIsReturned: true, sourceReturnedQty: '5', sourceReceiptStatus: null, sourceReturnStatus: 'full' }
  const partial: ProcurementSourceState = { sourceIsReceived: true, sourceIsReturned: true, sourceReturnedQty: '2', sourceReceiptStatus: null, sourceReturnStatus: 'partial' }

  assert.equal(projectProcurementOrderStatus(false, [returned, returned], ['5', '3']), 'closed')
  assert.equal(projectProcurementOrderStatus(false, [returned, partial], ['5', '3']), 'open')
  assert.equal(projectProcurementOrderStatus(true, [unknownState], ['5']), 'closed')
})
