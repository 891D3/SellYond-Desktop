import { expect, test, type Locator } from '@playwright/test'
import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import {
  completeRegistration,
  e2eResponseTimeout,
  expectSuccessAfterResponse,
  waitForApiResponse,
} from './helpers'

type Fixture = {
  admin: { email: string; password: string }
  member: { email: string; password: string }
  organizationId: string
  memberOrganizationId: string
}

async function readFixture() {
  return JSON.parse(await readFile(resolve(process.cwd(), 'test-results/e2e-state.json'), 'utf8')) as Fixture
}

/** 每次运行使用唯一且格式有效的编码前缀，避免与历史 E2E 规则冲突。 */
function uniquePrefix() {
  return `Q${[...randomBytes(4)].map((byte) => String.fromCharCode(65 + byte % 26)).join('')}`
}

async function signIn(page: import('@playwright/test').Page, account: Fixture['admin']) {
  await page.goto('/')
  await page.getByLabel('邮箱').fill(account.email)
  await page.getByLabel('密码').fill(account.password)
  await page.getByRole('button', { name: '登录' }).click()
  // 本地 PostgreSQL TLS 场景下登录与组织列表会串行建立连接；继续断言真实工作台，仅给 API 合理完成时间。
  await expect(page.locator('[data-testid="workbench-setup"], [data-testid="workbench-dashboard"]').first()).toBeVisible({ timeout: 15_000 })
  const menuGroup = page.getByRole('button', { name: '主数据管理', exact: true })
  if (await menuGroup.getAttribute('aria-expanded') !== 'true') await menuGroup.click()
  await page.getByRole('link', { name: '商品主数据', exact: true }).click()
  await expect(page.getByRole('heading', { name: '商品主数据' })).toBeVisible()
}

/** 保存操作应排在页面内容之后、靠右对齐，且不造成视口横向溢出。 */
async function expectBusinessParametersSaveFooter(pageRoot: Locator) {
  const layout = await pageRoot.evaluate((root) => {
    const toolbar = root.querySelector<HTMLElement>('.business-parameters-toolbar')
    // 工具栏可同时显示主要保存操作与 onboarding 完成操作，测量最右侧控件才能验证 footer 对齐。
    const buttons = toolbar?.querySelectorAll<HTMLElement>(':scope > button')
    const button = buttons ? buttons.item(buttons.length - 1) : null
    if (!toolbar || !button) return null
    const toolbarBounds = toolbar.getBoundingClientRect()
    const buttonBounds = button.getBoundingClientRect()
    const cardBounds = [...root.querySelectorAll<HTMLElement>('.business-parameters-card')]
      .map((card) => card.getBoundingClientRect())
    const precedingContent = [...root.children].filter((child) => child !== toolbar)
    return {
      toolbarIsLast: root.lastElementChild === toolbar,
      cardsBeforeToolbar: cardBounds.every((bounds) => bounds.bottom <= toolbarBounds.top + 1),
      contentBeforeToolbar: precedingContent.every((child) => child.getBoundingClientRect().bottom <= toolbarBounds.top + 1),
      rightGap: toolbarBounds.right - buttonBounds.right,
      viewportOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      buttonWithinViewport: buttonBounds.left >= 0 && buttonBounds.right <= document.documentElement.clientWidth,
    }
  })
  expect(layout).not.toBeNull()
  expect(layout?.toolbarIsLast).toBe(true)
  expect(layout?.cardsBeforeToolbar).toBe(true)
  expect(layout?.contentBeforeToolbar).toBe(true)
  expect(layout?.rightGap).toBeGreaterThanOrEqual(-1)
  expect(layout?.rightGap).toBeLessThanOrEqual(1)
  expect(layout?.viewportOverflow).toBe(false)
  expect(layout?.buttonWithinViewport).toBe(true)
}

/** 监听指定组织和搜索词的商品列表请求，避免只依赖可能尚未显示的 loading 文案。 */
function productListResponse(page: import('@playwright/test').Page, organizationId: string, query: string) {
  return page.waitForResponse((response) => (
    response.request().method() === 'GET'
    && response.url().endsWith(`/api/organizations/${organizationId}/products?q=${encodeURIComponent(query)}`)
  ), { timeout: e2eResponseTimeout })
}

/** 等待新建商品时异步生成的商品编码完成，避免表单初始化 effect 覆盖刚输入的值。 */
async function expectProductCodePreview(dialog: Locator, previewPromise: ReturnType<typeof waitForApiResponse>) {
  const response = await previewPromise
  expect(response.status()).toBe(200)
  const payload = await response.json() as { productCode: string }
  expect(payload.productCode).toMatch(/^[A-Z]{2,8}\d{10}$/)
  await expect(dialog.getByLabel('商品编码')).toHaveValue(/^[A-Z]{2,8}\d{10}$/)
}

/** 检查主图空态使用原型指定的加号文案，而非旧版图标。 */
async function expectMainImageEmptyState(dialog: Locator) {
  const empty = dialog.locator('.prototype-main-image-slot span')
  await expect(empty.getByText('+')).toBeVisible()
  await expect(empty.getByText('上传主图')).toBeVisible()
  await expect(dialog.locator('.prototype-main-image-slot i.fi-rr-picture')).toHaveCount(0)
}

/** 等待指定商品搜索请求和列表加载状态都结束，避免在 loading 阶段检查空状态。 */
async function searchProducts(page: import('@playwright/test').Page, organizationId: string, query: string) {
  const result = productListResponse(page, organizationId, query)
  await page.getByLabel('搜索商品').fill(query)
  await result
  await expect(page.getByText('正在读取商品…')).not.toBeVisible({ timeout: 15_000 })
}

/** 统一打开新建商品弹窗，并等编码预览响应和输入框真实值就绪。 */
async function openProductDialog(page: import('@playwright/test').Page, organizationId: string) {
  const preview = waitForApiResponse(page, 'GET', `/api/organizations/${organizationId}/products/code-preview`)
  await page.getByRole('button', { name: '新建商品' }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByRole('heading', { name: '新建商品' })).toBeVisible()
  await expectProductCodePreview(dialog, preview)
  return dialog
}

test('375px、390px 和 640px 下新建商品弹窗不横向溢出，品牌与第四步可见', async ({ page }) => {
  test.setTimeout(90_000)
  const fixture = await readFixture()

  await signIn(page, fixture.admin)

  for (const width of [390, 375, 640]) {
    await page.setViewportSize({ width, height: 844 })
    const dialog = await openProductDialog(page, fixture.organizationId)

    const layout = await dialog.evaluate((root) => {
      const panel = root.querySelector<HTMLElement>('.prototype-dialog-panel')
      const tabs = root.querySelector<HTMLElement>('.prototype-wizard-tabs-list')
      const infoGrid = root.querySelector<HTMLElement>('.prototype-product-info-grid')
      const category = root.querySelector<HTMLElement>('#product-category')
      const brand = root.querySelector<HTMLElement>('#product-brand')
      const rect = (element: HTMLElement | null) => {
        if (!element) return null
        const bounds = element.getBoundingClientRect()
        return { left: bounds.left, right: bounds.right }
      }
      if (!panel || !tabs || !infoGrid) return null
      return {
        panelClientWidth: panel.clientWidth,
        panelScrollWidth: panel.scrollWidth,
        panelScrollLeft: panel.scrollLeft,
        panelOverflowX: getComputedStyle(panel).overflowX,
        tabsClientWidth: tabs.clientWidth,
        tabsScrollWidth: tabs.scrollWidth,
        infoGridColumns: getComputedStyle(infoGrid).gridTemplateColumns.split(' ').length,
        panelBounds: rect(panel),
        categoryBounds: rect(category),
        brandBounds: rect(brand),
        viewportOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      }
    })
    expect(layout, `视口 ${width}px 下弹窗布局必须存在`).not.toBeNull()
    expect(layout!.panelScrollWidth, `视口 ${width}px 下表单面板不应横向溢出`).toBeLessThanOrEqual(layout!.panelClientWidth)
    expect(layout!.panelScrollLeft, `视口 ${width}px 下不能依赖整张弹窗横向滚动`).toBe(0)
    expect(layout!.panelOverflowX, `视口 ${width}px 下表单面板应裁切内部溢出`).toBe('hidden')
    expect(layout!.infoGridColumns, `视口 ${width}px 下类目和品牌应保持两列排列`).toBe(2)
    expect(layout!.viewportOverflow, `视口 ${width}px 下页面不能横向溢出`).toBe(false)

    for (const [field, bounds] of [['类目', layout!.categoryBounds], ['品牌', layout!.brandBounds]] as const) {
      expect(bounds, `${field}输入框应存在`).not.toBeNull()
      expect(bounds!.left, `${field}输入框左侧应位于弹窗内`).toBeGreaterThanOrEqual(layout!.panelBounds!.left)
      expect(bounds!.right, `${field}输入框右侧应位于弹窗内`).toBeLessThanOrEqual(layout!.panelBounds!.right)
    }

    const stepList = dialog.getByRole('tablist', { name: '商品创建步骤' })
    const fourthStep = stepList.getByRole('tab', { name: /4.*检查并保存/ })
    await fourthStep.scrollIntoViewIfNeeded()
    const fourthStepInsideTabList = await dialog.evaluate((root) => {
      const panel = root.querySelector<HTMLElement>('.prototype-dialog-panel')
      const tabs = root.querySelector<HTMLElement>('.prototype-wizard-tabs-list')
      const fourth = [...root.querySelectorAll<HTMLElement>('[role="tab"]')]
        .find((tab) => tab.textContent?.includes('检查并保存'))
      if (!panel || !tabs || !fourth) return null
      const tabsBounds = tabs.getBoundingClientRect()
      const fourthBounds = fourth.getBoundingClientRect()
      return {
        panelScrollLeft: panel.scrollLeft,
        fourthInsideTabs: fourthBounds.left >= tabsBounds.left - 1 && fourthBounds.right <= tabsBounds.right + 1,
      }
    })
    expect(fourthStepInsideTabList, `视口 ${width}px 下第四步页签应存在`).not.toBeNull()
    expect(fourthStepInsideTabList!.panelScrollLeft, '第四步只能在步骤页签区域内滚动显示').toBe(0)
    expect(fourthStepInsideTabList!.fourthInsideTabs, '第四步应完整显示在页签滚动区域内').toBe(true)
    if (width === 375) {
      expect(layout!.tabsScrollWidth, `视口 ${width}px 下步骤页签应按需横向滚动`).toBeGreaterThan(layout!.tabsClientWidth)
    } else if (width === 390) {
      expect(layout!.panelScrollWidth, '390px 下整个表单面板内容应精确适配，无需裁切').toBe(layout!.panelClientWidth)
      expect(layout!.panelOverflowX, '390px 下表单面板无横向裁切').toBe('hidden')
      expect(fourthStepInsideTabList!.fourthInsideTabs, '390px 下第四步应完整显示在步骤页签内').toBe(true)
    } else {
      expect(layout!.tabsScrollWidth, '640px 下步骤页签应保持完整显示').toBeLessThanOrEqual(layout!.tabsClientWidth)
    }

    await dialog.getByRole('button', { name: '关闭' }).click()
    await expect(dialog).not.toBeVisible()
  }
})

