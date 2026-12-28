import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { expect, test, type Page } from '@playwright/test'

const screenshotDirectory = resolve(process.cwd(), 'docs/system-framework/item-388-review-screenshots')
test.describe.configure({ timeout: 120_000 })
test.use({ trace: 'off' })

/** 仅合成 63 笔可导入订单、23 笔关闭订单与 3 个未匹配供应商。 */
function syntheticOrders() {
  const nonce = randomUUID()
  const active = Array.from({ length: 63 }, (_, index) => {
    const supplierName = index === 62 ? 'Synthetic Supplier 4' : `Synthetic Supplier ${index % 3 + 1}`
    return {
      sourceKey: `SYN-379-${nonce}-${index + 1}`, orderNumber: `SYN-379-${nonce}-${index + 1}`,
      status: '交易成功', supplierName, currency: 'CNY', totalAmountMinor: 1000 + (index % 4) * 100,
      refundAmountMinor: 0, orderedAt: `2026-12-${String(index % 20 + 1).padStart(2, '0')}T02:00:00.000Z`, paidAt: `2026-12-${String(index % 20 + 1).padStart(2, '0')}T02:05:00.000Z`,
      goodsTotalMinor: 1000, shippingFeeMinor: (index % 4) * 100, sellerAdjustmentMinor: 0,
      lines: index === 62 ? [] : [
        { rowNumber: index + 2, externalLineId: `SYN-379-${nonce}-${index + 1}:100000000000:200000000000`, externalProductId: String(100000000000 + index), externalSkuId: String(200000000000 + index), productTitle: `Synthetic product ${index + 1}`, specText: `合成款${index + 1}-A`, supplierSkuCode: `SYN-SKU-${index + 1}-A`, model: `SYN-MODEL-${index + 1}-A`, unitCode: '件', orderedQty: index < 23 ? 2 : 1, unitPriceMinor: index < 23 ? 300 : 1000, lineGoodsAmountRawMinor: index < 23 ? 600 : 1000, lineGoodsAmountNetMinor: index < 23 ? 600 : 1000, shippingFeeMinor: (index % 4) * 100 },
        ...(index < 24 ? [{ rowNumber: index + 3, externalLineId: `SYN-379-${nonce}-${index + 1}:100000000001:200000000001`, externalProductId: String(100000000001 + index), externalSkuId: String(200000000001 + index), productTitle: `Synthetic product ${index + 1} alternate`, specText: `合成款${index + 1}-B`, supplierSkuCode: `SYN-SKU-${index + 1}-B`, model: `SYN-MODEL-${index + 1}-B`, unitCode: '件', orderedQty: 1, unitPriceMinor: 400, lineGoodsAmountRawMinor: 400, lineGoodsAmountNetMinor: 400, shippingFeeMinor: 0 }] : []),
      ],
    }
  })
  const closed = Array.from({ length: 23 }, (_, index) => ({ sourceKey: `SYN-CLOSED-${nonce}-${index + 1}`, orderNumber: `SYN-CLOSED-${nonce}-${index + 1}`, status: '交易关闭', supplierName: `Synthetic Closed Supplier ${index % 2 + 1}`, currency: 'CNY', totalAmountMinor: 1000, refundAmountMinor: 0, lines: [] }))
  return { active, closed }
}

