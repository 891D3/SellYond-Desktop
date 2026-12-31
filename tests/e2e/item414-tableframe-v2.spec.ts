import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { expect, test, type Page } from '@playwright/test'

const screenshotDir = resolve(process.cwd(), 'test-results/item414-v2-screenshots')
const widths = [1280, 1440, 1728, 1920, 2200, 2560]

async function setup(page: Page, rows: number, theme: 'light' | 'dark', width: number) {
  await page.setViewportSize({ width, height: 900 })
  await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' })
  await page.goto(`/previews/item414-online-products/?rows=${rows}&theme=${theme}#ozon-online-products`)
  await expect(page.locator('[data-slot="table-frame"]')).toBeVisible({ timeout: 15_000 })
  await expect(page.locator('.ozon-product-row')).toHaveCount(rows)
}

test('Item 414 frame geometry, inner horizontal scroll, sticky header, theme and row matrix', async ({ page }) => {
  test.setTimeout(90_000)
  await mkdir(screenshotDir, { recursive: true })
  const failures: string[] = []
  page.on('pageerror', (error) => failures.push(error.message))
  page.on('response', (response) => { if (response.status() >= 400) failures.push(`${response.status()} ${response.url()}`) })
  for (const width of widths) {
    for (const theme of ['light', 'dark'] as const) {
      for (const rows of [0, 4, 63]) {
        await setup(page, rows, theme, width)
        const frame = page.locator('[data-slot="table-frame"]')
        const scroll = page.locator('[data-slot="table-scroll"]')
        const footer = page.locator('[data-slot="table-footer"]')
        const main = page.locator('[data-slot="page-content-scroll"]')
        const spacing = await page.evaluate(() => {
          const tabs = document.querySelector<HTMLElement>('.page-tabs-list')!.getBoundingClientRect()
          const scroller = document.querySelector<HTMLElement>('[data-slot="page-content-scroll"]')!
          const topbar = document.querySelector<HTMLElement>('.ozon-products-topbar')!.getBoundingClientRect()
          const filter = document.querySelector<HTMLElement>('.ozon-toolbar')!.getBoundingClientRect()
          const frame = document.querySelector<HTMLElement>('[data-slot="table-frame"]')!.getBoundingClientRect()
          const panel = scroller.querySelector<HTMLElement>(':scope > .page-tab-panel:not([hidden])')!
          return { scrollPaddingTop: getComputedStyle(scroller).paddingTop, panelPaddingTop: getComputedStyle(panel).paddingTop, tabsToTopbar: topbar.top - tabs.bottom, filterToFrame: frame.top - filter.bottom }
        })
        console.log(`[Item414 spacing ${width} ${theme} ${rows}] ${JSON.stringify(spacing)}`)
        expect(spacing.scrollPaddingTop).toBe('0px')
        expect(spacing.panelPaddingTop).toBe('16px')
        expect(Math.abs(spacing.tabsToTopbar - 16)).toBeLessThanOrEqual(1)
        expect(Math.abs(spacing.filterToFrame - 16)).toBeLessThanOrEqual(1)
        if (rows > 0) {
          const initial = await frame.boundingBox()
          const metrics = await scroll.evaluate((node) => {
            const element = node as HTMLElement
            const table = element.querySelector('table')!
            const heads = [...table.querySelectorAll<HTMLElement>('thead th')]
            const cells = [...table.querySelectorAll<HTMLElement>('tbody tr:first-child td')]
            return { overflowX: getComputedStyle(element).overflowX, overflowY: getComputedStyle(element).overflowY, width: table.getBoundingClientRect().width, viewport: element.clientWidth, col: heads.map((head, index) => ({ hw: head.getBoundingClientRect().width, tw: cells[index]!.getBoundingClientRect().width, hl: head.getBoundingClientRect().left, tl: cells[index]!.getBoundingClientRect().left, left: getComputedStyle(head).left, z: getComputedStyle(head).zIndex })), th: getComputedStyle(heads[0]!).position, z: getComputedStyle(heads[0]!).zIndex, thead: getComputedStyle(table.querySelector('thead')!).position }
          })
          expect(metrics.overflowX).toBe('auto')
          expect(metrics.overflowY).toBe('clip')
          expect(metrics.col).toHaveLength(12)
          expect(metrics.width).toBeGreaterThanOrEqual(1660)
          expect(metrics.col[0]!.hw).toBeGreaterThan(200)
          expect(metrics.col[1]!.hw).toBeCloseTo(160, 0)
          expect(metrics.col[0]!.left).toBe('0px')
          expect(Number.parseFloat(metrics.col[1]!.left)).toBeCloseTo(Math.max(260, metrics.width - 1400), 0)
          expect(metrics.col[3]!.hw).toBeCloseTo(236, 0)
          if (width === 2200) {
            expect(metrics.col[0]!.hw).toBeGreaterThan(260)
            expect(metrics.width).toBeCloseTo(metrics.viewport, 0)
            console.log(`[Item414 wide table 2200] ${JSON.stringify({ name: metrics.col[0]!.hw, linkedSku: metrics.col[3]!.hw, table: metrics.width, viewport: metrics.viewport })}`)
          }
          expect(metrics.col[0]!.tl).toBeCloseTo(metrics.col[0]!.hl, 0)
          expect(metrics.col.every((column) => Math.abs(column.hw - column.tw) <= 1 && Math.abs(column.hl - column.tl) <= 1)).toBe(true)
          expect(metrics.col.at(-1)!.hw).toBeLessThanOrEqual(240)
          if (width >= 1728) {
            await scroll.evaluate((node) => { const element = node as HTMLElement; element.scrollLeft = element.scrollWidth })
            const rightGap = await scroll.evaluate((node) => { const element = node as HTMLElement; const table = element.querySelector('table')!; return Math.abs(table.getBoundingClientRect().right - element.getBoundingClientRect().right) })
            expect(rightGap).toBeLessThanOrEqual(1.5)
          }
          expect(metrics.th).toBe('sticky')
          expect(metrics.z).toBe('23')
          expect(metrics.col[2]!.z).toBe('21')
          expect(metrics.thead).not.toBe('sticky')
          await expect.poll(() => main.evaluate((node) => getComputedStyle(node).overflowX)).toBe('hidden')
          const columnAlignment = await page.evaluate(() => {
            const heads = [...document.querySelectorAll<HTMLElement>('thead th')]
            const cells = [...document.querySelectorAll<HTMLElement>('tbody tr.ozon-product-row:first-child td')]
            const alignments = heads.map((head, index) => ({
              header: getComputedStyle(head).textAlign,
              value: getComputedStyle(cells[index]!).textAlign,
            }))
            const innerNodes = cells.flatMap((cell) => [...cell.querySelectorAll<HTMLElement>('*')])
            return {
              alignments,
              priceNumeric: getComputedStyle(heads[4]!).fontVariantNumeric.includes('tabular-nums') && getComputedStyle(cells[4]!).fontVariantNumeric.includes('tabular-nums'),
              innerAutoMargins: innerNodes.some((node) => ['auto'].includes(getComputedStyle(node).marginInlineStart) || getComputedStyle(node).marginInlineEnd === 'auto'),
            }
          })
          console.log(`[Item414 columns ${width} ${theme} ${rows}] ${JSON.stringify(columnAlignment)}`)
          expect(columnAlignment.alignments).toEqual([
            { header: 'left', value: 'left' }, { header: 'left', value: 'left' },
            { header: 'center', value: 'center' }, { header: 'left', value: 'left' },
            { header: 'right', value: 'right' }, { header: 'right', value: 'right' },
            { header: 'right', value: 'right' }, { header: 'right', value: 'right' },
            { header: 'right', value: 'right' }, { header: 'right', value: 'right' },
            { header: 'left', value: 'left' }, { header: 'center', value: 'center' },
          ])
          expect(columnAlignment.priceNumeric).toBe(true)
          expect(columnAlignment.innerAutoMargins).toBe(false)
          if (width === 1280 && rows === 4) {
            const marker = page.locator('[data-frozen-last="true"]').first()
            const hiddenAtStart = await marker.evaluate((node) => ({ state: node.closest('[data-slot="table-frame"]')?.getAttribute('data-x-scrolled'), content: getComputedStyle(node, '::after').content }))
            expect(hiddenAtStart.state).toBe('false')
            expect(hiddenAtStart.content).toBe('none')
            await scroll.evaluate((node) => { const element = node as HTMLElement; element.scrollLeft = 120; element.dispatchEvent(new Event('scroll')) })
            await expect(frame).toHaveAttribute('data-x-scrolled', 'true')
            const visibleMarkers = await page.locator('[data-frozen-last="true"]').evaluateAll((nodes) => nodes.map((node) => ({ width: Number.parseFloat(getComputedStyle(node, '::after').width), background: getComputedStyle(node, '::after').backgroundColor, border: getComputedStyle(node).borderRightColor })))
            expect(visibleMarkers).toHaveLength(5)
            expect(visibleMarkers.every((style) => style.width === 1 && style.background === style.border)).toBe(true)
            await scroll.evaluate((node) => { const element = node as HTMLElement; element.scrollLeft = 0; element.dispatchEvent(new Event('scroll')) })
            await expect(frame).toHaveAttribute('data-x-scrolled', 'false')
            await expect.poll(() => marker.evaluate((node) => getComputedStyle(node, '::after').content)).toBe('none')
            for (const scrollLeft of [120, 300]) {
              await scroll.evaluate((node, target) => { const element = node as HTMLElement; element.scrollLeft = target; element.dispatchEvent(new Event('scroll')) }, scrollLeft)
              const frozenGeometry = await page.evaluate(() => {
                const first = document.querySelector<HTMLElement>('thead th.ozon-sticky-name')!.getBoundingClientRect()
                const second = document.querySelector<HTMLElement>('thead th.ozon-sticky-code')!
                const secondRect = second.getBoundingClientRect()
                const body = document.querySelector<HTMLElement>('tbody tr.ozon-product-row:first-child td.ozon-sticky-code')!
                const pseudo = getComputedStyle(second, '::after')
                return { headerTouchGap: Math.abs(secondRect.left - first.right), bodyTouchGap: Math.abs(body.getBoundingClientRect().left - first.right), lineRight: secondRect.right, pseudoWidth: Number.parseFloat(pseudo.width), pseudoBackground: pseudo.backgroundColor, borderColor: getComputedStyle(second).borderRightColor }
              })
              expect(frozenGeometry.headerTouchGap).toBeLessThanOrEqual(1)
              expect(frozenGeometry.bodyTouchGap).toBeLessThanOrEqual(1)
              expect(frozenGeometry.pseudoWidth).toBe(1)
              expect(frozenGeometry.pseudoBackground).toBe(frozenGeometry.borderColor)
              console.log(`[Item414 frozen geometry scroll=${scrollLeft}] ${JSON.stringify(frozenGeometry)}`)
              expect(Math.abs(frozenGeometry.lineRight - (await page.locator('thead th.ozon-sticky-code').evaluate((node) => node.getBoundingClientRect().right)))).toBeLessThanOrEqual(1)
            }
          }
          if (width === 2200 && rows === 4) {
            const cellGeometry = await page.evaluate(() => {
              const textBounds = (element: HTMLElement) => {
                const range = document.createRange()
                range.selectNodeContents(element)
                const rect = range.getBoundingClientRect()
                return { left: rect.left, right: rect.right, center: rect.left + rect.width / 2 }
              }
              const heads = [...document.querySelectorAll<HTMLElement>('thead th')]
              const cells = [...document.querySelectorAll<HTMLElement>('tbody tr.ozon-product-row:first-child td')]
              const amountSpans = [...document.querySelectorAll<HTMLElement>('.ozon-price-metric .ozon-metric-value')]
              const actionGroup = cells[11]!.querySelector<HTMLElement>('.ozon-action-cell')!.getBoundingClientRect()
              const actionHeader = textBounds(heads[11]!)
              return {
                headerText: heads.map((head) => textBounds(head)),
                priceHeaderWidth: heads[4]!.getBoundingClientRect().width,
                numericValues: [5, 6, 7, 8, 9].map((index) => textBounds(cells[index]!.querySelector<HTMLElement>('.ozon-metric-value, .ozon-centered-metric-cell > span')!)),
                priceGridRight: cells[4]!.querySelector<HTMLElement>('.ozon-price-metrics')!.getBoundingClientRect().right,
                priceLabelAndAmount: [...cells[4]!.querySelectorAll<HTMLElement>('.ozon-price-metric')].map((row) => ({ label: textBounds(row.querySelector<HTMLElement>(':scope > span:first-child')!), amount: textBounds(row.querySelector<HTMLElement>('.ozon-metric-value')!) })),
                priceAmountsRight: amountSpans.map((span) => textBounds(span).right),
                actionHeaderCenter: actionHeader.center,
                actionGroupCenter: actionGroup.left + actionGroup.width / 2,
                xScrolled: document.querySelector<HTMLElement>('[data-slot="table-frame"]')!.dataset.xScrolled,
                frozenContents: [...document.querySelectorAll<HTMLElement>('[data-frozen-last="true"]')].map((node) => getComputedStyle(node, '::after').content),
              }
            })
            const numericHeaderIndices = [5, 6, 7, 8, 9]
            const numericEdgeErrors = cellGeometry.numericValues.map((value, index) => Math.abs(value.right - cellGeometry.headerText[numericHeaderIndices[index]!]!.right))
            const priceEdgeErrors = cellGeometry.priceAmountsRight.map((right) => Math.abs(right - cellGeometry.headerText[4]!.right))
            const labelAmountGaps = cellGeometry.priceLabelAndAmount.map((row) => row.amount.left - row.label.right)
            const amountRightEdges = cellGeometry.priceLabelAndAmount.map((row) => row.amount.right)
            const amountRightSpread = Math.max(...amountRightEdges) - Math.min(...amountRightEdges)
            const actionCenterError = Math.abs(cellGeometry.actionHeaderCenter - cellGeometry.actionGroupCenter)
            console.log(`[Item414 cell geometry 2200] ${JSON.stringify({ priceHeaderWidth: cellGeometry.priceHeaderWidth, numeric: cellGeometry.numericValues.map((value, index) => ({ index: numericHeaderIndices[index], right: value.right, headerRight: cellGeometry.headerText[numericHeaderIndices[index]!]!.right, error: numericEdgeErrors[index] })), priceGridRight: cellGeometry.priceGridRight, priceHeaderRight: cellGeometry.headerText[4]!.right, labelAmountGaps, amountRightEdges, amountRightSpread, priceEdgeErrors, actionHeaderCenter: cellGeometry.actionHeaderCenter, actionGroupCenter: cellGeometry.actionGroupCenter, actionCenterError })}`)
            expect(Math.abs(cellGeometry.priceHeaderWidth - 172)).toBeLessThanOrEqual(1)
            expect(Math.abs(cellGeometry.priceGridRight - cellGeometry.headerText[4]!.right)).toBeLessThanOrEqual(1)
            expect(labelAmountGaps.every((gap) => gap >= 0 && gap <= 4)).toBe(true)
            expect(amountRightSpread).toBeLessThanOrEqual(1)
            expect(numericEdgeErrors.every((error) => error <= 1)).toBe(true)
            expect(priceEdgeErrors.every((error) => error <= 1)).toBe(true)
            expect(actionCenterError).toBeLessThanOrEqual(1)
            expect(cellGeometry.xScrolled).toBe('false')
            expect(cellGeometry.frozenContents.every((value) => value === 'none')).toBe(true)
          }
          const frameWidth = initial!.width
          const scrollRange = await scroll.evaluate((node) => Math.max(0, (node as HTMLElement).scrollWidth - (node as HTMLElement).clientWidth))
          const positions = [...new Set([0, Math.floor(scrollRange / 2), scrollRange])]
          for (const left of positions) {
            await scroll.evaluate((node, target) => { const element = node as HTMLElement; element.scrollLeft = target; element.dispatchEvent(new Event('scroll')) }, left)
            await expect.poll(() => scroll.evaluate((node) => Math.round((node as HTMLElement).scrollLeft))).toBeCloseTo(left, 0)
            const thumbMetrics = await page.evaluate(() => {
              const viewport = document.querySelector<HTMLElement>('[data-slot="table-scroll"]')!
              const rail = document.querySelector<HTMLElement>('[data-slot="hscroll-proxy"]')!
              const thumb = rail.querySelector<HTMLElement>('.table-frame-scroll-thumb')!
              const max = viewport.scrollWidth - viewport.clientWidth
              return {
                widthError: Math.abs(thumb.getBoundingClientRect().width - rail.getBoundingClientRect().width * viewport.clientWidth / viewport.scrollWidth),
                positionError: max > 0 ? Math.abs(thumb.getBoundingClientRect().left - rail.getBoundingClientRect().left - viewport.scrollLeft / max * (rail.getBoundingClientRect().width - thumb.getBoundingClientRect().width)) : 0,
              }
            })
            expect(thumbMetrics.widthError).toBeLessThanOrEqual(2)
            expect(thumbMetrics.positionError).toBeLessThanOrEqual(2)
            const current = await frame.boundingBox()
            expect(Math.abs(current!.x - initial!.x)).toBeLessThanOrEqual(0.5)
            expect(Math.abs(current!.width - frameWidth)).toBeLessThanOrEqual(0.5)
            if (rows === 63 && left > 0) await page.screenshot({ path: resolve(screenshotDir, `${width}-${theme}-63-horizontal-${left === Math.floor(scrollRange / 2) ? 'mid' : 'max'}.png`), fullPage: true, animations: 'disabled' })
          }
          const frozenLefts = await scroll.evaluate((node) => [...node.querySelectorAll<HTMLElement>('thead th')].slice(0, 2).map((cell) => ({ left: cell.getBoundingClientRect().left, styleLeft: getComputedStyle(cell).left })))
          expect(frozenLefts[0]!.styleLeft).toBe('0px')
          expect(Number.parseFloat(frozenLefts[1]!.styleLeft)).toBeCloseTo(metrics.col[0]!.hw, 0)
          expect(Math.abs(frozenLefts[1]!.left - frozenLefts[0]!.left - metrics.col[0]!.hw)).toBeLessThanOrEqual(1)
          expect(await main.evaluate((node) => (node as HTMLElement).scrollLeft)).toBe(0)
          const filterFrame = await page.evaluate(() => {
            const toolbar = document.querySelector<HTMLElement>('.ozon-toolbar')!.getBoundingClientRect()
            const card = document.querySelector<HTMLElement>('[data-slot="table-frame"]')!.getBoundingClientRect()
            return { left: Math.abs(toolbar.left - card.left), right: Math.abs(toolbar.right - card.right) }
          })
          expect(filterFrame.left).toBeLessThanOrEqual(1)
          expect(filterFrame.right).toBeLessThanOrEqual(1)
          await scroll.evaluate((node) => { (node as HTMLElement).scrollLeft = 0 })
          if (scrollRange > 1) {
            const scrollBox = await scroll.boundingBox()
            await page.mouse.move(scrollBox!.x + scrollBox!.width / 2, scrollBox!.y + 80)
            await page.keyboard.down('Shift')
            await page.mouse.wheel(0, 180)
            await page.keyboard.up('Shift')
            await expect.poll(() => scroll.evaluate((node) => (node as HTMLElement).scrollLeft)).toBeGreaterThan(0)
            await expect.poll(() => page.locator('[data-slot="hscroll-proxy"]').getAttribute('aria-valuenow').then(Number)).toBeGreaterThan(0)
            const thumbProof = await page.locator('[data-slot="hscroll-proxy"]').evaluate((node) => {
              const rail = node as HTMLElement
              const thumb = rail.querySelector<HTMLElement>('.table-frame-scroll-thumb')!
              const viewport = rail.closest('[data-slot="table-frame"]')!.querySelector<HTMLElement>('[data-slot="table-scroll"]')!
              return { actual: thumb.getBoundingClientRect().width, expected: rail.clientWidth * viewport.clientWidth / viewport.scrollWidth, height: thumb.getBoundingClientRect().height }
            })
            expect(Math.abs(thumbProof.actual - thumbProof.expected)).toBeLessThanOrEqual(2)
            expect(thumbProof.height).toBe(8)
          }
          await scroll.evaluate((node) => { (node as HTMLElement).scrollLeft = 0 })
          if (rows === 63) {
            await main.evaluate((node) => { (node as HTMLElement).scrollTop = 500 })
            const sticky = await page.locator('thead th').first().evaluate((node) => ({ top: node.getBoundingClientRect().top, tabsBottom: document.querySelector('.page-tabs-list')!.getBoundingClientRect().bottom }))
            expect(Math.abs(sticky.top - sticky.tabsBottom)).toBeLessThanOrEqual(0.5)
            if (width <= 1440) {
              const stickyHit = await page.evaluate(() => {
                const head = document.querySelector<HTMLElement>('[data-slot="table-frame"] thead th')!
                const top = head.getBoundingClientRect().top
                return [247, 255].map((x) => ({ x, hit: document.elementsFromPoint(x, top + 20)[0]?.closest('th') === head }))
              })
              expect(stickyHit).toEqual([{ x: 247, hit: true }, { x: 255, hit: true }])
            }
            await page.screenshot({ path: resolve(screenshotDir, `${width}-${theme}-63-sticky.png`), fullPage: true, animations: 'disabled' })
            await main.evaluate((node) => { const element = node as HTMLElement; element.scrollTop = element.scrollHeight })
            const bottom = await page.evaluate(() => {
              const viewport = document.querySelector<HTMLElement>('[data-slot="page-content-scroll"]')!
              const footer = document.querySelector<HTMLElement>('[data-slot="table-footer"]')!
              const viewportRect = viewport.getBoundingClientRect()
              const footerRect = footer.getBoundingClientRect()
              const hit = document.elementFromPoint(footerRect.left + footerRect.width / 2, Math.min(footerRect.bottom, viewportRect.bottom) - 1)
              return { viewport: viewportRect.bottom, footer: footerRect.bottom, hitFooter: hit?.closest('[data-slot="table-footer"]') === footer, hitBody: Boolean(hit?.closest('tbody')) }
            })
            expect(Math.abs(bottom.viewport - bottom.footer)).toBeLessThanOrEqual(1)
            expect(bottom.hitFooter).toBe(true)
            expect(bottom.hitBody).toBe(false)
          }
          const footerBox = await footer.boundingBox()
          expect(Math.abs(footerBox!.width - (frameWidth - 2))).toBeLessThanOrEqual(1)
          await page.screenshot({ path: resolve(screenshotDir, `${width}-${theme}-${rows}.png`), fullPage: true, animations: 'disabled' })
        } else {
          await expect(page.locator('.ozon-products-empty')).toBeVisible()
          await expect(page.locator('[data-slot="hscroll-proxy"]')).toBeHidden()
          expect(await page.locator('[data-slot="hscroll-proxy"]').evaluate((node) => (node as HTMLElement).getBoundingClientRect().height)).toBe(0)
          const emptyMetrics = await page.evaluate(() => {
            const frame = document.querySelector<HTMLElement>('[data-slot="table-frame"]')!
            const empty = frame.querySelector<HTMLElement>('.ozon-products-empty')!
            const row = frame.querySelector<HTMLElement>('.ozon-products-empty-row')!
            const footer = frame.querySelector<HTMLElement>('[data-slot="table-footer"]')!
            const frameRect = frame.getBoundingClientRect()
            const emptyRect = empty.getBoundingClientRect()
            const rowRect = row.getBoundingClientRect()
            const textRange = document.createRange()
            textRange.selectNodeContents(empty)
            const textRect = textRange.getBoundingClientRect()
            return {
              frameContainsEmpty: frame.contains(empty),
              centerXError: Math.abs(emptyRect.left + emptyRect.width / 2 - (frameRect.left + frameRect.width / 2)),
              centerYError: Math.abs(textRect.top + textRect.height / 2 - (emptyRect.top + emptyRect.height / 2)),
              emptyHeight: emptyRect.height,
              footerGap: Math.abs(footer.getBoundingClientRect().top - rowRect.bottom),
              emptyInsideFrame: emptyRect.left >= frameRect.left && emptyRect.right <= frameRect.right && emptyRect.top >= frameRect.top && emptyRect.bottom <= frameRect.bottom,
            }
          })
          console.log(`[Item414 empty ${width} ${theme}] ${JSON.stringify(emptyMetrics)}`)
          expect(emptyMetrics.frameContainsEmpty).toBe(true)
          expect(emptyMetrics.emptyInsideFrame).toBe(true)
          expect(emptyMetrics.centerXError).toBeLessThanOrEqual(1)
          expect(emptyMetrics.centerYError).toBeLessThanOrEqual(1)
          expect(emptyMetrics.emptyHeight).toBeGreaterThanOrEqual(180)
          expect(emptyMetrics.footerGap).toBeLessThanOrEqual(1)
          await page.screenshot({ path: resolve(screenshotDir, `${width}-${theme}-${rows}.png`), fullPage: true, animations: 'disabled' })
        }
      }
    }
  }
  expect(failures).toEqual([])
})