test('Admin 可通过四步流程创建、查看、编辑商品，报价校验与创建请求幂等', async ({ page }) => {
  // 无 GPU 的局域网 VM 使用软件渲染，完整创建、编辑和图片链路需要更长时间；断言和步骤保持不变。
  test.setTimeout(180_000)
  const fixture = await readFixture()
  const suffix = randomBytes(5).toString('hex')
  const productName = `E2E 商品 ${suffix}`
  const editedName = `${productName} 已编辑`
  const supplierName = `E2E 供应商 ${suffix}`
  const supplierUrl = 'https://example.com/dsh-offer'

  await signIn(page, fixture.admin)
  await page.setViewportSize({ width: 1440, height: 900 })
  // 商品与供应商使用独立页面，避免旧版嵌套导航再次进入正式商品页。
  await expect(page.getByRole('tablist', { name: '主数据类型' })).toHaveCount(0)
  const dialog = await openProductDialog(page, fixture.organizationId)
  const productFormDialogWidth = await dialog.evaluate((element: HTMLElement) => element.getBoundingClientRect().width)
  const standardOnestFontFamily = await dialog.getByLabel('商品名称').evaluate((element: HTMLElement) => getComputedStyle(element).fontFamily)
  // COSS 滚动条在空闲时保留默认布局并淡出；弹窗内容不得产生横向溢出。
  const verticalScrollbar = dialog.locator('[data-slot="scroll-area-scrollbar"][data-orientation="vertical"]')
  await expect(verticalScrollbar).toHaveCSS('display', 'flex')
  await expect(verticalScrollbar).toHaveCSS('opacity', '0')
  const dialogPanelLayout = await dialog.locator('.prototype-dialog-panel').evaluate((element: HTMLElement) => ({
    clientWidth: element.clientWidth,
    scrollWidth: element.scrollWidth,
    overflowX: getComputedStyle(element).overflowX,
  }))
  expect(dialogPanelLayout.scrollWidth).toBeLessThanOrEqual(dialogPanelLayout.clientWidth)
  expect(dialogPanelLayout.overflowX).toBe('hidden')
  // 桌面步骤页签完整容纳四步；每个步骤均可见且通过 trial 检查可点击性，不切换表单状态。
  const wizardTabs = dialog.getByRole('tablist', { name: '商品创建步骤' })
  const wizardTabLocators = wizardTabs.getByRole('tab')
  await expect(wizardTabLocators).toHaveCount(4)
  const wizardTabsLayout = await wizardTabs.evaluate((element: HTMLElement) => {
    const bounds = element.getBoundingClientRect()
    const tabs = [...element.querySelectorAll<HTMLElement>('[role="tab"]')]
    return {
      clientWidth: element.clientWidth,
      scrollWidth: element.scrollWidth,
      allTabsFit: tabs.length === 4 && tabs.every((tab) => {
        const tabBounds = tab.getBoundingClientRect()
        return tabBounds.left >= bounds.left - 1 && tabBounds.right <= bounds.right + 1
      }),
    }
  })
  expect(wizardTabsLayout.scrollWidth).toBeLessThanOrEqual(wizardTabsLayout.clientWidth)
  expect(wizardTabsLayout.allTabsFit).toBe(true)
  for (const wizardTab of await wizardTabLocators.all()) {
    await expect(wizardTab).toBeVisible()
    await wizardTab.click({ trial: true })
  }
  // 上传槽复用 COSS 按钮桌面字号；辅助说明保留 12px。
  await expect(dialog.locator('.prototype-main-image-slot')).toHaveCSS('font-family', /Onest/)
  await expect(dialog.locator('.prototype-main-image-slot')).toHaveCSS('font-size', '14px')
  await expect(dialog.locator('.prototype-product-specs-hint')).toHaveCSS('font-size', '12px')
  // 弹窗标题、说明与步骤页签按已验收的 COSS 桌面层级呈现。
  await expect(dialog.locator('[data-slot="dialog-title"]')).toHaveCSS('font-size', '24px')
  await expect(dialog.locator('[data-slot="dialog-title"]')).toHaveCSS('line-height', '32px')
  await expect(dialog.locator('[data-slot="dialog-title"]')).toHaveCSS('font-weight', '600')
  await expect(dialog.locator('[data-slot="dialog-description"]')).toHaveCSS('font-size', '14px')
  await expect(dialog.locator('[data-slot="dialog-description"]')).toHaveCSS('line-height', '20px')
  await expect(dialog.locator('[data-slot="tabs-tab"]').first()).toHaveCSS('font-size', '12px')
  await expect(dialog.getByLabel('商品名称')).toHaveCSS('font-size', '12px')
  // 输入框内提示和尺寸单位后缀都复用辅助说明的 12px 层级，避免和正文层级混淆。
  await expect(dialog.locator('.prototype-product-unit').first()).toHaveCSS('font-size', '12px')
  await expect(dialog.locator('.prototype-product-unit').first()).toHaveCSS('line-height', '16px')
  const namePlaceholderStyle = await dialog.getByLabel('商品名称').evaluate((element: HTMLInputElement) => {
    const placeholder = getComputedStyle(element, '::placeholder')
    const tokenProbe = document.createElement('span')
    tokenProbe.style.color = 'var(--muted-foreground)'
    document.body.appendChild(tokenProbe)
    const tokenColor = getComputedStyle(tokenProbe).color
    tokenProbe.remove()
    return { fontSize: placeholder.fontSize, color: placeholder.color, opacity: placeholder.opacity, tokenColor }
  })
  expect(namePlaceholderStyle.fontSize).toBe('12px')
  expect(namePlaceholderStyle.color).toBe(namePlaceholderStyle.tokenColor)
  expect(namePlaceholderStyle.opacity).toBe('1')
  await expect(dialog.locator('.prototype-product-specs-heading').first()).toHaveCSS('font-size', '16px')
  await expect(dialog.locator('.prototype-product-specs-heading').first()).toHaveCSS('font-weight', '600')
  await expect(dialog.getByRole('button', { name: '选择照片' })).toHaveCSS('font-size', '12px')
  await expectMainImageEmptyState(dialog)
  await page.screenshot({ path: resolve(process.cwd(), 'test-results/issue-105-main-image-create-1440.png') })
  await page.setViewportSize({ width: 390, height: 844 })
  await expectMainImageEmptyState(dialog)
  await page.screenshot({ path: resolve(process.cwd(), 'test-results/issue-105-main-image-create-390.png') })
  await page.setViewportSize({ width: 1440, height: 900 })
  const stepTabs = dialog.getByRole('tablist', { name: '商品创建步骤' })
  const infoStep = stepTabs.getByRole('tab', { name: /1 商品信息/ }).locator('[data-slot="badge"]')
  const skuStep = stepTabs.getByRole('tab', { name: /2 SKU 与包装/ }).locator('[data-slot="badge"]')
  await expect(infoStep).not.toHaveClass(/bg-primary/)
  await expect(skuStep).not.toHaveClass(/bg-primary/)

  await dialog.getByRole('button', { name: '保存并下一步' }).click()
  await expect(page.getByRole('region', { name: 'Notifications' }).getByText('请填写商品中文名称。')).toBeVisible()
  await dialog.getByLabel('商品名称').fill(productName)
  await dialog.getByLabel('类目（选填）').fill('家居收纳')
  await dialog.getByLabel('品牌（选填）').fill('E2E')
  const imageFile = { name: 'storage-basket-gallery.png', mimeType: 'image/png', buffer: await readFile(resolve(process.cwd(), 'docs/prototypes/master-data/assets/storage-basket-gallery.png')) }
  await dialog.getByLabel('选择商品主图').setInputFiles(imageFile)
  const mainImagePreview = dialog.getByRole('img', { name: '商品主图预览' })
  await expect(mainImagePreview).toBeVisible()
  await expect.poll(() => mainImagePreview.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0)
  // 主图槽固定为方形，非方形图片按 contain 完整显示并在槽内留白。
  const mainImageBox = await dialog.locator('.prototype-main-image-slot').evaluate((element: HTMLElement) => {
    const box = element.getBoundingClientRect()
    return { width: box.width, height: box.height }
  })
  expect(Math.abs(mainImageBox.width - mainImageBox.height)).toBeLessThan(1)
  // CSSOM 的 object-fit 不是元素直属 JS 属性，改用计算样式验证完整显示。
  await expect.poll(() => mainImagePreview.evaluate((image: HTMLImageElement) => getComputedStyle(image).objectFit)).toBe('contain')
  await dialog.getByRole('button', { name: '移除商品主图' }).click()
  await expect(dialog.getByText('主图 0/1 · 详情图 0/6')).toBeVisible()
  await dialog.getByLabel('选择商品主图').setInputFiles(imageFile)
  const detailImageTransfer = await page.evaluateHandle((base64) => {
    const transfer = new DataTransfer()
    const bytes = Uint8Array.from(atob(base64), (character) => character.charCodeAt(0))
    transfer.items.add(new File([bytes], 'storage-basket-detail.png', { type: 'image/png' }))
    return transfer
  }, imageFile.buffer.toString('base64'))
  await dialog.locator('.prototype-detail-image-slot').first().dispatchEvent('drop', { dataTransfer: detailImageTransfer })
  const detailImagePreview = dialog.getByRole('img', { name: '详情图 1' })
  await expect(detailImagePreview).toBeVisible()
  await expect.poll(() => detailImagePreview.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0)
  // 详情图槽同样保持方形预览框，图片按 contain 完整显示。
  const detailImageBox = await dialog.locator('.prototype-detail-image-slot .prototype-image-drop-slot').first().evaluate((element: HTMLElement) => {
    const box = element.getBoundingClientRect()
    return { width: box.width, height: box.height }
  })
  expect(Math.abs(detailImageBox.width - detailImageBox.height)).toBeLessThan(1)
  await expect.poll(() => detailImagePreview.evaluate((image: HTMLImageElement) => getComputedStyle(image).objectFit)).toBe('contain')
  // 拖拽进入图片投放区时出现动画态；空投放后立即恢复，不影响后续表单操作。
  const imageDropZone = dialog.getByTestId('product-image-drop-zone')
  await imageDropZone.dispatchEvent('dragenter')
  await expect(imageDropZone).toHaveClass(/is-dragging/)
  await imageDropZone.dispatchEvent('drop')
  await expect(imageDropZone).not.toHaveClass(/is-dragging/)
  await expect(dialog.getByText('主图 1/1 · 详情图 1/6')).toBeVisible()
  const panelScrollTop = await dialog.locator('[data-slot="scroll-area-viewport"]').evaluate(async (viewport: HTMLElement) => {
    // DialogPanel 使用 COSS ScrollArea；实际滚动发生在 viewport，不在业务面板内容节点上。
    // 自动聚焦的名称输入框会把滚动面板带回字段位置，先移除焦点再复位 viewport。
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
    viewport.scrollTop = 0
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
    return viewport.scrollTop
  })
  expect(panelScrollTop).toBe(0)
  await expect(page.getByRole('region', { name: 'Notifications' }).getByText('请填写商品中文名称。')).not.toBeVisible({ timeout: 5_000 })
  await page.screenshot({ path: resolve(process.cwd(), 'test-results/issue-91/implementation-wizard-step-1.png') })
  await dialog.getByLabel('长').fill('120')
  await dialog.getByLabel('宽').fill('80')
  await dialog.getByLabel('高').fill('50')
  await dialog.getByLabel('净重').fill('850')
  await dialog.getByRole('button', { name: '保存并下一步' }).click()
  await expect(dialog.locator('.product-spec-heading-note')).toHaveText('（最多两种）')
  await expect(infoStep).toHaveClass(/bg-primary/)
  await expect(skuStep).not.toHaveClass(/bg-primary/)
  await expect(dialog.getByLabel('包装长 1')).toHaveValue('120')
  await expect(dialog.getByLabel('包装宽 1')).toHaveValue('80')
  await expect(dialog.getByLabel('包装高 1')).toHaveValue('50')
  await expect(dialog.getByRole('columnheader', { name: '包装信息' })).toBeVisible()
  await expect(dialog.getByLabel('条码', { exact: true })).toHaveCount(0)
  await dialog.getByRole('button', { name: '保存并下一步' }).click()
  await expect(dialog.getByRole('heading', { name: '供应商供货信息' })).toBeVisible()

  await dialog.getByRole('button', { name: '添加供应商' }).click()
  await dialog.getByLabel('供应商', { exact: true }).fill(supplierName)
  await dialog.getByLabel('商品链接').fill(supplierUrl)
  await dialog.getByLabel('商品单价', { exact: true }).fill('18.500000')
  await dialog.getByLabel('运费', { exact: true }).fill('0.000000')
  await expect(dialog.getByLabel('商品单价', { exact: true })).toHaveValue('18.50')
  await dialog.getByLabel('是否含税').click()
  await expect(dialog.getByLabel('运费', { exact: true })).toHaveValue('0.00')
  await page.getByRole('option', { name: '不含税' }).click()
  const offerFields = dialog.locator('.product-offer-fields').first()
  const offerFieldPositions = () => offerFields.locator(':scope > *').evaluateAll((fields: HTMLElement[]) =>
    fields.map((field) => {
      const { x, width } = field.getBoundingClientRect()
      return { x, width }
    }),
  )
  const positionsWithoutTax = await offerFieldPositions()
  await dialog.getByLabel('是否含税').click()
  await page.getByRole('option', { name: '含税', exact: true }).click()
  await expect(dialog.locator('.product-offer-tax-rate-placeholder')).toBeAttached()
  expect(await offerFieldPositions()).toEqual(positionsWithoutTax)
  await dialog.getByLabel('是否含税').click()
  await page.getByRole('option', { name: '不含税' }).click()
  expect(await offerFieldPositions()).toEqual(positionsWithoutTax)
  await dialog.getByLabel('预计交期').fill('7')
  await dialog.getByRole('button', { name: '保存并下一步' }).click()
  await expect(page.getByRole('region', { name: 'Notifications' }).getByText(/请补全每条报价/)).toBeVisible()
  await dialog.getByLabel('税点', { exact: true }).fill('13')
  await dialog.getByRole('button', { name: '保存并下一步' }).click()
  await expect(dialog.getByRole('heading', { name: '检查并保存' })).toBeVisible()

  const createResponse = waitForApiResponse(page, 'POST', `/api/organizations/${fixture.organizationId}/products`)
  const imageUploadResponses = Promise.all(Array.from({ length: 2 }, () => page.waitForResponse((response) => {
    const url = new URL(response.url())
    return response.request().method() === 'POST'
      && url.pathname.includes(`/api/organizations/${fixture.organizationId}/products/`)
      && url.pathname.endsWith('/media')
  }), { timeout: e2eResponseTimeout }))
  const mediaOrderResponse = page.waitForResponse((response) => {
    const url = new URL(response.url())
    return response.request().method() === 'PUT'
      && url.pathname.includes(`/api/organizations/${fixture.organizationId}/products/`)
      && url.pathname.endsWith('/media/order')
  }, { timeout: e2eResponseTimeout })
  const notifications = page.getByRole('region', { name: 'Notifications' })
  // Toast 存活时间较短，在触发保存前启动等待，避免图片上传与列表刷新完成后再找已消失的提示。
  const creationToast = notifications.getByText('商品已创建').waitFor({ state: 'visible', timeout: e2eResponseTimeout })
  const uploadToast = notifications.getByText(/图片已上传至对象存储/).waitFor({ state: 'visible', timeout: e2eResponseTimeout })
  void creationToast.catch(() => {})
  void uploadToast.catch(() => {})
  await dialog.getByRole('button', { name: '保存商品' }).click()
  const response = await createResponse
  expect(response.status()).toBe(201)
  const created = await response.json() as { bundle?: { product?: { id?: string } } }
  const submittedRequest = response.request()
  const submittedPayload = JSON.parse(submittedRequest.postData() ?? '{}') as Record<string, unknown>
  expect(submittedPayload).toMatchObject({ supplierOffers: [{ unitPrice: '18.500000', freight: '0.000000' }] })
  expect(submittedPayload).not.toHaveProperty('media')
  const imageUploadResults = await imageUploadResponses
  expect(imageUploadResults.map((upload) => upload.status())).toEqual([201, 201])
  const mediaOrderResult = await mediaOrderResponse
  expect(mediaOrderResult.status()).toBe(200)
  expect(mediaOrderResult.request().postDataJSON()).toMatchObject({ mediaIds: expect.arrayContaining([expect.any(String), expect.any(String)]) })
  await expect(dialog).toBeHidden()
  await Promise.all([creationToast, uploadToast])
  const result = await page.evaluate(async ({ organizationId, body }) => {
    const response = await fetch(`/api/organizations/${organizationId}/products`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    return { status: response.status, payload: await response.json() as { bundle?: { product?: { id?: string; product_code?: string }; skus?: Array<{ id: string }> } } }
  }, { organizationId: fixture.organizationId, body: submittedPayload })
  expect(result.status).toBe(201)
  expect(result.payload.bundle?.product?.id).toBe(created.bundle?.product?.id)
  const invalidTaxPayload = structuredClone(submittedPayload) as { sourceKey?: string; supplierOffers?: Array<Record<string, unknown>> }
  invalidTaxPayload.sourceKey = `${String(invalidTaxPayload.sourceKey)}-invalid-tax`
  if (invalidTaxPayload.supplierOffers?.[0]) invalidTaxPayload.supplierOffers[0].taxRatePercent = ''
  const invalidTaxStatus = await page.evaluate(async ({ organizationId, body }) => {
    const response = await fetch(`/api/organizations/${organizationId}/products`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    return response.status
  }, { organizationId: fixture.organizationId, body: invalidTaxPayload })
  expect(invalidTaxStatus).toBe(400)
  const productRow = page.getByRole('row').filter({ has: page.getByRole('button', { name: productName, exact: true }) })
  await expect(productRow).toBeVisible()
  await expect(productRow.getByRole('cell').first()).toContainText('2 张图片')
  await expect(productRow).toContainText(result.payload.bundle?.product?.product_code ?? 'PD')
  await expect(page.getByRole('columnheader', { name: '商品名称', exact: true })).toBeVisible()
  await expect(page.getByRole('columnheader', { name: '商品规格', exact: true })).toBeVisible()
  await expect(page.getByRole('columnheader', { name: '商品', exact: true })).toHaveCount(0)
  await expect(page.getByRole('columnheader', { name: '产品规格', exact: true })).toHaveCount(0)
  await expect(page.getByRole('columnheader', { name: '商品编码', exact: true })).toBeVisible()
  await expect(page.getByRole('columnheader', { name: '内部编码', exact: true })).toHaveCount(0)
  await expect(page.getByRole('searchbox', { name: '搜索商品' })).toHaveAttribute('placeholder', '搜索商品编码、名称、条码或外部商品编码')
  await expect(productRow.getByRole('cell').nth(5)).toHaveText('¥ 18.50 / 件')
  await expect(productRow.getByRole('cell').nth(7).getByText('资料完整', { exact: true })).toHaveClass(/bg-success\/8/)
  await expect(page.getByRole('columnheader', { name: '操作信息', exact: true })).toBeVisible()
  const toolbarLabels = page.locator('.catalog-search label')
  await expect(toolbarLabels).toHaveCount(2)
  for (const label of await toolbarLabels.all()) await expect(label).toHaveClass(/sr-only/)
  await expect(productRow.getByRole('cell').nth(8)).toContainText(/创建时间：\d{4}\/\d{2}\/\d{2}/)
  await expect(productRow.getByRole('cell').nth(8)).toContainText('最后操作人：E2E Admin')
  const statusBadges = page.locator('.catalog-product-table tbody [data-slot="badge"]')
  for (const statusBadge of await statusBadges.all()) {
    const status = (await statusBadge.textContent())?.trim()
    if (status === '资料完整') await expect(statusBadge).toHaveClass(/bg-success\/8/)
    else if (status === '待补资料') await expect(statusBadge).toHaveClass(/bg-warning\/8/)
  }
  const productTable = page.locator('.catalog-product-table')
  await expect(productTable.locator('thead th').first()).toHaveCSS('font-size', '12px')
  await expect(productRow.getByRole('cell').nth(3)).toHaveCSS('font-size', '12px')
  await expect(productTable.locator('thead th').nth(0)).toHaveCSS('z-index', '30')
  await expect(productTable.locator('thead th').nth(1)).toHaveCSS('z-index', '30')
  await expect(productTable.locator('thead th').nth(2)).toHaveCSS('z-index', '0')
  await expect(productRow.getByRole('cell').nth(0)).toHaveCSS('z-index', '20')
  await expect(productRow.getByRole('cell').nth(2)).toHaveCSS('z-index', '0')
  await expect(productRow.locator('td button')).toHaveCSS('font-size', '12px')
  const productImage = productRow.locator('.prototype-product-image:not(.loading-321)')
  await expect(productImage).toBeVisible()
  await expect(productImage).toHaveCSS('width', '64px')
  await expect(productImage).toHaveCSS('height', '64px')
  await expect(productImage).toHaveCSS('border-top-style', 'dashed')
  await expect.poll(() => productImage.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0)
  await expect(page.getByRole('columnheader', { name: '渠道映射' })).toBeVisible()
  await expect(productRow.getByRole('cell').nth(6)).toHaveText('未映射')
  const pagination = page.getByTestId('catalog-pagination')
  await expect(pagination.locator('.catalog-pagination-summary')).toHaveCSS('font-size', '12px')
  await expect(pagination.locator('.catalog-pagination-range')).toHaveCSS('font-size', '12px')
  await expect(pagination.locator('[data-slot="pagination"]')).toBeVisible()
  await expect(pagination.getByRole('link', { name: '第 1 页' })).toHaveAttribute('aria-current', 'page')
  await expect(pagination.getByRole('link', { name: '上一页' })).toHaveAttribute('aria-disabled', 'true')
  await expect(pagination.getByText(/共 \d+ 个商品 · \d+ 个 SKU/)).toBeVisible()
  await expect(pagination.getByText('每页', { exact: true })).toBeVisible()
  await expect(pagination.getByRole('combobox', { name: '每页条数' })).toHaveCSS('height', '28px')
  await expect(pagination.getByText(/第 1–\d+ 条，共 \d+ 条/)).toBeVisible()
  const paginationAlignment = await pagination.evaluate((element) => {
    const bounds = (selector: string) => {
      const rect = element.querySelector<HTMLElement>(selector)?.getBoundingClientRect()
      if (!rect) throw new Error(`分页栏缺少 ${selector}`)
      return { left: rect.left, right: rect.right, center: (rect.left + rect.right) / 2 }
    }
    const root = element.getBoundingClientRect()
    return {
      rootCenter: (root.left + root.right) / 2,
      pageSize: bounds('.catalog-page-size'),
      controls: bounds('.catalog-pagination-controls'),
      summary: bounds('.catalog-pagination-summary'),
      range: bounds('.catalog-pagination-range'),
    }
  })
  // 每页数量先贴齐分页栏左侧，商品统计位于其右侧，页码仍居中，范围贴齐右侧。
  expect(Math.abs(paginationAlignment.controls.center - paginationAlignment.rootCenter)).toBeLessThanOrEqual(1)
  expect(Math.abs(paginationAlignment.pageSize.left - ((await pagination.evaluate((element) => element.getBoundingClientRect().left)) + 12))).toBeLessThanOrEqual(1)
  expect(paginationAlignment.summary.left).toBeGreaterThanOrEqual(paginationAlignment.pageSize.right)
  expect(Math.abs(paginationAlignment.range.right - ((await pagination.evaluate((element) => element.getBoundingClientRect().right)) - 12))).toBeLessThanOrEqual(1)
  await page.setViewportSize({ width: 390, height: 844 })
  const mobilePaginationRows = await pagination.evaluate((element) => {
    const pageSize = element.querySelector('.catalog-page-size')?.getBoundingClientRect()
    const summary = element.querySelector('.catalog-pagination-summary')?.getBoundingClientRect()
    const controls = element.querySelector('.catalog-pagination-controls')?.getBoundingClientRect()
    const range = element.querySelector('.catalog-pagination-range')?.getBoundingClientRect()
    if (!pageSize || !summary || !controls || !range) throw new Error('窄屏分页栏缺少原型元素')
    return { pageSizeLeft: pageSize.left, pageSizeRight: pageSize.right, pageSizeTop: pageSize.top, pageSizeBottom: pageSize.bottom, summaryLeft: summary.left, summaryTop: summary.top, summaryBottom: summary.bottom, rangeTop: range.top, controlsTop: controls.top }
  })
  expect(Math.abs(mobilePaginationRows.pageSizeLeft - ((await pagination.evaluate((element) => element.getBoundingClientRect().left)) + 12))).toBeLessThanOrEqual(1)
  expect(mobilePaginationRows.summaryLeft).toBeGreaterThanOrEqual(mobilePaginationRows.pageSizeRight)
  expect(mobilePaginationRows.pageSizeTop).toBeLessThan(mobilePaginationRows.summaryBottom)
  expect(mobilePaginationRows.pageSizeBottom).toBeGreaterThan(mobilePaginationRows.summaryTop)
  expect(mobilePaginationRows.rangeTop).toBeGreaterThan(mobilePaginationRows.summaryTop)
  expect(mobilePaginationRows.controlsTop).toBeGreaterThan(mobilePaginationRows.summaryTop)
  await page.setViewportSize({ width: 1440, height: 900 })
  // 服务端搜索返回空数组时，列表仍需区分“无匹配”与“组织为空”；清空后恢复原商品。
  await searchProducts(page, fixture.organizationId, `不存在商品 ${suffix}`)
  await expect(page.getByText('没有符合条件的商品')).toBeVisible()
  await expect(page.getByText('调整搜索内容或筛选条件。')).toBeVisible()
  await expect(page.getByText('暂无商品档案')).not.toBeVisible()
  await searchProducts(page, fixture.organizationId, '')
  await expect(productRow).toBeVisible()
  // 冻结商品和编码两列，横向滚动不能带走行的身份信息。
  const frozenCells = productRow.getByRole('cell')
  await expect(frozenCells.nth(0)).toHaveCSS('position', 'sticky')
  await expect(frozenCells.nth(1)).toHaveCSS('position', 'sticky')
  const frozenHeadings = page.locator('.catalog-product-table thead th')
  await expect(frozenHeadings.nth(0)).toHaveCSS('position', 'sticky')
  await expect(frozenHeadings.nth(1)).toHaveCSS('position', 'sticky')
  const frozenColumnHitTest = await page.locator('.prototype-table-frame').evaluate((frame) => {
    const scrollport = frame.querySelector<HTMLElement>('[data-slot="table-container"]')
    const firstFrozenCell = frame.querySelector<HTMLElement>('tbody tr:first-child td:first-child')
    const frozenCell = frame.querySelector<HTMLElement>('tbody tr:first-child td:nth-child(2)')
    const movingCell = frame.querySelector<HTMLElement>('tbody tr:first-child td:nth-child(4)')
    const frozenHeading = frame.querySelector<HTMLElement>('thead th:nth-child(2)')
    const movingHeading = frame.querySelector<HTMLElement>('thead th:nth-child(4)')
    if (!scrollport || !firstFrozenCell || !frozenCell || !movingCell || !frozenHeading || !movingHeading) throw new Error('商品表格缺少 COSS 滚动容器、冻结列或滚动列')
    scrollport.scrollLeft = 0
    const firstFrozenStart = firstFrozenCell.getBoundingClientRect()
    const frozenStart = frozenCell.getBoundingClientRect()
    // 检查中段滚动时冻结列与滚动列的覆盖层级；最右端时两列可能不再相交。
    scrollport.scrollLeft = Math.min(300, scrollport.scrollWidth)
    const firstFrozenEnd = firstFrozenCell.getBoundingClientRect()
    const frozen = frozenCell.getBoundingClientRect()
    const moving = movingCell.getBoundingClientRect()
    const row = frozenCell.getBoundingClientRect()
    const left = Math.max(frozen.left, moving.left)
    const right = Math.min(frozen.right, moving.right)
    const x = (left + right) / 2
    const y = row.top + row.height / 2
    const topCell = document.elementsFromPoint(x, y).map((element) => element.closest('td')).find(Boolean)
    const frozenHeadingBounds = frozenHeading.getBoundingClientRect()
    const movingHeadingBounds = movingHeading.getBoundingClientRect()
    const headingX = (Math.max(frozenHeadingBounds.left, movingHeadingBounds.left) + Math.min(frozenHeadingBounds.right, movingHeadingBounds.right)) / 2
    const headingY = frozenHeadingBounds.top + frozenHeadingBounds.height / 2
    const topHeading = document.elementsFromPoint(headingX, headingY).map((element) => element.closest('th')).find(Boolean)
    const headingBackground = getComputedStyle(frozenHeading).backgroundColor
    const frozenHeadingBackgroundImage = getComputedStyle(frozenHeading).backgroundImage
    const movingHeadingBackgroundImage = getComputedStyle(movingHeading).backgroundImage
    const rgbaParts = headingBackground.match(/rgba?\(([^)]+)\)/)?.[1].split(',').map((part) => part.trim()) ?? []
    return {
      overlaps: left < right,
      topCellIndex: topCell?.cellIndex ?? -1,
      frozenIndex: frozenCell.cellIndex,
      headingsOverlap: frozenHeadingBounds.left < movingHeadingBounds.right && movingHeadingBounds.left < frozenHeadingBounds.right,
      topHeadingIndex: topHeading?.cellIndex ?? -1,
      frozenHeadingIndex: frozenHeading.cellIndex,
      sameHeadingBackgroundColor: headingBackground === getComputedStyle(movingHeading).backgroundColor,
      sameHeadingBackgroundImage: frozenHeadingBackgroundImage === movingHeadingBackgroundImage,
      frozenHeadingBackgroundAlpha: rgbaParts.length === 4 ? Number.parseFloat(rgbaParts[3]) : 1,
      scrollLeft: scrollport.scrollLeft,
      scrollWidth: scrollport.scrollWidth,
      clientWidth: scrollport.clientWidth,
      frozen: { left: frozen.left, right: frozen.right },
      moving: { left: moving.left, right: moving.right },
      frozenStartLeft: frozenStart.left,
      frozenEndLeft: frozen.left,
      firstFrozenStartRight: firstFrozenStart.right,
      firstFrozenEndRight: firstFrozenEnd.right,
    }
  })
  expect(frozenColumnHitTest.scrollLeft).toBeGreaterThan(0)
  expect(Math.abs(frozenColumnHitTest.frozenStartLeft - frozenColumnHitTest.firstFrozenStartRight), JSON.stringify(frozenColumnHitTest)).toBeLessThan(1)
  expect(Math.abs(frozenColumnHitTest.frozenEndLeft - frozenColumnHitTest.firstFrozenEndRight), JSON.stringify(frozenColumnHitTest)).toBeLessThan(1)
  expect(Math.abs(frozenColumnHitTest.frozenEndLeft - frozenColumnHitTest.frozenStartLeft), JSON.stringify(frozenColumnHitTest)).toBeLessThan(1)
  expect(frozenColumnHitTest.overlaps, JSON.stringify(frozenColumnHitTest)).toBe(true)
  expect(frozenColumnHitTest.topCellIndex).toBe(frozenColumnHitTest.frozenIndex)
  expect(frozenColumnHitTest.headingsOverlap).toBe(true)
  expect(frozenColumnHitTest.topHeadingIndex).toBe(frozenColumnHitTest.frozenHeadingIndex)
  expect(frozenColumnHitTest.frozenHeadingBackgroundAlpha).toBe(1)
  expect(frozenColumnHitTest.sameHeadingBackgroundColor).toBe(true)
  expect(frozenColumnHitTest.sameHeadingBackgroundImage, JSON.stringify(frozenColumnHitTest)).toBe(true)
  await page.screenshot({ path: resolve(process.cwd(), 'test-results/catalog-sticky-overlap.png') })
  const supplierCount = await page.evaluate(async ({ organizationId, supplierName }) => {
    const response = await fetch(`/api/organizations/${organizationId}/suppliers`)
    const payload = await response.json() as { suppliers: Array<{ name: string }> }
    return payload.suppliers.filter((supplier) => supplier.name === supplierName).length
  }, { organizationId: fixture.organizationId, supplierName })
  expect(supplierCount).toBe(1)
  await expect(productRow).toBeVisible()
  await expect(notifications.getByText('商品已创建')).not.toBeVisible({ timeout: 5_000 })
  await page.screenshot({ path: resolve(process.cwd(), 'test-results/issue-91/implementation-list.png') })

  const crossTenantResponse = await page.evaluate(async ({ organizationId, productId }) => {
    const response = await fetch(`/api/organizations/${organizationId}/products/${productId}`)
    return response.status
  }, { organizationId: fixture.memberOrganizationId, productId: result.payload.bundle?.product?.id })
  expect(crossTenantResponse).toBe(403)
  const crossTenantWriteResponse = await page.evaluate(async ({ organizationId, productId }) => {
    const response = await fetch(`/api/organizations/${organizationId}/products/${productId}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: '{}' })
    return response.status
  }, { organizationId: fixture.memberOrganizationId, productId: result.payload.bundle?.product?.id })
  expect(crossTenantWriteResponse).toBe(403)

  const productId = result.payload.bundle?.product?.id
  expect(productId).toBeTruthy()
  let detailReads = 0
  page.on('request', (request) => {
    if (request.method() === 'GET' && request.url().endsWith(`/api/organizations/${fixture.organizationId}/products/${productId}`)) detailReads += 1
  })
  // 延迟真实详情请求以覆盖用户感知到的加载窗口，不替换 API 响应或服务端链路。
  await page.route(`**/api/organizations/${fixture.organizationId}/products/${productId}`, async (route) => {
    if (route.request().method() === 'GET') await new Promise((resolve) => setTimeout(resolve, 500))
    await route.continue()
  })
  const detailResponsePromise = page.waitForResponse((response) => response.request().method() === 'GET' && response.url().endsWith(`/api/organizations/${fixture.organizationId}/products/${productId}`))
  await page.getByRole('button', { name: productName, exact: true }).click()
  const detail = page.getByRole('dialog')
  await expect.poll(() => detail.evaluate((element: HTMLElement) => element.getBoundingClientRect().width)).toBe(productFormDialogWidth)
  await expect(detail.getByRole('heading', { name: productName })).toBeVisible()
  await expect(detail.getByRole('heading', { name: productName })).toBeFocused()
  await expect(detail.getByTestId('loading-status')).toBeVisible()
  await expect(detail.locator('[data-slot="dialog-description"]')).toContainText('商品编码')
  await expect(detail.locator('[data-slot="dialog-description"]')).not.toContainText('内部编码')
  await page.mouse.click(20, 20)
  await expect(detail).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(detail).toBeVisible()
  const detailResponse = await detailResponsePromise
  expect(detailResponse.status()).toBe(200)
  const detailPayload = await detailResponse.json() as { bundle: { media: Array<{ id: string; is_primary: boolean }>; offers: Array<{ price_tax_mode: string; tax_rate_percent: string | null }> } }
  expect(detailPayload.bundle.media).toHaveLength(2)
  expect(detailPayload.bundle.offers[0]).toMatchObject({ price_tax_mode: 'exclusive', tax_rate_percent: '13.0000' })
  await expect(detail.getByTestId('loading-status')).toBeHidden()
  await expect(detail.locator('.product-detail-fields dt').getByText('商品编码', { exact: true })).toBeVisible()
  await expect(detail.locator('[data-slot="badge"]')).toHaveClass(/bg-success\/8/)
  await expect(detail.getByText(supplierName)).toBeVisible()
  await expect(detail.getByRole('region', { name: '商品概览' })).toContainText('分类信息：家居收纳')
  await expect(detail.getByRole('region', { name: '商品概览' })).toContainText('参考价')
  await expect(detail.getByRole('region', { name: '商品概览' })).not.toContainText('SKU / 变体')
  await expect(detail.getByRole('region', { name: '商品概览' })).not.toContainText('供应商')
  const detailMainImage = detail.locator('.prototype-product-detail-image')
  await expect(detailMainImage).toBeVisible()
  await expect(detailMainImage).toHaveCSS('width', '168px')
  await expect(detailMainImage).toHaveCSS('height', '168px')
  await expect.poll(() => detailMainImage.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0)
  await expect(detail.locator('.prototype-product-detail-gallery img')).toHaveCount(1)
  await expect(detail.getByRole('heading', { name: '商品信息' })).toBeVisible()
  const detailInfoSection = detail.locator('section[aria-labelledby="product-detail-info-title"]')
  await expect(detailInfoSection).toHaveCSS('border-width', '0px')
  await expect(detailInfoSection.getByRole('heading', { name: '商品信息' })).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  for (const fieldClass of ['prototype-product-detail-category-field', 'prototype-product-detail-net-weight-field']) {
    const field = detail.locator(`.${fieldClass}`)
    const labelColumnWidth = await field.evaluate((element: HTMLElement) => Number.parseFloat(getComputedStyle(element).gridTemplateColumns))
    expect(labelColumnWidth).toBeLessThanOrEqual(72)
    await expect(field.locator('dd')).toHaveCSS('text-align', 'start')
  }
  const detailTitleFontFamily = await detail.getByRole('heading', { name: productName }).evaluate((element: HTMLElement) => getComputedStyle(element).fontFamily)
  const detailFontFamilies = await detail.locator('code, .prototype-product-detail-fields dd').evaluateAll((elements: HTMLElement[]) =>
    elements.map((element) => getComputedStyle(element).fontFamily),
  )
  expect(detailTitleFontFamily).toBe(standardOnestFontFamily)
  expect(new Set([standardOnestFontFamily, ...detailFontFamilies])).toEqual(new Set([standardOnestFontFamily]))
  const firstFieldLabelSeparator = await detail.locator('.prototype-product-detail-fields dt').first().evaluate((element: HTMLElement) => getComputedStyle(element, '::after').content)
  expect(firstFieldLabelSeparator).toBe('"："')
  const detailInfoValueFontSizes = await detail.locator('.prototype-product-detail-fields dd').evaluateAll((elements: HTMLElement[]) =>
    elements.map((element) => getComputedStyle(element).fontSize),
  )
  expect(new Set(detailInfoValueFontSizes)).toEqual(new Set(['12px']))
  for (const detailTable of await detail.locator('.product-detail-table').all()) {
    const tableFontSizes = await detailTable.locator('th, td').evaluateAll((elements: HTMLElement[]) =>
      elements.map((element) => getComputedStyle(element).fontSize),
    )
    expect(new Set(tableFontSizes)).toEqual(new Set(['12px']))
  }
  for (const detailTableFrame of await detail.locator('.product-detail-table-frame').all()) {
    await expect(detailTableFrame).toHaveCSS('border-radius', '10px')
    await expect(detailTableFrame).toHaveCSS('border-width', '1px')
    const headerBackground = await detailTableFrame.locator('[data-slot="table-head"]').first().evaluate((element: HTMLElement) => getComputedStyle(element).backgroundColor)
    expect(headerBackground).not.toBe('rgba(0, 0, 0, 0)')
  }
  await expect(detail.getByRole('heading', { name: 'SKU / 变体' })).toBeVisible()
  await expect(detail.getByRole('heading', { name: '供应商报价' })).toBeVisible()
  await expect(detail.getByRole('table').nth(1).getByRole('columnheader', { name: '供应商 SKU' })).toHaveCount(0)
  const supplierOfferRow = detail.getByRole('table').nth(1).getByRole('row').filter({ hasText: supplierName })
  await expect(supplierOfferRow).toContainText('¥ 18.50')
  await expect(supplierOfferRow).toContainText('¥ 0.00')
  await expect(supplierOfferRow).toContainText('不含税 · 13%')
  const supplierLink = supplierOfferRow.getByRole('link', { name: new RegExp(`打开 ${supplierName} 的 .* 来源链接`) })
  await expect(supplierLink).toHaveAttribute('href', supplierUrl)
  await expect(detail.getByText('120 × 80 × 50 mm', { exact: true })).toBeVisible()
  const detailViewport = detail.locator('[data-slot="scroll-area-viewport"]')
  const supplierOfferScroller = detail.locator('.product-detail-table').nth(1).locator('xpath=..')
  await expect.poll(() => detailViewport.evaluate((element) => element.scrollTop)).toBe(0)
  await expect.poll(() => supplierOfferScroller.evaluate((element) => element.scrollLeft)).toBe(0)
  const overviewBounds = await detail.getByRole('region', { name: '商品概览' }).evaluate((element) => {
    const bounds = element.getBoundingClientRect()
    return { top: bounds.top, bottom: bounds.bottom }
  })
  const viewportBounds = await detailViewport.evaluate((element) => {
    const bounds = element.getBoundingClientRect()
    return { top: bounds.top, bottom: bounds.bottom }
  })
  expect(overviewBounds.top).toBeGreaterThanOrEqual(viewportBounds.top)
  expect(overviewBounds.bottom).toBeLessThanOrEqual(viewportBounds.bottom)
  await expect.poll(() => detailReads).toBe(1)
  for (const width of [390, 640, 641, 700, 768, 1440]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 })
    await expect.poll(() => detailViewport.evaluate((element) => element.scrollTop)).toBe(0)
    await expect.poll(() => supplierOfferScroller.evaluate((element) => element.scrollLeft)).toBe(0)
    await expect(detail.getByRole('region', { name: '商品概览' })).toBeInViewport()
    if (width >= 641 && width <= 768) {
      const overviewColumns = await detail.evaluate((dialog) => {
        const name = dialog.querySelector('.prototype-product-detail-overview-main')?.getBoundingClientRect()
        const stats = dialog.querySelector('.prototype-product-detail-stats > div')?.getBoundingClientRect()
        return name && stats
          ? { nameWidth: name.width, nameBottom: name.bottom, statsTop: stats.top }
          : null
      })
      expect(overviewColumns).not.toBeNull()
      // 浏览器会将 10rem 网格轨道按设备像素分配，允许不足 1px 的取整误差。
      expect(overviewColumns!.nameWidth).toBeGreaterThanOrEqual(159)
      expect(overviewColumns!.nameBottom).toBeLessThanOrEqual(overviewColumns!.statsTop)
    }
  }
  // 通过真实 Tab 顺序确认详情中的供应商链接可键盘访问；焦点不因视口变化而改变。
  for (let index = 0; index < 12 && !(await supplierLink.evaluate((element) => document.activeElement === element)); index += 1) {
    await page.keyboard.press('Tab')
  }
  await expect(supplierLink).toBeFocused()
  await page.mouse.click(20, 20)
  await expect(detail).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(detail).toBeVisible()
  await detail.getByRole('button', { name: '编辑' }).click()
  const editDialog = page.getByRole('dialog')
  await expect(editDialog.getByRole('heading', { name: '编辑商品' })).toBeVisible()
  await page.mouse.click(20, 20)
  await expect(editDialog).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(editDialog).toBeVisible()
  await expect(editDialog.getByRole('img', { name: '商品主图预览' })).toBeVisible()
  await expect(editDialog.getByRole('img', { name: '详情图 1' })).toBeVisible()
  await page.screenshot({ path: resolve(process.cwd(), 'test-results/issue-105-main-image-edit-1440.png') })
  await page.setViewportSize({ width: 390, height: 844 })
  await expect(editDialog.getByRole('img', { name: '商品主图预览' })).toBeVisible()
  await expect(editDialog.getByRole('img', { name: '详情图 1' })).toBeVisible()
  await page.screenshot({ path: resolve(process.cwd(), 'test-results/issue-105-main-image-edit-390.png') })
  await page.setViewportSize({ width: 1440, height: 900 })
  // 编辑复用已打开的详情快照，不应再发详情请求，以免慢响应覆盖用户正在输入的表单。
  expect(detailReads).toBe(1)
  await editDialog.getByRole('button', { name: '移除商品主图' }).click()
  await expect(editDialog.getByLabel('商品名称')).toHaveValue(productName)
  await expect(editDialog.getByLabel('长')).toHaveValue('120')
  await expect(editDialog.getByLabel('宽')).toHaveValue('80')
  await expect(editDialog.getByLabel('高')).toHaveValue('50')
  await editDialog.getByLabel('商品名称').fill(editedName)
  await editDialog.getByLabel('商品描述').fill('编辑后保留的商品描述')
  await editDialog.getByRole('button', { name: '保存并下一步' }).click()
  await expect(editDialog.getByLabel('包装长 1')).toHaveValue('120')
  await expect(editDialog.getByLabel('包装宽 1')).toHaveValue('80')
  await expect(editDialog.getByLabel('包装高 1')).toHaveValue('50')
  await editDialog.getByRole('button', { name: '保存并下一步' }).click()
  await expect(editDialog.getByLabel('商品单价')).toHaveValue('18.50')
  await expect(editDialog.getByLabel('运费')).toHaveValue('0.00')
  await editDialog.getByRole('button', { name: '保存并下一步' }).click()
  await expect(editDialog.getByRole('heading', { name: '检查并保存' })).toBeVisible()
  await expect(editDialog.getByText('120 × 80 × 50 mm')).toBeVisible()
  const updateResponse = page.waitForResponse((response) => response.request().method() === 'PATCH' && response.url().endsWith(`/api/organizations/${fixture.organizationId}/products/${result.payload.bundle?.product?.id}`))
  // 删除图片会改变集合但不会改变剩余图片的顺序，因此不应发出无效的排序请求。
  let updatedMediaOrderCalled = false
  const recordMediaOrder = (request: { method(): string; url(): string }) => {
    if (request.method() === 'PUT' && request.url().endsWith(`/api/organizations/${fixture.organizationId}/products/${productId}/media/order`)) updatedMediaOrderCalled = true
  }
  page.on('request', recordMediaOrder)
  const savedToastVisible = expect(page.getByText(/已保存/)).toBeVisible({ timeout: e2eResponseTimeout })
  await editDialog.getByRole('button', { name: '保存修改' }).click()
  const updated = await updateResponse
  expect(updated.status()).toBe(200)
  expect(updated.request().postDataJSON()).toMatchObject({
    name: editedName,
    description: '编辑后保留的商品描述',
  })
  expect(updated.request().postDataJSON()).not.toHaveProperty('lengthMm')
  expect(updated.request().postDataJSON()).not.toHaveProperty('widthMm')
  expect(updated.request().postDataJSON()).not.toHaveProperty('heightMm')
  await expect.poll(() => updatedMediaOrderCalled).toBe(false)
  page.off('request', recordMediaOrder)
  await expect(editDialog).toBeHidden()
  await savedToastVisible
  await page.getByRole('button', { name: editedName, exact: true }).click()
  const savedDetail = page.getByRole('dialog')
  await expect(savedDetail.getByText('编辑后保留的商品描述')).toBeVisible()
  await savedDetail.getByRole('button', { name: '编辑商品' }).click()
  const reopenedEditDialog = page.getByRole('dialog')
  await expect(reopenedEditDialog.getByRole('heading', { name: '编辑商品' })).toBeVisible()
  await reopenedEditDialog.getByRole('button', { name: '关闭' }).click()
  await expect(reopenedEditDialog).toBeHidden()
  await page.getByRole('button', { name: editedName, exact: true }).click()
  const reopenedDetail = page.getByRole('dialog')
  await expect(reopenedDetail.getByRole('heading', { name: editedName })).toBeVisible()
  const refreshedBundle = await page.evaluate(async ({ organizationId, productId }) => {
    const response = await fetch(`/api/organizations/${organizationId}/products/${productId}`)
    return response.json() as Promise<{ bundle: { media: Array<{ id: string }> } }>
  }, { organizationId: fixture.organizationId, productId })
  expect(refreshedBundle.bundle.media).toHaveLength(1)
  const deletedMediaResponse = await page.evaluate(async ({ organizationId, productId, mediaId }) => {
    const response = await fetch(`/api/organizations/${organizationId}/products/${productId}/media/${mediaId}`)
    return response.status
  }, { organizationId: fixture.organizationId, productId, mediaId: detailPayload.bundle.media.find((item) => item.is_primary)!.id })
  expect(deletedMediaResponse).toBe(404)
  await reopenedDetail.getByRole('button', { name: '关闭' }).click()
  await expect(reopenedDetail).toBeHidden()
})

test('编辑商品只改净重时发送最小 PATCH，不重复更新图片与报价版本', async ({ page }) => {
  test.setTimeout(90_000)
  const fixture = await readFixture()
  await signIn(page, fixture.admin)
  await expect(page.getByText('正在读取商品…')).not.toBeVisible({ timeout: 15_000 })

  const suffix = randomBytes(4).toString('hex')
  const productName = `最小更新商品 ${suffix}`
  const supplierName = `最小更新供应商 ${suffix}`
  await page.evaluate((organizationId) => window.localStorage.removeItem(`sellyond.product-draft.${organizationId}`), fixture.organizationId)
  await page.reload()
  await expect(page.getByText('正在读取商品…')).not.toBeVisible({ timeout: 15_000 })
  const dialog = await openProductDialog(page, fixture.organizationId)
  await dialog.getByLabel('商品名称').fill(productName)
  await dialog.getByLabel('类目（选填）').fill('家居收纳')
  await dialog.getByLabel('品牌（选填）').fill('验证品牌')
  await dialog.getByLabel('商品描述').fill('最小更新验证')
  const imageFile = { name: 'storage-basket-gallery.png', mimeType: 'image/png', buffer: await readFile(resolve(process.cwd(), 'docs/prototypes/master-data/assets/storage-basket-gallery.png')) }
  await dialog.getByLabel('选择商品主图').setInputFiles(imageFile)
  await dialog.getByLabel('长').fill('120')
  await dialog.getByLabel('宽').fill('80')
  await dialog.getByLabel('高').fill('50')
  await dialog.getByLabel('净重').fill('850')
  await dialog.getByRole('button', { name: '保存并下一步' }).click()
  await dialog.getByRole('button', { name: '保存并下一步' }).click()
  await dialog.getByRole('button', { name: '添加供应商' }).click()
  await dialog.getByLabel('供应商', { exact: true }).fill(supplierName)
  await expect(dialog.getByLabel('供应商', { exact: true })).toHaveValue(supplierName)
  await dialog.getByLabel('商品链接').fill('https://example.com/minimal-image.png')
  await dialog.getByLabel('商品单价', { exact: true }).fill('18.50')
  await dialog.getByLabel('运费', { exact: true }).fill('0.00')
  await dialog.getByLabel('预计交期').fill('7')
  await dialog.getByLabel('是否含税').click()
  await page.getByRole('option', { name: '不含税' }).click()
  await dialog.getByLabel('税点', { exact: true }).fill('13')
  await dialog.getByRole('button', { name: '保存并下一步' }).click()
  await expect(dialog.getByRole('heading', { name: '检查并保存' })).toBeVisible()
  const createResponse = waitForApiResponse(page, 'POST', `/api/organizations/${fixture.organizationId}/products`)
  await dialog.getByRole('button', { name: '保存商品' }).click()
  const createdResponse = await createResponse
  expect(createdResponse.status()).toBe(201)
  const created = await createdResponse.json() as { bundle?: { product?: { id?: string } } }
  const productId = created.bundle?.product?.id
  expect(productId).toBeTruthy()
  const imageUploadResponse = await page.waitForResponse((response) => {
    const url = new URL(response.url())
    return response.request().method() === 'POST' && url.pathname.endsWith(`/products/${productId}/media`)
  }, { timeout: 15_000 })
  expect(imageUploadResponse.status()).toBe(201)
  const mediaOrderResponse = await page.waitForResponse((response) => {
    const url = new URL(response.url())
    return response.request().method() === 'PUT' && url.pathname.endsWith(`/products/${productId}/media/order`)
  }, { timeout: 15_000 })
  expect(mediaOrderResponse.status()).toBe(200)
  await expect(dialog).toBeHidden()
  await searchProducts(page, fixture.organizationId, productName)
  const productRow = page.getByRole('row').filter({ has: page.getByRole('button', { name: productName, exact: true }) })
  await expect(productRow.getByRole('cell').filter({ hasText: '净重 850 g' })).toBeVisible()
  await expect(productRow.getByRole('cell').nth(0)).toContainText('1 张图片')
  await expect(productRow.getByRole('cell').nth(7).getByText('资料完整', { exact: true })).toHaveClass(/bg-success\/8/)

  await productRow.getByRole('button', { name: productName, exact: true }).click()
  const detail = page.getByRole('dialog')
  await expect(detail.locator('[data-slot="badge"]')).toHaveClass(/bg-success\/8/)
  await detail.getByRole('button', { name: '编辑' }).click()
  const editDialog = page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: '编辑商品', exact: true }) })
  await expect(editDialog.getByLabel('净重')).toHaveValue('850')
  const weightInput = editDialog.getByLabel('净重')
  await weightInput.press('ControlOrMeta+A')
  await weightInput.pressSequentially('910')
  await weightInput.blur()
  await expect(weightInput).toHaveValue('910')
  await editDialog.getByRole('button', { name: '保存并下一步' }).click()
  await editDialog.getByRole('button', { name: '保存并下一步' }).click()
  await editDialog.getByRole('button', { name: '保存并下一步' }).click()
  await expect(editDialog.getByRole('heading', { name: '检查并保存' })).toBeVisible()

  const mediaRequests: string[] = []
  page.on('request', (request) => {
    if (request.url().includes(`/products/${productId}/media`)) mediaRequests.push(`${request.method()} ${new URL(request.url()).pathname}`)
  })
  const patchResponse = waitForApiResponse(page, 'PATCH', `/api/organizations/${fixture.organizationId}/products/${productId}`)
  await editDialog.getByRole('button', { name: '保存修改' }).click()
  const patch = await patchResponse
  expect(patch.status()).toBe(200)
  expect(patch.request().postDataJSON()).toEqual({ netWeightG: '910' })
  // 服务端未收到 supplierOffers，因此保留原有报价和版本，而不是重建版本或清空报价。
  const persistedDuringSave = await patch.json() as { bundle?: { offers?: Array<{ offer_version: number; supplier_name: string }> } }
  expect(persistedDuringSave.bundle?.offers ?? []).toHaveLength(1)
  expect(persistedDuringSave.bundle?.offers?.[0]).toMatchObject({ offer_version: 1, supplier_name: supplierName })
  expect(mediaRequests).toEqual([])
  await expect(editDialog).toBeHidden()

  await expect(productRow.getByRole('cell').filter({ hasText: '净重 910 g' })).toBeVisible()
  await expect(productRow.getByRole('cell').nth(0)).toContainText('1 张图片')
  await expect(productRow.getByRole('cell').nth(7).getByText('资料完整', { exact: true })).toHaveClass(/bg-success\/8/)
  await productRow.getByRole('button', { name: productName, exact: true }).click()
  const savedDetail = page.getByRole('dialog')
  await expect(savedDetail.locator('[data-slot="badge"]')).toHaveClass(/bg-success\/8/)
  await expect(savedDetail.getByText('910 g', { exact: true })).toBeVisible()
  const persisted = await page.evaluate(async ({ organizationId, productId }) => {
    const response = await fetch(`/api/organizations/${organizationId}/products/${productId}`)
    return response.json() as Promise<{ bundle: { product: { net_weight_g: string }; media: Array<{ id: string }>; offers: Array<{ offer_version: number }> } }>
  }, { organizationId: fixture.organizationId, productId })
  expect(persisted.bundle.product.net_weight_g).toBe('910.000')
  expect(persisted.bundle.media).toHaveLength(1)
  expect(persisted.bundle.offers).toHaveLength(1)
  expect(persisted.bundle.offers[0]).toMatchObject({ offer_version: 1, supplier_name: supplierName })
  const unchangedOfferUpdate = await page.evaluate(async ({ organizationId, productId, supplierName }) => {
    const response = await fetch(`/api/organizations/${organizationId}/products/${productId}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        netWeightG: '910',
        supplierOffers: [{
          supplierName,
          supplierSkuCode: '',
          skuIndex: 0,
          supplierUrl: 'https://example.com/minimal-image.png',
          unitPrice: '18.50',
          freight: '0',
          taxIncluded: false,
          taxRatePercent: '13',
          deliveryDays: 7,
        }],
      }),
    })
    return { status: response.status, payload: await response.json() as { bundle?: { offers?: Array<{ offer_version: number }> } } }
  }, { organizationId: fixture.organizationId, productId, supplierName })
  expect(unchangedOfferUpdate.status).toBe(200)
  // 即使客户端显式回传未变化报价，服务端也不能再追加版本。
  expect(unchangedOfferUpdate.payload.bundle?.offers).toHaveLength(1)
  expect(unchangedOfferUpdate.payload.bundle?.offers?.[0].offer_version).toBe(1)
})