/** 注入 Desktop Preview 批准的 Tauri IPC mock；线上与桌面生产代码仍调用实际 Rust 命令。 */
async function installDesktopIpcMock(page: Page) {
  await page.addInitScript(() => {
    const calls: Array<{ command: string; args: Record<string, unknown> | undefined }> = []
    const state = { documents: [] as Array<Record<string, unknown>>, suppliers: [] as Array<Record<string, unknown>>, parsed: null as Record<string, unknown> | null }
    const toLine = (order: Record<string, unknown>, line: Record<string, unknown>, index: number) => ({
      id: `SYN-PO-${index + 1}`, lineNumber: index + 1, skuId: null, productName: line.productTitle,
      quantity: line.orderedQty, unitAmountMinor: line.lineGoodsAmountNetMinor, sourceLineMissing: false,
      externalLineId: line.externalLineId, externalProductId: line.externalProductId, externalSkuId: line.externalSkuId,
      specText: line.specText, supplierSkuCode: line.supplierSkuCode, model: line.model, unitCode: line.unitCode,
      unitPriceMinor: line.unitPriceMinor, lineGoodsAmountRawMinor: line.lineGoodsAmountRawMinor,
      lineGoodsAmountNetMinor: line.lineGoodsAmountNetMinor, shippingFeeMinor: line.shippingFeeMinor ?? 0,
    })
    Object.defineProperty(window, '__TAURI__', { configurable: true, value: { core: { invoke: async (command: string, args?: Record<string, unknown>) => {
      calls.push({ command, args })
      if (command === 'config_get_desktop_settings') return { stores: [], httpEnabled: false, httpPort: 17890, closeAction: 'tray', version: '1.0.0-test' }
      if (command === 'db_health') return { foreign_keys: true, journal_mode: 'wal', synchronous: 1, migration_version: 5 }
      if (command === 'procurement_documents_list') {
        const search = String(args?.search ?? '').trim().toLocaleLowerCase()
        return { items: search ? state.documents.filter((order) => String(order.orderNumber ?? '').toLocaleLowerCase().includes(search) || String(order.supplierName ?? '').toLocaleLowerCase().includes(search) || (Array.isArray(order.lines) && order.lines.some((line) => String((line as Record<string, unknown>).productName ?? '').toLocaleLowerCase().includes(search)))) : state.documents }
      }
      if (command === 'suppliers_list') return { items: state.suppliers }
      if (command === 'procurement_parse_1688_file') return state.parsed ?? (window as Window & { __seedProcurementImport?: Record<string, unknown> }).__seedProcurementImport ?? { documents: [], rowCount: 0 }
      if (command === 'procurement_import_1688_file') {
        if ((window as Window & { __malformImportResult?: boolean }).__malformImportResult) return { imported: 'invalid-count', importedOrders: 63, skippedClosed: 23, skippedClosedOrders: [], warnings: [] }
        const selectedNames = Array.isArray(args?.createSupplierNames) ? args.createSupplierNames as string[] : []
        state.suppliers = selectedNames.map((name, index) => ({ id: `SYN-SUP-${index + 1}`, name, status: 'active', contact: null, notes: null }))
        const parsed = state.parsed ?? (window as Window & { __seedProcurementImport?: Record<string, unknown> }).__seedProcurementImport ?? {}
        const orders = Array.isArray(parsed.documents) ? parsed.documents as Array<Record<string, unknown>> : []
        state.documents = orders.filter((order) => order.status !== '交易关闭').map((order, orderIndex) => ({
          id: `SYN-ORDER-${orderIndex + 1}`, orderNumber: order.orderNumber, supplierName: order.supplierName,
          currency: 'CNY', totalAmountMinor: order.totalAmountMinor, partialRefundSuspected: false,
          sourceOrderStatus: order.status, orderStatus: 'open', orderedAt: order.orderedAt, paidAt: order.paidAt,
          goodsTotalMinor: order.goodsTotalMinor, shippingFeeMinor: order.shippingFeeMinor, sellerAdjustmentMinor: order.sellerAdjustmentMinor,
          supplierId: state.suppliers.find((supplier) => supplier.name === order.supplierName)?.id ?? null,
          createdAt: '2026-12-01T02:00:00.000Z', updatedAt: '2026-12-01T02:00:00.000Z',
          lines: (Array.isArray(order.lines) ? order.lines as Array<Record<string, unknown>> : []).length === 0
            ? [{ id: `SYN-PO-${orderIndex + 1}-missing`, lineNumber: 1, skuId: null, productName: '来源商品明细缺失', quantity: 0, unitAmountMinor: 0, sourceLineMissing: true, externalLineId: null, externalProductId: null, externalSkuId: null, specText: null, supplierSkuCode: null, model: null, unitCode: null, unitPriceMinor: 0, lineGoodsAmountRawMinor: 0, lineGoodsAmountNetMinor: 0, shippingFeeMinor: 0 }]
            : (order.lines as Array<Record<string, unknown>>).map((line, index) => toLine(order, line, orderIndex * 100 + index)),
        }))
        return { imported: orders.filter((order) => order.status !== '交易关闭').reduce((count, order) => count + (Array.isArray(order.lines) ? order.lines.length : 0), 0), importedOrders: 63, skippedClosed: 23, skippedClosedOrders: orders.filter((order) => order.status === '交易关闭').map((order) => order.orderNumber), warnings: [] }
      }
      if (command === 'procurement_purpose_queue' || command === 'procurement_documents_list') return { items: state.documents }
      if (command.startsWith('keyword_')) return { items: [] }
      if (command.startsWith('products_')) return { products: [] }
      if (command === 'master_data_skus') return { items: [] }
      return {}
    } } } })
    Object.defineProperty(window, '__procurementImportIpcCalls', { configurable: true, value: calls })
  })
}

