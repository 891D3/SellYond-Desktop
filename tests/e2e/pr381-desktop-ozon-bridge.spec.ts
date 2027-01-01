import { expect, test } from '@playwright/test'
import { mkdir, readFile } from 'node:fs/promises'
import { resolve } from 'node:path'

test('desktop Ozon bridge renders product metrics and aligns store selectors', async ({ page }) => {
  const syntheticPng = Array.from(await readFile(resolve(process.cwd(), 'tests/e2e/fixtures/item393-thumbnail.png')))
  const screenshots = resolve(process.cwd(), 'docs/system-framework/item-393-review-screenshots')
  const product = {
    productId: '70017', offerId: 'SYN-17', name: 'Synthetic Ozon product', status: 'on_sale', readyToSell: true,
    stock: 0, rfbsStock: '4', mainImageUrl: 'https://127.0.0.1/synthetic.jpg', imagePath: '/synthetic/media/products/ozon/product.png',
    priceMinor: 1234, currency: 'RUB', observedAt: '2026-12-28T00:00:00Z', ozonSku: '70017',
    imageUrls: ['https://127.0.0.1/synthetic.jpg'], marketingSellerPrice: '11.99', minPrice: '10.00',
    rating: '4.8', contentRating: '87', volumeWeightValue: '1.25',
  }
  const order = {
    id: 'synthetic-order-1', postingNumber: 'SYN-ORDER-1', orderNumber: 'SYN-ORDER-NUMBER', rawStatus: 'awaiting_packaging', status: 'awaiting_packaging',
    amountMinor: 2498, currency: 'RUB', observedAt: '2026-12-28T00:00:00Z', deliveryMethodName: 'Synthetic courier', trackingNumber: 'SYNTHETIC-TRACKING',
    warehouseName: 'Synthetic warehouse', tplProviderId: '123', tplProviderName: 'Synthetic carrier', inProcessAt: '2026-12-27T18:30:00Z',
    shipmentDate: '2026-12-29T18:30:00Z', deliveringDate: '2026-12-30T08:00:00Z',
    items: [{ id: 'synthetic-line-1', offerId: 'SYN-OFFER', ozonSku: '70017', name: 'Synthetic order product', quantity: 2, price: '12.49', currencyCode: 'RUB', imageUrl: 'https://127.0.0.1/item387-synthetic.svg', imageProductId: '70017' }],
  }
  await page.addInitScript(({ productRow, orderRow }) => {
    const target = window as Window & { __TAURI__?: { core: { invoke: (command: string) => Promise<unknown>; convertFileSrc: (path: string) => string } }; __pr381Calls?: string[] }
    target.__pr381Calls = []
    target.__TAURI__ = { core: { convertFileSrc: (path: string) => path.includes('/media/products/ozon/') ? `${location.origin}/item383-synthetic-image.svg` : '', invoke: async (command: string) => {
      target.__pr381Calls!.push(command)
      if (command === 'online_product_image') return { contentType: 'image/png', bytes: productRow.imageBytes }
      if (command === 'config_get_desktop_settings') return { stores: [{ id: 'ozon', name: 'Synthetic store' }], httpEnabled: false, httpPort: 17890, closeAction: 'tray', version: 'test' }
      if (command === 'online_products_list') return { items: [productRow] }
      if (command === 'sku_mappings_list') return { items: [] }
      if (command === 'ozon_products_sync_now') return { products: 1, pageCount: 1 }
      if (command === 'ozon_orders_sync_now') return { orders: 1, pageCount: 1 }
      if (command === 'ozon_orders_list') return { items: [orderRow] }
      if (command === 'ozon_order_detail') return { ...orderRow, deliveryMethod: orderRow.deliveryMethodName }
      if (command === 'ozon_order_status_counts') return {}
      if (command === 'ozon_sync_state') return { status: 'idle' }
      if (command === 'master_data_skus') return { items: [] }
      return {}
    } } }
  }, { productRow: { ...product, imageBytes: syntheticPng }, orderRow: order })
  await page.route('**/item383-synthetic-image.svg', (route) => route.fulfill({ status: 200, contentType: 'image/png', body: Buffer.from(syntheticPng) }))
  await page.route('**/item387-synthetic.svg', (route) => route.fulfill({ status: 200, contentType: 'image/png', body: Buffer.from(syntheticPng) }))

  await page.goto('/?desktop=1#ozon-online-products')
  const row = page.getByRole('row').filter({ hasText: 'Synthetic Ozon product' })
  await expect(row).toBeVisible()
  await expect(row).toContainText('在售')
  await expect(row).toContainText('SKU：70017')
  await expect(row.getByTestId('ozon-price-product-price')).toContainText('12.34')
  await expect(row.getByTestId('ozon-price-marketing-seller-price')).toContainText('11.99')
  await expect(row.getByTestId('ozon-price-min-price')).toContainText('10.00')
  await expect(row.getByTestId('ozon-reviews-count')).toContainText('—')
  await expect(row).toContainText('4')
  await expect(row).toContainText('4.8')
  await expect(row).toContainText('87')
  await expect(row).toContainText('1.25 kg')
  const productImage = row.locator('img').first()
  await expect.poll(() => productImage.evaluate((image: HTMLImageElement) => {
    if (!image.src.startsWith('blob:') || !image.complete || image.naturalWidth < 64 || image.naturalHeight < 64) return false
    const canvas = document.createElement('canvas'); canvas.width = canvas.height = 64
    const context = canvas.getContext('2d'); if (!context) return false
    context.drawImage(image, 0, 0)
    const blue = context.getImageData(16, 32, 1, 1).data
    const orange = context.getImageData(48, 32, 1, 1).data
    return blue[2]! > blue[0]! * 2 && orange[0]! > orange[2]! * 2 && blue[3] === 255 && orange[3] === 255
  })).toBe(true)
  await expect.poll(() => page.getByRole('combobox', { name: '门店' }).evaluate((element) => Math.round(element.getBoundingClientRect().width))).toBe(260)
  await mkdir(screenshots, { recursive: true })
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' })
  await page.screenshot({ path: resolve(screenshots, 'online-products-1440-light.png'), fullPage: true, animations: 'disabled' })
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' })
  await page.screenshot({ path: resolve(screenshots, 'online-products-1440-dark.png'), fullPage: true, animations: 'disabled' })
  await page.locator('.ozon-products-table-body-scroll [data-slot="table-container"]').evaluate((element) => { element.scrollLeft = element.scrollWidth })
  await page.waitForTimeout(120)
  await page.screenshot({ path: resolve(screenshots, 'online-products-1440-light-right.png'), fullPage: true, animations: 'disabled' })

  await page.getByRole('button', { name: '同步商品' }).click()
  await expect(page.locator('[data-slot="toast-description"]').filter({ hasText: '已完成 1 页、1 条商品同步' })).toBeVisible()
  const afterProductSync = await page.evaluate(() => (window as Window & { __pr381Calls?: string[] }).__pr381Calls ?? [])
  expect(afterProductSync).toContain('ozon_products_sync_now')
  expect(afterProductSync).not.toContain('ozon_orders_sync_now')

  await page.goto('/?desktop=1#ozon-orders')
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' })
  await expect.poll(() => page.getByRole('combobox', { name: '门店' }).evaluate((element) => Math.round(element.getBoundingClientRect().width))).toBe(260)
  await expect(page.getByRole('row').filter({ hasText: 'SYN-ORDER-1' })).toBeVisible()
  const actionsHeader = page.getByRole('columnheader', { name: '操作' })
  await expect(actionsHeader).toBeVisible()
  const actionGeometry = await actionsHeader.evaluate((element) => ({ right: Math.ceil(element.getBoundingClientRect().right), viewport: window.innerWidth }))
  expect(actionGeometry.right).toBeLessThanOrEqual(actionGeometry.viewport)
  await page.getByRole('button', { name: '查看详情' }).click()
  const orderDrawer = page.locator('.ozon-order-drawer')
  await expect(orderDrawer.locator('.ozon-order-item').getByText('Synthetic order product')).toBeVisible()
  await expect(orderDrawer.getByText('货号 SYN-OFFER · Ozon SKU 70017')).toBeVisible()
  await expect(orderDrawer.getByText('单价 12.49 RUB')).toBeVisible()
  await expect(orderDrawer.getByText('Synthetic courier', { exact: true })).toBeVisible()
  await expect(orderDrawer.getByText('Synthetic warehouse', { exact: true })).toBeVisible()
  await expect(orderDrawer.getByText('Synthetic carrier · 123', { exact: true })).toBeVisible()
  await expect(orderDrawer.getByText('SYNTHETIC-TRACKING', { exact: true })).toBeVisible()
  const orderImage = orderDrawer.locator('.ozon-order-item img').first()
  await expect.poll(() => orderImage.evaluate((image: HTMLImageElement) => {
    if (!image.complete || image.naturalWidth < 64 || image.naturalHeight < 64) return false
    const canvas = document.createElement('canvas'); canvas.width = canvas.height = 64
    const context = canvas.getContext('2d'); if (!context) return false
    context.drawImage(image, 0, 0)
    const blue = context.getImageData(16, 32, 1, 1).data
    const orange = context.getImageData(48, 32, 1, 1).data
    return blue[2]! > blue[0]! * 2 && orange[0]! > orange[2]! * 2 && blue[3] === 255 && orange[3] === 255
  })).toBe(true)
  await page.screenshot({ path: resolve(screenshots, 'order-detail-1440-light.png'), fullPage: true, animations: 'disabled' })
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' })
  await page.screenshot({ path: resolve(screenshots, 'order-detail-1440-dark.png'), fullPage: true, animations: 'disabled' })
  await page.getByRole('button', { name: '关闭订单详情' }).click()
  await page.getByRole('button', { name: '同步订单' }).click()
  await expect.poll(() => page.evaluate(() => (window as Window & { __pr381Calls?: string[] }).__pr381Calls ?? [])).toContain('ozon_orders_sync_now')
  const labels = await page.evaluate(async () => {
    const response = await fetch('/api/ozon/stores/ozon/orders/labels?organizationId=synthetic', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ postingNumbers: ['SYN-17'] }) })
    return { status: response.status, body: await response.json() }
  })
  expect(labels.status).toBe(501)
  expect(labels.body.error).toBe('desktop_label_api_not_connected')

  await page.goto('/?desktop=1#ozon-keywords')
  await expect.poll(() => page.getByRole('combobox', { name: '选择 Ozon 门店' }).evaluate((element) => Math.round(element.getBoundingClientRect().width))).toBe(260)
})