test('商品工具栏在窄屏为搜索预留完整一行，桌面布局保持原宽', async ({ page }) => {
  test.setTimeout(60_000)
  const fixture = await readFixture()
  await signIn(page, fixture.admin)
  await expect(page.getByText('正在读取商品…')).not.toBeVisible({ timeout: 15_000 })

  const toolbar = page.locator('.catalog-toolbar')
  const search = toolbar.getByRole('searchbox', { name: '搜索商品' })
  const completeness = toolbar.locator('#product-completeness')
  const importButton = toolbar.getByRole('button', { name: '表格导入' })
  const createButton = toolbar.getByRole('button', { name: '新建商品' })
  await expect(search).toHaveAttribute('placeholder', '搜索商品编码、名称、条码或外部商品编码')

  for (const width of [375, 640, 768, 1440, 390]) {
    await test.step(`${width}px 视口`, async () => {
      await page.setViewportSize({ width, height: 900 })
      for (const control of [search, completeness, importButton, createButton]) {
        await expect(control).toBeVisible()
        await expect(control).toBeEnabled()
      }

      // 测量输入控件边框与实际提示文字，避免只检查 DOM 文案而漏掉视觉截断。
      const geometry = await search.evaluate(async (input: HTMLInputElement) => {
        await document.fonts.ready
        const field = input.closest('[data-slot="input-control"]')!.getBoundingClientRect()
        const toolbar = input.closest('.catalog-toolbar')!.getBoundingClientRect()
        const inputStyles = getComputedStyle(input)
        const placeholderStyles = getComputedStyle(input, '::placeholder')
        const context = document.createElement('canvas').getContext('2d')!
        context.font = `${placeholderStyles.fontWeight} ${placeholderStyles.fontSize} ${placeholderStyles.fontFamily}`
        return {
          fieldLeft: field.left,
          fieldRight: field.right,
          fieldWidth: field.width,
          fieldBottom: field.bottom,
          toolbarLeft: toolbar.left,
          toolbarRight: toolbar.right,
          placeholderWidth: context.measureText(input.placeholder).width,
          textWidth: input.clientWidth - parseFloat(inputStyles.paddingLeft) - parseFloat(inputStyles.paddingRight),
          viewportWidth: document.documentElement.clientWidth,
          pageWidth: document.documentElement.scrollWidth,
        }
      })
      expect(geometry.pageWidth).toBeLessThanOrEqual(geometry.viewportWidth)
      if (width <= 640) {
        expect(geometry.fieldLeft).toBeCloseTo(geometry.toolbarLeft, 0)
        expect(geometry.fieldRight).toBeCloseTo(geometry.toolbarRight, 0)
        // 以验收使用的 390px 为完整显示占位文案的最窄验证宽度。
        if (width >= 390) expect(geometry.textWidth).toBeGreaterThanOrEqual(geometry.placeholderWidth)
        for (const control of [completeness, importButton, createButton]) {
          expect((await control.boundingBox())!.y).toBeGreaterThanOrEqual(geometry.fieldBottom)
        }
      }
      if (width === 1440) expect(geometry.fieldWidth).toBeCloseTo(384, 0)
    })
  }

  await searchProducts(page, fixture.organizationId, '移动工具栏布局测试')
  await completeness.click()
  await page.getByRole('option', { name: '待补资料' }).click()
  await expect(completeness).toHaveText('待补资料')
  await createButton.click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByRole('heading', { name: '新建商品' })).toBeVisible()
  await dialog.getByRole('button', { name: '关闭' }).click()
  await importButton.click()
  await expect(page.getByLabel('CSV 内容')).toBeVisible()
})


