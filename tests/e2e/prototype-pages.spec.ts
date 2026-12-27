import { expect, test } from '@playwright/test'

test('prototype pages stay navigable and the product form keeps its draft', async ({ page }) => {
  await page.goto('/prototype.html')

  // 原型和正式应用共用 COSS 主题入口，检查 html 根节点最终生效的正文字体优先使用 Onest。
  await expect.poll(async () => page.locator('html').evaluate((element) => getComputedStyle(element).fontFamily)).toContain('Onest')
  // 原型与正式应用复用 Web 公共目录的品牌素材，避免通过仓库文档路径引用导致预览断图。
  await expect.poll(async () => page.locator('.prototype-brand-mark').evaluate((image) => image instanceof HTMLImageElement && image.complete && image.naturalWidth > 0)).toBe(true)
  await expect.poll(async () => page.locator('.prototype-brand-word img').evaluate((image) => image instanceof HTMLImageElement && image.complete && image.naturalWidth > 0)).toBe(true)
  await expect(page.getByRole('tabpanel', { name: '工作台' })).toBeVisible()
  await page.getByRole('button', { name: '主数据管理' }).click()

  await page.getByRole('link', { name: '商品主数据' }).click()
  await expect(page.getByRole('table')).toBeVisible()
  const createProductButton = page.getByRole('button', { name: '新建商品' })
  await expect(createProductButton).toBeVisible()
  await expect(createProductButton).toHaveCSS('height', '36px')
  await expect(page.getByRole('button', { name: '上一页' })).toHaveCSS('height', '36px')
  await expect(page.locator('#product-search')).toHaveCSS('height', '34px')
  await expect(page.locator('#product-search')).toHaveAttribute('placeholder', '搜索商品编码、名称、条码或外部商品编码')
  await expect(page.getByRole('columnheader', { name: '商品名称', exact: true })).toBeVisible()
  await expect(page.getByRole('columnheader', { name: '商品规格', exact: true })).toBeVisible()
  await expect(page.getByRole('columnheader', { name: '商品', exact: true })).toHaveCount(0)
  await expect(page.getByRole('columnheader', { name: '产品规格', exact: true })).toHaveCount(0)
  await expect(page.getByRole('columnheader', { name: '商品编码', exact: true })).toBeVisible()
  await expect(page.getByRole('columnheader', { name: '内部编码', exact: true })).toHaveCount(0)
  await expect.poll(async () => page.locator('.prototype-product-table tbody td:nth-child(3) .prototype-variant-summary').first().evaluate((element) => Number.parseFloat(getComputedStyle(element).lineHeight))).toBeGreaterThan(20)

  const variantSummaryCheck = async (width: number) => {
    await page.setViewportSize({ width, height: 900 })
    return page.locator('.prototype-product-table tbody tr').first().locator('td:nth-child(3) .prototype-variant-summary').evaluate((element) => {
      const range = document.createRange()
      range.selectNodeContents(element)
      const lineTops = new Set([...range.getClientRects()].filter((rect) => rect.width > 0).map((rect) => Math.round(rect.top)))
      return { lines: lineTops.size, text: element.textContent ?? '', omitted: Number(element.dataset.omittedCount ?? 0), width: element.clientWidth }
    })
  }
  for (const width of [1440, 390]) {
    const layout = await variantSummaryCheck(width)
    expect(layout.width).toBeGreaterThan(0)
    expect(layout.lines).toBeLessThanOrEqual(2)
    expect(layout.text).toMatch(/\+ \d+ 个变体/)
    expect(layout.omitted).toBeGreaterThan(0)
  }
  await page.setViewportSize({ width: 1440, height: 900 })

  await page.getByRole('button', { name: '新建商品' }).click()
  const productDialog = page.getByRole('dialog')
  await expect(productDialog.getByRole('heading', { name: '新建商品' })).toBeVisible()
  // 商品图片表单继承 COSS 的 Onest 无衬线字体栈，不应回退为等宽字体。
  await expect(productDialog.locator('.prototype-product-images-field')).toHaveCSS('font-family', /Onest/)
  await expect(productDialog.locator('.prototype-field-label-icon').first()).toHaveCSS('display', 'none')
  await expect(productDialog.getByLabel('商品名称')).toHaveCSS('height', '34px')
  // 商品图片标题为 16px，进度说明遵循 COSS 字段说明的 12px 层级。
  const imageCount = productDialog.locator('.prototype-product-images-heading > span + span')
  await expect(imageCount).toHaveCSS('font-size', '12px')
  await expect(imageCount).toHaveCSS('line-height', '18px')
  // 新建商品空表单中，商品信息步骤保持空心；默认 SKU 无需配置规格，因此第二步可显示为完成态。
  const productName = productDialog.getByLabel('商品名称')
  const firstStepNumber = productDialog.locator('.prototype-wizard-step-number').nth(0)
  const secondStepNumber = productDialog.locator('.prototype-wizard-step-number').nth(1)
  await expect(firstStepNumber).toHaveClass(/is-incomplete/)
  await expect(secondStepNumber).toHaveClass(/is-complete/)
  await expect(firstStepNumber).not.toHaveClass(/is-complete/)
  await productName.fill('原型步骤状态检查商品')
  await expect(firstStepNumber).toHaveClass(/is-complete/)
  await expect(secondStepNumber).toHaveClass(/is-complete/)
  const draftNote = productDialog.locator('.prototype-dialog-footer > .prototype-muted')
  await expect(draftNote).toHaveCSS('font-size', '12px')
  await expect(draftNote).toHaveCSS('line-height', '18px')
  const description = productDialog.getByLabel('商品描述')
  await description.fill('端到端回归：商品描述草稿')
  await expect.poll(async () => page.evaluate(() => {
    const draft = JSON.parse(localStorage.getItem('sellyond.prototype.product-draft.v1') ?? '{}') as { productDescription?: string }
    return draft.productDescription
  })).toBe('端到端回归：商品描述草稿')
  await productDialog.getByRole('button', { name: 'Close' }).click()
  await expect(productDialog).toHaveCount(0)

  await page.getByRole('link', { name: '供应商主数据' }).click()
  await expect(page.getByRole('button', { name: '新建供应商' })).toBeVisible()
  await expect(page.getByRole('columnheader', { name: '供应商编码' })).toBeVisible()

  await page.getByRole('link', { name: '店铺主数据' }).click()
  await expect(page.getByRole('heading', { name: 'Listing 映射' })).toBeVisible()

  await page.getByRole('link', { name: '表格导入' }).click()
  await expect(page.getByText('选择 CSV 或 XLSX 文件', { exact: true })).toBeVisible()

  await page.getByRole('button', { name: '设置' }).click()
  await page.getByRole('link', { name: '业务参数' }).click()
  await expect(page.getByText('主数据编码规则', { exact: true })).toBeVisible()

  await page.getByRole('link', { name: '组织资料' }).click()
  await expect(page.getByText('组织基本资料', { exact: true })).toBeVisible()

  await page.getByRole('link', { name: '成员设置' }).click()
  await expect(page.getByRole('columnheader', { name: '组织角色' })).toBeVisible()

  await page.getByRole('link', { name: '角色与权限' }).click()
  await expect(page.getByRole('tabpanel', { name: '角色与权限' }).getByText('Admin', { exact: true })).toBeVisible()
})

