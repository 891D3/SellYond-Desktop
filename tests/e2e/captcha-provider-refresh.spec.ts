import { expect, test, type Page } from '@playwright/test'

const options = (captchaProvider: string) => ({
  signupsEnabled: true,
  inviteCodesRequired: true,
  captchaProvider,
  captchaSiteKey: 'synthetic-scene',
  captchaPrefix: 'synthetic-prefix',
  captchaRegion: 'cn',
  captchaWidgetStub: true,
})

async function mockAuthRoutes(page: Page, initialProvider: string, refreshedProvider: string, authPath: 'sign-in' | 'sign-up') {
  let optionsCalls = 0
  let initialOptionsCalls = 0
  let refreshCalls = 0
  let interactionStarted = false
  let authCalls = 0
  await page.route('**/api/auth/session', (route) => route.fulfill({ json: { authenticated: false, user: null } }))
  await page.route('**/api/auth/registration-options', (route) => {
    optionsCalls += 1
    // React StrictMode mounts the App effects twice in the Vite E2E server. Both
    // initial probes must see the same provider; only a post-submit probe may switch it.
    const isInitialProbe = initialOptionsCalls < 2
    if (isInitialProbe) initialOptionsCalls += 1
    else refreshCalls += 1
    return route.fulfill({ json: options(isInitialProbe ? initialProvider : refreshedProvider) })
  })
  await page.route('**/api/auth/captcha/challenge**', (route) => {
    interactionStarted = true
    const purpose = new URL(route.request().url()).searchParams.get('purpose')
    const provider = initialProvider === 'altcha' && refreshedProvider === 'aliyun_captcha' ? 'aliyun_captcha' : initialProvider
    if (provider === 'altcha') return route.fulfill({ json: { provider, ticket: { provider, purpose, nonce: 'synthetic' }, challenge: { nonce: 'synthetic', difficulty: 0 } } })
    return route.fulfill({ json: { provider, ticket: { provider, purpose } } })
  })
  await page.route(`**/api/auth/${authPath}`, (route) => {
    interactionStarted = true
    authCalls += 1
    return route.fulfill({ status: 400, json: { error: 'captcha_verification_failed' } })
  })
  return {
    get optionsCalls() { return optionsCalls },
    get refreshCalls() { return refreshCalls },
    get initialOptionsCalls() { return initialOptionsCalls },
    get authCalls() { return authCalls },
  }
}