test('新建空组织时仍显示商品档案空状态', async ({ page }) => {
  test.setTimeout(60_000)
  const suffix = `${Date.now()}-${randomBytes(6).toString('hex')}`
  const email = `sellyond-e2e-empty-catalog-${suffix}@example.com`
  const password = `E2e-${randomBytes(18).toString('base64url')}!`
  const organizationName = `E2E Empty Catalog ${suffix}`

  // 通过正式注册、邮箱验证与管理员审核入口得到全新合成组织。
  await completeRegistration(page, { email, password, displayName: 'E2E Empty Catalog Admin' })

  const createResponse = page.waitForResponse((response) => (
    response.request().method() === 'POST' && response.url().endsWith('/api/organizations')
  ))
  await page.getByLabel('组织名称').fill(organizationName)
  await page.getByRole('main').getByRole('button', { name: '创建组织', exact: true }).click()
  const response = await createResponse
  expect(response.status()).toBe(201)
  const payload = await response.json() as { organization: { id: string } }
  await expect(page).toHaveURL(/#workbench$/)
  await expect(page.getByTestId('workbench-setup')).toBeVisible()

  const settingsGroup = page.getByRole('button', { name: '设置', exact: true })
  if (await settingsGroup.getAttribute('aria-expanded') !== 'true') await settingsGroup.click()
  await page.getByRole('link', { name: '组织资料', exact: true }).click()
  await expect(page.getByRole('heading', { name: '组织资料' })).toBeVisible()

  const menuGroup = page.getByRole('button', { name: '主数据管理', exact: true })
  if (await menuGroup.getAttribute('aria-expanded') !== 'true') await menuGroup.click()
  const initialProductList = productListResponse(page, payload.organization.id, '')
  await page.getByRole('link', { name: '商品主数据', exact: true }).click()
  await expect(page.getByRole('heading', { name: '商品主数据' })).toBeVisible()
  await initialProductList
  await expect(page.getByText('正在读取商品…')).not.toBeVisible({ timeout: 15_000 })
  await expect(page.getByText('暂无商品档案')).toBeVisible()
  await expect(page.getByText('创建商品后，档案与 SKU 会显示在此处。')).toBeVisible()

  // 真正空组织即使带搜索词也保持“暂无商品档案”，避免把空状态误报成条件不匹配。
  await searchProducts(page, payload.organization.id, `不存在商品 ${suffix}`)
  await expect(page.getByText('暂无商品档案')).toBeVisible()
  await expect(page.getByText('创建商品后，档案与 SKU 会显示在此处。')).toBeVisible()
  await expect(page.getByText('没有符合条件的商品')).not.toBeVisible()
})

test('Member 没有 catalog.edit 时 API 写入被拒绝，页面不显示新建入口', async ({ page }) => {
  const fixture = await readFixture()
  await signIn(page, fixture.member)
  await expect(page.getByRole('button', { name: '新建商品' })).toHaveCount(0)
  const response = await page.evaluate(async (organizationId) => {
    const result = await fetch(`/api/organizations/${organizationId}/products`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}),
    })
    return result.status
  }, fixture.organizationId)
  expect(response).toBe(403)
})