test('Item 414 proxy tracks table growth and hides after content shrink', async ({ page }) => {
  await setup(page, 63, 'light', 2200)
  const table = page.locator('[data-slot="table-frame"] table')
  const flexibleColumn = table.locator('colgroup col').nth(2)
  const scroll = page.locator('[data-slot="table-scroll"]')
  const proxy = page.locator('[data-slot="hscroll-proxy"]')
  await expect(proxy).toBeHidden()
  expect(await proxy.evaluate((node) => (node as HTMLElement).getBoundingClientRect().height)).toBe(0)

  const viewportWidthBefore = await scroll.evaluate((node) => (node as HTMLElement).clientWidth)
  await flexibleColumn.evaluate((node) => { (node as HTMLElement).style.width = '1000px' })
  await expect(proxy).toBeVisible()
  await expect.poll(() => scroll.evaluate((node) => (node as HTMLElement).scrollWidth - (node as HTMLElement).clientWidth)).toBeGreaterThan(0)
  expect(await scroll.evaluate((node) => (node as HTMLElement).clientWidth)).toBe(viewportWidthBefore)
  const expandedThumb = await proxy.evaluate((node) => {
    const rail = node as HTMLElement
    const thumb = rail.querySelector<HTMLElement>('.table-frame-scroll-thumb')!
    const viewport = rail.closest('[data-slot="table-frame"]')!.querySelector<HTMLElement>('[data-slot="table-scroll"]')!
    return { actual: thumb.getBoundingClientRect().width, expected: rail.clientWidth * viewport.clientWidth / viewport.scrollWidth, height: rail.getBoundingClientRect().height }
  })
  expect(Math.abs(expandedThumb.actual - expandedThumb.expected)).toBeLessThanOrEqual(2)
  expect(expandedThumb.height).toBe(8)

  await flexibleColumn.evaluate((node) => (node as HTMLElement).removeAttribute('style'))
  await expect.poll(() => scroll.evaluate((node) => (node as HTMLElement).scrollWidth - (node as HTMLElement).clientWidth)).toBe(0)
  await expect(proxy).toBeHidden()
  expect(await proxy.evaluate((node) => (node as HTMLElement).getBoundingClientRect().height)).toBe(0)
  expect(await proxy.getAttribute('aria-valuemax')).toBe('0')
})

