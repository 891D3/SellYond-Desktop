import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { expect, test, type Page } from '@playwright/test'

const screenshotDirectory = resolve(process.cwd(), 'docs/system-framework/item-408-review-screenshots')
test.describe.configure({ timeout: 120_000 })
test.use({ trace: 'off' })

/** UI/IPC mock 只覆盖 Desktop Preview 渲染与桥接契约；真实 SQLite 持久化由 Rust 集成用例覆盖。 */
async function installSyntheticIpc(page: Page) {
  await page.addInitScript(() => {
    const state = { suppliers: [] as Array<Record<string, unknown>>, imports: 0, calls: [] as Array<{ command: string; args?: Record<string, unknown> }> }
    const documents = [
      { sourceKey: 'SYN-408-A', orderNumber: 'SYN-408-ORDER-A', status: '交易成功', supplierName: 'Synthetic Supplier A', currency: 'CNY', totalAmountMinor: 1200, goodsTotalMinor: 1200, orderedAt: '2026-12-28T00:00:00.000Z', lines: [{ externalLineId: 'SYN-408-LINE-A', externalProductId: 'SYN-PRODUCT-A', externalSkuId: 'SYN-SKU-A', productTitle: 'Synthetic Product A', orderedQty: 1, unitPriceMinor: 1200, lineGoodsAmountRawMinor: 1200, lineGoodsAmountNetMinor: 1200 }] },
      { sourceKey: 'SYN-408-B', orderNumber: 'SYN-408-ORDER-B', status: '交易成功', supplierName: 'Synthetic Supplier B', currency: 'CNY', totalAmountMinor: 800, goodsTotalMinor: 800, orderedAt: '2026-12-28T00:00:00.000Z', lines: [{ externalLineId: 'SYN-408-LINE-B', externalProductId: 'SYN-PRODUCT-B', externalSkuId: 'SYN-SKU-B', productTitle: 'Synthetic Product B', orderedQty: 1, unitPriceMinor: 800, lineGoodsAmountRawMinor: 800, lineGoodsAmountNetMinor: 800 }] },
    ]
    Object.defineProperty(window, '__TAURI__', { configurable: true, value: { core: { invoke: async (command: string, args?: Record<string, unknown>) => {
      state.calls.push({ command, args })
      if (command === 'config_get_desktop_settings') return { stores: [], httpEnabled: false, httpPort: 17890, closeAction: 'tray', version: '1.0.0-test' }
      if (command === 'db_health') return { foreign_keys: true, journal_mode: 'wal', synchronous: 1, migration_version: 5 }
      if (command === 'procurement_parse_1688_file') return { documents, rowCount: 2 }
      if (command === 'suppliers_list') return { items: state.suppliers }
      if (command === 'procurement_documents_list') return { items: [] }
      if (command === 'procurement_import_1688_file') {
        const selected = Array.isArray(args?.createSupplierNames) ? args.createSupplierNames as string[] : []
        const created = state.imports === 0 ? selected.map((name, index) => ({ id: `SYN-408-SUP-${index + 1}`, supplierCode: `SYN-408-SUP-${index + 1}`, name })) : []
        if (state.imports === 0) state.suppliers = created.map((supplier) => ({ id: supplier.id, name: supplier.name, status: 'active', contact: null, notes: null }))
        state.imports += 1
        return { imported: 2, importedOrders: state.imports === 1 ? 2 : 0, updated: 0, duplicateSuspected: state.imports === 1 ? 0 : 2, skippedClosed: 0, warnings: [], unlinkedSupplierNames: [], createdSuppliers: created, createdSupplierCount: created.length, linkedSupplierOrderCount: state.imports === 1 ? 2 : 0 }
      }
      return { items: [] }
    } } } })
    Object.defineProperty(window, '__item408IpcState', { configurable: true, value: state })
  })
}

async function importTwoSuppliers(page: Page) {
  await page.goto('/?desktop=1#procurement-orders')
  await expect(page.getByTestId('procurement-orders-workbench')).toBeVisible()
  await page.getByTestId('procurement-actions').getByRole('button', { name: /1688订单导入/ }).click()
  await expect(page.getByTestId('procurement-import-workbench')).toBeVisible()
  await page.getByLabel('1688 订单文件').setInputFiles({ name: 'synthetic-item408.csv', mimeType: 'text/csv', buffer: Buffer.from('synthetic fixture') })
  await page.getByRole('button', { name: '校验并预览' }).click()
  await expect(page.getByTestId('procurement-import-summary')).toBeVisible()
  await page.getByRole('button', { name: '继续校验确认' }).click()
  const dialog = page.getByTestId('procurement-unmatched-suppliers-dialog')
  if (await dialog.isVisible().catch(() => false)) {
    await expect(dialog.getByRole('checkbox', { name: /新建供应商/ })).toHaveCount(2)
    await dialog.getByRole('button', { name: /确认创建并关联所选/ }).click()
  }
  await page.getByRole('checkbox', { name: /确认采购导入内容/ }).click()
  await page.getByRole('button', { name: '进入入库' }).click()
  await page.getByRole('button', { name: '确认导入快照' }).click()
}

for (const colorScheme of ['light', 'dark'] as const) {
  test(`item 408 ${colorScheme}: confirmed suppliers appear in master data and replay does not duplicate`, async ({ page }) => {
    const pageErrors: string[] = []
    page.on('pageerror', (error) => pageErrors.push(error.stack ?? error.message))
    await mkdir(screenshotDirectory, { recursive: true })
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' })
    await installSyntheticIpc(page)
    await importTwoSuppliers(page)
    await expect(page.getByTestId('procurement-import-commit')).toContainText('新建 2 家供应商')
    await expect(page.getByTestId('procurement-import-commit')).toContainText('关联 2 笔采购订单')
    await page.screenshot({ path: resolve(screenshotDirectory, `item-408-${colorScheme}-import-result.png`) })
    await page.getByRole('button', { name: '关闭 1688 订单导入与用途清单' }).click()
    await page.goto('/?desktop=1#suppliers')
    await expect(page.getByText('Synthetic Supplier A', { exact: true })).toBeVisible()
    await expect(page.getByText('Synthetic Supplier B', { exact: true })).toBeVisible()
    await page.screenshot({ path: resolve(screenshotDirectory, `item-408-${colorScheme}-supplier-master.png`) })
    const contract = await page.evaluate(() => {
      const state = (window as Window & { __item408IpcState: { calls: Array<{ command: string; args?: Record<string, unknown> }> } }).__item408IpcState
      return state.calls.find((call) => call.command === 'procurement_import_1688_file')?.args?.createSupplierNames
    })
    expect(contract).toEqual(['Synthetic Supplier A', 'Synthetic Supplier B'])
    await expect.poll(() => page.evaluate(() => (window as Window & { __item408IpcState: { suppliers: unknown[] } }).__item408IpcState.suppliers.length)).toBe(2)
    await importTwoSuppliers(page)
    await expect(page.getByTestId('procurement-import-commit')).toContainText('重复跳过 2 行')
    await page.goto('/?desktop=1#suppliers')
    await expect(page.getByText('Synthetic Supplier A', { exact: true })).toBeVisible()
    await expect(page.getByText('Synthetic Supplier B', { exact: true })).toBeVisible()
    await expect.poll(() => page.evaluate(() => (window as Window & { __item408IpcState: { suppliers: unknown[] } }).__item408IpcState.suppliers.length)).toBe(2)
    expect(pageErrors).toEqual([])
  })
}