test('CSV 导入仍可复用主数据保存并报告失败行', async ({ page }) => {
  test.setTimeout(90_000)
  const fixture = await readFixture()
  const suffix = randomBytes(5).toString('hex')
  const csvProductName = `E2E CSV 商品 ${suffix}`
  const explicitUnitsName = `E2E CSV 显式包装数量 ${suffix}`
  const blankUnitsName = `E2E CSV 空包装数量 ${suffix}`
  const importPath = `/api/organizations/${fixture.organizationId}/catalog/import`
  const productsPath = `/api/organizations/${fixture.organizationId}/products`
  const content = [
    'name,skuName,prefix,packagingLengthMm,packagingWidthMm,packagingHeightMm,grossWeightG',
    `${csvProductName},默认规格,CS,120,80,50,300`,
    ',缺少名称,CS,120,80,50,300',
  ].join('\n')
  await signIn(page, fixture.admin)
  await page.getByRole('button', { name: '表格导入' }).click()
  await page.getByLabel('文件名').fill('e2e-catalog.csv')
  await page.getByLabel('CSV 内容').fill(content)
  const importResponse = page.waitForResponse((response) => (
    response.request().method() === 'POST'
    && response.url().endsWith(importPath)
  ))
  await page.getByRole('button', { name: '导入 CSV' }).click()
  const response = await importResponse
  expect(response.status()).toBe(201)
  // 先等待服务端完成真实导入请求，再核对每行结果反馈，避免只等待短暂 UI 状态。
  await expect(page.getByRole('alert')).toContainText('成功 1 行，失败 1 行')
  await expect(page.getByRole('alert')).toContainText('第 3 行：请填写必填字段。')
  await page.getByRole('button', { name: '返回商品主数据' }).click()
  await expect(page.getByRole('button', { name: csvProductName, exact: true })).toBeVisible()

  // 重试同一 CSV 后仍只有一个商品，详情从持久化数据读到正确包装数量。
  const headers = { origin: new URL(page.url()).origin }
  const retry = await page.request.post(importPath, { headers, data: { dataDomain: 'products', content }, timeout: e2eResponseTimeout })
  expect(retry.status()).toBe(201)
  expect(await retry.json()).toMatchObject({
    result: { successCount: 1, failedCount: 1, failedRows: [{ rowNumber: 3, code: 'catalog_required_field' }] },
  })
  const explicit = await page.request.post(importPath, {
    headers,
    timeout: e2eResponseTimeout,
    data: {
      dataDomain: 'products',
      content: [
        'name,skuName,packagingWidthMm,unitsPerPackage',
        `${explicitUnitsName},默认规格,80,6`,
        `${blankUnitsName},默认规格,80,`,
        `E2E 无效包装 ${suffix},默认规格,80,0`,
      ].join('\n'),
    },
  })
  expect(explicit.status()).toBe(201)
  expect(await explicit.json()).toMatchObject({
    result: { successCount: 2, failedCount: 1, failedRows: [{ rowNumber: 4, code: 'catalog_invalid_decimal' }] },
  })
  for (const { name, unitsPerPackage } of [
    { name: csvProductName, unitsPerPackage: '1.000000' },
    { name: explicitUnitsName, unitsPerPackage: '6.000000' },
    { name: blankUnitsName, unitsPerPackage: '1.000000' },
  ]) {
    const list = await page.request.get(productsPath, { params: { q: name } })
    expect(list.status()).toBe(200)
    const { products } = await list.json() as { products: Array<{ id: string }> }
    expect(products).toHaveLength(1)
    const detail = await page.request.get(`${productsPath}/${products[0].id}`)
    expect(detail.status()).toBe(200)
    expect(await detail.json()).toMatchObject({ bundle: { skus: [{ packaging: { widthMm: '80.000', unitsPerPackage } }] } })
  }

  // 切换到另一个页面再通过工作区页签返回，搜索条件应与原型一样保留。
  await page.getByLabel('搜索商品').fill(csvProductName)
  await page.getByRole('link', { name: '供应商主数据', exact: true }).click()
  await expect(page.getByRole('heading', { name: '供应商主数据' })).toBeVisible()
  await page.getByRole('navigation', { name: '主菜单' }).getByRole('link', { name: '商品主数据', exact: true }).click()
  await expect(page.getByLabel('搜索商品')).toHaveValue(csvProductName)
})

