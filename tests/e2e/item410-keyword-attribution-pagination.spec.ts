import { expect, test, type Page } from '@playwright/test'

async function openSingleSkuAttribution(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/previews/item410-keywords/?desktop=1#ozon-keywords?view=attribution&sku=preview-sku-001&batchId=preview-batch-001')
  await expect(page.getByTestId('ozon-keywords')).toBeVisible()
  await expect(page.locator('#keyword-attribution-table-frame [data-slot="table-scroll"] table tbody tr').first()).toBeVisible()
}

test('actual AppShell single-SKU attribution route uses the no-pagination footer and separate proxy', async ({ page }, testInfo) => {
  await openSingleSkuAttribution(page)
  const frame = page.locator('#keyword-attribution-table-frame')
  const footer = frame.locator('[data-slot="table-footer"]')
  const proxy = frame.locator('[data-slot="hscroll-proxy"]')
  await expect(frame).toHaveAttribute('data-show-pagination', 'false')
  await expect(footer).toHaveCount(1)
  await expect(footer).toBeHidden()
  await expect(footer).toHaveCSS('display', 'none')
  await expect(footer).toHaveCSS('height', '0px')
  await expect(footer).toHaveCSS('border-top-width', '0px')
  await expect(frame.locator('[data-slot="pagination-bar"]')).toHaveCount(0)
  await expect(proxy).toHaveCount(1)
  const proxyState = await frame.evaluate((root) => {
    const hiddenFooter = root.querySelector<HTMLElement>('[data-slot="table-footer"]')!
    const proxyTrack = root.querySelector<HTMLElement>('[data-slot="hscroll-proxy"]')!
    const scrollport = root.querySelector<HTMLElement>('[data-slot="table-scroll"]')!
    return {
      proxyOutsideFooter: !hiddenFooter.contains(proxyTrack),
      proxyParentSlot: proxyTrack.parentElement?.getAttribute('data-slot'),
      overflow: proxyTrack.dataset.overflow,
      proxyHeight: proxyTrack.getBoundingClientRect().height,
      scrollWidth: scrollport.scrollWidth,
      clientWidth: scrollport.clientWidth,
    }
  })
  expect(proxyState.proxyOutsideFooter).toBe(true)
  expect(proxyState.proxyParentSlot).toBe('table-footer-proxy')
  expect(proxyState.overflow).toBe(proxyState.scrollWidth > proxyState.clientWidth + 1 ? 'true' : 'false')
  expect(proxyState.proxyHeight).toBe(proxyState.overflow === 'true' ? 8 : 0)
  await page.screenshot({ path: testInfo.outputPath('attribution-single-sku-no-pager.png'), fullPage: true, animations: 'disabled' })
})

test('overview still keeps the actual paginated TableFrame footer', async ({ page }) => {
  await openSingleSkuAttribution(page)
  await page.getByTestId('keyword-view-overview').click()
  const frame = page.locator('#keyword-overview-table-frame')
  await expect(frame).toHaveAttribute('data-show-pagination', 'true')
  await expect(frame.locator('[data-slot="pagination-bar"]')).toBeVisible()
  await expect(frame.locator('[data-slot="table-footer"]')).toHaveCSS('border-top-width', '1px')
})
