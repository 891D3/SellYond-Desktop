import { createHmac, randomUUID } from 'node:crypto'
import type { RuntimeConfig } from './config.js'
import type { VerificationEmailSender } from './registration-service.js'

function rfc3986(value: string) {
  return encodeURIComponent(value).replace(/[!'()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`)
}

/** 服务端邮件 provider；凭证不返回给浏览器且错误日志不包含邮件内容。 */
export class ConfiguredVerificationEmailSender implements VerificationEmailSender {
  constructor(private readonly config: RuntimeConfig) {}

  async sendVerification(email: string, code: string) {
    const subject = 'SellYond 邮箱验证码'
    const html = `<p>你的 SellYond 邮箱验证码是：</p><p style="font-size:32px;font-weight:bold;letter-spacing:8px">${code}</p><p>验证码 15 分钟内有效。若你未申请注册，请忽略此邮件。</p>`
    if (this.config.resendApiKey) {
      const response = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { authorization: `Bearer ${this.config.resendApiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ from: this.config.verificationEmailFrom, to: [email], subject, html }),
        signal: AbortSignal.timeout(8000),
      }).catch(() => null)
      if (!response?.ok) throw new Error('verification_email_send_failed')
      return
    }
    if (this.config.aliyunMailAccessKeyId && this.config.aliyunMailAccessKeySecret
      && this.config.aliyunMailAccountName && this.config.verificationEmailFrom) {
      const params: Record<string, string> = {
        AccessKeyId: this.config.aliyunMailAccessKeyId,
        AccountName: this.config.aliyunMailAccountName,
        AddressType: '1',
        Action: 'SingleSendMail',
        Format: 'JSON',
        HtmlBody: html,
        SignatureMethod: 'HMAC-SHA1',
        SignatureNonce: randomUUID(),
        SignatureVersion: '1.0',
        Subject: subject,
        Timestamp: new Date().toISOString(),
        ToAddress: email,
        Version: '2015-11-23',
      }
      const canonical = Object.keys(params).sort().map((key) => `${rfc3986(key)}=${rfc3986(params[key]!)}`).join('&')
      const stringToSign = `POST&%2F&${rfc3986(canonical)}`
      params.Signature = createHmac('sha1', `${this.config.aliyunMailAccessKeySecret}&`)
        .update(stringToSign).digest('base64')
      const body = new URLSearchParams(params)
      const response = await fetch('https://dm.aliyuncs.com/', {
        method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body,
        signal: AbortSignal.timeout(8000),
      }).catch(() => null)
      if (!response?.ok) throw new Error('verification_email_send_failed')
      return
    }
    throw new Error('verification_email_provider_missing')
  }
}
