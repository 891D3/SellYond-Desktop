import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { expect, test, type Page } from '@playwright/test'

const screenshots = resolve(process.cwd(), 'docs/system-framework/item-401-review-screenshots')

type SyntheticLine = {
  id: string
  lineNumber: number
  skuId: null
  purpose: string
  productName: string
  quantity: number
  unitAmountMinor: number
  sourceLineMissing: false
  externalLineId: string
  externalProductId: string
  externalSkuId: string
  specText: string
  supplierSkuCode: string
  model: string
  unitCode: string
  unitPriceMinor: number
  lineGoodsAmountRawMinor: number
  lineGoodsAmountNetMinor: number
  shippingFeeMinor: number
}

type SyntheticOrder = {
  id: string
  orderCode: string
  orderNumber: string
  supplierName: string
  currency: string
  totalAmountMinor: number
  partialRefundSuspected: false
  createdAt: string
  updatedAt: string
  sourceOrderStatus: string
  orderStatus: string
  orderedAt: string
  paidAt: null
  goodsTotalMinor: number
  shippingFeeMinor: number
  sellerAdjustmentMinor: number
  lines: SyntheticLine[]
}

function syntheticOrders(): SyntheticOrder[] {
  return Array.from({ length: 4 }, (_, index) => {
    const id = `item401-order-${index + 1}`
    return {
      id,
      orderCode: `PO20261229-${String(index + 1).padStart(6, '0')}`,
      orderNumber: `SYNTH-ITEM401-${index + 1}`,
      supplierName: `合成供应商 ${index + 1}`,
      currency: 'CNY',
      totalAmountMinor: 1200,
      partialRefundSuspected: false,
      createdAt: '2026-12-28T03:30:00.000Z',
      updatedAt: '2026-12-28T03:30:00.000Z',
      sourceOrderStatus: '等待卖家发货',
      orderStatus: 'open',
      orderedAt: '2026-12-28T03:30:00.000Z',
      paidAt: null,
      goodsTotalMinor: 1200,
      shippingFeeMinor: 0,
      sellerAdjustmentMinor: 0,
      lines: [{
        id: `item401-line-${index + 1}`,
        lineNumber: 1,
        skuId: null,
        purpose: 'unclassified',
        productName: `合成商品 ${index + 1}`,
        quantity: 1,
        unitAmountMinor: 1200,
        sourceLineMissing: false,
        externalLineId: `source-line-${index + 1}`,
        externalProductId: `123456789${index}`,
        externalSkuId: `source-sku-${index + 1}`,
        specText: `蓝色 ${index + 1}`,
        supplierSkuCode: `SUPPLIER-CODE-${index + 1}`,
        model: `MODEL-${index + 1}`,
        unitCode: '件',
        unitPriceMinor: 1200,
        lineGoodsAmountRawMinor: 1200,
        lineGoodsAmountNetMinor: 1200,
        shippingFeeMinor: 0,
      }],
    }
  })
}

async function openSyntheticProcurement(page: Page) {
  const orders = syntheticOrders()
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.addInitScript((items) => {
    Object.defineProperty(window, '__item401PurposeWrites', { configurable: true, value: [] })
    Object.defineProperty(window, '__TAURI__', { configurable: true, value: { core: { invoke: async (command: string, args?: { lineIds?: string[]; purpose?: string }) => {
      if (command === 'config_get_desktop_settings') return { stores: [], httpEnabled: false, httpPort: 17890, closeAction: 'tray', version: '1.0.0-test', updaterStatus: '尚未检查更新' }
      if (command === 'mcp_get_status') return { enabled: false, bindHost: '127.0.0.1', port: 17890, tokenConfigured: false }
      if (command === 'procurement_documents_list') return { items }
      if (command === 'procurement_mark_purpose') {
        const lineIds = args?.lineIds ?? []
        const purpose = args?.purpose ?? 'unclassified'
        ;(window as unknown as { __item401PurposeWrites: Array<{ lineIds: string[]; purpose: string }> }).__item401PurposeWrites.push({ lineIds, purpose })
        let changedCount = 0
        for (const order of items) for (const line of order.lines) if (lineIds.includes(line.id) && line.purpose !== purpose) { line.purpose = purpose; changedCount += 1 }
        return { changedCount }
      }
      if (command === 'master_data_skus' || command === 'suppliers_list' || command === 'ozon_orders_list' || command === 'online_products_list' || command === 'sku_mappings_list' || command === 'keyword_translation_view') return { items: [] }
      if (command === 'products_list') return { products: [] }
      if (command === 'ozon_order_status_counts') return { total: 0 }
      return {}
    } } } })
  }, orders)
  await page.goto('/?desktop=1#procurement-orders')
  await expect(page.getByTestId('procurement-orders-workbench')).toBeVisible()
  await expect(page.getByTestId('procurement-order-group')).toHaveCount(4)
}

