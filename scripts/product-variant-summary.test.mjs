import assert from 'node:assert/strict'
import test from 'node:test'

import { layoutVariantSummary } from '../apps/web/src/lib/product-variant-summary.ts'

/**
 * 使用固定字符宽度代替浏览器 Canvas，便于验证排版算法只依赖宽度而不依赖测试环境字体。
 * 每个字符按 10px 计算，空格的宽度也遵循同一规则。
 */
function fixedWidthContext() {
  return { measureText: (text) => ({ width: [...text].length * 10 }) }
}

test('变体摘要按累计宽度换行，省略提示始终留在第二行', () => {
  const layout = layoutVariantSummary(
    ['A'.repeat(6), 'B'.repeat(6), 'C'.repeat(6), '未命名变体'],
    100,
    {},
    fixedWidthContext(),
    '12px sans-serif',
  )
  const lines = layout.visibleText.split('\n')

  assert.equal(lines.length, 2)
  assert.match(lines[0], /^A{6}$/)
  assert.match(lines[1], /^\+ 3 个变体$/)
  assert.equal(layout.omittedCount, 3)
})

test('所有真实变体能在两行内放下时不生成省略提示', () => {
  const layout = layoutVariantSummary(
    ['A'.repeat(3), 'B'.repeat(3)],
    100,
    {},
    fixedWidthContext(),
    '12px sans-serif',
  )

  assert.equal(layout.visibleText, `${'A'.repeat(3)} ${'B'.repeat(3)}`)
  assert.equal(layout.omittedCount, 0)
})
