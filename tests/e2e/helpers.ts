import { expect, request, type Page } from '@playwright/test'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'

type RegistrationFixture = {
  inviteCode: string
  systemManager: { email: string; password: string }
}

/** 仅供显式 E2E stub 使用的合成限流桶；非 development stub 时服务端忽略该头。 */
export async function setE2eBucket(page: Page, seed: string) {
  // 对完整 seed 哈希，避免长邮箱截断随机前缀后重复落入同一个限流桶。
  const syntheticBucket = createHash('sha256').update(seed).digest('hex')
  await page.setExtraHTTPHeaders({ 'x-sellyond-e2e-bucket': syntheticBucket })
}

/** 贯通 UI 注册、真实邮箱验证码 stub、SystemManager 审核与新用户登录。 */
export async function completeRegistration(page: Page, input: { email: string; password: string; displayName: string }) {
  const fixture = JSON.parse(await readFile(resolve(process.cwd(), 'test-results/e2e-state.json'), 'utf8')) as RegistrationFixture
  const apiOrigin = `http://127.0.0.1:${process.env.SELLYOND_E2E_API_PORT ?? '8790'}`
  // E2E stub only: keep each synthetic account in its own rate-limit bucket while production keeps socket-derived IPs.
  await setE2eBucket(page, input.email)
  await page.goto('/')
  await page.getByRole('button', { name: '创建账户', exact: true }).click()
  await page.getByLabel('邀请码').fill(fixture.inviteCode)
  await page.getByLabel('姓名').fill(input.displayName)
  await page.getByLabel('邮箱').fill(input.email)
  await page.getByLabel('密码').fill(input.password)
  const options = await page.evaluate(async () => fetch('/api/auth/registration-options').then((response) => response.json())) as { captchaProvider: string; captchaWidgetStub?: boolean }
  if (options.captchaProvider === 'aliyun_captcha' && options.captchaWidgetStub) {
    await page.getByRole('button', { name: '完成模拟阿里云安全验证' }).click()
  }
  const signup = page.waitForResponse((response) => response.url().endsWith('/api/auth/sign-up') && response.request().method() === 'POST')
  await page.getByRole('button', { name: '创建账户', exact: true }).click()
  const signupResponse = await signup
  expect(signupResponse.status()).toBe(201)
  const signupPayload = await signupResponse.json() as { status: string; user: { id: string } }
  expect(signupPayload.status).toBe('pending_email_verification')
  const preVerification = await page.evaluate(async ({ email, password }) => {
    const session = await fetch('/api/auth/session').then((response) => response.json()) as { authenticated: boolean }
    const login = await fetch('/api/auth/sign-in', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password }) })
    return { authenticated: session.authenticated, status: login.status, body: await login.json() }
  }, input)
  expect(preVerification).toEqual({ authenticated: false, status: 403, body: { error: 'email_not_verified', canResend: true } })

  const stub = await request.newContext()
  const verificationResponse = await stub.get(`${apiOrigin}/api/auth/e2e/verification-code?email=${encodeURIComponent(input.email)}`)
  expect(verificationResponse.status()).toBe(200)
  const verification = await verificationResponse.json() as { code: string }
  for (let index = 0; index < 6; index += 1) {
    await page.getByTestId(`email-code-digit-${index}`).fill(verification.code[index]!)
  }
  const verifyResponse = page.waitForResponse((response) => response.url().endsWith('/api/auth/verify-email'))
  await page.getByRole('button', { name: '验证邮箱' }).click()
  expect((await verifyResponse).status()).toBe(200)
  const preApprovalLogin = await page.evaluate(async ({ email, password }) => {
    const response = await fetch('/api/auth/sign-in', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password }) })
    return { status: response.status, body: await response.json() }
  }, input)
  expect(preApprovalLogin).toEqual({ status: 403, body: { error: 'account_pending_approval' } })

  const systemManager = await request.newContext()
  const origin = `http://127.0.0.1:${process.env.SELLYOND_E2E_WEB_PORT ?? '4174'}`
  const managerLogin = await systemManager.post(`${apiOrigin}/api/auth/sign-in`, {
    headers: { origin },
    data: { email: fixture.systemManager.email, password: fixture.systemManager.password },
  })
  expect(managerLogin.status()).toBe(200)
  const approve = await systemManager.post(`${apiOrigin}/api/system/registrations/${signupPayload.user.id}/approve`, {
    headers: { origin }, data: {},
  })
  expect(approve.status()).toBe(200)
  await systemManager.dispose()
  await stub.dispose()

  await page.getByLabel('邮箱').fill(input.email)
  await page.getByLabel('密码').fill(input.password)
  const login = page.waitForResponse((response) => response.url().endsWith('/api/auth/sign-in'))
  await page.getByRole('button', { name: '登录', exact: true }).click()
  expect((await login).status()).toBe(200)
}

/**
 * 慢数据库连接下，固定 5 秒响应等待会在请求仍在执行时误判失败。
 * 这里只把守护超时放宽，具体状态仍由每个用例自己断言，不降低业务门槛。
 */
export const e2eResponseTimeout = 30_000

/** 等待一次符合预期方法与路径的响应；状态码仍由调用方逐项断言。 */
export function waitForApiResponse(
  page: Page,
  method: string,
  pathname: string,
) {
  return page.waitForResponse(
    (response) => response.request().method() === method && new URL(response.url()).pathname === pathname,
    { timeout: e2eResponseTimeout },
  )
}

/**
 * 保存成功提示在响应到达后才渲染，而且存活时间较短。
 * 先监听响应再点击，断言提示时不穿插其他重型请求，避免把服务端慢响应误判为产品问题。
 */
export async function expectSuccessAfterResponse(
  page: Page,
  method: string,
  pathname: string,
  trigger: () => Promise<void>,
  message: string,
  expectedStatus = 200,
) {
  const responsePromise = waitForApiResponse(page, method, pathname)
  await trigger()
  const response = await responsePromise
  expect(response.status()).toBe(expectedStatus)
  await page.getByText(message).waitFor({ state: 'visible', timeout: e2eResponseTimeout })
}