async function openImport(page: Page, orders: ReturnType<typeof syntheticOrders>) {
  await installDesktopIpcMock(page)
  await page.goto('/?desktop=1#procurement-orders')
  await page.evaluate((parsed) => { (window as Window & { __seedProcurementImport?: unknown }).__seedProcurementImport = parsed }, { documents: [...orders.active, ...orders.closed], rowCount: 86 })
  await page.evaluate((parsed) => {
    const ipc = window as Window & { __TAURI__?: { core?: { invoke?: (command: string, args?: Record<string, unknown>) => Promise<unknown> } } }
    const original = ipc.__TAURI__!.core!.invoke!
    ipc.__TAURI__!.core!.invoke = async (command, args) => {
      if (command === 'procurement_parse_1688_file') {
        ;(window as Window & { __procurementImportIpcCalls: Array<{ command: string; args?: Record<string, unknown> }> }).__procurementImportIpcCalls.push({ command, args })
        return parsed
      }
      return original(command, args)
    }
  }, { documents: [...orders.active, ...orders.closed], rowCount: 86 })
  await expect(page.getByTestId('procurement-orders-workbench')).toBeVisible()
  await page.getByTestId('procurement-actions').getByRole('button', { name: /1688订单导入/ }).click()
  if (await page.getByTestId('procurement-purpose-queue').isVisible().catch(() => false)) await page.getByRole('button', { name: '导入1688', exact: true }).click()
  await expect(page.getByTestId('procurement-import-workbench')).toBeVisible()
}

