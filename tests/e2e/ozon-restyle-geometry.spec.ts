import { randomBytes } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { Database } from '../../apps/server/src/db.js'
import { runtimeConfigFromEnvironment } from '../../apps/server/src/config.js'
import { e2eResponseTimeout } from './helpers.js'

type Fixture = {
  admin: { email: string; password: string; userId: string }
  member: { email: string; password: string }
  organizationId: string
  memberOrganizationId: string
}

let fixture: Fixture

/** 几何证据用例只读取并保存视口、列宽、冻结偏移、行高和滚动同步数据，不记录业务原文。 */
test.use({ trace: 'off' })
test.describe.configure({ timeout: 180_000 })

const evidenceLabel = process.env.OZON_GEOMETRY_LABEL ?? 'post'
const item332Batch2ScreenshotDirectory = resolve(process.cwd(), 'test-results/item332-batch2')
const viewportMatrix = [
  { width: 1920, height: 1080 },
  { width: 1440, height: 900 },
  { width: 1366, height: 900 },
  { width: 1280, height: 900 },
  { width: 1150, height: 900 },
  { width: 1024, height: 900 },
  { width: 920, height: 900 },
  { width: 850, height: 900 },
  { width: 720, height: 900 },
  { width: 700, height: 900 },
  { width: 641, height: 900 },
  { width: 640, height: 900 },
  { width: 375, height: 900 },
  { width: 320, height: 812 },
] as const

function toolbarHeightUpperBound(width: number) {
  if (width >= 1381) return 40
  if (width > 1100) return 60
  if (width >= 640) return 132
  return 340
}

test.beforeAll(async () => {
  fixture = JSON.parse(await readFile(resolve(process.cwd(), 'test-results/e2e-state.json'), 'utf8')) as Fixture
})

async function login(page: Page) {
  await page.goto('/')
  await page.getByLabel('邮箱').fill(fixture.admin.email)
  await page.getByLabel('密码').fill(fixture.admin.password)
  await page.getByRole('button', { name: '登录' }).click()
  await expect(page.getByTestId('profile-menu-trigger')).toBeVisible({ timeout: e2eResponseTimeout })
}

async function navigateToOzonPage(page: Page, label: '订单管理' | '在线商品') {
  const navigation = page.getByRole('navigation', { name: '主菜单' })
  const group = navigation.getByRole('button', { name: 'OZON', exact: true })
  if (await group.getAttribute('aria-expanded') !== 'true') await group.click()
  await navigation.getByRole('link', { name: label, exact: true }).click()
}

async function selectStore(page: Page, accountName: string) {
  const selector = page.getByRole('combobox', { name: '门店' })
  await selector.click()
  await page.getByRole('option', { name: accountName, exact: true }).click()
}

async function setSidebarCollapsed(page: Page, collapsed: boolean) {
  const toggle = page.locator('.sidebar-toggle')
  const expanded = (await toggle.getAttribute('aria-expanded')) === 'true'
  if (collapsed !== !expanded) await toggle.click()
  await expect(toggle).toHaveAttribute('aria-expanded', collapsed ? 'false' : 'true')
}

/** 等商品同步终态、商品列表刷新完成后再测量页面几何。 */
async function waitForOzonSyncSettled(page: Page) {
  await expect(page.locator('.ozon-sync-status')).toContainText('· 完成', { timeout: e2eResponseTimeout })
  await expect(page.locator('.ozon-sync-progress')).toHaveCount(0, { timeout: e2eResponseTimeout })
  await expect(page.locator('.ozon-table-frame')).toHaveAttribute('aria-busy', 'false', { timeout: e2eResponseTimeout })
}

/** 合成图片 Listing 与 180 条同步商品共同分页时，确保几何测量页包含目标正文行。 */
async function showSyntheticProductImage(page: Page) {
  const thumbnail = page.locator('.ozon-products-table-body-scroll .ozon-product-row:has(.ozon-image-button[aria-label*="SYNTH-OFFER-93001"] img) .ozon-image-button')
  if (await thumbnail.count() === 0) {
    await page.getByRole('link', { name: '下一页' }).click()
    await expect(page.locator('.ozon-table-frame')).toHaveAttribute('aria-busy', 'false', { timeout: e2eResponseTimeout })
  }
  await expect(thumbnail).toBeVisible({ timeout: e2eResponseTimeout })
}

/** 等几何用例的合成主图行缩略图连续两帧保持稳定，避免读取尚未布局完成的瞬时几何。 */
async function expectStableProductThumbnail(page: Page) {
  const thumbnail = page.locator('.ozon-products-table-body-scroll .ozon-product-row:has(.ozon-image-button[aria-label*="SYNTH-OFFER-93001"] img) .ozon-image-button')
  await expect.poll(async () => {
    try {
      return await thumbnail.evaluate(async (element) => {
        const snapshot = () => {
          const { x, y, width, height } = element.getBoundingClientRect()
          return [Math.round(x), Math.round(y), Math.round(width), Math.round(height)]
        }
        if (!element.isConnected || element.getClientRects().length === 0) return false
        const before = snapshot()
        await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
        if (!element.isConnected || element.getClientRects().length === 0) return false
        const rect = element.getBoundingClientRect()
        const after = snapshot()
        return rect.width > 0 && rect.height > 0 && before.every((value, index) => value === after[index])
      })
    } catch {
      return false
    }
  }, { timeout: e2eResponseTimeout, intervals: [50, 100, 200] }).toBe(true)
}

/** 为订单几何证据创建仅供本轮合成店铺使用的图片 Listing。 */
async function createSyntheticOrderImage(accountId: string) {
  const database = new Database(runtimeConfigFromEnvironment(process.env))
  try {
    const listing = await database.query<{ id: string }>(
      `insert into sellyond.channel_listings
         (organization_id, channel_account_id, external_product_id, external_listing_id, status, last_actor_id, last_actor_type)
       values ($1, $2, '93001', 'SYNTH-OFFER-93001', 'active', $3, 'user') returning id`,
      [fixture.organizationId, accountId, fixture.admin.userId],
    )
    const imageUrl = 'http://127.0.0.1:8791/synthetic-order-main-image.svg'
    await database.query(
      `insert into sellyond.channel_listing_current_details
         (organization_id, channel_account_id, channel_listing_id, primary_image_url, image_urls,
          observed_visibility, normalized_status, source_api_version, observed_at, last_actor_id, last_actor_type)
       values ($1, $2, $3, $4, $5, 'IN_SALE', 'on_sale', 'synthetic-e2e', now(), $6, 'user')`,
      [fixture.organizationId, accountId, listing.rows[0]!.id, imageUrl, JSON.stringify([imageUrl]), fixture.admin.userId],
    )
  } finally {
    await database.close()
  }
}

