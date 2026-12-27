import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto'

const SCRYPT_N = 32_768
const SCRYPT_R = 8
const SCRYPT_P = 1
const KEY_LENGTH = 64

/** promisify 无法准确推断 scrypt 的 options 重载，因此使用显式 Promise 包装。 */
function scrypt(password: string, salt: Buffer, keyLength: number, options: {
  N: number
  r: number
  p: number
  maxmem: number
}) {
  return new Promise<Buffer>((resolve, reject) => {
    scryptCallback(password, salt, keyLength, options, (error, derivedKey) => {
      if (error) reject(error)
      else resolve(derivedKey)
    })
  })
}

/**
 * 使用 Node.js 内置 scrypt 生成自描述密码摘要。
 * 摘要包含算法参数和随机盐，后续可调整成本参数而不破坏旧账号登录。
 */
export async function hashPassword(plainText: string): Promise<string> {
  const salt = randomBytes(16)
  const derived = await scrypt(plainText, salt, KEY_LENGTH, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: 64 * 1024 * 1024,
  })
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('base64url')}$${derived.toString('base64url')}`
}

/**
 * 按摘要中记录的参数校验密码，并使用 timingSafeEqual
 * 避免比较过程泄露可被利用的时间差。
 */
export async function verifyPassword(plainText: string, encoded: string): Promise<boolean> {
  const [algorithm, nValue, rValue, pValue, saltValue, hashValue] = encoded.split('$')
  if (algorithm !== 'scrypt' || !nValue || !rValue || !pValue || !saltValue || !hashValue) return false

  const expected = Buffer.from(hashValue, 'base64url')
  const salt = Buffer.from(saltValue, 'base64url')
  if (expected.length !== KEY_LENGTH) return false

  try {
    const actual = await scrypt(plainText, salt, KEY_LENGTH, {
      N: Number(nValue),
      r: Number(rValue),
      p: Number(pValue),
      maxmem: 64 * 1024 * 1024,
    })
    return timingSafeEqual(actual, expected)
  } catch {
    return false
  }
}