test('desktop 1688 preview/import keeps 86 source records, 63 active orders and multi-spec details visible', async ({ page }) => {
  const pageErrors: string[] = []
  page.on('pageerror', (error) => pageErrors.push(error.stack ?? error.message))
  await mkdir(screenshotDirectory, { recursive: true })
  await page.setViewportSize({ width: 1440, height: 1000 })
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' })
  const orders = syntheticOrders()
  await openImport(page, orders)
  const dropzone = page.getByTestId('procurement-import-dropzone')
  const idleStyle = await dropzone.evaluate((element) => {
    const style = getComputedStyle(element)
    return `${style.backgroundColor}|${style.borderColor}`
  })
  await dropzone.dispatchEvent('dragenter', { dataTransfer: await page.evaluateHandle(() => new DataTransfer()) })
  await dropzone.dispatchEvent('dragover', { dataTransfer: await page.evaluateHandle(() => new DataTransfer()) })
  await expect(dropzone).toHaveAttribute('data-dragging', 'true')
  await expect.poll(async () => dropzone.evaluate((element) => {
    const style = getComputedStyle(element)
    return `${style.backgroundColor}|${style.borderColor}`
  })).not.toBe(idleStyle)
  await page.screenshot({ path: resolve(screenshotDirectory, '1688-import-dropzone-hover.png') })

  const csv = Buffer.from('订单编号,订单金额\nSYN-DRAG-1,10.00\n')
  const dispatchDrop = async (name: string, buffer: Buffer, mimeType: string) => page.evaluate(({ fileName, bytes, mime }) => {
    const target = document.querySelector<HTMLElement>('[data-testid="procurement-import-dropzone"]')!
    const transfer = new DataTransfer()
    transfer.items.add(new File([Uint8Array.from(bytes)], fileName, { type: mime }))
    target.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer }))
  }, { fileName: name, bytes: [...buffer], mime: mimeType })
  await dispatchDrop('synthetic-orders.csv', csv, 'text/csv')
  await expect(page.getByRole('button', { name: '校验并预览' })).toBeEnabled()
  await page.screenshot({ path: resolve(screenshotDirectory, '1688-import-dropzone-selected-csv.png') })
  await page.getByLabel('1688 订单文件').setInputFiles({ name: 'synthetic-orders.txt', mimeType: 'text/plain', buffer: Buffer.from('synthetic invalid extension') })
  await expect(page.getByTestId('procurement-import-file-error')).toContainText('.xlsx 或 .csv')
  await expect(page.getByRole('button', { name: '校验并预览' })).toBeDisabled()
  await page.getByLabel('1688 订单文件').setInputFiles({ name: 'oversize.csv', mimeType: 'text/csv', buffer: Buffer.alloc(10 * 1024 * 1024 + 1, 65) })
  await expect(page.getByTestId('procurement-import-file-error')).toContainText('超过 10 MB')
  await expect(page.getByRole('button', { name: '校验并预览' })).toBeDisabled()

  await dispatchDrop('synthetic-86.xlsx', Buffer.from('synthetic xlsx bytes'), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
  await expect(page.getByRole('button', { name: '校验并预览' })).toBeEnabled()
  await page.getByRole('button', { name: '校验并预览' }).click()
  const preview = page.getByTestId('procurement-import-summary')
  await expect(preview).toContainText('可导入 86 行')
  await expect(preview).toContainText('已跳过 23 笔交易关闭订单')
  await expect(preview.getByTestId('procurement-import-preview-table').locator('tbody tr')).toHaveCount(86)
  const previewTable = preview.getByTestId('procurement-import-preview-table')
  const firstFreightRow = previewTable.locator('tbody tr').filter({ hasText: 'Synthetic product 2' }).first()
  const secondFreightRow = previewTable.locator('tbody tr').filter({ hasText: 'Synthetic product 2 alternate' })
  await expect(firstFreightRow.locator('td').nth(6)).toHaveAttribute('title', '精确金额：1')
  await expect(secondFreightRow.locator('td').nth(6)).toHaveAttribute('title', '精确金额：0')
  await expect(preview).toContainText('未匹配 4 家')
  await expect(preview).toContainText('21 笔订单 / 29 行')
  await expect(preview).toContainText('1 笔订单 / 0 行')
  await page.screenshot({ path: resolve(screenshotDirectory, '1688-preview.png') })

  await page.getByRole('button', { name: '继续校验确认' }).click()
  const supplierDialog = page.getByTestId('procurement-unmatched-suppliers-dialog')
  await expect(supplierDialog).toBeVisible()
  await expect(supplierDialog).toHaveCSS('opacity', '1')
  await expect(supplierDialog.getByTestId('procurement-unmatched-supplier-row')).toHaveCount(4)
  await expect(supplierDialog.getByRole('checkbox', { name: /新建供应商/ })).toHaveCount(4)
  await supplierDialog.getByRole('checkbox', { name: /新建供应商 Synthetic Supplier 4/ }).click()
  await expect(supplierDialog.getByRole('button', { name: /确认创建并关联所选（3）/ })).toBeVisible()
  await page.screenshot({ path: resolve(screenshotDirectory, '1688-supplier-matching.png') })
  await supplierDialog.getByRole('button', { name: /确认创建并关联所选/ }).click()
  await page.getByRole('checkbox', { name: /确认采购导入内容/ }).click()
  await page.getByRole('button', { name: '进入入库' }).click()
  await page.getByRole('button', { name: '确认导入快照' }).click()
  await expect(page.getByTestId('procurement-import-commit')).toContainText('新增 86 行')
  await page.screenshot({ path: resolve(screenshotDirectory, '1688-import-success.png') })
  await page.getByRole('button', { name: '关闭 1688 订单导入与用途清单' }).click()
  await expect(page.getByTestId('procurement-order-group')).toHaveCount(63)
  await expect(page.getByTestId('procurement-order-line')).toHaveCount(87)
  await expect(page.getByTestId('procurement-order-line').filter({ hasText: '来源商品明细缺失' })).toHaveCount(1)
  await expect(page.getByTestId('procurement-pagination-total')).toContainText('共 63 笔订单')
  await expect(page.getByRole('tab', { name: /交易成功/ })).toContainText('63')
  await expect(page.getByTestId('procurement-order-line').first()).toHaveAttribute('data-order-status', 'successful')
  await expect(page.getByTestId('procurement-order-time').first()).not.toHaveAttribute('data-order-time', '')
  await expect(page.getByTestId('procurement-order-group-summary').filter({ hasText: '运费' }).first()).toBeVisible()
  const keyword = page.getByRole('textbox', { name: '关键词' })
  await expect.poll(() => keyword.evaluate((element) => Math.round(element.getBoundingClientRect().width))).toBeGreaterThanOrEqual(400)
  await page.setViewportSize({ width: 1280, height: 1000 })
  await expect.poll(() => keyword.evaluate((element) => Math.round(element.getBoundingClientRect().width))).toBeGreaterThanOrEqual(400)
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  await keyword.fill('Synthetic Supplier 1')
  await expect(page.getByTestId('procurement-order-group')).toHaveCount(21)
  await keyword.clear()
  await expect(page.getByTestId('procurement-order-group')).toHaveCount(63)
  await page.setViewportSize({ width: 1440, height: 1000 })
  await page.getByTestId('procurement-order-collapse-trigger').first().click()
  await expect(page.getByTestId('procurement-order-line').first()).toBeVisible()
  await expect(page.getByTestId('procurement-order-line').nth(1)).toBeVisible()
  await page.screenshot({ path: resolve(screenshotDirectory, '1688-procurement-expanded.png') })
  await page.goto('/?desktop=1#suppliers')
  await expect(page.getByText('Synthetic Supplier 1', { exact: true })).toBeVisible()
  await expect(page.getByText('Synthetic Supplier 2', { exact: true })).toBeVisible()
  await expect(page.getByText('Synthetic Supplier 3', { exact: true })).toBeVisible()
  await expect(page.getByText('Synthetic Supplier 4', { exact: true })).toHaveCount(0)
  const invoked = await page.evaluate(() => (window as Window & { __procurementImportIpcCalls: Array<{ command: string }> }).__procurementImportIpcCalls.map((call) => call.command))
  expect(invoked).toContain('procurement_parse_1688_file')
  expect(invoked).toContain('procurement_import_1688_file')
  expect(pageErrors).toHaveLength(0)
})