async function measureOrders(page: Page, viewport: { width: number; height: number }) {
  await page.setViewportSize(viewport)
  const shouldShowScrollbar = await page.locator('.ozon-orders-table-body-scroll [data-slot="table-container"]').evaluate((scroller) => scroller.scrollWidth > scroller.clientWidth)
  await expect.poll(() => page.locator('.ozon-orders-scrollbar').count()).toBe(shouldShowScrollbar ? 1 : 0)
  await page.evaluate(() => {
    const mainColumn = document.querySelector<HTMLElement>('.main-column')
    if (mainColumn) mainColumn.scrollTop = 0
  })
  await page.waitForTimeout(120)
  return page.evaluate(async () => {
    const root = document.querySelector<HTMLElement>('.ozon-orders-page')!
    const frame = root.querySelector<HTMLElement>('.ozon-orders-table-frame')!
    const region = frame.querySelector<HTMLElement>('.ozon-orders-table-region')!
    const stickyHeader = region.querySelector<HTMLElement>('.ozon-orders-table-sticky-header')!
    const headerTable = stickyHeader.querySelector<HTMLElement>('.ozon-orders-table-header')!
    const bodyScroll = region.querySelector<HTMLElement>('.ozon-orders-table-body-scroll')!
    const table = bodyScroll.querySelector<HTMLElement>('.ozon-orders-table')!
    const scroller = bodyScroll.querySelector<HTMLElement>('[data-slot="table-container"]')!
    const headerScroller = stickyHeader.querySelector<HTMLElement>('[data-slot="table-container"]')!
    const mainColumn = document.querySelector<HTMLElement>('.main-column')!
    const headers = [...headerTable.querySelectorAll<HTMLElement>('thead th')]
    const rows = [...table.querySelectorAll<HTMLElement>('.ozon-order-row')]
    const firstRow = rows[0]
    const thumbnailRow = rows.find((row) => row.querySelector('.ozon-order-thumbnail:not(.ozon-order-thumbnail-placeholder)')) ?? firstRow
    const firstHeader = headers[0]!
    const thirdHeader = headers[2]!
    const frameStyle = getComputedStyle(frame)
    const headerStyle = getComputedStyle(firstHeader)
    const firstRowCells = firstRow ? [...firstRow.querySelectorAll<HTMLElement>(':scope > td')] : []
    const styleOf = (element: Element | null) => element ? getComputedStyle(element) : null
    const heading = root.querySelector<HTMLElement>('h1')
    const description = heading?.parentElement?.querySelector<HTMLElement>(':scope > p') ?? null
    const topbar = root.querySelector<HTMLElement>('.ozon-orders-topbar')!
    const tabs = topbar.querySelector<HTMLElement>('.ozon-orders-tabs-scroll')!
    const actions = topbar.querySelector<HTMLElement>('.ozon-orders-actions')!
    const filterToolbar = root.querySelector<HTMLElement>('.ozon-orders-toolbar')!
    const periodControl = filterToolbar.querySelector<HTMLElement>('.ozon-orders-period-controls [data-slot="select-trigger"]')!
    const clearFilters = filterToolbar.querySelector<HTMLElement>('.ozon-orders-period-controls [data-slot="button"]')!
    const searchInput = filterToolbar.querySelector<HTMLInputElement>('input[aria-label="搜索订单"]')!
    const compactSearchHeight = searchInput.closest<HTMLElement>('[data-slot="input-control"]')?.getBoundingClientRect().height ?? 0
    const syncOrders = actions.querySelector<HTMLElement>(':scope > [data-slot="button"]:last-child')!
    const autoSyncControl = filterToolbar.querySelector<HTMLElement>('.ozon-auto-sync-control')!
    const headingRect = heading!.getBoundingClientRect()
    const tabsRect = tabs.getBoundingClientRect()
    const actionsRect = actions.getBoundingClientRect()
    const tabsList = root.querySelector<HTMLElement>('.ozon-orders-tabs-scroll [data-slot="tabs-list"]')
    const activeTab = root.querySelector<HTMLElement>('.ozon-orders-tabs-scroll [data-slot="tabs-tab"][aria-selected="true"]')
    const paginationElement = root.querySelector<HTMLElement>('.ozon-orders-pagination')
    const paginationControls = root.querySelector<HTMLElement>('.ozon-orders-pagination-controls')
    const pageSizeTrigger = root.querySelector<HTMLElement>('.ozon-orders-page-size [data-slot="select-trigger"]')
    const paginationInsideFrame = frame.contains(paginationElement)
    const firstBadge = firstRow?.querySelector<HTMLElement>('[data-slot="badge"]')
    const headingStyle = styleOf(heading)
    const descriptionStyle = styleOf(description)
    const paginationStyle = styleOf(paginationElement)
    const badgeStyle = styleOf(firstBadge)
    const stickyIdHeader = headerTable.querySelector<HTMLElement>('thead .ozon-order-sticky-id')!
    const stickyProductHeader = headerTable.querySelector<HTMLElement>('thead .ozon-order-sticky-product')!
    const stickyIdCell = table.querySelector<HTMLElement>('tbody .ozon-order-row > .ozon-order-sticky-id')!
    const stickyProductCell = table.querySelector<HTMLElement>('tbody .ozon-order-row > .ozon-order-sticky-product')!
    const firstProductThumbnail = thumbnailRow?.querySelector<HTMLElement>('.ozon-order-thumbnail-wrap')
    const firstProductImage = thumbnailRow?.querySelector<HTMLImageElement>('.ozon-order-thumbnail:not(.ozon-order-thumbnail-placeholder)')
    const firstProductCopy = thumbnailRow?.querySelector<HTMLElement>('.ozon-order-product-copy')
    const normalRow = rows.find((row) => {
      const height = row.getBoundingClientRect().height
      return height >= 87 && height <= 89
    }) ?? firstRow
    const keyTimeCells = rows.map((row) => row.querySelector<HTMLElement>('.ozon-order-key-time-cell')).filter((cell): cell is HTMLElement => Boolean(cell))
    const keyTimeLineCounts = keyTimeCells.map((cell) => cell.querySelector<HTMLElement>('.ozon-order-key-time-lines')?.children.length ?? 0)
    const keyTimeCell = keyTimeCells.find((cell, index) => keyTimeLineCounts[index] === Math.max(...keyTimeLineCounts))
    const keyTimeLines = keyTimeCell?.querySelector<HTMLElement>('.ozon-order-key-time-lines')
    const productName = firstRow?.querySelector<HTMLElement>('.ozon-order-product-name')
    const initial = {
      firstX: stickyIdHeader.getBoundingClientRect().left,
      productX: stickyProductHeader.getBoundingClientRect().left,
      regularX: headers.slice(2).map((header) => header.getBoundingClientRect().left),
    }
    scroller.scrollLeft = 200
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
    const afterTableScroll = {
      tableScrollLeft: scroller.scrollLeft,
      headerScrollLeft: headerScroller.scrollLeft,
      firstX: stickyIdHeader.getBoundingClientRect().left,
      productX: stickyProductHeader.getBoundingClientRect().left,
      regularX: headers.slice(2).map((header) => header.getBoundingClientRect().left),
      boundary: {
        headerBoxShadow: getComputedStyle(stickyProductHeader).boxShadow,
        bodyBoxShadow: getComputedStyle(stickyProductCell).boxShadow,
      },
    }
    const headerBackgroundAlpha = (color: string) => color.startsWith('rgba') ? Number.parseFloat(color.split(',')[3] ?? '1') : 1
    const darkWasSet = document.documentElement.classList.contains('dark')
    if (darkWasSet) document.documentElement.classList.remove('dark')
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
    const lightHeaderBackground = getComputedStyle(headers[2]!).backgroundColor
    const lightHeaderBackgroundAlpha = headerBackgroundAlpha(lightHeaderBackground)
    const darkBoundaryBeforeVertical = { headerBoxShadow: getComputedStyle(stickyProductHeader).boxShadow, bodyBoxShadow: getComputedStyle(stickyProductCell).boxShadow }
    // 1920×1080 下九条订单加页头刚好接近视口高度；临时追加测试内容，确保吸顶测量真的能滚到 600px。
    const verticalScrollSentinel = window.innerWidth === 1920 ? document.createElement('div') : null
    if (verticalScrollSentinel) {
      verticalScrollSentinel.setAttribute('aria-hidden', 'true')
      verticalScrollSentinel.style.cssText = 'height:700px;flex:none;pointer-events:none;visibility:hidden;'
      mainColumn.append(verticalScrollSentinel)
    }
    mainColumn.scrollTop = 0
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
    const initialStickyRect = stickyHeader.getBoundingClientRect()
    mainColumn.scrollTop = 600
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
    const scrolledStickyRect = stickyHeader.getBoundingClientRect()
    const appTopbar = document.querySelector<HTMLElement>('.topbar')
    const verticalScrollTop = mainColumn.scrollTop
    const stickyHeaderStyle = getComputedStyle(stickyHeader)
    document.documentElement.classList.add('dark')
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
    const darkHeaderBackground = getComputedStyle(headers[2]!).backgroundColor
    const darkHeaderBackgroundAlpha = headerBackgroundAlpha(darkHeaderBackground)
    const darkBoundary = { headerBoxShadow: getComputedStyle(stickyProductHeader).boxShadow, bodyBoxShadow: getComputedStyle(stickyProductCell).boxShadow }
    if (!darkWasSet) document.documentElement.classList.remove('dark')
    verticalScrollSentinel?.remove()
    scroller.scrollLeft = 0
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      pageFits: document.documentElement.scrollWidth <= document.documentElement.clientWidth,
      mainColumnFits: mainColumn.scrollWidth <= mainColumn.clientWidth,
      srOnlyHeading: { width: headingRect.width, height: headingRect.height, descriptionCount: description ? 1 : 0 },
      mergedHeader: {
        centerlineDeviation: Math.abs((tabsRect.top + tabsRect.height / 2) - (actionsRect.top + actionsRect.height / 2)),
        overlaps: tabsRect.right > actionsRect.left + 1,
        actionsWithinViewport: actionsRect.right <= document.documentElement.clientWidth + 1,
        syncRightDelta: Math.abs(syncOrders.getBoundingClientRect().right - (root.getBoundingClientRect().right - Number.parseFloat(getComputedStyle(root).paddingRight))),
      },
      filterToolbar: (() => {
        const periodRect = periodControl.getBoundingClientRect()
        const clearRect = clearFilters.getBoundingClientRect()
        const autoSyncRect = autoSyncControl.getBoundingClientRect()
        return {
          clearAfterPeriod: clearRect.left >= periodRect.right - 0.5,
          sameCenterline: Math.abs((clearRect.top + clearRect.bottom) / 2 - (periodRect.top + periodRect.bottom) / 2),
          overlapsPeriod: clearRect.left < periodRect.right - 0.5 && clearRect.right > periodRect.left + 0.5 && clearRect.top < periodRect.bottom - 0.5 && clearRect.bottom > periodRect.top + 0.5,
          clearOverlapsAutoSync: clearRect.left < autoSyncRect.right - 0.5 && clearRect.right > autoSyncRect.left + 0.5 && clearRect.top < autoSyncRect.bottom - 0.5 && clearRect.bottom > autoSyncRect.top + 0.5,
          clearRight: clearRect.right,
          periodRight: periodRect.right,
          compactSearchHeight,
        }
      })(),
      frame: {
        width: frame.getBoundingClientRect().width,
        borderRadius: frameStyle.borderRadius,
        overflow: frameStyle.overflow,
        isolation: frameStyle.isolation,
        paddingTop: frameStyle.paddingTop,
        paddingBottom: frameStyle.paddingBottom,
      },
      table: {
        minWidth: Number.parseFloat(getComputedStyle(table).minWidth),
        width: table.getBoundingClientRect().width,
        scrollWidth: scroller.scrollWidth,
        clientWidth: scroller.clientWidth,
        overflow: scroller.scrollWidth > scroller.clientWidth + 1,
        overflowX: getComputedStyle(scroller).overflowX,
        scrollbarWidth: getComputedStyle(scroller).scrollbarWidth,
        rail: (() => {
          const element = root.querySelector<HTMLElement>('.ozon-orders-scrollbar')
          const thumb = element?.querySelector<HTMLElement>('.ozon-orders-scrollbar-thumb')
          return { present: Boolean(element), height: element?.getBoundingClientRect().height ?? 0, thumbHeight: thumb?.getBoundingClientRect().height ?? 0, max: Number(element?.getAttribute('aria-valuemax') ?? 0) }
        })(),
      },
      columns: headers.map((header) => ({
        text: header.textContent?.trim() ?? '',
        width: header.getBoundingClientRect().width,
        align: getComputedStyle(header).textAlign,
      })),
      header: {
        height: firstHeader.getBoundingClientRect().height,
        fontSize: headerStyle.fontSize,
        fontWeight: headerStyle.fontWeight,
        background: headerStyle.backgroundColor,
        offsetFromFrameTop: firstHeader.getBoundingClientRect().top - frame.getBoundingClientRect().top - Number.parseFloat(frameStyle.borderTopWidth),
        tableHeaderBottom: firstHeader.getBoundingClientRect().bottom,
      },
      styles: {
        pageFontFamily: getComputedStyle(root).fontFamily,
        title: headingStyle ? { fontSize: headingStyle.fontSize, fontWeight: headingStyle.fontWeight } : null,
        description: descriptionStyle ? { fontSize: descriptionStyle.fontSize, color: descriptionStyle.color } : null,
        tabsListHeight: tabsList?.getBoundingClientRect().height ?? null,
        activeTabHeight: activeTab?.getBoundingClientRect().height ?? null,
        activeTabBackground: styleOf(activeTab)?.backgroundColor ?? null,
        headerBackground: headerStyle.backgroundColor,
        headerFontSize: headerStyle.fontSize,
        headerFontWeight: headerStyle.fontWeight,
        frameBorderRadius: frameStyle.borderRadius,
        paginationBackground: paginationStyle?.backgroundColor ?? null,
        paginationFontSize: paginationStyle?.fontSize ?? null,
        actionButtonHeight: firstRow?.querySelector<HTMLElement>('td:nth-child(7) button')?.getBoundingClientRect().height ?? 0,
        badge: badgeStyle ? { height: firstBadge?.getBoundingClientRect().height ?? 0, fontSize: badgeStyle.fontSize, borderRadius: badgeStyle.borderRadius, background: badgeStyle.backgroundColor } : null,
      },
      sticky: {
        verticalHeader: {
          position: stickyHeaderStyle.position,
          top: stickyHeaderStyle.top,
          zIndex: stickyHeaderStyle.zIndex,
          topAfterVerticalScroll: scrolledStickyRect.top,
          initialTop: initialStickyRect.top,
          pageTopbarBottom: appTopbar?.getBoundingClientRect().bottom ?? 0,
          verticalScrollTop,
          lightBackground: lightHeaderBackground,
          backgroundAlpha: lightHeaderBackgroundAlpha,
          darkBackground: darkHeaderBackground,
          darkBackgroundAlpha: darkHeaderBackgroundAlpha,
        },
        header: {
          id: { position: getComputedStyle(stickyIdHeader).position, left: getComputedStyle(stickyIdHeader).left, zIndex: getComputedStyle(stickyIdHeader).zIndex },
          product: { position: getComputedStyle(stickyProductHeader).position, left: getComputedStyle(stickyProductHeader).left, zIndex: getComputedStyle(stickyProductHeader).zIndex },
        },
        body: {
          id: { position: getComputedStyle(stickyIdCell).position, left: getComputedStyle(stickyIdCell).left, zIndex: getComputedStyle(stickyIdCell).zIndex },
          product: { position: getComputedStyle(stickyProductCell).position, left: getComputedStyle(stickyProductCell).left, zIndex: getComputedStyle(stickyProductCell).zIndex },
        },
        frozenWidth: stickyProductHeader.getBoundingClientRect().right - stickyIdHeader.getBoundingClientRect().left,
        layoutVersion: window.innerWidth <= 640 || frame.getBoundingClientRect().width <= 720 ? 'narrow-static' : 'desktop-frozen',
        thirdHeaderAlign: getComputedStyle(thirdHeader).textAlign,
      },
      rows: {
        count: rows.length,
        firstRowHeight: firstRow?.getBoundingClientRect().height ?? 0,
        normalRowHeight: normalRow?.getBoundingClientRect().height ?? 0,
        rowHeights: rows.map((row) => row.getBoundingClientRect().height),
        firstCellPadding: firstRowCells[0] ? getComputedStyle(firstRowCells[0]).padding : null,
        firstCellFontSize: firstRowCells[0] ? getComputedStyle(firstRowCells[0]).fontSize : null,
        verticalAlignment: firstRowCells[0] ? getComputedStyle(firstRowCells[0]).verticalAlign : null,
        cellAlignments: firstRowCells.map((cell) => getComputedStyle(cell).textAlign),
        lastRowBorderBottomWidth: rows.length ? Number.parseFloat(getComputedStyle(rows.at(-1)!).borderBottomWidth) : 0,
        frameToLastRowBottom: rows.length ? frame.getBoundingClientRect().bottom - rows.at(-1)!.getBoundingClientRect().bottom : 0,
        thumbnail: thumbnailRow?.querySelector<HTMLElement>('.ozon-order-thumbnail-wrap')
          ? {
            width: thumbnailRow.querySelector<HTMLElement>('.ozon-order-thumbnail-wrap')!.getBoundingClientRect().width,
            height: thumbnailRow.querySelector<HTMLElement>('.ozon-order-thumbnail-wrap')!.getBoundingClientRect().height,
            aspectRatio: getComputedStyle(firstProductThumbnail!).aspectRatio,
            borderRadius: getComputedStyle(firstProductThumbnail!).borderRadius,
            border: getComputedStyle(firstProductThumbnail!).border,
            objectFit: firstProductImage ? getComputedStyle(firstProductImage).objectFit : null,
            cellPadding: getComputedStyle(stickyProductCell).padding,
            adjacentTextGap: firstProductCopy!.getBoundingClientRect().left - firstProductThumbnail!.getBoundingClientRect().right,
          }
          : null,
        productName: productName ? { lineClamp: getComputedStyle(productName).webkitLineClamp, title: productName.getAttribute('title') } : null,
        keyTime: keyTimeCell && keyTimeLines ? {
          fontSize: getComputedStyle(keyTimeCell).fontSize,
          lineHeight: Number.parseFloat(getComputedStyle(keyTimeCell).lineHeight),
          gap: Number.parseFloat(getComputedStyle(keyTimeLines).rowGap),
          maxLineCount: Math.max(...keyTimeLineCounts),
          scrollHeight: keyTimeCell.scrollHeight,
          clientHeight: keyTimeCell.clientHeight,
          overflow: keyTimeCell.scrollHeight > keyTimeCell.clientHeight + 1,
        } : null,
        actionButtonHeight: firstRow?.querySelector<HTMLElement>('td:nth-child(7) button')?.getBoundingClientRect().height ?? 0,
      },
      scrollSync: { initial, afterTableScroll, darkBoundary, darkBoundaryBeforeVertical, tableScrollerOwnsHorizontalScroll: true, headerScrollerOwnsHorizontalScroll: false },
      pagination: {
        insideFrame: paginationInsideFrame,
        outerScrollbarCount: root.querySelectorAll('.ozon-viewport-scrollbar').length,
        frameBottom: frame.getBoundingClientRect().bottom,
        paginationBottom: paginationElement?.getBoundingClientRect().bottom ?? 0,
        barHeight: paginationElement?.getBoundingClientRect().height ?? 0,
        pageSizeHeight: pageSizeTrigger?.getBoundingClientRect().height ?? 0,
        controlHeights: [...(paginationControls?.querySelectorAll<HTMLElement>('[data-slot="pagination-link"]') ?? [])].map((element) => element.getBoundingClientRect().height),
        currentPageCount: paginationControls?.querySelectorAll('[data-slot="pagination-link"][aria-current="page"]').length ?? 0,
        controlsCenterX: paginationControls ? (paginationControls.getBoundingClientRect().left + paginationControls.getBoundingClientRect().right) / 2 : 0,
        barCenterX: paginationElement ? (paginationElement.getBoundingClientRect().left + paginationElement.getBoundingClientRect().right) / 2 : 0,
        controlsCenterY: paginationControls ? (paginationControls.getBoundingClientRect().top + paginationControls.getBoundingClientRect().bottom) / 2 : 0,
        barCenterY: paginationElement ? (paginationElement.getBoundingClientRect().top + paginationElement.getBoundingClientRect().bottom) / 2 : 0,
        navLabel: paginationControls?.getAttribute('aria-label') ?? null,
        mobileSlotOverlaps: (() => {
          const selectors = ['.ozon-orders-total-count', '.ozon-orders-page-size', '.ozon-orders-meta', '.ozon-orders-pagination-range', '.ozon-orders-pagination-controls']
          const rects = selectors.map((selector) => {
            const node = paginationElement?.querySelector<HTMLElement>(selector)
            const rect = node?.getBoundingClientRect()
            return rect && rect.width > 0 && rect.height > 0 ? { selector, rect } : null
          }).filter((item): item is { selector: string; rect: DOMRect } => item !== null)
          const overlaps: string[] = []
          for (let left = 0; left < rects.length; left += 1) for (let right = left + 1; right < rects.length; right += 1) {
            const a = rects[left]!.rect
            const b = rects[right]!.rect
            if (a.left < b.right - 0.5 && a.right > b.left + 0.5 && a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5) overlaps.push(`${rects[left]!.selector}/${rects[right]!.selector}`)
          }
          return overlaps
        })(),
        mobileSlotLayout: (() => {
          const sides = paginationElement?.querySelector<HTMLElement>('[data-slot="pagination-bar-sides"]')
          const start = paginationElement?.querySelector<HTMLElement>('[data-slot="pagination-bar-start"]')
          const end = paginationElement?.querySelector<HTMLElement>('[data-slot="pagination-bar-end"]')
          const box = (element: HTMLElement | null | undefined) => {
            if (!element) return null
            const rect = element.getBoundingClientRect()
            return { display: getComputedStyle(element).display, left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height }
          }
          return { sidesClass: sides?.className ?? null, sides: box(sides), start: box(start), end: box(end) }
        })(),
        childClasses: [...root.querySelectorAll<HTMLElement>('.ozon-orders-pagination-start > *, .ozon-orders-pagination-end > *')].map((child) => child.className),
        columns: getComputedStyle(root.querySelector<HTMLElement>('.ozon-orders-pagination')!).gridTemplateColumns.split(' ').length,
      },
    }
  })
}