test('Item 414 preview normalizes hash and isolates keepMounted panel styles', async ({ page }) => {
  const failures: string[] = []
  page.on('pageerror', (error) => failures.push(error.message))
  page.on('console', (message) => { if (message.type() === 'error') failures.push(message.text()) })
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.goto('/previews/item414-online-products?desktop=1&item414Preview=1&rows=63&theme=light#ozon-orders')
  await expect(page.locator('[data-slot="table-frame"]')).toBeVisible()
  await expect(page).toHaveURL(/#ozon-online-products$/)
  await expect(page.locator('.ozon-product-row')).toHaveCount(63)
  const main = page.locator('[data-slot="page-content-scroll"]')
  await expect.poll(() => main.evaluate((node) => getComputedStyle(node).padding)).toBe('0px')
  await expect.poll(() => main.locator(':scope > .page-tab-panel:not([hidden])').evaluate((node) => getComputedStyle(node).paddingTop)).toBe('16px')
  await expect(page.getByRole('tab', { name: '在线商品' })).toHaveAttribute('aria-selected', 'true')
  await page.getByRole('tab', { name: '工作台' }).click()
  await expect(page.getByRole('tab', { name: '在线商品' })).toHaveAttribute('aria-selected', 'true')
  const productPanel = page.locator('.page-tab-panel').filter({ has: page.locator('[data-slot="table-frame"]') })
  await productPanel.evaluate((node) => { (node as HTMLElement).hidden = true })
  await expect.poll(() => main.evaluate((node) => getComputedStyle(node).padding)).toBe('0px')
  await productPanel.evaluate((node) => { (node as HTMLElement).hidden = false })
  await expect.poll(() => main.evaluate((node) => getComputedStyle(node).padding)).toBe('0px')
  await expect.poll(() => main.locator(':scope > .page-tab-panel:not([hidden])').evaluate((node) => getComputedStyle(node).paddingTop)).toBe('16px')
  const brokenLogos = await page.locator('.brand img').evaluateAll((images) => images.filter((image) => !(image as HTMLImageElement).complete || (image as HTMLImageElement).naturalWidth === 0).length)
  expect(brokenLogos).toBe(0)
  const publicAssets = await page.evaluate(async () => {
    const names = ['sellyond-globe-arrow.png', 'sellyond-wordmark-transparent.png', 'brand-mark.svg', 'favicon.svg', 'icons.svg', 'lotmi-ozon-icon.svg']
    const subpath = '/previews/item414-online-products/'
    const statuses = await Promise.all(names.map(async (name) => {
      const [root, nested] = await Promise.all([fetch(`/${name}`), fetch(`${subpath}${name}`)])
      return { name, root: root.status, nested: nested.status }
    }))
    const dimensions = await Promise.all(['sellyond-globe-arrow.png', 'sellyond-wordmark-transparent.png', 'brand-mark.svg', 'lotmi-ozon-icon.svg'].map((name) => new Promise<{ name: string; width: number }>((resolve) => {
      const image = new Image()
      image.onload = () => resolve({ name, width: image.naturalWidth })
      image.onerror = () => resolve({ name, width: 0 })
      image.src = `${subpath}${name}`
    })))
    return { statuses, dimensions, mask: getComputedStyle(document.querySelector('.brand-wordmark')!).maskImage }
  })
  console.log(`[Item414 public assets] ${JSON.stringify(publicAssets)}`)
  expect(publicAssets.statuses.every((asset) => asset.root === 200 && asset.nested === 200)).toBe(true)
  expect(publicAssets.dimensions.every((image) => image.width > 0)).toBe(true)
  expect(publicAssets.mask).toContain('/previews/item414-online-products/sellyond-wordmark-transparent.png')
  expect(failures).toEqual([])
})