test('desktop 1688 malformed import response stays visible in step four', async ({ page }) => {
  const pageErrors: string[] = []
  page.on('pageerror', (error) => pageErrors.push(error.stack ?? error.message))
  await page.setViewportSize({ width: 1440, height: 1000 })
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' })
  await openImport(page, syntheticOrders())
  await page.getByLabel('1688 订单文件').setInputFiles({ name: 'synthetic-import.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: Buffer.from('synthetic workbook') })
  await page.getByRole('button', { name: '校验并预览' }).click()
  await expect(page.getByTestId('procurement-import-summary')).toBeVisible()
  await page.getByRole('button', { name: '继续校验确认' }).click()
  await page.getByTestId('procurement-unmatched-suppliers-dialog').getByRole('button', { name: '暂不创建，仅保留名称快照' }).click()
  await page.getByRole('checkbox', { name: /确认采购导入内容/ }).click()
  await page.getByRole('button', { name: '进入入库' }).click()
  await page.evaluate(() => { (window as Window & { __malformImportResult?: boolean }).__malformImportResult = true })
  await page.getByRole('button', { name: '确认导入快照' }).click()
  await expect(page.getByTestId('procurement-import-commit')).toContainText('采购导入结果响应不完整')
  await expect(page.getByTestId('procurement-import-render-error')).toHaveCount(0)
  expect(pageErrors).toHaveLength(0)
})