test.describe('stale CAPTCHA provider refresh', () => {
  test('Aliyun SDK callbacks recover every interactive state and success stores a token', async ({ page }) => {
    await page.clock.install()
    await page.addInitScript(() => {
      const scope = window as Window & { __sellyondCaptchaOptions?: Record<string, unknown>; initAliyunCaptcha?: (options: Record<string, unknown>) => void }
      let initCalls = 0
      scope.__sellyondCaptchaOptions = undefined
      scope.initAliyunCaptcha = (options) => { scope.__sellyondCaptchaOptions = options; initCalls += 1; if (initCalls > 1) (options.getInstance as ((instance: unknown) => void) | undefined)?.({}) }
    })
    await page.route('**/api/auth/session', (route) => route.fulfill({ json: { authenticated: false, user: null } }))
    await page.route('**/api/auth/registration-options', (route) => route.fulfill({ json: { ...options('aliyun_captcha'), captchaWidgetStub: false } }))
    await page.route('**/api/auth/captcha/challenge**', (route) => route.fulfill({ json: { provider: 'aliyun_captcha', ticket: { provider: 'aliyun_captcha', purpose: 'registration' } } }))
    await page.route('https://o.alicdn.com/captcha-frontend/aliyunCaptcha/AliyunCaptcha.js', (route) => route.fulfill({ contentType: 'application/javascript', body: 'window.__sellyondAliyunScriptLoaded = true' }))
    await page.goto('/')
    await page.getByRole('button', { name: '创建账户', exact: true }).click()
    await expect(page.getByRole('button', { name: '安全验证准备中…' })).toBeVisible()
    await page.evaluate(() => { const options = (window as Window & { __sellyondCaptchaOptions?: Record<string, (value?: unknown) => void> }).__sellyondCaptchaOptions; options?.getInstance?.({}) })
    const trigger = page.getByRole('button', { name: '进行安全验证' })
    await expect(trigger).toBeVisible()

    await trigger.click()
    await page.evaluate(() => { const options = (window as Window & { __sellyondCaptchaOptions?: Record<string, (value?: unknown) => void> }).__sellyondCaptchaOptions; options?.onClose?.() })
    await expect(page.locator('[data-captcha-state="ready"]')).toBeVisible()

    await page.getByRole('button', { name: '进行安全验证' }).click()
    await page.evaluate(() => { const options = (window as Window & { __sellyondCaptchaOptions?: Record<string, (value?: unknown) => void> }).__sellyondCaptchaOptions; options?.fail?.() })
    await expect(page.getByRole('button', { name: '重新进行安全验证' })).toBeVisible()

    await page.getByRole('button', { name: '重新进行安全验证' }).click()
    await expect(page.getByRole('button', { name: '进行安全验证' })).toBeVisible()
    await page.getByRole('button', { name: '进行安全验证' }).click()
    await page.evaluate(() => { const options = (window as Window & { __sellyondCaptchaOptions?: Record<string, (value?: unknown) => void> }).__sellyondCaptchaOptions; options?.expired?.() })
    await expect(page.locator('[data-captcha-state="expired"]')).toBeVisible()
    await expect(page.locator('input[name="aliyunCaptchaToken"]')).toHaveValue('')

    await page.getByRole('button', { name: '重新进行安全验证' }).click()
    await expect(page.getByRole('button', { name: '进行安全验证' })).toBeVisible()
    await page.getByRole('button', { name: '进行安全验证' }).click()
    await page.evaluate(() => { const options = (window as Window & { __sellyondCaptchaOptions?: Record<string, (value?: unknown) => void> }).__sellyondCaptchaOptions; options?.success?.('synthetic-sdk-token') })
    await expect(page.locator('[data-captcha-state="verified"]')).toBeVisible()
    await expect(page.locator('input[name="aliyunCaptchaToken"]')).toHaveValue('synthetic-sdk-token')
  })

  test('Aliyun no-popup watchdog unlocks and retry remains guarded', async ({ page }) => {
    await page.clock.install()
    let challengeCalls = 0
    await page.addInitScript(() => {
      const scope = window as Window & { initAliyunCaptcha?: (options: Record<string, unknown>) => void }
      scope.initAliyunCaptcha = (options) => { (options.getInstance as ((instance: unknown) => void) | undefined)?.({}) }
    })
    await page.route('**/api/auth/session', (route) => route.fulfill({ json: { authenticated: false, user: null } }))
    await page.route('**/api/auth/registration-options', (route) => route.fulfill({ json: { ...options('aliyun_captcha'), captchaWidgetStub: false } }))
    await page.route('**/api/auth/captcha/challenge**', (route) => { challengeCalls += 1; return route.fulfill({ json: { provider: 'aliyun_captcha', ticket: { provider: 'aliyun_captcha', purpose: 'registration' } } }) })
    await page.route('https://o.alicdn.com/captcha-frontend/aliyunCaptcha/AliyunCaptcha.js', (route) => route.fulfill({ contentType: 'application/javascript', body: '' }))
    await page.goto('/')
    await page.getByRole('button', { name: '创建账户', exact: true }).click()
    const trigger = page.getByRole('button', { name: '进行安全验证' })
    await expect(trigger).toBeVisible()
    await trigger.click()
    await page.clock.fastForward(3_001)
    await expect(page.locator('[data-captcha-event="no-popup-timeout"]')).toBeVisible()
    await expect(page.getByRole('button', { name: '重新进行安全验证' })).toBeVisible()
    await expect(page.getByText('安全验证弹窗未打开，请重试。')).toBeVisible()
    await page.getByRole('button', { name: '重新进行安全验证' }).dblclick()
    await expect.poll(() => challengeCalls).toBeGreaterThanOrEqual(3)
    await expect(page.getByRole('button', { name: '进行安全验证' })).toBeVisible()
    await page.getByRole('button', { name: '进行安全验证' }).click()
    await page.clock.fastForward(30_001)
    await expect(page.getByRole('button', { name: '重新进行安全验证' })).toBeVisible()
  })

  test('visible Aliyun popup is not killed by no-popup watchdog and success wins verifyComplete close', async ({ page }) => {
    await page.clock.install()
    await page.addInitScript(() => {
      const scope = window as Window & { __sellyondCaptchaOptions?: Record<string, unknown>; __hideCalls?: number; __showCalls?: number; initAliyunCaptcha?: (options: Record<string, unknown>) => void }
      scope.initAliyunCaptcha = (options) => {
        scope.__sellyondCaptchaOptions = options
        let popup: HTMLElement | null = null
        const hide = () => { scope.__hideCalls = (scope.__hideCalls ?? 0) + 1; popup?.remove(); popup = null }
        ;(options.getInstance as ((instance: unknown) => void) | undefined)?.({ hide, destroy: hide })
        document.getElementById('sellyond-aliyun-captcha-sdk-button')?.addEventListener('click', () => {
          scope.__showCalls = (scope.__showCalls ?? 0) + 1
          popup = document.createElement('div')
          popup.className = 'aliyun-captcha-window window-show'
          popup.style.width = '320px'
          popup.style.height = '180px'
          popup.dataset.sellyondAliyunCaptchaOwned = String(options.sellyondOwnerId ?? '')
          document.body.append(popup)
        })
      }
    })
    await page.route('**/api/auth/session', (route) => route.fulfill({ json: { authenticated: false, user: null } }))
    await page.route('**/api/auth/registration-options', (route) => route.fulfill({ json: { ...options('aliyun_captcha'), captchaWidgetStub: false } }))
    await page.route('**/api/auth/captcha/challenge**', (route) => route.fulfill({ json: { provider: 'aliyun_captcha', ticket: { provider: 'aliyun_captcha', purpose: 'registration' } } }))
    await page.route('https://o.alicdn.com/captcha-frontend/aliyunCaptcha/AliyunCaptcha.js', (route) => route.fulfill({ contentType: 'application/javascript', body: '' }))
    await page.goto('/')
    await page.getByRole('button', { name: '创建账户', exact: true }).click()
    await expect(page.getByRole('button', { name: '进行安全验证' })).toBeVisible()
    await page.getByRole('button', { name: '进行安全验证' }).click()
    await page.clock.fastForward(3_001)
    await expect(page.locator('[data-captcha-event="popup-visible"]')).toBeVisible()
    await expect(page.locator('[data-captcha-state="verifying"]')).toBeVisible()
    await page.evaluate(() => {
      const button = document.getElementById('sellyond-aliyun-captcha-button')
      button?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      button?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    expect(await page.evaluate(() => (window as Window & { __showCalls?: number }).__showCalls ?? 0)).toBe(1)
    await page.keyboard.press('Escape')
    await expect(page.locator('[data-captcha-event="escape"]')).toBeVisible()
    expect(await page.evaluate(() => (window as Window & { __hideCalls?: number }).__hideCalls ?? 0)).toBeGreaterThan(0)
    await page.getByRole('button', { name: '进行安全验证' }).click()
    await page.clock.fastForward(3_001)
    await expect(page.locator('[data-captcha-event="popup-visible"]')).toBeVisible()
    await page.evaluate(() => { const options = (window as Window & { __sellyondCaptchaOptions?: Record<string, (value?: unknown) => void> }).__sellyondCaptchaOptions; options?.onClose?.('verifyComplete') })
    await page.evaluate(() => { const options = (window as Window & { __sellyondCaptchaOptions?: Record<string, (value?: unknown) => void> }).__sellyondCaptchaOptions; options?.success?.('synthetic-popup-token') })
    await expect(page.locator('[data-captcha-state="verified"]')).toBeVisible()
    await expect(page.locator('input[name="aliyunCaptchaToken"]')).toHaveValue('synthetic-popup-token')
    await page.getByRole('button', { name: '返回登录', exact: true }).click()
    await expect(page.locator('[data-sellyond-aliyun-captcha-owned]')).toHaveCount(0)
  })

  test('Aliyun hard timeout keeps its exact event and copy after a visible popup stalls', async ({ page }) => {
    await page.clock.install()
    await page.addInitScript(() => {
      const scope = window as Window & { initAliyunCaptcha?: (options: Record<string, unknown>) => void }
      scope.initAliyunCaptcha = (options) => {
        ;(options.getInstance as ((instance: unknown) => void) | undefined)?.({ hide() {}, destroy() {} })
        document.getElementById('sellyond-aliyun-captcha-sdk-button')?.addEventListener('click', () => {
          const mask = document.createElement('div')
          mask.id = 'aliyunCaptcha-mask'
          mask.style.display = 'block'
          mask.style.width = '360px'
          mask.style.height = '240px'
          const popup = document.createElement('div')
          popup.id = 'aliyunCaptcha-window-popup'
          popup.style.display = 'block'
          popup.style.width = '320px'
          popup.style.height = '180px'
          document.body.append(mask, popup)
        }, { once: true })
      }
    })
    await page.route('**/api/auth/session', (route) => route.fulfill({ json: { authenticated: false, user: null } }))
    await page.route('**/api/auth/registration-options', (route) => route.fulfill({ json: { ...options('aliyun_captcha'), captchaWidgetStub: false } }))
    await page.route('**/api/auth/captcha/challenge**', (route) => route.fulfill({ json: { provider: 'aliyun_captcha', ticket: { provider: 'aliyun_captcha', purpose: 'registration' } } }))
    await page.route('https://o.alicdn.com/captcha-frontend/aliyunCaptcha/AliyunCaptcha.js', (route) => route.fulfill({ contentType: 'application/javascript', body: '' }))
    await page.goto('/')
    await page.getByRole('button', { name: '创建账户', exact: true }).click()
    await page.getByRole('button', { name: '进行安全验证' }).click()
    await page.clock.fastForward(3_001)
    await expect(page.locator('[data-captcha-event="popup-visible"]')).toBeVisible()
    await page.clock.fastForward(27_001)
    await expect(page.locator('[data-captcha-event="hard-timeout"]')).toBeVisible()
    await expect(page.getByText('安全验证超时，请重试。')).toBeVisible()
    await expect(page.getByRole('button', { name: '重新进行安全验证' })).toBeEnabled()
    await expect(page.locator('#aliyunCaptcha-mask, #aliyunCaptcha-window-popup')).toHaveCount(0)
  })

  test('login refreshes stale ALTCHA to interactive Aliyun once and keeps fields', async ({ page }) => {
    const calls = await mockAuthRoutes(page, 'altcha', 'aliyun_captcha', 'sign-in')
    await page.goto('/')
    await expect.poll(() => calls.initialOptionsCalls).toBe(2)
    await page.getByLabel('邮箱').fill('stale-login@example.com')
    await page.getByLabel('密码').fill('Password-123!')
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await expect(page.getByText('验证方式已更新，请完成人机验证后重试。')).toBeVisible()
    await expect(page.getByRole('button', { name: '完成模拟阿里云安全验证' })).toBeVisible()
    await expect(page.getByLabel('邮箱')).toHaveValue('stale-login@example.com')
    await expect(page.getByLabel('密码')).toHaveValue('Password-123!')
    expect(calls.authCalls).toBe(1)
    expect(calls.refreshCalls).toBe(1)
  })

  test('login refreshes stale Aliyun to silent ALTCHA without widget-required error', async ({ page }) => {
    const calls = await mockAuthRoutes(page, 'aliyun_captcha', 'altcha', 'sign-in')
    await page.goto('/')
    await expect.poll(() => calls.initialOptionsCalls).toBe(2)
    await expect(page.getByRole('button', { name: '完成模拟阿里云安全验证' })).toHaveCount(0)
    await page.getByLabel('邮箱').fill('stale-login-reverse@example.com')
    await page.getByLabel('密码').fill('Password-123!')
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await expect(page.getByText('验证方式已更新，请重试。')).toBeVisible()
    await expect(page.getByText('当前验证码组件尚未加载，请稍后重试。')).toHaveCount(0)
    await expect(page.getByRole('button', { name: '完成模拟阿里云安全验证' })).toHaveCount(0)
    expect(calls.authCalls).toBe(1)
    expect(calls.refreshCalls).toBe(1)
  })

  test('login only mounts the provider widget after the first captcha failure', async ({ page }) => {
    const calls = await mockAuthRoutes(page, 'aliyun_captcha', 'aliyun_captcha', 'sign-in')
    await page.goto('/')
    await expect.poll(() => calls.initialOptionsCalls).toBe(2)
    await expect(page.getByRole('button', { name: '完成模拟阿里云安全验证' })).toHaveCount(0)
    await page.getByLabel('邮箱').fill('captcha-on-demand@example.com')
    await page.getByLabel('密码').fill('Password-123!')
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await expect(page.getByText('请先完成人机验证后再登录。')).toBeVisible()
    await expect(page.getByRole('button', { name: '完成模拟阿里云安全验证' })).toBeVisible()
  })

  test('login clears the stale prompt after captcha success and completes login', async ({ page }) => {
    let authCalls = 0
    await page.route('**/api/auth/session', (route) => route.fulfill({ json: { authenticated: false, user: null } }))
    await page.route('**/api/auth/registration-options', (route) => route.fulfill({ json: options('aliyun_captcha') }))
    await page.route('**/api/auth/captcha/challenge**', (route) => route.fulfill({ json: { provider: 'aliyun_captcha', ticket: { provider: 'aliyun_captcha', purpose: 'login' } } }))
    await page.route('**/api/auth/sign-in', (route) => {
      authCalls += 1
      if (authCalls === 1) return route.fulfill({ status: 401, json: { error: 'invalid_credentials' } })
      if (authCalls === 2) return route.fulfill({ status: 400, json: { error: 'captcha_verification_failed' } })
      return route.fulfill({ json: { authenticated: true, user: { id: 'synthetic-login-user', email: 'captcha-login@example.com' } } })
    })
    await page.route('**/api/me', (route) => route.fulfill({ json: { user: { id: 'synthetic-login-user', email: 'captcha-login@example.com' }, profile: null, settings: { preferences: {} } } }))
    await page.route('**/api/organizations', (route) => route.fulfill({ json: { organizations: [] } }))

    await page.goto('/')
    await page.getByLabel('邮箱').fill('captcha-login@example.com')
    await page.getByLabel('密码').fill('Wrong-Password-123!')
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await expect(page.getByText('邮箱或密码不正确。')).toBeVisible()
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await expect(page.getByText('请先完成人机验证后再登录。')).toBeVisible()

    const captchaButton = page.getByRole('button', { name: '完成模拟阿里云安全验证' })
    await captchaButton.click()
    await expect(page.getByText('请先完成人机验证后再登录。')).toHaveCount(0)
    await expect(page.getByRole('button', { name: '模拟安全验证已完成' })).toBeVisible()
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await expect(page.getByText('创建你的组织')).toBeVisible()
    expect(authCalls).toBe(3)
  })

  test('sign-up clears the stale prompt after the Aliyun widget succeeds', async ({ page }) => {
    let authCalls = 0
    await page.route('**/api/auth/session', (route) => route.fulfill({ json: { authenticated: false, user: null } }))
    await page.route('**/api/auth/registration-options', (route) => route.fulfill({ json: options('aliyun_captcha') }))
    await page.route('**/api/auth/captcha/challenge**', (route) => route.fulfill({ json: { provider: 'aliyun_captcha', ticket: { provider: 'aliyun_captcha', purpose: 'registration' } } }))
    await page.route('**/api/auth/sign-up', (route) => { authCalls += 1; return route.fulfill({ status: 201, json: { status: 'pending_email_verification', user: { id: 'synthetic-signup-user' } } }) })

    await page.goto('/')
    await page.getByRole('button', { name: '创建账户', exact: true }).click()
    await page.getByLabel('邀请码').fill('INVITE-SYNTHETIC')
    await page.getByLabel('姓名').fill('Captcha Signup')
    await page.getByLabel('邮箱').fill('captcha-signup@example.com')
    await page.getByLabel('密码').fill('Password-123!')
    await page.getByRole('button', { name: '创建账户', exact: true }).click()
    await expect(page.getByText('请先完成人机验证。')).toBeVisible()

    await page.getByRole('button', { name: '完成模拟阿里云安全验证' }).click()
    await expect(page.getByText('请先完成人机验证。')).toHaveCount(0)
    await expect(page.getByRole('button', { name: '模拟安全验证已完成' })).toBeVisible()
    await page.getByRole('button', { name: '创建账户', exact: true }).click()
    await expect(page.getByText('验证邮件已发送，请查收（检查垃圾邮件）。')).toBeVisible()
    expect(authCalls).toBe(1)
  })

  test('missing email verification option keeps legacy verification enabled', async ({ page }) => {
    await page.route('**/api/auth/session', (route) => route.fulfill({ json: { authenticated: false, user: null } }))
    await page.route('**/api/auth/registration-options', (route) => route.fulfill({ json: options('aliyun_captcha') }))
    await page.route('**/api/auth/captcha/challenge**', (route) => route.fulfill({ json: { provider: 'aliyun_captcha', ticket: { provider: 'aliyun_captcha', purpose: 'registration' } } }))
    await page.route('**/api/auth/sign-up', (route) => route.fulfill({ status: 201, json: { status: 'pending_email_verification', user: { id: 'legacy-signup-user' } } }))

    await page.goto('/')
    await page.getByRole('button', { name: '创建账户', exact: true }).click()
    await page.getByLabel('邀请码').fill('INVITE-SYNTHETIC')
    await page.getByLabel('姓名').fill('Legacy Signup')
    await page.getByLabel('邮箱').fill('legacy-signup@example.com')
    await page.getByLabel('密码').fill('Password-123!')
    await page.getByRole('button', { name: '完成模拟阿里云安全验证' }).click()
    await page.getByRole('button', { name: '创建账户', exact: true }).click()
    await expect(page.getByText('验证邮件已发送，请查收（检查垃圾邮件）。')).toBeVisible()
    await expect(page.getByText('邮箱验证已暂停，注册申请已提交，等待管理员审核；审核通过后即可登录。')).toHaveCount(0)
  })

  test('disabled email verification shows the administrator review notice', async ({ page }) => {
    await page.route('**/api/auth/session', (route) => route.fulfill({ json: { authenticated: false, user: null } }))
    await page.route('**/api/auth/registration-options', (route) => route.fulfill({ json: { ...options('aliyun_captcha'), emailVerificationRequired: false } }))
    await page.route('**/api/auth/captcha/challenge**', (route) => route.fulfill({ json: { provider: 'aliyun_captcha', ticket: { provider: 'aliyun_captcha', purpose: 'registration' } } }))
    await page.route('**/api/auth/sign-up', (route) => route.fulfill({ status: 201, json: { status: 'pending_approval', user: { id: 'paused-signup-user' } } }))

    await page.goto('/')
    await page.getByRole('button', { name: '创建账户', exact: true }).click()
    await page.getByLabel('邀请码').fill('INVITE-SYNTHETIC')
    await page.getByLabel('姓名').fill('Paused Signup')
    await page.getByLabel('邮箱').fill('paused-signup@example.com')
    await page.getByLabel('密码').fill('Password-123!')
    await page.getByRole('button', { name: '完成模拟阿里云安全验证' }).click()
    await page.getByRole('button', { name: '创建账户', exact: true }).click()
    await expect(page.getByText('邮箱验证已暂停，注册申请已提交，等待管理员审核；审核通过后即可登录。')).toBeVisible()
    await expect(page.getByText('验证邮件已发送，请查收（检查垃圾邮件）。')).toHaveCount(0)
  })

  test('resend clears the stale prompt after the email widget succeeds', async ({ page }) => {
    let optionsCalls = 0
    let resendCalls = 0
    await page.clock.install()
    await page.route('**/api/auth/session', (route) => route.fulfill({ json: { authenticated: false, user: null } }))
    await page.route('**/api/auth/registration-options', (route) => { optionsCalls += 1; return route.fulfill({ json: options('aliyun_captcha') }) })
    await page.route('**/api/auth/captcha/challenge**', (route) => {
      const purpose = new URL(route.request().url()).searchParams.get('purpose')
      return route.fulfill({ json: { provider: 'aliyun_captcha', ticket: { provider: 'aliyun_captcha', purpose } } })
    })
    await page.route('**/api/auth/sign-up', (route) => route.fulfill({ status: 201, json: { status: 'pending_email_verification', user: { id: 'synthetic-resend-user' } } }))
    await page.route('**/api/auth/resend-verification', (route) => { resendCalls += 1; return route.fulfill({ json: { status: 'sent' } }) })

    await page.goto('/')
    await page.getByRole('button', { name: '创建账户', exact: true }).click()
    await page.getByLabel('邀请码').fill('INVITE-SYNTHETIC')
    await page.getByLabel('姓名').fill('Captcha Resend')
    await page.getByLabel('邮箱').fill('captcha-resend@example.com')
    await page.getByLabel('密码').fill('Password-123!')
    await page.getByRole('button', { name: '完成模拟阿里云安全验证' }).click()
    await page.getByRole('button', { name: '创建账户', exact: true }).click()
    await expect(page.getByText('验证邮件已发送，请查收（检查垃圾邮件）。')).toBeVisible()

    await page.clock.fastForward(61_000)
    await page.getByRole('button', { name: '重新发送验证码', exact: true }).click()
    await expect(page.getByText('请先完成人机验证，然后重试。')).toBeVisible()
    await page.getByRole('button', { name: '完成模拟阿里云安全验证' }).click()
    await expect(page.getByText('请先完成人机验证，然后重试。')).toHaveCount(0)
    await expect(page.getByRole('button', { name: '模拟安全验证已完成' })).toBeVisible()
    await page.clock.fastForward(61_000)
    await page.getByRole('button', { name: '重新发送验证码', exact: true }).click()
    await expect(page.getByText('验证邮件已发送，请查收（检查垃圾邮件）。')).toBeVisible()
    expect(optionsCalls).toBeGreaterThanOrEqual(2)
    expect(resendCalls).toBe(1)
  })

  test('Aliyun trigger stays aligned with auth controls at desktop and mobile widths', async ({ page }) => {
    await mockAuthRoutes(page, 'aliyun_captcha', 'aliyun_captcha', 'sign-up')
    await page.goto('/')
    await page.getByRole('button', { name: '创建账户', exact: true }).click()
    const trigger = page.locator('#sellyond-aliyun-captcha-button')
    for (const [width, expectedHeight] of [[1440, 36], [1024, 36], [640, 36], [375, 40], [320, 40]] as const) {
      await page.setViewportSize({ width, height: 900 })
      await expect(trigger).toBeVisible()
      const geometry = await trigger.evaluate((node) => {
        const rect = node.getBoundingClientRect()
        const passwordRect = document.querySelector('input[name="password"]')!.closest('[data-slot="field"]')!.getBoundingClientRect()
        const submitRect = document.querySelector('button.auth-submit')!.getBoundingClientRect()
        return { left: rect.left, width: rect.width, height: rect.height, passwordLeft: passwordRect.left, passwordWidth: passwordRect.width, submitLeft: submitRect.left, submitWidth: submitRect.width, overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth }
      })
      expect(Math.abs(geometry.height - expectedHeight), `${width}px trigger height`).toBeLessThanOrEqual(1)
      expect(Math.abs(geometry.left - geometry.passwordLeft), `${width}px password left`).toBeLessThanOrEqual(1)
      expect(Math.abs(geometry.width - geometry.passwordWidth), `${width}px password width`).toBeLessThanOrEqual(1)
      expect(Math.abs(geometry.left - geometry.submitLeft), `${width}px submit left`).toBeLessThanOrEqual(1)
      expect(Math.abs(geometry.width - geometry.submitWidth), `${width}px submit width`).toBeLessThanOrEqual(1)
      expect(geometry.overflow, `${width}px horizontal overflow`).toBeLessThanOrEqual(0)
    }
  })

  test('sign-up refreshes stale ALTCHA to Aliyun and preserves invite', async ({ page }) => {
    const calls = await mockAuthRoutes(page, 'altcha', 'aliyun_captcha', 'sign-up')
    await page.goto('/')
    await expect.poll(() => calls.initialOptionsCalls).toBe(2)
    await page.getByRole('button', { name: '创建账户', exact: true }).click()
    await page.getByLabel('邀请码').fill('INVITE-SYNTHETIC')
    await page.getByLabel('姓名').fill('Stale Provider')
    await page.getByLabel('邮箱').fill('stale-signup@example.com')
    await page.getByLabel('密码').fill('Password-123!')
    await page.getByRole('button', { name: '创建账户', exact: true }).click()
    await expect(page.getByText('验证方式已更新，请完成人机验证后重试。')).toBeVisible()
    await expect(page.getByRole('button', { name: '完成模拟阿里云安全验证' })).toBeVisible()
    await expect(page.getByLabel('邀请码')).toHaveValue('INVITE-SYNTHETIC')
    await expect(page.getByLabel('邮箱')).toHaveValue('stale-signup@example.com')
    expect(calls.authCalls).toBe(0)
    expect(calls.refreshCalls).toBe(1)
  })

  test('sign-up refreshes stale Aliyun to ALTCHA and clears old widget', async ({ page }) => {
    const calls = await mockAuthRoutes(page, 'aliyun_captcha', 'altcha', 'sign-up')
    await page.goto('/')
    await expect.poll(() => calls.initialOptionsCalls).toBe(2)
    await page.getByRole('button', { name: '创建账户', exact: true }).click()
    await expect(page.getByRole('button', { name: '完成模拟阿里云安全验证' })).toBeVisible()
    await page.getByRole('button', { name: '完成模拟阿里云安全验证' }).click()
    await page.getByLabel('邀请码').fill('INVITE-SYNTHETIC')
    await page.getByLabel('姓名').fill('Stale Provider Reverse')
    await page.getByLabel('邮箱').fill('stale-signup-reverse@example.com')
    await page.getByLabel('密码').fill('Password-123!')
    await page.getByRole('button', { name: '创建账户', exact: true }).click()
    await expect(page.getByText('验证方式已更新，请重试。')).toBeVisible()
    await expect(page.getByRole('button', { name: '完成模拟阿里云安全验证' })).toHaveCount(0)
    await expect(page.getByText('当前验证码组件尚未加载，请稍后重试。')).toHaveCount(0)
    expect(calls.authCalls).toBe(1)
    expect(calls.refreshCalls).toBe(1)
  })

  test('resend missing Aliyun token refreshes provider once with switch copy', async ({ page }) => {
    let initialOptionsCalls = 0
    let refreshCalls = 0
    let resendCalls = 0
    await page.clock.install()
    await page.route('**/api/auth/session', (route) => route.fulfill({ json: { authenticated: false, user: null } }))
    await page.route('**/api/auth/registration-options', (route) => {
      if (initialOptionsCalls < 2) { initialOptionsCalls += 1; return route.fulfill({ json: options('aliyun_captcha') }) }
      refreshCalls += 1
      return route.fulfill({ json: options('altcha') })
    })
    await page.route('**/api/auth/captcha/challenge**', (route) => route.fulfill({ json: { provider: 'aliyun_captcha', ticket: { provider: 'aliyun_captcha', purpose: 'registration' } } }))
    await page.route('**/api/auth/sign-up', (route) => route.fulfill({ status: 201, json: { status: 'pending_email_verification', user: { id: 'synthetic-user' } } }))
    await page.route('**/api/auth/resend-verification', (route) => { resendCalls += 1; return route.fulfill({ status: 400, json: { error: 'captcha_verification_failed' } }) })
    await page.goto('/')
    await page.getByRole('button', { name: '创建账户', exact: true }).click()
    await page.getByLabel('邀请码').fill('INVITE-SYNTHETIC')
    await page.getByLabel('姓名').fill('Resend Missing Token')
    await page.getByLabel('邮箱').fill('resend-missing-token@example.com')
    await page.getByLabel('密码').fill('Password-123!')
    await page.getByRole('button', { name: '完成模拟阿里云安全验证' }).click()
    await page.getByRole('button', { name: '创建账户', exact: true }).click()
    await expect(page.getByText('验证邮件已发送至 resend-missing-token@example.com。')).toBeVisible()
    await page.clock.fastForward(61_000)
    await page.getByRole('button', { name: '重新发送验证码', exact: true }).click()
    await expect(page.getByText('验证方式已更新，请重试。')).toBeVisible()
    expect(refreshCalls).toBe(1)
    expect(resendCalls).toBe(0)
    await expect(page.getByText('当前验证码组件尚未加载，请稍后重试。')).toHaveCount(0)
    await expect(page.getByText('请先完成人机验证，然后重试。')).toHaveCount(0)
  })

  test('Aliyun loading copy remains visible and challenge error retries with a fresh ticket', async ({ page }) => {
    let challengeCalls = 0
    await page.route('**/api/auth/session', (route) => route.fulfill({ json: { authenticated: false, user: null } }))
    await page.route('**/api/auth/registration-options', (route) => route.fulfill({ json: options('aliyun_captcha') }))
    await page.route('**/api/auth/captcha/challenge**', async (route) => {
      challengeCalls += 1
      if (challengeCalls <= 2) {
        // React StrictMode mounts the widget twice; keep both initial challenges in
        // the error path so the active instance exposes its retry state.
        await new Promise((resolve) => setTimeout(resolve, 1_000))
        return route.fulfill({ status: 503, json: { error: 'captcha_unavailable' } })
      }
      return route.fulfill({ json: { provider: 'aliyun_captcha', ticket: { provider: 'aliyun_captcha', purpose: 'registration', generation: challengeCalls } } })
    })
    await page.goto('/')
    await page.getByRole('button', { name: '创建账户', exact: true }).click()
    await expect(page.getByText('安全验证准备中…')).toBeVisible({ timeout: 750 })
    await expect(page.getByRole('button', { name: '重新进行安全验证' })).toBeVisible()
    await expect(page.getByRole('button', { name: '重新进行安全验证' })).toBeEnabled()
    await page.getByRole('button', { name: '重新进行安全验证' }).click()
    await expect(page.getByRole('button', { name: '完成模拟阿里云安全验证' })).toBeVisible()
    expect(challengeCalls).toBe(3)
  })
})
