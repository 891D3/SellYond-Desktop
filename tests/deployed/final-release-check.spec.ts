import { randomBytes } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import { writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'

const expectedDeploymentSha = (() => {
  const value = process.env.DSH_DEPLOYMENT_SHA?.trim().toLowerCase()
  if (!/^[0-9a-f]{40}$/.test(value ?? '')) throw new Error('DSH_DEPLOYMENT_SHA 必须是40位提交SHA')
  return value
})()

/** 为本次发布核对创建独立合成身份，凭证只留在当前测试进程。 */
function syntheticAccount() {
  const suffix = `${Date.now().toString(36)}-${randomBytes(8).toString('hex')}`
  return {
    email: `sellyond-release-${suffix}@example.com`,
    password: `Release-${randomBytes(18).toString('base64url')}!`,
    organizationName: `Release Check ${suffix}`,
  }
}

/** 从公开部署入口注册并创建组织，确保后续检查使用本轮真实持久化数据。 */
async function createSyntheticOrganization(page: Page) {
  const account = syntheticAccount()
  await page.goto('/')
  await page.getByRole('button', { name: '创建账户', exact: true }).click()
  await page.getByLabel('姓名').fill('Release Verification')
  await page.getByLabel('邮箱').fill(account.email)
  await page.getByLabel('密码').fill(account.password)
  await page.getByRole('button', { name: '创建账户', exact: true }).click()
  await expect(page.getByRole('heading', { name: '创建你的组织' })).toBeVisible()

  const createResponse = page.waitForResponse((response) => (
    response.url().endsWith('/api/organizations') && response.request().method() === 'POST'
  ))
  await page.getByRole('main').getByLabel('组织名称').fill(account.organizationName)
  await page.getByRole('main').getByRole('button', { name: '创建组织', exact: true }).click()
  const response = await createResponse
  expect(response.status()).toBe(201)
  const payload = await response.json() as { organization: { id: string } }
  await expect(page.getByRole('heading', { name: '组织资料' })).toBeVisible()
  return payload.organization.id
}

test('最终测试发布 SHA 与业务参数保存栏在 1440/390 下符合要求', async ({ page }) => {
  test.setTimeout(90_000)
  await page.setViewportSize({ width: 1440, height: 900 })
  const organizationId = await createSyntheticOrganization(page)

  const sidebarVersion = page.locator('.sidebar-version')
  await expect(sidebarVersion).toHaveAttribute('data-deployment-sha', expectedDeploymentSha)
  await expect(sidebarVersion.locator('.sidebar-version-full')).toContainText(expectedDeploymentSha.slice(0, 7))
  await page.screenshot({ path: 'test-results/dsh/final-release-sidebar-1440.png', fullPage: true })

  const settingsGroup = page.getByRole('button', { name: '设置', exact: true })
  if (await settingsGroup.getAttribute('aria-expanded') !== 'true') await settingsGroup.click()
  await page.getByRole('link', { name: '业务参数', exact: true }).click()
  const pageRoot = page.getByTestId('business-parameters-page')
  await expect(pageRoot.getByRole('heading', { name: '主数据编码规则' })).toBeVisible()
  await expect(pageRoot.getByRole('button', { name: '保存配置' })).toBeVisible()

  const reports: Array<Record<string, unknown>> = []
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: width === 1440 ? 900 : 844 })
    const saveButton = pageRoot.getByRole('button', { name: '保存配置' })
    await saveButton.scrollIntoViewIfNeeded()
    const layout = await pageRoot.evaluate((root) => {
      const toolbar = root.querySelector<HTMLElement>('.business-parameters-toolbar')
      const button = toolbar?.querySelector<HTMLElement>('button')
      if (!toolbar || !button) return null
      const toolbarBounds = toolbar.getBoundingClientRect()
      const buttonBounds = button.getBoundingClientRect()
      const precedingContent = [...root.children].filter((child) => child !== toolbar)
      return {
        toolbarIsLast: root.lastElementChild === toolbar,
        contentBeforeToolbar: precedingContent.every((child) => child.getBoundingClientRect().bottom <= toolbarBounds.top + 1),
        rightGap: toolbarBounds.right - buttonBounds.right,
        buttonWithinViewport: buttonBounds.left >= 0 && buttonBounds.right <= document.documentElement.clientWidth,
        pageOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        rootOverflow: root.scrollWidth > root.clientWidth,
        viewportWidth: document.documentElement.clientWidth,
      }
    })
    expect(layout, `${width}px 下保存栏必须存在`).not.toBeNull()
    expect(layout!.toolbarIsLast, `${width}px 下保存栏必须是最后内容`).toBe(true)
    expect(layout!.contentBeforeToolbar, `${width}px 下保存栏必须位于全部内容之后`).toBe(true)
    expect(Math.abs(layout!.rightGap), `${width}px 下保存按钮应靠右对齐`).toBeLessThanOrEqual(1)
    expect(layout!.buttonWithinViewport, `${width}px 下保存按钮应完整可见`).toBe(true)
    expect(layout!.pageOverflow, `${width}px 下页面不应横向溢出`).toBe(false)
    expect(layout!.rootOverflow, `${width}px 下业务参数容器不应横向溢出`).toBe(false)
    await expect(saveButton).toBeDisabled()
    await page.screenshot({ path: `test-results/dsh/final-release-business-parameters-${width}.png`, fullPage: true })
    reports.push({ width, ...layout })
  }

  const report = {
    deploymentSha: expectedDeploymentSha,
    organizationId,
    sidebarSha: await sidebarVersion.getAttribute('data-deployment-sha'),
    layouts: reports,
  }
  await writeFile(resolve('test-results/dsh/final-release-business-parameters-report.json'), `${JSON.stringify(report, null, 2)}\n`)
  await test.info().attach('business-parameters-layout', {
    body: JSON.stringify(report, null, 2),
    contentType: 'application/json',
  })
})
