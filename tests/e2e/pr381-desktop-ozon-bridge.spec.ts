import { expect, test } from '@playwright/test'
import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'

test('desktop Ozon product bridge maps detail metrics and keeps product and order sync independent', async ({ page }) => {
  const calls: string[] = []
  const screenshots = resolve(process.cwd(), 'docs/system-framework/item-383-review-screenshots')
  const product = {
    productId: '70017', offerId: 'SYN-17', name: 'Synthetic Ozon product', status: 'on_sale', readyToSell: true,
    stock: 0, rfbsStock: '4', mainImageUrl: 'https://127.0.0.1/synthetic.jpg', imagePath: '/synthetic/media/products/ozon/product.png',
    priceMinor: 1234, currency: 'RUB', observedAt: '2026-12-28T00:00:00Z', ozonSku: '70017',
    imageUrls: ['https://127.0.0.1/synthetic.jpg'], marketingSellerPrice: '11.99', minPrice: '10.00',
    rating: '4.8', contentRating: '87', volumeWeightValue: '1.25',
  }
  await page.addInitScript(({ productRow }) => {
    const target = window as Window & { __TAURI__?: { core: { invoke: (command: string) => Promise<unknown>; convertFileSrc: (path: string) => string } }; __pr381Calls?: string[] }
    target.__pr381Calls = []
    target.__TAURI__ = { core: { convertFileSrc: (path: string) => path.includes('/media/products/ozon/') ? `${location.origin}/item383-synthetic-image.svg` : '', invoke: async (command: string) => {
      target.__pr381Calls!.push(command)
      if (command === 'config_get_desktop_settings') return { stores: [{ id: 'ozon', name: 'Synthetic store' }], httpEnabled: false, httpPort: 17890, closeAction: 'tray', version: 'test' }
      if (command === 'online_products_list') return { items: [productRow] }
      if (command === 'sku_mappings_list') return { items: [] }
      if (command === 'ozon_products_sync_now') return { products: 1, pageCount: 1 }
      if (command === 'ozon_orders_sync_now') return { orders: 1, pageCount: 1 }
      if (command === 'ozon_orders_list') return { items: [] }
      if (command === 'ozon_order_status_counts') return {}
      if (command === 'ozon_sync_state') return { status: 'idle' }
      if (command === 'master_data_skus') return { items: [] }
      return {}
    } } }
  }, { productRow: product })
  await page.route('**/item383-synthetic-image.svg', (route) => route.fulfill({
    status: 200,
    contentType: 'image/svg+xml',
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="#e85d75"/></svg>',
  }))

  await page.goto('/?desktop=1#ozon-online-products')
  const row = page.getByRole('row').filter({ hasText: 'Synthetic Ozon product' })
  await expect(row).toBeVisible()
  await expect(row).toContainText('SKU：70017')
  await expect(row.getByTestId('ozon-price-product-price')).toContainText('12.34')
  await expect(row.getByTestId('ozon-price-marketing-seller-price')).toContainText('11.99')
  await expect(row.getByTestId('ozon-price-min-price')).toContainText('10.00')
  await expect(row).toContainText('4')
  await expect(row).toContainText('4.8')
  await expect(row).toContainText('87')
  await expect(row).toContainText('1.25 kg')
  const productImage = row.locator('img').first()
  await expect.poll(() => productImage.evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth > 0)).toBe(true)
  await mkdir(screenshots, { recursive: true })
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' })
  await page.screenshot({ path: resolve(screenshots, 'online-products-1440-light.png'), fullPage: true, animations: 'disabled' })
  await page.locator('.ozon-products-table-body-scroll [data-slot="table-container"]').evaluate((element) => { element.scrollLeft = element.scrollWidth })
  await page.waitForTimeout(120)
  await page.screenshot({ path: resolve(screenshots, 'online-products-1440-light-right.png'), fullPage: true, animations: 'disabled' })

  await page.getByRole('button', { name: '同步商品' }).click()
  await expect(page.locator('[data-slot="toast-description"]').filter({ hasText: '已完成 1 页、1 条商品同步' })).toBeVisible()
  const afterProductSync = await page.evaluate(() => (window as Window & { __pr381Calls?: string[] }).__pr381Calls ?? [])
  expect(afterProductSync).toContain('ozon_products_sync_now')
  expect(afterProductSync).not.toContain('ozon_orders_sync_now')

  await page.goto('/?desktop=1#ozon-orders')
  await page.getByRole('button', { name: '同步订单' }).click()
  await expect.poll(() => page.evaluate(() => (window as Window & { __pr381Calls?: string[] }).__pr381Calls ?? [])).toContain('ozon_orders_sync_now')
  const labels = await page.evaluate(async () => {
    const response = await fetch('/api/ozon/stores/ozon/orders/labels?organizationId=synthetic', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ postingNumbers: ['SYN-17'] }) })
    return { status: response.status, body: await response.json() }
  })
  expect(labels.status).toBe(501)
  expect(labels.body.error).toBe('desktop_label_api_not_connected')
})
