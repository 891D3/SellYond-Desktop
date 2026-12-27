/** 注册与认证安全策略的纯领域规则。 */
export const PASSWORD_POLICY_MESSAGE = '密码至少 6 位，且包含大写字母、小写字母、数字和特殊字符'

/** 仅注册/改密调用此规则；登录不得检查既有密码复杂度。 */
export function meetsRegistrationPasswordPolicy(password: string) {
  return password.length >= 6 && password.length <= 128
    && /[A-Z]/.test(password)
    && /[a-z]/.test(password)
    && /[0-9]/.test(password)
    && /[^A-Za-z0-9]/.test(password)
}

export type RegistrationStatus =
  | 'active'
  | 'disabled'
  | 'pending_email_verification'
  | 'pending_approval'
  | 'rejected'

/** 已知账号状态的登录错误码；未知邮箱仍使用通用凭据错误避免枚举。 */
export function loginStatusError(status: RegistrationStatus) {
  switch (status) {
    case 'pending_email_verification': return { code: 'email_not_verified', status: 403, canResend: true }
    case 'pending_approval': return { code: 'account_pending_approval', status: 403 }
    case 'rejected': return { code: 'account_rejected', status: 403 }
    case 'disabled': return { code: 'account_disabled', status: 403 }
    case 'active': return null
  }
}

export const AUTH_LIMITS = {
  accountPasswordFailures: { count: 5, windowMs: 15 * 60_000, lockMs: 15 * 60_000 },
  ipCaptchaThreshold: { count: 20, windowMs: 10 * 60_000 },
  ipLockThreshold: { count: 50, windowMs: 10 * 60_000, lockMs: 30 * 60_000 },
  registrationPerIp: { count: 10, windowMs: 24 * 60 * 60_000 },
  emailSendPerAddress: { count: 5, windowMs: 24 * 60 * 60_000, cooldownMs: 60_000 },
  emailSendPerIp: { count: 20, windowMs: 24 * 60 * 60_000 },
} as const

/** PoW 验证条件：SHA-256 challenge digest 的前缀零位不得少于 difficulty。 */
export function hasProofOfWork(digestHex: string, difficultyBits: number) {
  if (!/^[0-9a-f]{64}$/i.test(digestHex) || !Number.isInteger(difficultyBits)
    || difficultyBits < 0 || difficultyBits > 32) return false
  const fullZeroBytes = Math.floor(difficultyBits / 8)
  const remainingBits = difficultyBits % 8
  for (let index = 0; index < fullZeroBytes; index += 1) {
    if (digestHex.slice(index * 2, index * 2 + 2) !== '00') return false
  }
  if (!remainingBits) return true
  return (Number.parseInt(digestHex.slice(fullZeroBytes * 2, fullZeroBytes * 2 + 2), 16)
    >> (8 - remainingBits)) === 0
}