test('商品 API 创建和更新包装时使用同一默认数量并保留显式值', async ({ page, request }) => {
  test.setTimeout(60_000)
  const fixture = await readFixture()
  const name = `E2E API 包装数量 ${randomBytes(5).toString('hex')}`
  const productsPath = `/api/organizations/${fixture.organizationId}/products`
  const packaging = { grossWeightG: '300' }
  const skuWithDefaultUnits = { packaging, variantAttributes: { 数量: '默认' } }
  const skuWithExplicitUnits = {
    packaging: { ...packaging, unitsPerPackage: '8' },
    variantAttributes: { 数量: '自定义' },
  }
  const input = { name, skus: [skuWithDefaultUnits, skuWithExplicitUnits] }
  await signIn(page, fixture.admin)
  const headers = { origin: new URL(page.url()).origin }

  // 使用相同的有效数据检查未登录和跨组织请求均在服务端被拒绝。
  const unauthenticated = await request.post(productsPath, { headers, data: input })
  expect(unauthenticated.status()).toBe(401)
  const crossTenant = await page.request.post(`/api/organizations/${fixture.memberOrganizationId}/products`, { headers, data: input })
  expect(crossTenant.status()).toBe(403)

  const created = await page.request.post(productsPath, { headers, data: input })
  expect(created.status()).toBe(201)
  const { bundle } = await created.json() as { bundle: { product: { id: string }; skus: Array<{ id: string }> } }
  const detailPath = `${productsPath}/${bundle.product.id}`
  const createdDetail = await page.request.get(detailPath)
  expect(createdDetail.status()).toBe(200)
  expect(await createdDetail.json()).toMatchObject({ bundle: { skus: [
    { packaging: { unitsPerPackage: '1.000000' } },
    { packaging: { unitsPerPackage: '8.000000' } },
  ] } })

  // 在两个原有 SKU 之间交换默认值和显式值，验证更新确实保存了新的包装版本。
  const updated = await page.request.patch(detailPath, {
    headers,
    data: { name, skus: [
      { id: bundle.skus[0].id, ...skuWithExplicitUnits },
      { id: bundle.skus[1].id, ...skuWithDefaultUnits },
    ] },
  })
  expect(updated.status()).toBe(200)
  const updatedDetail = await page.request.get(detailPath)
  expect(updatedDetail.status()).toBe(200)
  expect(await updatedDetail.json()).toMatchObject({ bundle: { skus: [
    { packaging: { unitsPerPackage: '8.000000' } },
    { packaging: { unitsPerPackage: '1.000000' } },
  ] } })
})

test('Admin 创建供应商后成功提示显示真实编码并与列表一致', async ({ page }) => {
  const fixture = await readFixture()
  const suffix = randomBytes(5).toString('hex')
  const supplierName = `E2E 提示供应商 ${suffix}`

  await signIn(page, fixture.admin)
  await page.getByRole('link', { name: '供应商主数据', exact: true }).click()
  await page.getByRole('button', { name: '新建供应商' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('供应商名称').fill(supplierName)

  const createResponse = page.waitForResponse((response) => (
    response.request().method() === 'POST'
    && response.url().endsWith(`/api/organizations/${fixture.organizationId}/suppliers`)
  ))
  await dialog.getByRole('button', { name: '保存供应商' }).click()
  const response = await createResponse
  expect(response.status()).toBe(201)
  const payload = await response.json() as { bundle: { supplier: { supplier_code: string; name: string } } }
  const supplierCode = payload.bundle.supplier.supplier_code
  const configuredRules = await page.evaluate(async (organizationId) => (await fetch(`/api/organizations/${organizationId}/business-parameters/codes`)).json() as Promise<{ config: { supplierPrefix: string; year: string } }>, fixture.organizationId)
  expect(supplierCode).toMatch(new RegExp(`^${configuredRules.config.supplierPrefix}${configuredRules.config.year}\\d{6}$`))

  const supplierSuccessNotice = page.getByRole('region', { name: 'Notifications' }).getByText('供应商已创建，可点击右上角 × 关闭。')
  await expect(supplierSuccessNotice).toBeVisible()
  await expect(supplierSuccessNotice).not.toContainText('undefined')
  await dialog.getByRole('button', { name: '关闭' }).click()
  const supplierRow = page.getByRole('row').filter({ hasText: supplierName })
  await expect(supplierRow).toContainText(supplierCode)
})

test('业务参数按组织保存并用于新建编码，拒绝无效、旧版本和跨组织写入', async ({ page }) => {
  test.setTimeout(60_000)
  const fixture = await readFixture()
  const suffix = randomBytes(5).toString('hex')
  const productPrefix = uniquePrefix()
  const supplierPrefix = uniquePrefix()
  await signIn(page, fixture.admin)
  const settingsGroup = page.getByRole('button', { name: '设置', exact: true })
  if (await settingsGroup.getAttribute('aria-expanded') !== 'true') await settingsGroup.click()
  await page.getByRole('link', { name: '业务参数', exact: true }).click()
  const pageRoot = page.getByTestId('business-parameters-page')
  await expect(pageRoot.getByRole('heading', { name: '主数据编码规则' })).toBeVisible()
  await page.setViewportSize({ width: 1440, height: 900 })
  await expectBusinessParametersSaveFooter(pageRoot)
  await expect(pageRoot).toHaveCSS('max-width', 'none')
  await expect(pageRoot.locator('.business-parameters-card #business-code-title')).toHaveCSS('border-inline-start-width', '2px')
  await expect(pageRoot.locator('.business-code-detail-title').first()).toHaveCSS('font-weight', '400')
  await expect(pageRoot.locator('.business-code-note').first()).toHaveCSS('border-inline-start-width', '1px')
  await page.screenshot({ path: resolve(process.cwd(), 'test-results/business-parameters-1440.png') })
  for (const row of await pageRoot.locator('.business-code-row:not(.business-sku-row)').all()) {
    const trackTops = await row.evaluate((element) => ['.business-code-detail-title', '.business-code-detail-content', '.business-code-note'].map((selector) => {
      const tops = [...element.querySelectorAll(selector)].map((item) => item.getBoundingClientRect().top)
      return Math.max(...tops) - Math.min(...tops)
    }))
    expect(trackTops.every((difference) => difference < 1), `商品/供应商列的标题、值、说明纵向偏差：${JSON.stringify(trackTops)}`).toBe(true)
  }
  const skuStructure = pageRoot.locator('.business-sku-row .business-code-structure')
  await expect(skuStructure).toHaveCSS('flex-wrap', 'nowrap')
  const skuStructureOverflow = await skuStructure.evaluate((element) => element.scrollWidth > element.clientWidth)
  expect(skuStructureOverflow).toBe(false)
  const desktopOverflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)
  expect(desktopOverflow).toBe(false)
  await page.setViewportSize({ width: 390, height: 844 })
  await expect(skuStructure).toHaveCSS('flex-wrap', 'wrap')
  await expectBusinessParametersSaveFooter(pageRoot)
  const mobileOverflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)
  expect(mobileOverflow).toBe(false)
  await page.setViewportSize({ width: 1440, height: 900 })

  const initial = await page.evaluate(async (organizationId) => (await fetch(`/api/organizations/${organizationId}/business-parameters/codes`)).json() as Promise<{ config: { productPrefix: string; supplierPrefix: string; version: number } }>, fixture.organizationId)
  const invalid = await page.evaluate(async (organizationId) => {
    const response = await fetch(`/api/organizations/${organizationId}/business-parameters/codes`, {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ productPrefix: 'bad', supplierPrefix: 'QAS', version: 0 }),
    })
    return response.status
  }, fixture.organizationId)
  expect(invalid).toBe(400)
  const unknownField = await page.evaluate(async ({ organizationId, version }) => {
    const response = await fetch(`/api/organizations/${organizationId}/business-parameters/codes`, {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ productPrefix: 'QAA', supplierPrefix: 'QAB', version, userId: '00000000-0000-4000-8000-000000000000' }),
    })
    return response.status
  }, { organizationId: fixture.organizationId, version: initial.config.version })
  expect(unknownField).toBe(400)

  let releaseSaveResponse = () => {}
  let markSaveRequestStarted = () => {}
  const saveRequestStarted = new Promise<void>((resolve) => { markSaveRequestStarted = resolve })
  const releaseSave = new Promise<void>((resolve) => { releaseSaveResponse = resolve })
  await page.route('**/business-parameters/codes', async (route) => {
    if (route.request().method() !== 'PUT') {
      await route.continue()
      return
    }
    const response = await route.fetch()
    markSaveRequestStarted()
    await releaseSave
    await route.fulfill({ response })
  })
  const saveResponse = waitForApiResponse(page, 'PUT', `/api/organizations/${fixture.organizationId}/business-parameters/codes`)
  await page.getByLabel('商品编码前缀').fill(productPrefix)
  await page.getByLabel('供应商编码前缀').fill(supplierPrefix)
  await pageRoot.getByRole('button', { name: '保存配置' }).click()
  await saveRequestStarted
  try {
    await expect(pageRoot.getByRole('button', { name: '保存中…' })).toBeDisabled()
    await expectBusinessParametersSaveFooter(pageRoot)
  } finally {
    // 即使布局断言失败也释放受控响应，保留真实的几何失败原因而非后续响应超时。
    releaseSaveResponse()
  }
  expect((await saveResponse).status()).toBe(200)
  await expect(page.getByRole('region', { name: 'Notifications' }).getByText('业务参数已保存。')).toBeVisible()
  await page.unroute('**/business-parameters/codes')
  // 保存业务参数会确认 onboarding 的该步骤并返回工作台；经真实 API 回读验证持久化，避免把工作台路由误当成参数页 reload。
  await expect(page).toHaveURL(/#workbench$/)
  await expect(page.getByTestId('workbench-setup')).toBeVisible()
  const persistedConfig = await page.evaluate(async (organizationId) => {
    const response = await fetch(`/api/organizations/${organizationId}/business-parameters/codes`)
    return { status: response.status, body: await response.json() as { config?: { productPrefix?: string; supplierPrefix?: string } } }
  }, fixture.organizationId)
  expect(persistedConfig.status).toBe(200)
  expect(persistedConfig.body.config?.productPrefix).toBe(productPrefix)
  expect(persistedConfig.body.config?.supplierPrefix).toBe(supplierPrefix)

  const stale = await page.evaluate(async ({ organizationId, version }) => {
    const response = await fetch(`/api/organizations/${organizationId}/business-parameters/codes`, {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ productPrefix: 'OLD', supplierPrefix: 'OLD', version }),
    })
    return response.status
  }, { organizationId: fixture.organizationId, version: initial.config.version })
  expect(stale).toBe(409)
  const auditResult = await page.evaluate(async (organizationId) => {
    const activity = await fetch(`/api/organizations/${organizationId}/activity`).then((response) => response.json()) as { events?: Array<{ action: string }> }
    return activity.events?.some((event) => event.action === 'organization.master_data_code_rules_updated') ?? false
  }, fixture.organizationId)
  expect(auditResult).toBe(true)

  const generated = await page.evaluate(async ({ organizationId, suffix, productPrefix, supplierPrefix }) => {
    const productResponse = await fetch(`/api/organizations/${organizationId}/products`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: `E2E 参数商品 ${suffix}`, sourceKey: `e2e-business-code-product-${suffix}`, prefix: 'BAD', skus: [{}] }),
    })
    const product = await productResponse.json() as { bundle?: { product?: { id?: string; product_code?: string }; skus?: Array<{ id?: string; sku_code: string }> } }
    const updateResponse = await fetch(`/api/organizations/${organizationId}/products/${product.bundle?.product?.id}`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: `E2E 参数商品 ${suffix}`,
        skus: [{ id: product.bundle?.skus?.[0]?.id, variantAttributes: {} }],
        supplierOffers: [{ supplierName: `E2E 报价自动供应商 ${suffix}`, skuIndex: 0, unitPrice: '1.00', freight: '0', taxIncluded: true, deliveryDays: 3 }],
      }),
    })
    const autoSuppliersResponse = await fetch(`/api/organizations/${organizationId}/suppliers`)
    const autoSuppliers = await autoSuppliersResponse.json() as { suppliers?: Array<{ name: string; supplier_code: string }> }
    const autoSupplier = autoSuppliers.suppliers?.find((item) => item.name === `E2E 报价自动供应商 ${suffix}`)
    const supplierResponse = await fetch(`/api/organizations/${organizationId}/suppliers`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: `E2E 参数供应商 ${suffix}`, sourceKey: `e2e-business-code-supplier-${suffix}`, prefix: 'BAD' }),
    })
    const supplier = await supplierResponse.json() as { bundle?: { supplier?: { supplier_code?: string } } }
    return { productStatus: productResponse.status, product, updateStatus: updateResponse.status, autoSupplierCode: autoSupplier?.supplier_code, supplierStatus: supplierResponse.status, supplier, productPrefix, supplierPrefix }
  }, { organizationId: fixture.organizationId, suffix, productPrefix, supplierPrefix })
  expect(generated.productStatus).toBe(201)
  expect(generated.product.bundle?.product?.product_code).toMatch(new RegExp(`^${productPrefix}\\d{10}$`))
  expect(generated.product.bundle?.skus?.[0]?.sku_code).toBe(`${generated.product.bundle?.product?.product_code}-1`)
  expect(generated.updateStatus).toBe(200)
  expect(generated.autoSupplierCode).toMatch(new RegExp(`^${supplierPrefix}\\d{10}$`))
  expect(generated.supplierStatus).toBe(201)
  expect(generated.supplier.bundle?.supplier?.supplier_code).toMatch(new RegExp(`^${supplierPrefix}\\d{10}$`))

  const concurrentCodes = await page.evaluate(async ({ organizationId, suffix }) => {
    const createProduct = (index: number) => fetch(`/api/organizations/${organizationId}/products`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: `E2E 并发编码商品 ${suffix} ${index}`, sourceKey: `e2e-business-code-concurrent-product-${suffix}-${index}`, skus: [{}] }),
    }).then(async (response) => ({ status: response.status, code: (await response.json() as { bundle?: { product?: { product_code?: string } } }).bundle?.product?.product_code }))
    const createSupplier = (index: number) => fetch(`/api/organizations/${organizationId}/suppliers`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: `E2E 并发编码供应商 ${suffix} ${index}`, sourceKey: `e2e-business-code-concurrent-supplier-${suffix}-${index}` }),
    }).then(async (response) => ({ status: response.status, code: (await response.json() as { bundle?: { supplier?: { supplier_code?: string } } }).bundle?.supplier?.supplier_code }))
    return Promise.all([createProduct(1), createProduct(2), createSupplier(1), createSupplier(2)])
  }, { organizationId: fixture.organizationId, suffix })
  expect(concurrentCodes.map((item) => item.status)).toEqual([201, 201, 201, 201])
  expect(new Set(concurrentCodes.slice(0, 2).map((item) => item.code)).size).toBe(2)
  expect(new Set(concurrentCodes.slice(2).map((item) => item.code)).size).toBe(2)
  for (const [index, item] of concurrentCodes.entries()) {
    expect(item.code).toMatch(new RegExp(`^${index < 2 ? productPrefix : supplierPrefix}\\d{10}$`))
  }

  const restored = await page.evaluate(async ({ organizationId, original }) => {
    const latest = await fetch(`/api/organizations/${organizationId}/business-parameters/codes`).then((response) => response.json()) as { config: { version: number } }
    const restore = await fetch(`/api/organizations/${organizationId}/business-parameters/codes`, {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ productPrefix: original.productPrefix, supplierPrefix: original.supplierPrefix, version: latest.config.version }),
    })
    return restore.status
  }, { organizationId: fixture.organizationId, original: { productPrefix: initial.config.productPrefix, supplierPrefix: initial.config.supplierPrefix } })
  expect(restored).toBe(200)
  const persistedProductCode = await page.evaluate(async ({ organizationId, productId }) => {
    const response = await fetch(`/api/organizations/${organizationId}/products/${productId}`)
    return (await response.json() as { bundle?: { product?: { product_code?: string } } }).bundle?.product?.product_code
  }, { organizationId: fixture.organizationId, productId: generated.product.bundle?.product?.id })
  expect(persistedProductCode).toBe(generated.product.bundle?.product?.product_code)
})