async function measureProducts(page: Page, viewport: { width: number; height: number }) {
  await page.setViewportSize(viewport)
  await page.evaluate(() => {
    const mainColumn = document.querySelector<HTMLElement>('.main-column')
    if (mainColumn) mainColumn.scrollTop = 0
  })
  await expectStableProductThumbnail(page)
  return page.evaluate(async () => {
    const root = document.querySelector<HTMLElement>('.ozon-products-page')!
    const frame = root.querySelector<HTMLElement>('.ozon-table-frame')!
    const region = frame.querySelector<HTMLElement>('.ozon-products-table-region')!
    const stickyHeader = region.querySelector<HTMLElement>('.ozon-products-table-sticky-header')!
    const headerTable = stickyHeader.querySelector<HTMLElement>('.ozon-products-table-header')!
    const table = region.querySelector<HTMLElement>('.ozon-products-table-body-scroll .ozon-products-table')!
    const bodyScroll = region.querySelector<HTMLElement>('.ozon-products-table-body-scroll')!
    const scroller = bodyScroll.querySelector<HTMLElement>('[data-slot="table-container"]')!
    const headerScroller = stickyHeader.querySelector<HTMLElement>('[data-slot="table-container"]')!
    const mainColumn = document.querySelector<HTMLElement>('.main-column')!
    const headers = [...headerTable.querySelectorAll<HTMLElement>('thead th')]
    const rows = [...table.querySelectorAll<HTMLElement>('.ozon-product-row')]
    const firstRow = rows[0]
    const imageRow = rows.find((row) => row.querySelector('.ozon-image-button[aria-label*="SYNTH-OFFER-93001"] img'))
    const firstRowCells = firstRow ? [...firstRow.querySelectorAll<HTMLElement>(':scope > td')] : []
    const frameStyle = getComputedStyle(frame)
    const headerStyle = getComputedStyle(headers[0]!)
    const styleOf = (element: Element | null) => element ? getComputedStyle(element) : null
    const heading = root.querySelector<HTMLElement>('h1')
    const description = heading?.parentElement?.querySelector<HTMLElement>(':scope > p') ?? null
    const topbar = root.querySelector<HTMLElement>('.ozon-products-topbar')!
    const toolbar = topbar.querySelector<HTMLElement>('.ozon-toolbar')
    const fields = topbar.querySelector<HTMLElement>('.ozon-toolbar-fields')
    const actions = topbar.querySelector<HTMLElement>('.ozon-toolbar-actions')
    const tableFrame = root.querySelector<HTMLElement>('.ozon-pages-table-frame')!
    const headingRect = heading!.getBoundingClientRect()
    const toolbarRect = toolbar?.getBoundingClientRect()
    const fieldsRect = fields?.getBoundingClientRect()
    const actionsRect = actions?.getBoundingClientRect()
    const filterControls = [...(fields?.querySelectorAll<HTMLElement>('.ozon-toolbar-field') ?? [])].map((field) => {
      const label = field.querySelector<HTMLElement>('[data-slot="field-label"]')
      const control = field.querySelector<HTMLElement>('[data-slot="select-trigger"], [data-slot="input-control"]')
      const fieldRect = field.getBoundingClientRect()
      const controlRect = control?.getBoundingClientRect()
      return {
        label: label?.textContent?.trim() ?? '',
        labelLeftDelta: label && controlRect ? Math.abs(label.getBoundingClientRect().left - controlRect.left) : 0,
        fieldHeight: fieldRect.height,
        controlHeight: controlRect?.height ?? 0,
        controlWidth: controlRect?.width ?? 0,
        controlTop: controlRect?.top ?? 0,
        controlBottom: controlRect?.bottom ?? 0,
        fieldBottom: fieldRect.bottom,
        flexDirection: getComputedStyle(field).flexDirection,
      }
    })
    const actionControls = [...(actions?.querySelectorAll<HTMLElement>(':scope > button') ?? [])].map((button) => {
      const rect = button.getBoundingClientRect()
      return {
        label: button.textContent?.trim() ?? '',
        height: rect.height,
        width: rect.width,
        top: rect.top,
        bottom: rect.bottom,
      }
    })
    const syncProductButton = actions?.querySelectorAll<HTMLElement>(':scope > button')[1]
    const allControlHeights = [...filterControls.map((control) => control.controlHeight), ...actionControls.map((control) => control.height)]
    const allControlHeightDelta = allControlHeights.length ? Math.max(...allControlHeights) - Math.min(...allControlHeights) : 0
    const allControlBottoms = [...filterControls.map((control) => control.controlBottom), ...actionControls.map((control) => control.bottom)]
    const allControlBottomDelta = allControlBottoms.length ? Math.max(...allControlBottoms) - Math.min(...allControlBottoms) : 0
    const controlHeights = filterControls.map((control) => control.controlHeight)
    const controlHeightDelta = controlHeights.length ? Math.max(...controlHeights) - Math.min(...controlHeights) : 0
    const controlBottoms = filterControls.map((control) => control.controlBottom)
    const controlRowBottomDelta = controlBottoms.length ? Math.max(...controlBottoms) - Math.min(...controlBottoms) : 0
    const controlRowBottomDeltas = [...new Map(filterControls.map((control) => [Math.round(control.controlTop), control.controlTop])).keys()].map((top) => {
      const row = filterControls.filter((control) => Math.abs(Math.round(control.controlTop) - top) <= 1)
      const bottoms = row.map((control) => control.controlBottom)
      return bottoms.length ? Math.max(...bottoms) - Math.min(...bottoms) : 0
    })
    const controlRowCenterlineDeltas = [...new Map(filterControls.map((control) => [Math.round(control.controlTop), control.controlTop])).keys()].map((top) => {
      const row = filterControls.filter((control) => Math.abs(Math.round(control.controlTop) - top) <= 1)
      const centers = row.map((control) => (control.controlTop + control.controlBottom) / 2)
      return centers.length ? Math.max(...centers) - Math.min(...centers) : 0
    })
    const paginationElement = root.querySelector<HTMLElement>('.ozon-pagination')
    const paginationControls = root.querySelector<HTMLElement>('.ozon-pagination-controls')
    const pageSizeTrigger = root.querySelector<HTMLElement>('.ozon-page-size-select')
    const paginationInsideFrame = frame.contains(paginationElement)
    const firstBadge = firstRow?.querySelector<HTMLElement>('[data-slot="badge"]')
    const headingStyle = styleOf(heading)
    const descriptionStyle = styleOf(description)
    const paginationStyle = styleOf(paginationElement)
    const badgeStyle = styleOf(firstBadge)
    const nameHeader = headers[0]!
    const codeHeader = headers[1]!
    const statusHeader = headers[2]!
    const nameCell = table.querySelector<HTMLElement>('tbody .ozon-product-row > .ozon-sticky-name')!
    const codeCell = table.querySelector<HTMLElement>('tbody .ozon-product-row > .ozon-sticky-code')!
    const statusCell = table.querySelector<HTMLElement>('tbody .ozon-product-row > .ozon-sticky-status')!
    const firstProductThumbnail = imageRow?.querySelector<HTMLElement>('.ozon-image-button')
    const firstProductImage = imageRow?.querySelector<HTMLImageElement>('.ozon-image-button img')
    const firstProductName = imageRow?.querySelector<HTMLElement>('.ozon-product-name-trigger-label')
    const firstProductNameCell = imageRow?.querySelector<HTMLElement>('.ozon-product-name-cell')
    const imageNameCell = imageRow?.querySelector<HTMLElement>('.ozon-sticky-name')
    const placeholderRow = rows.find((row) => row.querySelector('.ozon-image-placeholder'))
    const placeholderThumbnail = placeholderRow?.querySelector<HTMLElement>('.ozon-image-placeholder')
    const placeholderName = placeholderRow?.querySelector<HTMLElement>('.ozon-product-name-trigger-label')
    const placeholderNameCell = placeholderRow?.querySelector<HTMLElement>('.ozon-product-name-cell')
    const placeholderCell = placeholderRow?.querySelector<HTMLElement>('.ozon-sticky-name')
    const overlayProbe = document.createElement('div')
    overlayProbe.className = 'ozon-table-loading-overlay'
    frame.append(overlayProbe)
    const loadingOverlayZIndex = getComputedStyle(overlayProbe).zIndex
    overlayProbe.remove()
    const initial = {
      nameX: nameHeader.getBoundingClientRect().left,
      codeX: codeHeader.getBoundingClientRect().left,
      statusX: statusHeader.getBoundingClientRect().left,
      regularX: headers.slice(3).map((header) => header.getBoundingClientRect().left),
    }
    const targetScrollLeft = Math.min(240, scroller.scrollWidth - scroller.clientWidth)
    scroller.scrollLeft = targetScrollLeft
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
    const afterTableScroll = {
      tableScrollLeft: scroller.scrollLeft,
      headerScrollLeft: headerScroller.scrollLeft,
      targetScrollLeft,
      nameX: nameHeader.getBoundingClientRect().left,
      codeX: codeHeader.getBoundingClientRect().left,
      statusX: statusHeader.getBoundingClientRect().left,
      regularX: headers.slice(3).map((header) => header.getBoundingClientRect().left),
      boundary: {
        headerBoxShadow: getComputedStyle(statusHeader).boxShadow,
        bodyBoxShadow: getComputedStyle(statusCell).boxShadow,
        dividerAlignmentDelta: Math.abs(statusHeader.getBoundingClientRect().right - statusCell.getBoundingClientRect().right),
      },
    }
    const backgroundAlpha = (color: string) => {
      const colorFunction = color.match(/^(rgba?|oklch|oklab)\((.*)\)$/i)
      if (!colorFunction) return Number.NaN
      const functionName = colorFunction[1]!.toLowerCase()
      const components = colorFunction[2]!.trim()
      const slashIndex = components.lastIndexOf('/')
      const commaComponents = components.split(',')
      const alphaComponent = slashIndex >= 0
        ? components.slice(slashIndex + 1).trim()
        : (functionName.startsWith('rgb') && commaComponents.length === 4)
          ? commaComponents[3]!.trim()
          : null
      if (alphaComponent === null) return 1
      const alpha = alphaComponent.endsWith('%')
        ? Number.parseFloat(alphaComponent) / 100
        : Number.parseFloat(alphaComponent)
      return Number.isFinite(alpha) ? alpha : Number.NaN
    }
    const headerPointHit = (x: number, y: number) => {
      const hit = document.elementFromPoint(x, y)
      return Boolean(hit && stickyHeader.contains(hit) && (hit.matches('th') || hit.closest('th')))
    }
    const darkWasSet = document.documentElement.classList.contains('dark')
    if (darkWasSet) document.documentElement.classList.remove('dark')
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
    const lightHeaderBackgroundAlpha = backgroundAlpha(getComputedStyle(headers[3]!).backgroundColor)
    const lightContainerBackgroundAlpha = backgroundAlpha(getComputedStyle(headerScroller).backgroundColor)
    const stickyHeaderRect = stickyHeader.getBoundingClientRect()
    const lightHeaderHitTesting = {
      left: headerPointHit(stickyHeaderRect.left + 12, stickyHeaderRect.top + stickyHeaderRect.height / 2),
      right: headerPointHit(stickyHeaderRect.right - 12, stickyHeaderRect.top + stickyHeaderRect.height / 2),
    }
    mainColumn.scrollTop = 600
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
    const scrolledHeaderRect = stickyHeader.getBoundingClientRect()
    const appTopbar = document.querySelector<HTMLElement>('.topbar')
    const topbarBottom = appTopbar?.getBoundingClientRect().bottom ?? 0
    const headerHitTesting = {
      left: headerPointHit(scrolledHeaderRect.left + 12, scrolledHeaderRect.top + scrolledHeaderRect.height / 2),
      right: headerPointHit(scrolledHeaderRect.right - 12, scrolledHeaderRect.top + scrolledHeaderRect.height / 2),
    }
    const verticalScrollTop = mainColumn.scrollTop
    document.documentElement.classList.add('dark')
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
    const darkBoundary = {
      headerBoxShadow: getComputedStyle(statusHeader).boxShadow,
      bodyBoxShadow: getComputedStyle(statusCell).boxShadow,
    }
    const darkHeaderHitTesting = {
      left: headerPointHit(scrolledHeaderRect.left + 12, scrolledHeaderRect.top + scrolledHeaderRect.height / 2),
      right: headerPointHit(scrolledHeaderRect.right - 12, scrolledHeaderRect.top + scrolledHeaderRect.height / 2),
    }
    const darkHeaderBackgroundAlpha = backgroundAlpha(getComputedStyle(headers[3]!).backgroundColor)
    const darkContainerBackgroundAlpha = backgroundAlpha(getComputedStyle(headerScroller).backgroundColor)
    if (!darkWasSet) document.documentElement.classList.remove('dark')
    scroller.scrollLeft = 0
    mainColumn.scrollTop = 0
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      pageFits: document.documentElement.scrollWidth <= document.documentElement.clientWidth,
      mainColumnFits: mainColumn.scrollWidth <= mainColumn.clientWidth,
      srOnlyHeading: { width: headingRect.width, height: headingRect.height, descriptionCount: description ? 1 : 0 },
      mergedHeader: fieldsRect && actionsRect ? {
        centerlineDeviation: Math.abs((fieldsRect.top + fieldsRect.height / 2) - (actionsRect.top + actionsRect.height / 2)),
        overlaps: fieldsRect.right > actionsRect.left + 1 && fieldsRect.left < actionsRect.right - 1 && fieldsRect.bottom > actionsRect.top + 1 && fieldsRect.top < actionsRect.bottom - 1,
        actionsWithinViewport: actionsRect.right <= document.documentElement.clientWidth + 1,
        actionsRightDelta: Math.abs(actionsRect.right - (toolbarRect?.right ?? actionsRect.right)),
        syncButtonFrameRightDelta: syncProductButton ? Math.abs(syncProductButton.getBoundingClientRect().right - tableFrame.getBoundingClientRect().right) : null,
        availableWidth: toolbarRect?.width ?? 0,
        requiredWidth: fieldsRect.width + Number.parseFloat(getComputedStyle(toolbar!).columnGap) + actionsRect.width,
        searchWidth: topbar.querySelector<HTMLInputElement>('input[aria-label="搜索商品"]')?.closest<HTMLElement>('[data-slot="input-control"]')?.getBoundingClientRect().width ?? 0,
        toolbarHeight: toolbarRect?.height ?? 0,
        fieldsHeight: fieldsRect?.height ?? 0,
        actionsHeight: actionsRect?.height ?? 0,
        filterControls,
        actionControls,
        allControlHeightDelta,
        allControlBottomDelta,
        controlHeightDelta,
        controlRowBottomDelta,
        controlRowBottomDeltas,
        controlRowCenterlineDeltas,
      } : null,
      frame: {
        width: frame.getBoundingClientRect().width,
        borderRadius: frameStyle.borderRadius,
        overflow: frameStyle.overflow,
        isolation: frameStyle.isolation,
        regionOrder: [...region.children].map((child) => child.className),
        paginationIsFinalChild: frame.lastElementChild === paginationElement,
        paddingTop: frameStyle.paddingTop,
        paddingBottom: frameStyle.paddingBottom,
      },
      table: {
        minWidth: Number.parseFloat(getComputedStyle(table).minWidth),
        width: table.getBoundingClientRect().width,
        scrollWidth: scroller.scrollWidth,
        clientWidth: scroller.clientWidth,
        overflow: scroller.scrollWidth > scroller.clientWidth + 1,
        overflowX: getComputedStyle(scroller).overflowX,
        scrollbarWidth: getComputedStyle(scroller).scrollbarWidth,
        rail: (() => {
          const element = root.querySelector<HTMLElement>('.table-horizontal-scrollbar')
          const thumb = element?.querySelector<HTMLElement>('.table-horizontal-scrollbar-thumb')
          return { present: Boolean(element), height: element?.getBoundingClientRect().height ?? 0, thumbHeight: thumb?.getBoundingClientRect().height ?? 0, max: Math.max(0, scroller.scrollWidth - scroller.clientWidth), thumbWidth: thumb?.getBoundingClientRect().width ?? 0 }
        })(),
      },
      columns: headers.map((header) => ({
        text: header.textContent?.trim() ?? '',
        width: header.getBoundingClientRect().width,
        align: getComputedStyle(header).textAlign,
      })),
      header: {
        height: headers[0]!.getBoundingClientRect().height,
        fontSize: headerStyle.fontSize,
        fontWeight: headerStyle.fontWeight,
        background: headerStyle.backgroundColor,
        offsetFromFrameTop: headers[0]!.getBoundingClientRect().top - frame.getBoundingClientRect().top - Number.parseFloat(frameStyle.borderTopWidth),
        tableHeaderBottom: headers[0]!.getBoundingClientRect().bottom,
      },
      styles: {
        pageFontFamily: getComputedStyle(root).fontFamily,
        title: headingStyle ? { fontSize: headingStyle.fontSize, fontWeight: headingStyle.fontWeight } : null,
        description: descriptionStyle ? { fontSize: descriptionStyle.fontSize, color: descriptionStyle.color } : null,
        headerBackground: headerStyle.backgroundColor,
        headerFontSize: headerStyle.fontSize,
        headerFontWeight: headerStyle.fontWeight,
        frameBorderRadius: frameStyle.borderRadius,
        paginationBackground: paginationStyle?.backgroundColor ?? null,
        paginationFontSize: paginationStyle?.fontSize ?? null,
        badge: badgeStyle ? { height: firstBadge?.getBoundingClientRect().height ?? 0, fontSize: badgeStyle.fontSize, borderRadius: badgeStyle.borderRadius, background: badgeStyle.backgroundColor } : null,
      },
      sticky: {
        verticalHeader: {
          position: getComputedStyle(stickyHeader).position,
          top: getComputedStyle(stickyHeader).top,
          zIndex: getComputedStyle(stickyHeader).zIndex,
          topAfterVerticalScroll: scrolledHeaderRect.top,
          pageTopbarBottom: topbarBottom,
          verticalScrollTop,
          lightBackgroundAlpha: lightHeaderBackgroundAlpha,
          lightContainerBackgroundAlpha,
          darkBackgroundAlpha: darkHeaderBackgroundAlpha,
          darkContainerBackgroundAlpha,
          lightHitTesting: lightHeaderHitTesting,
          darkHitTesting: darkHeaderHitTesting,
          hitTesting: headerHitTesting,
          columnWidths: [...headerTable.querySelectorAll<HTMLElement>('thead th')].map((header) => header.getBoundingClientRect().width),
          bodyColumnWidths: [...table.querySelectorAll<HTMLElement>('tbody tr:first-child > td')].map((cell) => cell.getBoundingClientRect().width),
        },
        header: {
          name: { position: getComputedStyle(nameHeader).position, left: getComputedStyle(nameHeader).left, zIndex: getComputedStyle(nameHeader).zIndex },
          code: { position: getComputedStyle(codeHeader).position, left: getComputedStyle(codeHeader).left, zIndex: getComputedStyle(codeHeader).zIndex },
          status: { position: getComputedStyle(statusHeader).position, left: getComputedStyle(statusHeader).left, zIndex: getComputedStyle(statusHeader).zIndex },
        },
        layering: {
          loadingOverlay: loadingOverlayZIndex,
          stickyHeader: getComputedStyle(stickyHeader).zIndex,
          frozenHeader: getComputedStyle(nameHeader).zIndex,
          regularHeader: getComputedStyle(headers[3]!).zIndex,
          frozenBody: getComputedStyle(nameCell).zIndex,
          regularBody: getComputedStyle(firstRowCells[3]!).zIndex,
        },
        body: {
          name: { position: getComputedStyle(nameCell).position, left: getComputedStyle(nameCell).left, zIndex: getComputedStyle(nameCell).zIndex },
          code: { position: getComputedStyle(codeCell).position, left: getComputedStyle(codeCell).left, zIndex: getComputedStyle(codeCell).zIndex },
          status: { position: getComputedStyle(statusCell).position, left: getComputedStyle(statusCell).left, zIndex: getComputedStyle(statusCell).zIndex },
        },
        frozenWidth: statusHeader.getBoundingClientRect().right - nameHeader.getBoundingClientRect().left,
        layoutVersion: window.innerWidth <= 640 ? 'narrow-static' : 'desktop-frozen',
      },
      rows: {
        count: rows.length,
        heights: rows.map((row) => row.getBoundingClientRect().height),
        firstRowHeight: firstRow?.getBoundingClientRect().height ?? 0,
        cellPadding: firstRowCells[0] ? getComputedStyle(firstRowCells[0]).padding : null,
        sharedCellPadding: firstRowCells[4] ? getComputedStyle(firstRowCells[4]).padding : null,
        cellFontSize: firstRowCells[0] ? getComputedStyle(firstRowCells[0]).fontSize : null,
        verticalAlignment: firstRowCells[0] ? getComputedStyle(firstRowCells[0]).verticalAlign : null,
        thumbnail: placeholderThumbnail
          ? {
            width: placeholderThumbnail.getBoundingClientRect().width,
            height: placeholderThumbnail.getBoundingClientRect().height,
            aspectRatio: getComputedStyle(placeholderThumbnail).aspectRatio,
            isPlaceholder: placeholderThumbnail.classList.contains('ozon-image-placeholder'),
            label: placeholderThumbnail.getAttribute('aria-label'),
            borderRadius: getComputedStyle(placeholderThumbnail).borderRadius,
            border: getComputedStyle(placeholderThumbnail).border,
            objectFit: null,
            cellPadding: getComputedStyle(placeholderCell!).padding,
            adjacentTextGap: placeholderName!.getBoundingClientRect().left - placeholderThumbnail.getBoundingClientRect().right,
            contentGap: getComputedStyle(placeholderNameCell!).gap,
          }
          : null,
        imageThumbnail: firstProductThumbnail
          ? {
            width: firstProductThumbnail.getBoundingClientRect().width,
            height: firstProductThumbnail.getBoundingClientRect().height,
            aspectRatio: getComputedStyle(firstProductThumbnail).aspectRatio,
            borderRadius: getComputedStyle(firstProductThumbnail).borderRadius,
            border: getComputedStyle(firstProductThumbnail).border,
            objectFit: firstProductImage ? getComputedStyle(firstProductImage).objectFit : null,
            cellPadding: getComputedStyle(imageNameCell!).padding,
            adjacentTextGap: firstProductName!.getBoundingClientRect().left - firstProductThumbnail.getBoundingClientRect().right,
            contentGap: getComputedStyle(firstProductNameCell!).gap,
          }
          : null,
        priceColumnWidth: firstRowCells[4]?.getBoundingClientRect().width ?? 0,
        lastRowBorderBottomWidth: rows.length ? Number.parseFloat(getComputedStyle(rows.at(-1)!.querySelector('td')!).borderBottomWidth) : 0,
        frameToLastRowBottom: rows.length ? frame.getBoundingClientRect().bottom - rows.at(-1)!.getBoundingClientRect().bottom : 0,
      },
      scrollSync: { initial, afterTableScroll, darkBoundary, tableScrollerOwnsHorizontalScroll: true },
      pagination: {
        insideFrame: paginationInsideFrame,
        outerScrollbarCount: root.querySelectorAll('.ozon-viewport-scrollbar').length,
        frameBottom: frame.getBoundingClientRect().bottom,
        paginationBottom: paginationElement?.getBoundingClientRect().bottom ?? 0,
        barHeight: paginationElement?.getBoundingClientRect().height ?? 0,
        pageSizeHeight: pageSizeTrigger?.getBoundingClientRect().height ?? 0,
        controlHeights: [...(paginationControls?.querySelectorAll<HTMLElement>('[data-slot="pagination-link"]') ?? [])].map((element) => element.getBoundingClientRect().height),
        currentPageCount: paginationControls?.querySelectorAll('[data-slot="pagination-link"][aria-current="page"]').length ?? 0,
        controlsCenterX: paginationControls ? (paginationControls.getBoundingClientRect().left + paginationControls.getBoundingClientRect().right) / 2 : 0,
        barCenterX: paginationElement ? (paginationElement.getBoundingClientRect().left + paginationElement.getBoundingClientRect().right) / 2 : 0,
        controlsCenterY: paginationControls ? (paginationControls.getBoundingClientRect().top + paginationControls.getBoundingClientRect().bottom) / 2 : 0,
        barCenterY: paginationElement ? (paginationElement.getBoundingClientRect().top + paginationElement.getBoundingClientRect().bottom) / 2 : 0,
        navLabel: paginationControls?.getAttribute('aria-label') ?? null,
        mobileSlotOverlaps: (() => {
          const selectors = ['.ozon-orders-total-count', '.ozon-orders-page-size', '.ozon-orders-meta', '.ozon-orders-pagination-range', '.ozon-orders-pagination-controls']
          const rects = selectors.map((selector) => {
            const node = paginationElement?.querySelector<HTMLElement>(selector)
            const rect = node?.getBoundingClientRect()
            return rect && rect.width > 0 && rect.height > 0 ? { selector, rect } : null
          }).filter((item): item is { selector: string; rect: DOMRect } => item !== null)
          const overlaps: string[] = []
          for (let left = 0; left < rects.length; left += 1) for (let right = left + 1; right < rects.length; right += 1) {
            const a = rects[left]!.rect
            const b = rects[right]!.rect
            if (a.left < b.right - 0.5 && a.right > b.left + 0.5 && a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5) overlaps.push(`${rects[left]!.selector}/${rects[right]!.selector}`)
          }
          return overlaps
        })(),
      },
    }
  })
}

