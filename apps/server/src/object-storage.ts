import type { ObjectStorageConfig } from './config.js'

const UNSIGNED_PAYLOAD = 'UNSIGNED-PAYLOAD'

/** OSS 操作仅允许使用服务端密钥访问私有 Bucket，绝不向浏览器返回签名凭据。 */
export class OssObjectStorage {
  constructor(private readonly config: ObjectStorageConfig) {}

  /** 上传唯一生成的对象键；路径由服务端生成，不接受用户提供的任意对象键。 */
  async put(objectKey: string, file: Blob, contentType: string) {
    await this.request('PUT', objectKey, contentType, file)
  }

  /** 以私有服务端请求取回对象流，浏览器本身不直连 OSS。 */
  async get(objectKey: string) {
    return this.request('GET', objectKey)
  }

  /** 删除对象时使用同一签名流程；对象已经不存在时 OSS 返回的错误由调用层分类处理。 */
  async delete(objectKey: string) {
    await this.request('DELETE', objectKey)
  }

  /**
   * 使用 Web Crypto 实现 OSS V4 请求签名，避免新增运行时依赖。
   * OSS 只接受虚拟主机寻址；Bucket 放在 Host 中，对象键同时用于请求路径和签名规范串。
   */
  private async request(method: 'PUT' | 'GET' | 'DELETE', objectKey: string, contentType?: string, body?: Blob) {
    const encodedKey = objectKey.split('/').map(encodeURIComponent).join('/')
    const endpoint = new URL(this.config.endpoint)
    const urlPath = `/${encodedKey}`
    // 虚拟主机请求的实际 URL 不带 Bucket 前缀，但 OSS V4 规范串的 Canonical URI 仍需包含 Bucket。
    const canonicalUri = `/${encodeURIComponent(this.config.bucket)}/${encodedKey}`
    const url = new URL(urlPath, `${endpoint.protocol}//${this.config.bucket}.${endpoint.host}`)
    const now = new Date()
    // ISO 字符串的毫秒部分必须连同点号一起移除，OSS V4 只接受 YYYYMMDDTHHmmssZ。
    const timestamp = now.toISOString().replace(/[:-]|\.\d{3}/g, '')
    const date = timestamp.slice(0, 8)
    const scope = `${date}/${this.config.region}/oss/aliyun_v4_request`
    const headers = new Headers({
      'x-oss-content-sha256': UNSIGNED_PAYLOAD,
      'x-oss-date': timestamp,
    })
    if (contentType) headers.set('content-type', contentType)

    const signedHeaderNames = ['host']
    const canonicalHeaders = [
      `host:${url.host}`,
      ...(contentType ? [`content-type:${contentType.trim()}`] : []),
      `x-oss-content-sha256:${UNSIGNED_PAYLOAD}`,
      `x-oss-date:${timestamp}`,
    ].sort((left, right) => left.split(':', 1)[0]!.localeCompare(right.split(':', 1)[0]!)).join('\n') + '\n'
    const canonicalRequest = [method, canonicalUri, '', canonicalHeaders, signedHeaderNames.join(';'), UNSIGNED_PAYLOAD].join('\n')
    const stringToSign = ['OSS4-HMAC-SHA256', timestamp, scope, await sha256Hex(canonicalRequest)].join('\n')
    const signingKey = await deriveSigningKey(this.config.accessKeySecret, date, this.config.region)
    const signature = await hmacHex(signingKey, stringToSign)
    headers.set('authorization', `OSS4-HMAC-SHA256 Credential=${this.config.accessKeyId}/${scope}, AdditionalHeaders=host, Signature=${signature}`)

    const requestInit: RequestInit = method === 'GET' || method === 'DELETE'
      ? { method, headers }
      : { method, headers, body }
    const response = await fetch(url, requestInit)
    if (!response.ok) {
      // 只提取 OSS 的错误码与状态，绝不把响应原文、Bucket 或对象键写入日志。
      const providerFailure = await safeOssFailure(response)
      throw new Error(`oss_${method.toLowerCase()}_failed:${response.status}:${providerFailure}`)
    }
    return response
  }
}

/** 从有限长度的 OSS XML 错误响应中提取安全错误码，便于区分签名与权限配置问题。 */
async function safeOssFailure(response: Response) {
  const reader = response.body?.getReader()
  if (!reader) return 'unavailable'
  const chunks: Uint8Array[] = []
  let totalBytes = 0
  try {
    while (totalBytes < 4096) {
      const { done, value } = await reader.read()
      if (done || !value) break
      const remaining = 4096 - totalBytes
      const chunk = value.subarray(0, remaining)
      chunks.push(chunk)
      totalBytes += chunk.byteLength
      if (chunk.byteLength < value.byteLength) break
    }
  } catch {
    return 'unavailable'
  } finally {
    // OSS 错误体只为诊断读取前 4 KiB，剩余数据立即取消，避免无界读取。
    await reader.cancel().catch(() => undefined)
  }
  const body = new TextDecoder().decode(concatBytes(chunks, totalBytes))
  const code = /<Code>\s*([A-Za-z0-9._-]{1,80})\s*<\/Code>/i.exec(body)?.[1]
  return code ?? 'unknown'
}

/** 合并已限制在 4 KiB 内的错误响应片段。 */
function concatBytes(chunks: Uint8Array[], totalBytes: number) {
  const bytes = new Uint8Array(totalBytes)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}

/** SHA-256 输出十六进制小写，用于 OSS 规范串。 */
async function sha256Hex(value: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return toHex(new Uint8Array(digest))
}

/** HMAC-SHA256 输出十六进制小写。 */
async function hmacHex(key: Uint8Array<ArrayBuffer>, value: string) {
  const cryptoKey = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const signature = await crypto.subtle.sign('HMAC', cryptoKey, new TextEncoder().encode(value))
  return toHex(new Uint8Array(signature))
}

/** OSS V4 分层派生日期、地域、服务和请求版本签名密钥。 */
async function deriveSigningKey(secret: string, date: string, region: string) {
  let key = new TextEncoder().encode(`aliyun_v4${secret}`)
  key = await hmacBytes(key, date)
  key = await hmacBytes(key, region)
  key = await hmacBytes(key, 'oss')
  return hmacBytes(key, 'aliyun_v4_request')
}

/** 返回原始 HMAC 字节，供下一阶段派生继续使用。 */
async function hmacBytes(key: Uint8Array<ArrayBuffer>, value: string): Promise<Uint8Array<ArrayBuffer>> {
  const cryptoKey = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const signature = await crypto.subtle.sign('HMAC', cryptoKey, new TextEncoder().encode(value))
  return new Uint8Array(signature)
}

/** 不依赖 Buffer 的字节十六进制编码，兼容浏览器与 Node.js。 */
function toHex(bytes: Uint8Array) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}