test('换前缀后商品与供应商序号跨前缀连续，换回旧前缀继续递增', async ({ page }) => {
  test.setTimeout(60_000)
  const fixture = await readFixture()
  const suffix = randomBytes(5).toString('hex')
  // 两对互不相同的唯一前缀，覆盖“换到未使用前缀”与“换回旧前缀”两条路径。
  const firstProductPrefix = uniquePrefix()
  const firstSupplierPrefix = uniquePrefix()
  const secondProductPrefix = uniquePrefix()
  const secondSupplierPrefix = uniquePrefix()
  await signIn(page, fixture.admin)

  /** 读取当前版本后保存新前缀，返回服务端响应状态。 */
  const updatePrefixes = async (productPrefix: string, supplierPrefix: string) => {
    return await page.evaluate(async ({ organizationId, productPrefix, supplierPrefix }) => {
      const current = await fetch(`/api/organizations/${organizationId}/business-parameters/codes`)
        .then((response) => response.json()) as { config: { productPrefix: string; supplierPrefix: string; version: number } }
      const response = await fetch(`/api/organizations/${organizationId}/business-parameters/codes`, {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ productPrefix, supplierPrefix, version: current.config.version }),
      })
      return { status: response.status, config: current.config }
    }, { organizationId: fixture.organizationId, productPrefix, supplierPrefix })
  }

  const createProduct = async (name: string, sourceKey: string) => {
    return await page.evaluate(async ({ organizationId, name, sourceKey }) => {
      const response = await fetch(`/api/organizations/${organizationId}/products`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name, sourceKey, skus: [{}] }),
      })
      return { status: response.status, code: (await response.json() as { bundle?: { product?: { id?: string; product_code?: string } } }).bundle?.product }
    }, { organizationId: fixture.organizationId, name, sourceKey })
  }
  const createSupplier = async (name: string, sourceKey: string) => {
    return await page.evaluate(async ({ organizationId, name, sourceKey }) => {
      const response = await fetch(`/api/organizations/${organizationId}/suppliers`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name, sourceKey }),
      })
      return { status: response.status, code: (await response.json() as { bundle?: { supplier?: { supplier_code?: string } } }).bundle?.supplier?.supplier_code }
    }, { organizationId: fixture.organizationId, name, sourceKey })
  }

  // 第一步：使用第一对前缀创建首批商品与供应商，得到该组织该期间的首个序号。
  const initial = await updatePrefixes(firstProductPrefix, firstSupplierPrefix)
  expect(initial.status).toBe(200)
  const firstProduct = await createProduct(`E2E 换前缀商品 A ${suffix}`, `e2e-prefix-sequence-product-a-${suffix}`)
  const firstSupplier = await createSupplier(`E2E 换前缀供应商 A ${suffix}`, `e2e-prefix-sequence-supplier-a-${suffix}`)
  expect(firstProduct.status).toBe(201)
  expect(firstSupplier.status).toBe(201)
  expect(firstProduct.code?.product_code).toMatch(new RegExp(`^${firstProductPrefix}\\d{10}$`))
  expect(firstSupplier.code).toMatch(new RegExp(`^${firstSupplierPrefix}\\d{10}$`))
  // 年月与年份取自服务端返回的编码尾部，避免客户端时钟跨月/跨年边界误判。
  const yearMonth = firstProduct.code?.product_code?.slice(-10, -4) ?? ''
  const year = firstSupplier.code?.slice(-10, -6) ?? ''
  // 同组织同月/同年内此前可能已有其他用例创建的编码，因此断言相对连续而非绝对序号。
  const firstProductSequence = Number(firstProduct.code?.product_code?.slice(-4) ?? '0')
  const firstSupplierSequence = Number(firstSupplier.code?.slice(-6) ?? '0')

  // 第二步：换到未使用前缀后，序号应接续同期间最大序号，而不是从 0001 重新开始。
  expect((await updatePrefixes(secondProductPrefix, secondSupplierPrefix)).status).toBe(200)
  const secondProduct = await createProduct(`E2E 换前缀商品 B ${suffix}`, `e2e-prefix-sequence-product-b-${suffix}`)
  const secondSupplier = await createSupplier(`E2E 换前缀供应商 B ${suffix}`, `e2e-prefix-sequence-supplier-b-${suffix}`)
  expect(secondProduct.status).toBe(201)
  expect(secondSupplier.status).toBe(201)
  expect(secondProduct.code?.product_code).toBe(`${secondProductPrefix}${yearMonth}${String(firstProductSequence + 1).padStart(4, '0')}`)
  expect(secondSupplier.code).toBe(`${secondSupplierPrefix}${year}${String(firstSupplierSequence + 1).padStart(6, '0')}`)

  // 第三步：换回旧前缀后，序号仍按组织期间连续递增。
  expect((await updatePrefixes(firstProductPrefix, firstSupplierPrefix)).status).toBe(200)
  const thirdProduct = await createProduct(`E2E 换前缀商品 C ${suffix}`, `e2e-prefix-sequence-product-c-${suffix}`)
  const thirdSupplier = await createSupplier(`E2E 换前缀供应商 C ${suffix}`, `e2e-prefix-sequence-supplier-c-${suffix}`)
  expect(thirdProduct.status).toBe(201)
  expect(thirdSupplier.status).toBe(201)
  expect(thirdProduct.code?.product_code).toBe(`${firstProductPrefix}${yearMonth}${String(firstProductSequence + 2).padStart(4, '0')}`)
  expect(thirdSupplier.code).toBe(`${firstSupplierPrefix}${year}${String(firstSupplierSequence + 2).padStart(6, '0')}`)

  // 已分配编码不改写：换前缀后首次创建的商品编码保持不变。
  const persistedProductCode = await page.evaluate(async ({ organizationId, productId }) => {
    const response = await fetch(`/api/organizations/${organizationId}/products/${productId}`)
    return (await response.json() as { bundle?: { product?: { product_code?: string } } }).bundle?.product?.product_code
  }, { organizationId: fixture.organizationId, productId: firstProduct.code?.id })
  expect(persistedProductCode).toBe(firstProduct.code?.product_code)

  // 结束后恢复初始前缀，避免影响后续用例的编码断言。
  expect((await updatePrefixes(initial.config.productPrefix, initial.config.supplierPrefix)).status).toBe(200)
})

test('Member 可只读业务参数，不能修改且不能跨组织读取', async ({ page }) => {
  const fixture = await readFixture()
  await signIn(page, fixture.member)
  const settingsGroup = page.getByRole('button', { name: '设置', exact: true })
  if (await settingsGroup.getAttribute('aria-expanded') !== 'true') await settingsGroup.click()
  await page.getByRole('link', { name: '业务参数', exact: true }).click()
  const pageRoot = page.getByTestId('business-parameters-page')
  await expect(page.getByLabel('商品编码前缀')).toBeDisabled()
  await expect(pageRoot.getByRole('button', { name: '保存配置' })).toBeDisabled()
  await expectBusinessParametersSaveFooter(pageRoot)
  const results = await page.evaluate(async ({ organizationId, otherOrganizationId }) => {
    const forbiddenUpdate = await fetch(`/api/organizations/${organizationId}/business-parameters/codes`, {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ productPrefix: 'MMA', supplierPrefix: 'MMS', version: 0 }),
    })
    const crossOrganizationRead = await fetch(`/api/organizations/${otherOrganizationId}/business-parameters/codes`)
    return { update: forbiddenUpdate.status, crossRead: crossOrganizationRead.status }
  }, { organizationId: fixture.organizationId, otherOrganizationId: '00000000-0000-4000-8000-000000000000' })
  expect(results.update).toBe(403)
  expect(results.crossRead).toBe(403)
})

test('业务参数保存栏在加载和读取失败状态仍位于页面内容之后并保持右对齐', async ({ page }) => {
  const fixture = await readFixture()
  await signIn(page, fixture.admin)
  let releaseFirstRequest = () => {}
  let markFirstRequestStarted = () => {}
  const firstRequestStarted = new Promise<void>((resolve) => { markFirstRequestStarted = resolve })
  const release = new Promise<void>((resolve) => { releaseFirstRequest = resolve })
  let requestCount = 0
  await page.route('**/business-parameters/codes', async (route) => {
    requestCount += 1
    if (requestCount === 1) {
      markFirstRequestStarted()
      await release
    }
    await route.abort()
  })
  const settingsGroup = page.getByRole('button', { name: '设置', exact: true })
  if (await settingsGroup.getAttribute('aria-expanded') !== 'true') await settingsGroup.click()
  await page.getByRole('link', { name: '业务参数', exact: true }).click()
  const pageRoot = page.getByTestId('business-parameters-page')
  await firstRequestStarted
  await expect(pageRoot.getByText('正在读取业务参数…')).toBeVisible()
  await expect(pageRoot.getByRole('button', { name: '保存配置' })).toBeDisabled()
  await expectBusinessParametersSaveFooter(pageRoot)

  releaseFirstRequest()
  await expect(pageRoot.getByText('业务参数暂时无法读取。')).toBeVisible()
  await expect(pageRoot.getByRole('button', { name: '重新读取' })).toBeVisible()
  await expect(pageRoot.getByRole('button', { name: '保存配置' })).toBeDisabled()
  await expectBusinessParametersSaveFooter(pageRoot)
})