test('Ozon 订单与在线商品重构前后几何证据', async ({ page }) => {
  const suffix = randomBytes(6).toString('hex')
  await login(page)
  const createResponse = await page.request.post(`/api/organizations/${fixture.organizationId}/channel-accounts/ozon`, {
    headers: { origin: new URL(page.url()).origin },
    data: {
      accountName: `Ozon 几何证据店铺 ${suffix}`,
      clientId: `synthetic-orders-gwt92-multistate-${suffix}`,
      apiKey: `synthetic-orders-key-${suffix}`,
    },
  })
  expect(createResponse.status()).toBe(201)
  const created = await createResponse.json() as { account: { id: string; accountName: string } }
  const accountName = created.account.accountName
  await createSyntheticOrderImage(created.account.id)

  await navigateToOzonPage(page, '订单管理')
  await expect(page.getByRole('button', { name: '同步订单' })).toBeVisible({ timeout: e2eResponseTimeout })
  await selectStore(page, accountName)
  await page.getByRole('button', { name: '同步订单' }).click()
  await expect(page.getByRole('heading', { name: '订单同步完成', exact: true }).last()).toBeVisible({ timeout: e2eResponseTimeout })
  await page.getByRole('tab', { name: /全部订单/ }).click()
  await expect(page.locator('.ozon-order-row')).toHaveCount(9, { timeout: e2eResponseTimeout })

  const evidenceDirectory = resolve(process.cwd(), process.env.OZON_GEOMETRY_DIR ?? 'test-results/ozon-restyle-evidence')
  await mkdir(evidenceDirectory, { recursive: true })
  const ordersGeometry: Record<string, unknown> = {}
  for (const viewport of viewportMatrix) {
    ordersGeometry[String(viewport.width)] = await measureOrders(page, viewport)
    await page.screenshot({ path: resolve(evidenceDirectory, `${evidenceLabel}-orders-${viewport.width}.png`), fullPage: true })
    if (viewport.width === 375) {
      const orderGeometry = ordersGeometry[String(viewport.width)] as Awaited<ReturnType<typeof measureOrders>>
      await mkdir(item332Batch2ScreenshotDirectory, { recursive: true })
      await page.screenshot({ path: resolve(item332Batch2ScreenshotDirectory, 'orders-375-light.png'), fullPage: true, animations: 'disabled' })
      await page.locator('.ozon-orders-pagination').screenshot({ path: resolve(item332Batch2ScreenshotDirectory, 'orders-375-pagination-light.png'), animations: 'disabled' })
      await writeFile(resolve(item332Batch2ScreenshotDirectory, 'orders-375-geometry.json'), `${JSON.stringify({
        viewport: viewport.width,
        barHeight: orderGeometry.pagination.barHeight,
        pageSizeHeight: orderGeometry.pagination.pageSizeHeight,
        controlHeights: orderGeometry.pagination.controlHeights,
        barCenterY: orderGeometry.pagination.barCenterY,
        controlsCenterY: orderGeometry.pagination.controlsCenterY,
        searchHeight: orderGeometry.filterToolbar.compactSearchHeight,
        mobileSlotOverlaps: orderGeometry.pagination.mobileSlotOverlaps,
      }, null, 2)}\n`)
    }
    await page.evaluate(() => document.documentElement.classList.add('dark'))
    await page.screenshot({ path: resolve(evidenceDirectory, `${evidenceLabel}-orders-${viewport.width}-dark.png`), fullPage: true })
    await page.evaluate(() => document.documentElement.classList.remove('dark'))
  }
  await page.setViewportSize({ width: 1920, height: 1080 })
  await expect.poll(() => page.locator('.ozon-orders-scrollbar').count()).toBe(0)
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  const noOverflow = await page.evaluate(() => {
    const scroller = document.querySelector<HTMLElement>('.ozon-orders-table-body-scroll [data-slot="table-container"]')!
    return { scrollWidth: scroller.scrollWidth, clientWidth: scroller.clientWidth, rail: document.querySelector('.ozon-orders-scrollbar') !== null }
  })
  expect(noOverflow.scrollWidth).toBe(noOverflow.clientWidth)
  expect(noOverflow.rail).toBe(false)
  for (const viewport of viewportMatrix) {
    const geometry = ordersGeometry[String(viewport.width)] as Awaited<ReturnType<typeof measureOrders>>
    expect(geometry.pageFits, `订单页面不能产生视口横向溢出 ${viewport.width}px`).toBe(true)
    expect(geometry.mainColumnFits, `订单主内容不能产生横向溢出 ${viewport.width}px`).toBe(true)
    expect(geometry.srOnlyHeading.width, `订单页 h1 应为屏幕阅读器标题 ${viewport.width}px`).toBeLessThanOrEqual(1)
    expect(geometry.srOnlyHeading.height, `订单页 h1 应为屏幕阅读器标题 ${viewport.width}px`).toBeLessThanOrEqual(1)
    expect(geometry.srOnlyHeading.descriptionCount, `订单页不应显示页头说明 ${viewport.width}px`).toBe(0)
    expect(geometry.mergedHeader.centerlineDeviation, `订单页签与操作应垂直居中 ${viewport.width}px`).toBeLessThanOrEqual(2)
    expect(geometry.mergedHeader.overlaps, `订单页签与操作不应重叠 ${viewport.width}px`).toBe(false)
    expect(geometry.mergedHeader.actionsWithinViewport, `订单页操作应位于视口内 ${viewport.width}px`).toBe(true)
    expect(geometry.mergedHeader.syncRightDelta, `同步订单按钮应贴齐订单页右缘 ${viewport.width}px`).toBeLessThanOrEqual(2)
    expect(geometry.filterToolbar.clearAfterPeriod, `清除筛选应在同步周期右侧 ${viewport.width}px`).toBe(true)
    expect(geometry.filterToolbar.overlapsPeriod, `清除筛选不得覆盖同步周期 ${viewport.width}px`).toBe(false)
    expect(geometry.filterToolbar.clearOverlapsAutoSync, `清除筛选不得遮挡自动同步开关 ${viewport.width}px`).toBe(false)
    expect(Math.abs(geometry.filterToolbar.compactSearchHeight - 28), `订单搜索框外框高度 ${viewport.width}px`).toBeLessThanOrEqual(0.5)
    if (viewport.width >= 1280) expect(geometry.filterToolbar.sameCenterline, `清除筛选与同步周期应同行 ${viewport.width}px`).toBeLessThanOrEqual(2)
    expect(geometry.pagination.insideFrame, `订单分页应在表格帧内 ${viewport.width}px`).toBe(true)
    expect(geometry.pagination.barHeight, `订单分页栏最小高度 ${viewport.width}px`).toBeGreaterThanOrEqual(48)
    expect(geometry.pagination.pageSizeHeight, `订单每页 Select 高度 ${viewport.width}px`).toBe(28)
    expect(geometry.pagination.controlHeights.every((height) => height === 32), `订单分页按钮高度 ${viewport.width}px`).toBe(true)
    expect(geometry.pagination.currentPageCount, `订单分页当前页语义 ${viewport.width}px`).toBe(1)
    expect(Math.abs(geometry.pagination.controlsCenterX - geometry.pagination.barCenterX), `订单分页控制水平居中 ${viewport.width}px`).toBeLessThanOrEqual(1)
    expect(geometry.pagination.navLabel).toBe('订单列表页码')
    if (viewport.width === 375) expect(geometry.pagination.mobileSlotOverlaps, `375px 订单分页摘要、每页、同步信息、范围和导航不得重叠: ${JSON.stringify(geometry.pagination.mobileSlotLayout)}`).toEqual([])
    expect(geometry.frame.overflow).toBe('clip')
    expect(geometry.table.overflowX).toBe('auto')
    expect(geometry.table.scrollbarWidth).toBe('none')
    expect(geometry.table.rail.present).toBe(geometry.table.overflow)
    if (geometry.table.overflow) {
      expect(geometry.table.rail.height).toBe(8)
      expect(geometry.table.rail.thumbHeight).toBe(8)
      expect(geometry.table.rail.max).toBe(geometry.table.scrollWidth - geometry.table.clientWidth)
    }
    expect(geometry.pagination.outerScrollbarCount, `订单页不应有帧外滚动条 ${viewport.width}px`).toBe(0)
    expect(Math.abs(geometry.pagination.paginationBottom - geometry.pagination.frameBottom), `订单分页应贴合表格帧底 ${viewport.width}px`).toBeLessThanOrEqual(1)
    expect(geometry.rows.normalRowHeight, `订单普通行高应为 88px（允许 1px 误差） ${viewport.width}px`).toBeGreaterThanOrEqual(87)
    expect(geometry.rows.normalRowHeight, `订单普通行高应为 88px（允许 1px 误差） ${viewport.width}px`).toBeLessThanOrEqual(89)
    expect(geometry.rows.rowHeights.some((height) => height > 89), `订单异常/长内容行应允许自然增高 ${viewport.width}px`).toBe(true)
    expect(geometry.rows.productName?.lineClamp, `订单商品名列表摘要应限制为两行 ${viewport.width}px`).toBe('2')
    expect(geometry.rows.keyTime, `订单关键时间列应有测量数据 ${viewport.width}px`).not.toBeNull()
    expect(geometry.rows.keyTime!.fontSize).toBe('12px')
    expect(Math.abs(geometry.rows.keyTime!.lineHeight - 15.6)).toBeLessThanOrEqual(0.1)
    expect(geometry.rows.keyTime!.gap).toBe(2)
    expect(geometry.rows.keyTime!.maxLineCount).toBeGreaterThanOrEqual(4)
    expect(geometry.rows.keyTime!.overflow, `订单四行关键时间不应溢出 ${viewport.width}px`).toBe(false)
    expect(geometry.rows.thumbnail, `订单首行应有商品缩略图几何数据 ${viewport.width}px`).not.toBeNull()
    expect(geometry.rows.thumbnail).toMatchObject({ width: 48, height: 64, aspectRatio: '3 / 4', cellPadding: '6px 12px' })
    expect(geometry.rows.thumbnail!.border).toMatch(/^1px solid /)
    expect(geometry.rows.thumbnail!.adjacentTextGap, `订单缩略图与商品文字间距 ${viewport.width}px`).toBe(8)
    expect(geometry.rows.thumbnail!.objectFit, `订单商品图片 object-fit ${viewport.width}px`).toBe('contain')
    if (geometry.table.overflow) expect(geometry.scrollSync.afterTableScroll.tableScrollLeft, `订单表格应自身横向滚动 ${viewport.width}px`).toBeGreaterThan(0)
    expect(geometry.scrollSync.afterTableScroll.headerScrollLeft, `订单吸顶表头应同步横向滚动 ${viewport.width}px`).toBe(geometry.scrollSync.afterTableScroll.tableScrollLeft)
    expect(geometry.sticky.verticalHeader.position).toBe('sticky')
    expect(geometry.sticky.verticalHeader.top).toBe(viewport.width <= 850 ? '52px' : '56px')
    expect(geometry.sticky.verticalHeader.zIndex).toBe('20')
    expect(Math.abs(geometry.sticky.verticalHeader.topAfterVerticalScroll - geometry.sticky.verticalHeader.pageTopbarBottom), `订单表头应吸附在顶栏下方 ${viewport.width}px`).toBeLessThanOrEqual(1)
    expect(geometry.sticky.verticalHeader.backgroundAlpha).toBe(1)
    expect(geometry.sticky.verticalHeader.darkBackgroundAlpha).toBe(1)
    expect(geometry.sticky.header.id.position).toBe(geometry.sticky.layoutVersion === 'desktop-frozen' ? 'sticky' : 'static')
    if (geometry.sticky.layoutVersion === 'desktop-frozen') {
      expect(Math.abs(geometry.scrollSync.afterTableScroll.firstX - geometry.scrollSync.initial.firstX), `订单首列表头滚动后仍冻结 ${viewport.width}px`).toBeLessThanOrEqual(1)
      expect(Math.abs(geometry.scrollSync.afterTableScroll.productX - geometry.scrollSync.initial.productX), `订单商品列表头滚动后仍冻结 ${viewport.width}px`).toBeLessThanOrEqual(1)
    }
    for (const shadow of [geometry.scrollSync.afterTableScroll.boundary.headerBoxShadow, geometry.scrollSync.afterTableScroll.boundary.bodyBoxShadow]) {
      if (viewport.width <= 720) expect(shadow, `窄屏订单冻结边缘应移除阴影 ${viewport.width}px`).toBe('none')
      else if (shadow !== 'none') {
        expect(shadow, `订单冻结边缘应保留内部分割线 ${viewport.width}px`).toMatch(/-1px 0px 0px 0px inset/)
        expect(shadow, `订单冻结边缘应保留外侧阴影 ${viewport.width}px`).toContain('4px 0px 8px -2px')
      }
    }
  }
  await writeFile(resolve(evidenceDirectory, `${evidenceLabel}-orders-geometry.json`), `${JSON.stringify(ordersGeometry, null, 2)}\n`)

  const productStoreClientId = `synthetic-demostore-inventory-${suffix}`
  const productStoreResponse = await page.request.post(`/api/organizations/${fixture.organizationId}/channel-accounts/ozon`, {
    headers: { origin: new URL(page.url()).origin },
    data: {
      accountName: `Ozon 在线商品几何店铺 ${suffix}`,
      clientId: productStoreClientId,
      apiKey: `synthetic-products-key-${suffix}`,
    },
  })
  expect(productStoreResponse.status()).toBe(201)
  const productStore = await productStoreResponse.json() as { account: { id: string; accountName: string } }
  await createSyntheticOrderImage(productStore.account.id)
  await page.setViewportSize({ width: 1440, height: 900 })
  await navigateToOzonPage(page, '在线商品')
  await setSidebarCollapsed(page, false)
  await expect(page.getByTestId('ozon-products-table-scroll').locator('.ozon-products-table')).toBeVisible({ timeout: e2eResponseTimeout })
  await expect(page.getByTestId('ozon-products-table-sticky-header').locator('.ozon-products-table-header')).toBeVisible({ timeout: e2eResponseTimeout })
  await selectStore(page, productStore.account.accountName)
  const pageSizeSelector = page.getByRole('combobox', { name: '每页行数' })
  await pageSizeSelector.click()
  await page.getByRole('option', { name: '100 行' }).click()
  await page.getByRole('button', { name: '同步商品' }).click()
  await waitForOzonSyncSettled(page)
  await expect(page.locator('.ozon-product-row').first()).toBeVisible({ timeout: e2eResponseTimeout })
  // 成功 Toast 使用固定高层级；窄屏下会覆盖表头两端的命中探针，需待其退出后再测几何。
  const productSyncToast = page.getByRole('dialog', { name: '同步完成', exact: true })
  await expect(productSyncToast).toBeVisible({ timeout: e2eResponseTimeout })
  await expect(productSyncToast).toBeHidden({ timeout: e2eResponseTimeout })
  await expect(page.getByRole('dialog', { name: '订单同步完成' })).toBeHidden({ timeout: e2eResponseTimeout })
  await showSyntheticProductImage(page)

  const productsGeometry: Record<string, unknown> = {}
  for (const viewport of viewportMatrix) {
    productsGeometry[String(viewport.width)] = await measureProducts(page, viewport)
    const focusTarget = page.locator('.ozon-products-table-body-scroll .ozon-product-name-trigger').first()
    await focusTarget.focus()
    await page.keyboard.press('Shift+Tab')
    await page.keyboard.press('Tab')
    await expect(focusTarget).toBeFocused()
    const focusGeometry = await focusTarget.evaluate((element) => ({
      focusVisible: element.matches(':focus-visible'),
      scrollMarginTop: getComputedStyle(element).scrollMarginTop,
    }))
    expect(focusGeometry.focusVisible, `商品表格键盘焦点应可见 ${viewport.width}px`).toBe(true)
    expect(focusGeometry.scrollMarginTop, `商品表格焦点应避开吸顶表头 ${viewport.width}px`).toBe(viewport.width <= 850 ? '100px' : '104px')
    if (viewport.width === 1440) {
      const rail = page.locator('.table-horizontal-scrollbar')
      const scroller = page.locator('[data-testid="ozon-products-table-scroll"] [data-slot="table-container"]')
      await rail.focus()
      await page.keyboard.press('End')
      await expect.poll(() => scroller.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0)
      const maxScroll = await scroller.evaluate((element) => element.scrollWidth - element.clientWidth)
      await expect.poll(() => scroller.evaluate((element) => element.scrollLeft)).toBe(maxScroll)
      await page.keyboard.press('Home')
      await expect.poll(() => scroller.evaluate((element) => element.scrollLeft)).toBe(0)
      const railBox = await rail.boundingBox()
      if (!railBox) throw new Error('商品表格横向 rail 缺失几何边界')
      await page.mouse.move(railBox.x + 8, railBox.y + 4)
      await page.mouse.down()
      await page.mouse.move(railBox.x + railBox.width - 1, railBox.y + 4, { steps: 5 })
      await page.mouse.up()
      await expect.poll(() => scroller.evaluate((element) => element.scrollLeft)).toBe(maxScroll)
      await scroller.evaluate((element) => { element.scrollLeft = 0 })
    }
    await page.screenshot({ path: resolve(evidenceDirectory, `${evidenceLabel}-products-${viewport.width}.png`), fullPage: true })
    if (viewport.width === 375) {
      await page.locator('.ozon-pagination').screenshot({
        path: resolve(evidenceDirectory, `${evidenceLabel}-products-375-pagination-light.png`),
        animations: 'disabled',
      })
    }
    if (viewport.width === 1440 || viewport.width === 375) {
      await page.evaluate(() => document.documentElement.classList.add('dark'))
      await page.screenshot({ path: resolve(evidenceDirectory, `${evidenceLabel}-products-${viewport.width}-dark.png`), fullPage: true, animations: 'disabled' })
      await page.evaluate(() => document.documentElement.classList.remove('dark'))
    }
  }
  await page.setViewportSize({ width: 1280, height: 900 })
  await setSidebarCollapsed(page, true)
  const collapsedSidebarGeometry = await measureProducts(page, { width: 1280, height: 900 })
  productsGeometry['1280-collapsed'] = collapsedSidebarGeometry
  await page.screenshot({ path: resolve(evidenceDirectory, `${evidenceLabel}-products-1280-collapsed.png`), fullPage: true })
  await setSidebarCollapsed(page, false)
  expect(collapsedSidebarGeometry.mergedHeader?.searchWidth, '折叠侧栏 1280px 搜索控件宽度应保持窄桌面令牌').toBe(192)
  expect(collapsedSidebarGeometry.mergedHeader?.overlaps, '折叠侧栏 1280px 筛选与操作不应重叠').toBe(false)
  expect(collapsedSidebarGeometry.mergedHeader?.toolbarHeight, '折叠侧栏 1280px 工具栏高度应落在视口带上限内').toBeLessThanOrEqual(toolbarHeightUpperBound(1280))
  expect(collapsedSidebarGeometry.mergedHeader?.filterControls).toHaveLength(4)
  expect(collapsedSidebarGeometry.mergedHeader?.actionControls).toHaveLength(2)
  expect(collapsedSidebarGeometry.mergedHeader?.allControlHeightDelta).toBe(4)
  expect(collapsedSidebarGeometry.mergedHeader?.controlRowBottomDelta).toBeLessThanOrEqual(1)
  expect(collapsedSidebarGeometry.mergedHeader?.allControlBottomDelta).toBeLessThanOrEqual(1)
  for (const control of [...(collapsedSidebarGeometry.mergedHeader?.filterControls ?? []), ...(collapsedSidebarGeometry.mergedHeader?.actionControls ?? [])]) {
    const height = 'controlHeight' in control ? control.controlHeight : control.height
    expect(height, '折叠侧栏 1280px 筛选控件 28px、操作按钮 32px')
      .toBe('controlHeight' in control ? 28 : 32)
  }
  expect(collapsedSidebarGeometry.mergedHeader?.actionsWithinViewport).toBe(true)
  const darkEdgeGeometry700 = await measureProducts(page, { width: 700, height: 900 })
  expect(darkEdgeGeometry700.scrollSync.darkBoundary.headerBoxShadow, '700px 深色商品表头横向冻结边缘应无阴影').toBe('none')
  expect(darkEdgeGeometry700.scrollSync.darkBoundary.bodyBoxShadow, '700px 深色商品正文横向冻结边缘应无阴影').toBe('none')
  type ProductGeometry = Awaited<ReturnType<typeof measureProducts>>
  for (const viewport of viewportMatrix) {
    const geometry = productsGeometry[String(viewport.width)] as ProductGeometry
    expect(geometry.pageFits, `商品页面不能产生视口横向溢出 ${viewport.width}px`).toBe(true)
    expect(geometry.mainColumnFits, `商品主内容不能产生横向溢出 ${viewport.width}px`).toBe(true)
    expect(geometry.srOnlyHeading.width, `商品页 h1 应为屏幕阅读器标题 ${viewport.width}px`).toBeLessThanOrEqual(1)
    expect(geometry.srOnlyHeading.height, `商品页 h1 应为屏幕阅读器标题 ${viewport.width}px`).toBeLessThanOrEqual(1)
    expect(geometry.srOnlyHeading.descriptionCount, `商品页不应显示页头说明 ${viewport.width}px`).toBe(0)
    expect(geometry.mergedHeader, `商品页筛选与操作应同处工具栏 ${viewport.width}px`).not.toBeNull()
    expect(geometry.mergedHeader!.overlaps, `商品页筛选与操作不应重叠 ${viewport.width}px`).toBe(false)
    expect(geometry.mergedHeader!.toolbarHeight, `商品页工具栏高度应落在视口带上限内 ${viewport.width}px`).toBeLessThanOrEqual(toolbarHeightUpperBound(viewport.width))
    expect(geometry.mergedHeader!.filterControls).toHaveLength(4)
    expect(geometry.mergedHeader!.actionControls).toHaveLength(2)
    for (const control of geometry.mergedHeader!.filterControls) {
      expect(Math.abs(control.controlHeight - 28), `商品页筛选控件应为 28px（±0.5） ${viewport.width}px：${JSON.stringify(control)}`).toBeLessThanOrEqual(0.5)
    }
    for (const control of geometry.mergedHeader!.actionControls) {
      expect(control.height, `商品页操作按钮应为 32px ${viewport.width}px`).toBe(32)
    }
    if (viewport.width >= 1381) {
      expect(geometry.mergedHeader!.centerlineDeviation, `商品页筛选与操作应垂直居中 ${viewport.width}px`).toBeLessThanOrEqual(1)
    } else if (viewport.width > 1100) {
      expect(geometry.mergedHeader!.controlRowBottomDelta, `商品页紧凑列控件底部应对齐 ${viewport.width}px`).toBeLessThanOrEqual(1)
      expect(geometry.mergedHeader!.requiredWidth, `商品页筛选与操作应放入可用内容宽度 ${viewport.width}px`).toBeLessThanOrEqual(geometry.mergedHeader!.availableWidth)
    } else if (viewport.width >= 640) {
      expect(geometry.mergedHeader!.actionsWithinViewport, `商品页窄桌面操作应位于视口内 ${viewport.width}px`).toBe(true)
      expect(geometry.mergedHeader!.actionsRightDelta, `商品页窄桌面操作应贴近工具栏右边缘 ${viewport.width}px`).toBeLessThanOrEqual(2)
      for (const rowCenterlineDelta of geometry.mergedHeader!.controlRowCenterlineDeltas) {
        expect(rowCenterlineDelta, `商品页窄桌面同排筛选控件中心线应对齐 ${viewport.width}px`).toBeLessThanOrEqual(2)
      }
      expect(geometry.mergedHeader!.fieldsHeight, `商品页窄桌面筛选组应有布局高度 ${viewport.width}px`).toBeGreaterThan(0)
      expect(geometry.mergedHeader!.actionsHeight, `商品页窄桌面操作组应有布局高度 ${viewport.width}px`).toBeGreaterThan(0)
    }
    expect(geometry.mergedHeader!.actionsWithinViewport, `商品页操作应位于视口内 ${viewport.width}px`).toBe(true)
    expect(geometry.mergedHeader!.syncButtonFrameRightDelta, `同步商品按钮右缘应与商品表格帧右缘对齐 ${viewport.width}px`).toBeLessThanOrEqual(2)
    if (viewport.width >= 1440) expect(geometry.mergedHeader!.searchWidth).toBe(260)
    if (viewport.width >= 640 && viewport.width < 1440) expect(geometry.mergedHeader!.searchWidth).toBe(192)
    if (viewport.width > 1100) {
      expect(geometry.mergedHeader!.allControlBottomDelta, `商品页筛选控件与操作按钮应垂直居中 ${viewport.width}px`).toBeLessThanOrEqual(2)
    }
    if (viewport.width > 1100 && viewport.width <= 1380) {
      for (const control of geometry.mergedHeader!.filterControls) {
        expect(control.labelLeftDelta, `商品页紧凑列标签与控件左边缘应对齐 ${viewport.width}px`).toBeLessThanOrEqual(1)
      }
    }
    for (const rowDelta of geometry.mergedHeader!.controlRowBottomDeltas) {
      expect(rowDelta, `商品页同排筛选控件底部应对齐 ${viewport.width}px`).toBeLessThanOrEqual(2)
    }
    expect(geometry.pagination.insideFrame, `商品分页应在表格帧内 ${viewport.width}px`).toBe(true)
    expect(geometry.pagination.barHeight, `商品分页栏最小高度 ${viewport.width}px`).toBeGreaterThanOrEqual(48)
    expect(geometry.pagination.pageSizeHeight, `商品每页 Select 高度 ${viewport.width}px`).toBe(28)
    expect(geometry.pagination.controlHeights.every((height) => height === 32), `商品分页按钮高度 ${viewport.width}px`).toBe(true)
    expect(geometry.pagination.currentPageCount, `商品分页当前页语义 ${viewport.width}px`).toBe(1)
    expect(Math.abs(geometry.pagination.controlsCenterX - geometry.pagination.barCenterX), `商品分页控制水平居中 ${viewport.width}px`).toBeLessThanOrEqual(1)
    expect(geometry.pagination.navLabel).toBe('在线商品页码')
    expect(geometry.pagination.outerScrollbarCount, `商品页不应有帧外滚动条 ${viewport.width}px`).toBe(0)
    expect(Math.abs(geometry.pagination.paginationBottom - geometry.pagination.frameBottom), `商品分页应贴合表格帧底 ${viewport.width}px`).toBeLessThanOrEqual(1)
    expect(geometry.table.minWidth, `商品表格最小宽度应为 1706px ${viewport.width}px`).toBe(1706)
    expect(geometry.table.rail.present, `商品溢出表格显示 in-flow rail ${viewport.width}px`).toBe(geometry.table.overflow)
    if (geometry.table.overflow) {
      expect(geometry.table.rail.height).toBe(8)
      expect(geometry.table.rail.thumbHeight).toBe(8)
      expect(geometry.table.rail.max).toBe(geometry.table.scrollWidth - geometry.table.clientWidth)
    }
    expect(geometry.frame.borderRadius).toBe('10px')
    expect(geometry.frame.overflow).toBe('clip')
    expect(geometry.frame.isolation).toBe('isolate')
    expect(geometry.frame.regionOrder).toEqual(['ozon-products-table-sticky-header', 'ozon-products-table-body-scroll', 'table-horizontal-scrollbar'])
    expect(geometry.frame.paginationIsFinalChild).toBe(true)
    expect(geometry.rows.firstRowHeight, `商品普通行高应为 88px（允许 1px 误差） ${viewport.width}px`).toBeGreaterThanOrEqual(87)
    expect(geometry.rows.firstRowHeight, `商品普通行高应为 88px（允许 1px 误差） ${viewport.width}px`).toBeLessThanOrEqual(89)
    expect(geometry.sticky.verticalHeader.position).toBe('sticky')
    expect(geometry.sticky.verticalHeader.top).toBe(viewport.width <= 850 ? '52px' : '56px')
    expect(geometry.sticky.verticalHeader.zIndex).toBe('20')
    expect(geometry.sticky.layering).toEqual({ loadingOverlay: '25', stickyHeader: '20', frozenHeader: '4', regularHeader: '1', frozenBody: '1', regularBody: '0' })
    expect(geometry.sticky.verticalHeader.verticalScrollTop, `商品页应纵向滚动至少 600px ${viewport.width}px`).toBeGreaterThanOrEqual(600)
    expect(Math.abs(geometry.sticky.verticalHeader.topAfterVerticalScroll - geometry.sticky.verticalHeader.pageTopbarBottom), `商品表头应吸附在顶栏下方 ${viewport.width}px`).toBeLessThanOrEqual(1)
    expect(geometry.sticky.verticalHeader.lightBackgroundAlpha, `浅色表头单元格背景应不透明 ${viewport.width}px`).toBe(1)
    expect(geometry.sticky.verticalHeader.lightContainerBackgroundAlpha, `浅色表头容器背景应不透明 ${viewport.width}px`).toBe(1)
    expect(geometry.sticky.verticalHeader.darkBackgroundAlpha, `深色表头单元格背景应不透明 ${viewport.width}px`).toBe(1)
    expect(geometry.sticky.verticalHeader.darkContainerBackgroundAlpha, `深色表头容器背景应不透明 ${viewport.width}px`).toBe(1)
    expect(geometry.sticky.verticalHeader.lightHitTesting).toEqual({ left: true, right: true })
    expect(geometry.sticky.verticalHeader.darkHitTesting).toEqual({ left: true, right: true })
    expect(geometry.sticky.verticalHeader.columnWidths).toEqual(geometry.sticky.verticalHeader.bodyColumnWidths)
    expect(geometry.rows.thumbnail, `商品无图行应有占位缩略图几何数据 ${viewport.width}px`).not.toBeNull()
    expect(geometry.rows.thumbnail).toMatchObject({ width: 48, height: 64, aspectRatio: '3 / 4', isPlaceholder: true, label: '暂无商品主图', cellPadding: '6px 12px', contentGap: '8px' })
    expect(geometry.rows.thumbnail!.border).toMatch(/^1px solid /)
    expect(geometry.rows.thumbnail!.adjacentTextGap, `商品占位图与名称文字间距 ${viewport.width}px`).toBe(8)
    expect(geometry.rows.imageThumbnail, `SYNTH-OFFER-93001 主图行应有缩略图几何数据 ${viewport.width}px`).not.toBeNull()
    expect(geometry.rows.imageThumbnail).toMatchObject({ width: 48, height: 64, aspectRatio: '3 / 4', objectFit: 'contain', cellPadding: '6px 12px', contentGap: '8px' })
    expect(geometry.rows.imageThumbnail!.border).toMatch(/^1px solid /)
    expect(geometry.rows.imageThumbnail!.adjacentTextGap, `商品主图与名称文字间距 ${viewport.width}px`).toBe(8)
    const orderThumbnail = (ordersGeometry[String(viewport.width)] as { rows: { thumbnail: { borderRadius: string; border: string; objectFit: string | null; adjacentTextGap: number } } }).rows.thumbnail!
    expect(geometry.rows.imageThumbnail!.borderRadius, `商品缩略图圆角应与订单一致 ${viewport.width}px`).toBe(orderThumbnail.borderRadius)
    expect(geometry.rows.imageThumbnail!.border, `商品缩略图边框应与订单一致 ${viewport.width}px`).toBe(orderThumbnail.border)
    expect(geometry.rows.imageThumbnail!.objectFit, `商品图片 object-fit 应与订单一致 ${viewport.width}px`).toBe(orderThumbnail.objectFit)
    expect(geometry.rows.imageThumbnail!.adjacentTextGap, `商品缩略图与文字间距应与订单一致 ${viewport.width}px`).toBe(orderThumbnail.adjacentTextGap)
    if (geometry.table.overflow) {
      expect(geometry.scrollSync.afterTableScroll.tableScrollLeft, `商品表格横向滚动达到目标位置 ${viewport.width}px`).toBe(geometry.scrollSync.afterTableScroll.targetScrollLeft)
      expect(geometry.scrollSync.afterTableScroll.headerScrollLeft, `商品表头滚动应与正文同步 ${viewport.width}px`).toBe(geometry.scrollSync.afterTableScroll.targetScrollLeft)
      if (viewport.width <= 1440) expect(geometry.scrollSync.afterTableScroll.tableScrollLeft, `商品表格应滚动至 240px ${viewport.width}px`).toBe(240)
    }
    if (viewport.width > 640) expect(geometry.sticky.frozenWidth, `商品前三列冻结宽度应为 549px ${viewport.width}px`).toBe(549)
    if (viewport.width > 640) expect(geometry.sticky.header.name.position).toBe('sticky')
    if (geometry.sticky.layoutVersion === 'desktop-frozen') {
      expect(Math.abs(geometry.scrollSync.afterTableScroll.nameX - geometry.scrollSync.initial.nameX), `商品名称表头滚动后仍冻结 ${viewport.width}px`).toBeLessThanOrEqual(1)
      expect(Math.abs(geometry.scrollSync.afterTableScroll.codeX - geometry.scrollSync.initial.codeX), `商品编码表头滚动后仍冻结 ${viewport.width}px`).toBeLessThanOrEqual(1)
      expect(Math.abs(geometry.scrollSync.afterTableScroll.statusX - geometry.scrollSync.initial.statusX), `商品状态表头滚动后仍冻结 ${viewport.width}px`).toBeLessThanOrEqual(1)
      expect(geometry.scrollSync.afterTableScroll.boundary.dividerAlignmentDelta, `商品状态列分割线应与正文列界对齐 ${viewport.width}px`).toBeLessThanOrEqual(1)
    }
    const orderGeometry = ordersGeometry[String(viewport.width)] as { scrollSync: { afterTableScroll: { boundary: { headerBoxShadow: string; bodyBoxShadow: string } }; darkBoundary: { headerBoxShadow: string; bodyBoxShadow: string } } }
    expect({
      headerBoxShadow: geometry.scrollSync.afterTableScroll.boundary.headerBoxShadow,
      bodyBoxShadow: geometry.scrollSync.afterTableScroll.boundary.bodyBoxShadow,
    }, `商品冻结边缘与订单一致（浅色，滚动后）${viewport.width}px`).toEqual(orderGeometry.scrollSync.afterTableScroll.boundary)
    expect(geometry.scrollSync.darkBoundary, `商品冻结边缘与订单一致（深色，滚动后）${viewport.width}px`).toEqual(orderGeometry.scrollSync.darkBoundary)
    for (const shadow of [geometry.scrollSync.afterTableScroll.boundary.headerBoxShadow, geometry.scrollSync.afterTableScroll.boundary.bodyBoxShadow, geometry.scrollSync.darkBoundary.headerBoxShadow, geometry.scrollSync.darkBoundary.bodyBoxShadow]) {
      if (viewport.width <= 720) expect(shadow, `窄屏商品冻结边缘应移除阴影 ${viewport.width}px`).toBe('none')
      else if (shadow !== 'none') {
        expect(shadow, `商品冻结边缘应保留内部分割线 ${viewport.width}px`).toMatch(/-1px 0px 0px 0px inset/)
        expect(shadow, `商品冻结边缘应保留外侧阴影 ${viewport.width}px`).toContain('4px 0px 8px -2px')
      }
    }
  }
  // Item 314 real-data visual evidence and computed border-box measurements.
  const item314Directory = resolve(process.cwd(), 'test-results/item314-control-evidence')
  await mkdir(item314Directory, { recursive: true })
  const captureItem314 = async (pageName: 'online-products' | 'procurement') => {
    const measurements: Record<string, unknown> = {}
    for (const viewport of [{ width: 1440, height: 900 }, { width: 375, height: 812 }]) {
      await page.setViewportSize(viewport)
      for (const theme of ['light', 'dark'] as const) {
        await page.evaluate((dark) => document.documentElement.classList.toggle('dark', dark), theme === 'dark')
        await page.waitForTimeout(80)
        const key = `${viewport.width}-${theme}`
        measurements[key] = await page.evaluate((selector) => {
          const root = document.querySelector<HTMLElement>(selector)!
          const box = (element: Element) => {
            const rect = element.getBoundingClientRect()
            const style = getComputedStyle(element)
            return { height: rect.height, paddingTop: style.paddingTop, paddingBottom: style.paddingBottom, backgroundColor: style.backgroundColor }
          }
          return {
            tabsList: [...document.querySelectorAll('[data-slot="tabs-list"]')].filter((element) => element.getClientRects().length > 0).map(box),
            activeTabs: [...document.querySelectorAll('[data-slot="tabs-tab"][aria-selected="true"], [data-slot="tabs-tab"][data-active="true"]')].filter((element) => element.getClientRects().length > 0).map(box),
            selects: [...root.querySelectorAll('[data-slot="select-trigger"]')].map(box),
            inputs: [...root.querySelectorAll('[data-slot="input-control"]')].map(box),
            buttons: [...root.querySelectorAll('[data-slot="button"]')].map(box),
            paginationLinks: [...root.querySelectorAll('[data-slot="pagination-link"]')].map(box),
          }
        }, pageName === 'online-products' ? '.ozon-products-page' : '.procurement-orders-page')
        await page.screenshot({ path: resolve(item314Directory, `${pageName}-${key}.png`), fullPage: true, animations: 'disabled' })
      }
    }
    await writeFile(resolve(item314Directory, `${pageName}-computed.json`), `${JSON.stringify(measurements, null, 2)}\n`)
  }
  await captureItem314('online-products')
  await page.goto('/#procurement-orders')
  await expect(page.getByTestId('procurement-orders-workbench')).toBeVisible({ timeout: e2eResponseTimeout })
  await captureItem314('procurement')
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.evaluate(() => document.documentElement.classList.remove('dark'))
  await navigateToOzonPage(page, '在线商品')
  await expect(page.locator('.ozon-products-page')).toBeVisible({ timeout: e2eResponseTimeout })
  await page.screenshot({ path: resolve(item314Directory, 'online-products-1280-light.png'), fullPage: true, animations: 'disabled' })
  await page.goto('/#procurement-orders')
  await expect(page.getByTestId('procurement-orders-workbench')).toBeVisible({ timeout: e2eResponseTimeout })
  await page.screenshot({ path: resolve(item314Directory, 'procurement-1280-light.png'), fullPage: true, animations: 'disabled' })
  await writeFile(resolve(evidenceDirectory, `${evidenceLabel}-products-geometry.json`), `${JSON.stringify(productsGeometry, null, 2)}\n`)
})