test('Item 401 procurement polish: four purpose choices, centered SKU association, and review screenshots', async ({ page }) => {
  await mkdir(screenshots, { recursive: true })
  const pageErrors: string[] = []
  page.on('pageerror', (error) => pageErrors.push(error.message))
  await openSyntheticProcurement(page)

  const sourceRow = page.getByTestId('procurement-order-line').first()
  await expect(sourceRow.getByTestId('procurement-product-row-content')).toContainText('合成商品')
  await expect(sourceRow.getByTestId('procurement-product-row-content')).toContainText('1688 ↗')
  await expect(sourceRow.locator('.procurement-spec-chip')).toHaveText(/^规格型号: 蓝色/u)
  await expect(sourceRow.getByTestId('procurement-product-row-content')).not.toContainText(/货号|商品 ID|SUPPLIER-CODE|MODEL-|source-sku/u)
  await expect(sourceRow.locator('.procurement-source-trace')).toHaveCount(0)
  await expect(page.getByTestId('procurement-filter-hint')).toHaveCount(0)

  const centerErrors = await page.evaluate(() => {
    const header = document.querySelector<HTMLElement>('[data-testid="procurement-orders-table-header"] th.procurement-sku-head')
    const rowCells = Array.from(document.querySelectorAll<HTMLElement>('[data-testid="procurement-orders-table"] td.procurement-sku-cell'))
    const centerError = (element: HTMLElement) => {
      const cell = element.getBoundingClientRect()
      if (element === header) {
        const range = document.createRange()
        range.selectNodeContents(element)
        const text = range.getBoundingClientRect()
        return Math.abs((cell.left + cell.right) / 2 - (text.left + text.right) / 2)
      }
      const target = element.querySelector<HTMLElement>('.sku-link-cell')
      const range = document.createRange()
      range.selectNodeContents(target ?? element)
      const content = range.getBoundingClientRect()
      return Math.abs((cell.left + cell.right) / 2 - (content.left + content.right) / 2)
    }
    return { header: header ? centerError(header) : null, rows: rowCells.map(centerError) }
  })
  expect(centerErrors.header).not.toBeNull()
  expect(centerErrors.header!).toBeLessThanOrEqual(2)
  expect(centerErrors.rows.length).toBeGreaterThan(0)
  for (const centerError of centerErrors.rows) {
    expect(centerError).not.toBeNull()
    expect(centerError!).toBeLessThanOrEqual(2)
  }
  console.log(`Item 401 SKU horizontal center error (px): ${JSON.stringify(centerErrors)}`)

  await page.screenshot({ path: resolve(screenshots, 'procurement-orders-1440-light.png'), animations: 'disabled' })
  await page.evaluate(() => document.documentElement.classList.add('dark'))
  await expect.poll(() => page.evaluate(() => document.documentElement.classList.contains('dark'))).toBe(true)
  await page.screenshot({ path: resolve(screenshots, 'procurement-orders-1440-dark.png'), animations: 'disabled' })
  await page.evaluate(() => document.documentElement.classList.remove('dark'))

  const readWrites = () => page.evaluate(() => (window as unknown as { __item401PurposeWrites: Array<{ lineIds: string[]; purpose: string }> }).__item401PurposeWrites)
  const choosePurpose = async (label: string, value: string, lineId: string, orderCode: string) => {
    const order = page.locator(`[data-testid="procurement-order-group"][data-order-code="${orderCode}"]`)
    const trigger = order.getByTestId('procurement-order-purpose-trigger')
    await trigger.click()
    const options = page.getByRole('option')
    await expect(options).toHaveCount(4)
    for (const optionLabel of ['整单跨境备货', '整单赠品', '整单耗材', '整单自用']) await expect(page.getByRole('option', { name: optionLabel, exact: true })).toBeVisible()
    if (label === '整单赠品') await page.screenshot({ path: resolve(screenshots, 'procurement-bulk-purpose-open-1440-light.png'), animations: 'disabled' })
    await page.getByRole('option', { name: label, exact: true }).click({ force: true })
    await expect(page.getByRole('alert')).toHaveCount(0)
    await expect.poll(async () => (await readWrites()).length).toBeGreaterThan(value === 'gift' ? 0 : 1)
    await expect(page.locator(`[data-testid="procurement-order-line"][data-line-id="${lineId}"]`)).toContainText(label.slice(2))
    const recorded = await readWrites()
    expect(recorded.at(-1)).toEqual({ lineIds: [lineId], purpose: value })
  }
  await choosePurpose('整单赠品', 'gift', 'item401-line-1', 'PO20261229-000001')
  await choosePurpose('整单耗材', 'consumable', 'item401-line-2', 'PO20261229-000002')
  await expect(page.getByRole('alert')).toHaveCount(0)
  expect(pageErrors).toEqual([])
})