test('同一供应商可为多个商品 SKU 创建未填写供应商货号的报价', async ({ page }) => {
  const fixture = await readFixture()
  const suffix = randomBytes(5).toString('hex')
  const sourceKey = `e2e-optional-supplier-sku-${suffix}`

  await signIn(page, fixture.admin)
  const created = await page.evaluate(async ({ organizationId, sourceKey, suffix }) => {
    const response = await fetch(`/api/organizations/${organizationId}/products`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sourceKey,
        name: `E2E 多 SKU 空供应商货号 ${suffix}`,
        skus: [
          { variantAttributes: { 颜色: '红色' } },
          { variantAttributes: { 颜色: '黑色' } },
        ],
        supplierOffers: [
          { supplierName: `E2E 多 SKU 供应商 ${suffix}`, skuIndex: 0, supplierSkuCode: '', unitPrice: '18.50', freight: '0', taxIncluded: false, taxRatePercent: '13', deliveryDays: 7 },
          { supplierName: `E2E 多 SKU 供应商 ${suffix}`, skuIndex: 1, supplierSkuCode: '', unitPrice: '18.50', freight: '0', taxIncluded: false, taxRatePercent: '13', deliveryDays: 7 },
        ],
      }),
    })
    return { status: response.status, payload: await response.json() as { bundle?: { product?: { id?: string }; skus?: unknown[] } } }
  }, { organizationId: fixture.organizationId, sourceKey, suffix })

  expect(created.status).toBe(201)
  expect(created.payload.bundle?.skus).toHaveLength(2)
  const productId = created.payload.bundle?.product?.id
  expect(productId).toBeTruthy()
  const detail = await page.evaluate(async ({ organizationId, productId }) => {
    const response = await fetch(`/api/organizations/${organizationId}/products/${productId}`)
    return {
      status: response.status,
      payload: await response.json() as {
        bundle?: {
          skus?: Array<{ id: string }>
          offers?: Array<{
            supplier_sku_id: string; sku_id: string; supplier_name: string; supplier_sku_code: string | null
            product_url: string | null; unit_price: string; price_tax_mode: string; tax_rate_percent: string | null
            lead_time_min_days: number | null; logistics_charge: string | null; offer_version: number
          }>
        }
      },
    }
  }, { organizationId: fixture.organizationId, productId })
  expect(detail.status).toBe(200)
  expect(detail.payload.bundle?.offers).toHaveLength(2)
  const currentOffers = detail.payload.bundle!.offers!
  const skuIds = detail.payload.bundle!.skus!.map((sku) => sku.id)
  const targetSupplierSkuId = currentOffers[0].supplier_sku_id
  const updated = await page.evaluate(async ({ organizationId, productId, currentOffers, skuIds, targetSupplierSkuId }) => {
    const response = await fetch(`/api/organizations/${organizationId}/products/${productId}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        supplierOffers: currentOffers.map((offer) => ({
          supplierName: offer.supplier_name,
          supplierSkuCode: offer.supplier_sku_code ?? '',
          skuIndex: skuIds.indexOf(offer.sku_id),
          supplierUrl: offer.product_url ?? '',
          unitPrice: offer.supplier_sku_id === targetSupplierSkuId ? '21.75' : offer.unit_price,
          freight: offer.logistics_charge ?? '0',
          taxIncluded: offer.price_tax_mode === 'inclusive',
          taxRatePercent: offer.tax_rate_percent ?? '',
          deliveryDays: offer.lead_time_min_days,
        })),
      }),
    })
    return { status: response.status, payload: await response.json() as { bundle?: { offers?: Array<{ supplier_sku_id: string; offer_version: number }> } } }
  }, { organizationId: fixture.organizationId, productId, currentOffers, skuIds, targetSupplierSkuId })
  expect(updated.status).toBe(200)
  // 只修改其中一个 SKU 的报价时，另一个报价保持原版本。
  expect(updated.payload.bundle?.offers?.map((offer) => [offer.supplier_sku_id, offer.offer_version])).toEqual(expect.arrayContaining([
    [targetSupplierSkuId, 2],
    [currentOffers.find((offer) => offer.supplier_sku_id !== targetSupplierSkuId)!.supplier_sku_id, 1],
  ]))
})

test('商品变体摘要按实际列宽最多显示两行并汇总省略数量', async ({ page }) => {
  test.setTimeout(120_000)
  const fixture = await readFixture()
  const suffix = randomBytes(5).toString('hex')
  const productName = `E2E 变体摘要 ${suffix}`
  const fewVariantName = `E2E 少变体摘要 ${suffix}`

  await signIn(page, fixture.admin)
  const created = await page.evaluate(async ({ organizationId, productName, suffix }) => {
    const response = await fetch(`/api/organizations/${organizationId}/products`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: productName,
        sourceKey: `e2e-variant-summary-${suffix}`,
        categoryId: '家居收纳',
        brand: 'E2E',
        lengthMm: '120',
        widthMm: '80',
        heightMm: '50',
        netWeightG: '850',
        skus: [
          { variantAttributes: { 颜色: '深空灰配浅米色第一组合', 大小: '超大号' } },
          { variantAttributes: { 颜色: '樱花粉配深蓝色第二组合', 大小: '超大号' } },
          { variantAttributes: { 颜色: '森林绿配亮黄色第三组合', 大小: '加大号' } },
          { variantAttributes: { 颜色: '曜石黑配珍珠白第四组合', 大小: '加大号' } },
          { variantAttributes: { 颜色: '云雾灰配玫瑰金第五组合', 大小: '标准号' } },
          { variantAttributes: { 颜色: '海洋蓝配珊瑚橙第六组合', 大小: '标准号' } },
          { variantAttributes: { 颜色: '琥珀棕配薄荷绿第七组合', 大小: '小号' } },
          { variantAttributes: { 颜色: '极光紫配柠檬黄第八组合', 大小: '小号' } },
        ],
      }),
    })
    return { status: response.status, payload: await response.json() as { bundle?: { product?: { product_code?: string } } } }
  }, { organizationId: fixture.organizationId, productName, suffix })
  expect(created.status).toBe(201)
  const fewVariants = await page.evaluate(async ({ organizationId, fewVariantName, suffix }) => {
    const response = await fetch(`/api/organizations/${organizationId}/products`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: fewVariantName,
        sourceKey: `e2e-few-variant-summary-${suffix}`,
        skus: [{ variantAttributes: {} }],
      }),
    })
    return response.status
  }, { organizationId: fixture.organizationId, fewVariantName, suffix })
  expect(fewVariants).toBe(201)

  await page.getByLabel('搜索商品').fill(productName)
  await expect(page.getByText('正在读取商品…')).not.toBeVisible({ timeout: 15_000 })
  const productRow = page.getByRole('row').filter({ has: page.getByRole('button', { name: productName, exact: true }) })
  const summaryCell = productRow.getByRole('cell').nth(2).locator('.product-variant-summary')

  /** 文本节点可能自然折行；按 Range 的实际矩形统计视觉行数，而不是按换行符计数。 */
  async function visualLines(viewportWidth: number) {
    await page.setViewportSize({ width: viewportWidth, height: 900 })
    await expect.poll(() => summaryCell.evaluate((element) => element.clientWidth)).toBeGreaterThan(0)
    await expect.poll(() => summaryCell.getAttribute('data-omitted-count')).not.toBeNull()
    return summaryCell.evaluate((element) => {
      const range = document.createRange()
      range.selectNodeContents(element)
      const tops = [...range.getClientRects()].filter((rect) => rect.width > 0).map((rect) => Math.round(rect.top))
      return { count: new Set(tops).size, text: element.textContent ?? '', omitted: Number(element.dataset.omittedCount ?? 0) }
    })
  }

  for (const width of [1440, 390]) {
    const layout = await visualLines(width)
    expect(layout.count, `${width}px 下变体摘要最多两行`).toBeLessThanOrEqual(2)
    expect(layout.text).toMatch(/\+ \d+ 个变体/)
    expect(layout.omitted).toBeGreaterThan(0)
    expect(layout.text).not.toContain('未命名变体')
  }

  // 少量变体仍完整展示，不因为多 SKU 就强行生成省略提示。
  await searchProducts(page, fixture.organizationId, fewVariantName)
  const fewVariantsRow = page.getByRole('row').filter({ has: page.getByRole('button', { name: fewVariantName, exact: true }) })
  const fewVariantsSummary = fewVariantsRow.getByRole('cell').nth(2).locator('.product-variant-summary')
  await expect(fewVariantsSummary).toHaveText('默认')
  await expect(fewVariantsSummary).toHaveAttribute('data-omitted-count', '0')
})

test('商品规格行与 SKU 生成保持规格值同步', async ({ page }) => {
  test.setTimeout(60_000)
  const fixture = await readFixture()
  const productName = `E2E 规格同步 ${randomBytes(5).toString('hex')}`

  await signIn(page, fixture.admin)
  await page.setViewportSize({ width: 1440, height: 900 })
  const dialog = await openProductDialog(page, fixture.organizationId)
  await dialog.getByLabel('商品名称').fill(productName)
  await dialog.getByRole('button', { name: '保存并下一步' }).click()
  await expect(dialog.getByText('商品规格（最多两种）')).toBeVisible()
  await dialog.getByRole('button', { name: '添加规格' }).click()

  const specRow = dialog.locator('.product-spec-row')
  await expect(specRow).toHaveCount(1)
  const attributeName = specRow.getByRole('combobox', { name: '规格名称' })
  await attributeName.click()
  await page.getByRole('option', { name: '颜色' }).click()
  await specRow.getByLabel('规格值').fill('白色')
  await specRow.getByRole('button', { name: '添加', exact: true }).click()
  await specRow.getByLabel('规格值').fill('黑色')
  await specRow.getByRole('button', { name: '添加', exact: true }).click()

  await expect(dialog.locator('.product-value-chip')).toHaveCount(2)
  await expect(dialog.locator('.product-spec-remove')).toBeVisible()
  const removeButtonBox = await dialog.locator('.product-spec-remove').boundingBox()
  const valueInputBox = await specRow.getByLabel('规格值').boundingBox()
  expect(removeButtonBox).not.toBeNull()
  expect(valueInputBox).not.toBeNull()
  const removeButtonIsSeparate = removeButtonBox!.x + removeButtonBox!.width <= valueInputBox!.x
    || removeButtonBox!.x >= valueInputBox!.x + valueInputBox!.width
    || removeButtonBox!.y + removeButtonBox!.height <= valueInputBox!.y
    || removeButtonBox!.y >= valueInputBox!.y + valueInputBox!.height
  expect(removeButtonIsSeparate).toBe(true)

  const headingNoteStyle = await dialog.getByText('（最多两种）').evaluate((element: HTMLElement) => {
    const computed = getComputedStyle(element)
    const tokenProbe = document.createElement('span')
    tokenProbe.style.color = 'var(--muted-foreground)'
    document.body.appendChild(tokenProbe)
    const tokenColor = getComputedStyle(tokenProbe).color
    tokenProbe.remove()
    return { fontSize: computed.fontSize, fontWeight: computed.fontWeight, color: computed.color, tokenColor }
  })
  expect(headingNoteStyle.fontSize).toBe('12px')
  expect(headingNoteStyle.fontWeight).toBe('400')
  expect(headingNoteStyle.color).toBe(headingNoteStyle.tokenColor)

  const chipRadius = await dialog.locator('.product-value-chip').first().evaluate((element: HTMLElement) => getComputedStyle(element).borderRadius)
  expect(chipRadius).toBe('12px')
  await expect(dialog.locator('.product-sku-packaging-field small')).toHaveCount(0)
  const packagingInput = dialog.locator('.product-sku-packaging-field input').first()
  const packagingInputWidth = Number.parseFloat(await packagingInput.evaluate((element: HTMLElement) => getComputedStyle(element).width))
  expect(packagingInputWidth).toBeGreaterThanOrEqual(88)
  expect(packagingInputWidth).toBeLessThanOrEqual(110)
  await expect(packagingInput.locator('xpath=ancestor::*[@data-slot="input-group"]').getByText('mm')).toBeVisible()
  await expect(packagingInput).toHaveCSS('text-align', 'right')

  await dialog.getByRole('button', { name: '生成 SKU 组合' }).click()
  await expect(dialog.getByRole('cell', { name: '颜色--白色' })).toBeVisible()
  await expect(dialog.getByRole('cell', { name: '颜色--黑色' })).toBeVisible()
  await expect(dialog.locator('.product-packaging-table tbody tr').last()).toHaveCSS('border-bottom-width', '1px')
  await expect(page.getByRole('region', { name: 'Notifications' }).getByText('规格值有变更，请重新生成 SKU 组合。')).not.toBeVisible()
})

test('商品向导的数值输入支持键入、末位删除和清空', async ({ page }) => {
  test.setTimeout(60_000)
  const fixture = await readFixture()
  const productName = `E2E 数值编辑 ${randomBytes(5).toString('hex')}`

  await signIn(page, fixture.admin)
  await page.setViewportSize({ width: 1440, height: 900 })
  const dialog = await openProductDialog(page, fixture.organizationId)
  await dialog.getByLabel('商品名称').fill(productName)

  // 商品净尺寸与 SKU 包装尺寸都使用聚焦态原始文本，末位删除不能被格式化覆盖。
  const productLength = dialog.getByLabel('长')
  await productLength.fill('32')
  await productLength.press('End')
  await productLength.press('Backspace')
  await expect(productLength).toHaveValue('3')
  await dialog.getByRole('button', { name: '保存并下一步' }).click()
  const packageLength = dialog.getByLabel('包装长 1')
  await packageLength.fill('32')
  await packageLength.press('End')
  await packageLength.press('Backspace')
  await expect(packageLength).toHaveValue('3')
  await dialog.getByRole('button', { name: '保存并下一步' }).click()

  await dialog.getByRole('button', { name: '添加供应商' }).click()
  const unitPrice = dialog.getByLabel('商品单价', { exact: true })
  const globalInputFontSize = await unitPrice.evaluate((element: HTMLElement) => getComputedStyle(element).fontSize)
  const supplierSku = dialog.getByLabel('供货SKU')
  await supplierSku.click()
  // 紧凑输入器为 12px；下拉菜单项继续使用 COSS 默认字号。
  expect(globalInputFontSize).toBe('12px')
  await expect(page.locator('[data-slot="select-popup"] [data-slot="select-item"]').first()).toHaveCSS('font-size', '14px')
  await supplierSku.press('Escape')
  const unitPriceGroup = unitPrice.locator('xpath=ancestor::*[@data-slot="input-group"]')
  await expect(unitPriceGroup).toHaveCSS('width', '88px')
  await expect(unitPriceGroup.getByText('¥')).toBeVisible()
  await unitPrice.fill('32')
  await unitPrice.press('End')
  await unitPrice.press('Backspace')
  await expect(unitPrice).toHaveValue('3')
  await dialog.getByLabel('商品链接').click()
  await expect(unitPrice).toHaveValue('3.00')
  await unitPrice.click()
  await unitPrice.fill('32')
  const selectAllShortcut = process.platform === 'darwin' ? 'Meta+A' : 'Control+A'
  await unitPrice.press(selectAllShortcut)
  await unitPrice.press('Backspace')
  await expect(unitPrice).toHaveValue('')

  const freight = dialog.getByLabel('运费', { exact: true })
  const freightGroup = freight.locator('xpath=ancestor::*[@data-slot="input-group"]')
  await expect(freightGroup).toHaveCSS('width', '88px')
  await expect(freightGroup.getByText('¥')).toBeVisible()
  await freight.fill('32')
  await freight.press('End')
  await freight.press('Backspace')
  await expect(freight).toHaveValue('3')
  await dialog.getByLabel('商品链接').click()
  await expect(freight).toHaveValue('3.00')

  const taxRate = dialog.getByLabel('税点', { exact: true })
  const taxRateGroup = taxRate.locator('xpath=ancestor::*[@data-slot="input-group"]')
  await expect(taxRateGroup).toHaveCSS('width', '88px')
  await expect(taxRateGroup.getByText('%')).toBeVisible()
  await taxRate.fill('13.5')
  await taxRate.press('End')
  await taxRate.press('Backspace')
  await expect(taxRate).toHaveValue('13')
  await taxRate.press(selectAllShortcut)
  await taxRate.press('Backspace')
  await expect(taxRate).toHaveValue('')

  const deliveryDays = dialog.getByLabel('预计交期')
  const deliveryGroup = deliveryDays.locator('xpath=ancestor::*[@data-slot="input-group"]')
  await expect(deliveryGroup).toHaveCSS('width', '68px')
  await expect(deliveryGroup.getByText('天')).toBeVisible()
  await expect(deliveryGroup.getByText('天')).toHaveCSS('font-size', globalInputFontSize)
  await deliveryDays.fill('32')
  await deliveryDays.press('End')
  await deliveryDays.press('Backspace')
  await expect(deliveryDays).toHaveValue('3')

  const taxMode = dialog.getByLabel('是否含税')
  await expect(taxMode).toHaveCSS('width', '88px')
  const supplierUrl = dialog.getByLabel('商品链接')
  const standardInputHeight = await supplierUrl.locator('xpath=ancestor::*[@data-slot="input-control"]').evaluate((element: HTMLElement) => element.getBoundingClientRect().height)
  for (const fieldGroup of [unitPriceGroup, freightGroup, taxRateGroup, deliveryGroup]) {
    const fieldHeight = await fieldGroup.evaluate((element: HTMLElement) => element.getBoundingClientRect().height)
    expect(fieldHeight).toBe(standardInputHeight)
  }
  expect(await taxMode.evaluate((element: HTMLElement) => element.getBoundingClientRect().height)).toBe(standardInputHeight)
  const initialUrlWidth = await supplierUrl.evaluate((element: HTMLElement) => element.getBoundingClientRect().width)
  await supplierUrl.fill(`https://example.com/${'long-content-'.repeat(24)}`)
  const longUrlWidth = await supplierUrl.evaluate((element: HTMLElement) => element.getBoundingClientRect().width)
  expect(Math.abs(longUrlWidth - initialUrlWidth)).toBeLessThan(1)
  await expect(unitPriceGroup).toHaveCSS('width', '88px')
  await expect(freightGroup).toHaveCSS('width', '88px')
  await expect(taxRateGroup).toHaveCSS('width', '88px')
  await expect(deliveryGroup).toHaveCSS('width', '68px')
})
