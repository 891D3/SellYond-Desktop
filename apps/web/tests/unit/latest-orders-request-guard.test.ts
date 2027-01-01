import assert from 'node:assert/strict'
import test from 'node:test'
import { LatestOrdersRequestGuard } from '../../src/features/ozon-orders/latest-orders-request-guard'

test('拒绝查询条件变化后才启动的旧闭包', () => {
  const guard = new LatestOrdersRequestGuard()
  const oldQueryKey = JSON.stringify(['store-a', 'awaiting_deliver', 'SYNTH-OLD', '0', 10])
  const currentQueryKey = JSON.stringify(['store-a', 'awaiting_deliver', 'SYNTH-CURRENT', '0', 10])

  guard.setCurrentKey(oldQueryKey)
  const staleLoadOrders = () => guard.begin(oldQueryKey)
  guard.setCurrentKey(currentQueryKey)

  assert.equal(staleLoadOrders(), null)
  const currentRequestId = guard.begin(currentQueryKey)
  assert.notEqual(currentRequestId, null)
  assert.equal(guard.isCurrent(currentQueryKey, currentRequestId!), true)
})

test('同步刷新与搜索交错时只提交当前搜索结果', async () => {
  const guard = new LatestOrdersRequestGuard()
  const oldQueryKey = JSON.stringify(['store-a', 'awaiting_deliver', '', '0', 10])
  const searchedKey = JSON.stringify(['store-a', 'awaiting_deliver', 'SYNTH-LABEL-BATCH-021', '0', 10])
  const displayedOrders: string[][] = []
  let resolveOld!: (orders: string[]) => void
  let resolveSearched!: (orders: string[]) => void
  const oldResponse = new Promise<string[]>((resolve) => { resolveOld = resolve })
  const searchedResponse = new Promise<string[]>((resolve) => { resolveSearched = resolve })

  async function applyResponse(key: string, requestId: number, response: Promise<string[]>) {
    const orders = await response
    if (guard.isCurrent(key, requestId)) displayedOrders.push(orders)
  }

  guard.setCurrentKey(oldQueryKey)
  const syncRefreshId = guard.begin(oldQueryKey)!
  const syncRefresh = applyResponse(oldQueryKey, syncRefreshId, oldResponse)
  guard.setCurrentKey(searchedKey)

  // 同步完成回调捕获了旧 query；它不能重新启动旧条件的读取。
  assert.equal(guard.begin(oldQueryKey), null)
  const searchRequestId = guard.begin(searchedKey)!
  const search = applyResponse(searchedKey, searchRequestId, searchedResponse)

  resolveSearched(['SYNTH-LABEL-BATCH-021'])
  await search
  resolveOld(Array.from({ length: 25 }, (_, index) => `SYNTH-LABEL-BATCH-${String(index + 1).padStart(3, '0')}`))
  await syncRefresh

  assert.deepEqual(displayedOrders, [['SYNTH-LABEL-BATCH-021']])
})