test('prototype deep links, personal menu and first-run workbench guide', async ({ page }) => {
  // 深链直达：打开对应页签，并只展开所在的侧栏分组。
  await page.goto('/prototype.html#suppliers')
  await expect(page.getByRole('tab', { name: '供应商主数据' })).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByRole('button', { name: '主数据管理' })).toHaveAttribute('aria-expanded', 'true')
  await expect(page.getByRole('button', { name: '设置' })).toHaveAttribute('aria-expanded', 'false')

  // 切换页面同步地址栏，浏览器后退回到上一个页面。
  await page.getByRole('link', { name: '商品主数据' }).click()
  await expect(page).toHaveURL(/#products$/)
  await page.goBack()
  await expect(page).toHaveURL(/#suppliers$/)
  await expect(page.getByRole('tab', { name: '供应商主数据' })).toHaveAttribute('aria-selected', 'true')

  // 旧地址 #settings 指向个人设置；无法识别的地址回退到工作台。
  await page.goto('/prototype.html#settings')
  await expect(page.getByRole('tab', { name: '个人设置' })).toHaveAttribute('aria-selected', 'true')
  await page.goto('/prototype.html#not-a-page')
  await expect(page.getByRole('tab', { name: '工作台' })).toHaveAttribute('aria-selected', 'true')

  // 个人菜单：右上角打开，提供个人设置入口。
  await page.getByRole('button', { name: '林先生的个人菜单' }).click()
  await page.getByRole('menuitem', { name: '个人设置' }).click()
  await expect(page.getByRole('tab', { name: '个人设置' })).toHaveAttribute('aria-selected', 'true')
  await expect(page).toHaveURL(/#profile$/)

  // 工作台评审页：上方为初始化引导（4 步），下方为看板模式；逐步完成后进度计数与完成状态随之更新并持久化。
  await page.evaluate(() => localStorage.removeItem('sellyond.prototype.workbench-setup.v1'))
  await page.goto('/prototype.html#workbench')
  const workbench = page.getByRole('tabpanel', { name: '工作台' })
  await expect(workbench.getByText('欢迎使用 SellYond')).toBeVisible()
  await expect(workbench.getByText('0 / 4 已完成')).toBeVisible()
  await expect(workbench.getByRole('button', { name: '去设置：完善组织资料' })).toHaveCSS('height', '36px')
  const workbenchButtonHeights = await workbench.locator('[data-slot="button"]:visible').evaluateAll((buttons) => [...new Set(buttons.map((button) => getComputedStyle(button).height))])
  expect(workbenchButtonHeights).toEqual(['36px'])
  const sidebarToggle = page.getByRole('button', { name: '收起导航' })
  await expect(sidebarToggle).toBeVisible()
  await expect(sidebarToggle).toHaveCSS('height', '30px')
  await sidebarToggle.click()
  const expandSidebarToggle = page.getByRole('button', { name: '展开导航' })
  const brandMark = page.locator('.prototype-brand-mark')
  await expect(brandMark).toBeVisible()
  await expect(await expandSidebarToggle.evaluate((button) => {
    const buttonBox = button.getBoundingClientRect()
    const logoBox = button.closest('.prototype-sidebar')?.querySelector('.prototype-brand-mark')?.getBoundingClientRect()
    return !logoBox || buttonBox.right <= logoBox.left || buttonBox.left >= logoBox.right || buttonBox.bottom <= logoBox.top || buttonBox.top >= logoBox.bottom
  })).toBe(true)
  await expandSidebarToggle.click()
  await expect(page.locator('.prototype-version')).toHaveText('v0.1')
  await expect(page.locator('.prototype-nav-caret').first()).toHaveCSS('font-size', '10px')
  await expect(await sidebarToggle.evaluate((button) => {
    const bounds = button.getBoundingClientRect()
    const visibleCenter = document.elementFromPoint(bounds.left + bounds.width / 2, bounds.top + bounds.height / 2)
    return visibleCenter === button || button.contains(visibleCenter)
  })).toBe(true)
  const setupTitles = ['完善组织资料', '设置业务参数', '成员设置', '确认角色与权限']
  for (const title of setupTitles) {
    await page.getByRole('tab', { name: '工作台' }).click()
    await workbench.getByRole('button', { name: `去设置：${title}` }).click()
  }
  await page.reload()
  await page.getByRole('tab', { name: '工作台' }).click()
  await expect(workbench.getByText('4 / 4 已完成')).toBeVisible()
  for (const title of setupTitles) {
    const completedStep = workbench.locator('.prototype-setup-item').filter({ hasText: title })
    await expect(completedStep.getByRole('button', { name: `再次查看：${title}` })).toHaveCount(0)
    await expect(completedStep.locator('.prototype-setup-item-action').getByText('已完成', { exact: true })).toBeVisible()
  }
  await expect(workbench.getByRole('heading', { name: '状态二：看板模式' })).toBeVisible()
  await expect(workbench.getByText('今日订单数', { exact: true })).toBeVisible()
  await expect(workbench.getByText('今日销售额', { exact: true })).toBeVisible()
  await expect(workbench.getByText('商品档案数据', { exact: true })).toBeVisible()
  await expect(workbench.getByText('待办事项汇总', { exact: true })).toBeVisible()
  await expect(workbench.getByText('月度订单与销售额走势', { exact: true })).toBeVisible()
  await expect(workbench.getByRole('img', { name: /近 12 个月订单与销售额趋势/ })).toBeVisible()
  await expect(workbench.getByLabel('商品档案数量汇总')).toBeVisible()
  await expect(workbench.getByLabel('待办事项状态汇总')).toBeVisible()
  // 浏览器视口承担整页纵向滚动，应用壳和功能页签面板均保持自然高度，不再嵌套滚动。
  await expect.poll(async () => page.evaluate(() => document.documentElement.scrollHeight > document.documentElement.clientHeight)).toBe(true)
  await expect(workbench.locator('xpath=ancestor::*[contains(concat(" ", normalize-space(@class), " "), " prototype-shell ")]')).toHaveCSS('overflow-y', 'visible')
  await expect(workbench).toHaveCSS('overflow-y', 'visible')
  await expect(workbench.getByRole('heading', { level: 2, name: '任务看板' })).toBeVisible()
})
