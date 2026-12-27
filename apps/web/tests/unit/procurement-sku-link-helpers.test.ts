import assert from 'node:assert/strict'
import test from 'node:test'
import {
  cleanSourceSpecDisplay,
  detectSpecConflict,
  formatSkuSpecChips,
  groupCandidatesByProduct,
  type SkuCandidate,
} from '../../src/features/procurement-orders/sku-link-helpers.js'

test('formatSkuSpecChips cleans raw delimiters and highlights source-matched specs', () => {
  const chips = formatSkuSpecChips({ 规格: '颜色--豆沙色', 尺码: '均码' }, '颜色:豆沙色')
  assert.deepEqual(
    chips.map((chip) => ({ label: chip.label, matched: chip.matched, isDefault: chip.isDefault })),
    [
      { label: '颜色：豆沙色', matched: true, isDefault: false },
      { label: '尺码：均码', matched: false, isDefault: false },
    ],
  )

  const defaultChips = formatSkuSpecChips({}, '颜色:豆沙色')
  assert.deepEqual(defaultChips.map((chip) => ({ label: chip.label, isDefault: chip.isDefault })), [
    { label: '默认规格', isDefault: true },
  ])
})

test('detectSpecConflict warns only when both source and SKU have concrete non-overlapping specs', () => {
  assert.equal(cleanSourceSpecDisplay('规格型号: 颜色--豆沙色'), '颜色：豆沙色')
  assert.equal(cleanSourceSpecDisplay('颜色--豆沙色'), '颜色：豆沙色')

  // 来源“豆沙色” vs 所选“黑色” -> 冲突（不会因为键名“颜色”误判为命中）
  const conflict = detectSpecConflict('颜色:豆沙色', { 颜色: '黑色' })
  assert.ok(conflict)
  assert.equal(conflict.message, '来源规格为「颜色：豆沙色」，所选 SKU 为「颜色：黑色」，请核对后再确认。')

  // 来源“豆沙色” vs 所选“豆沙色” -> 命中，不报警
  assert.equal(detectSpecConflict('颜色:豆沙色', { 颜色: '豆沙色' }), null)

  // 来源空规格或 SKU 默认规格 -> 不触发误报
  assert.equal(detectSpecConflict(null, { 颜色: '黑色' }), null)
  assert.equal(detectSpecConflict('颜色:豆沙色', {}), null)
})

test('groupCandidatesByProduct deduplicates SPU groups while preserving recommendation order', () => {
  const sample = (overrides: Partial<SkuCandidate>): SkuCandidate => ({
    skuId: 'sku-1',
    productId: 'prod-1',
    skuCode: 'PD-1',
    productCode: 'PD',
    productName: '针织帽',
    variantAttributes: { 颜色: '豆沙色' },
    barcode: null,
    primaryImageUrl: null,
    productSkuCount: 7,
    profileIncomplete: false,
    score: 90,
    reason: '商品名称重合 + 规格命中：豆沙色',
    method: 'similarity',
    matchedSpecTokens: ['豆沙', '沙色'],
    matchedTitleTokens: ['针织'],
    ...overrides,
  })

  const groups = groupCandidatesByProduct([
    sample({ skuId: 's1', productId: 'p1', skuCode: 'PD1-1', productSkuCount: 7 }),
    sample({ skuId: 's2', productId: 'p2', skuCode: 'PD2-1', productName: '围巾', productSkuCount: 2 }),
    sample({ skuId: 's3', productId: 'p1', skuCode: 'PD1-2', productSkuCount: 7 }),
  ])

  assert.equal(groups.length, 2)
  assert.equal(groups[0]?.productId, 'p1')
  assert.deepEqual(groups[0]?.candidates.map((c) => c.skuId), ['s1', 's3'])
  assert.equal(groups[1]?.productId, 'p2')
})
