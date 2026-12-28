import { AppError } from './errors.js'

/** 报告文件 URL 被拒时只携带固定错误码和经过长度限制的主机名供服务端诊断。 */
export class OzonReportUrlRejection extends AppError {
  constructor(code: string, readonly reportHostname: string | null) {
    super(code, 503)
  }
}

/** Ozon endpoint 方法与对应 schema 在代码中显式定义；不接受调用方提供 URL、path 或 headers。 */
export type OzonCredentials = { clientId: string; apiKey: string }
export type OzonVerification = { expiresAt: string | null; companyName: string | null; country: string | null }
export type OzonPackageLabels = { contentType: 'application/pdf'; pdf: Buffer; upstreamStatus: number }
export type OzonPackageLabelTask = { taskId: number; taskType: string | null; upstreamStatus: number }
/** Ozon get 合同列出的四个任务状态；未列出的值一律按无效响应处理。 */
const packageLabelStatusCodes = ['pending', 'in_progress', 'completed', 'error'] as const
type PackageLabelStatusCode = (typeof packageLabelStatusCodes)[number]
type OzonPackageLabelTaskStatus = {
  status: PackageLabelStatusCode
  fileUrl: string | null
  errorCode: string | null
  upstreamStatus: number
}
export type OzonPackageLabelDiagnostic = {
  endpoint: string
  host?: string
  httpStatus: number | null
  contentType: string | null
  jsonTopLevelKeys?: string[]
  /** 任务状态码（pending/in_progress/completed/error）；只保留短标识符，不含响应正文。 */
  statusCode?: string | null
  /** file_url 是否为非空字符串；从不记录 URL、签名或路径本身。 */
  fileUrlPresent?: boolean
  pdfMagicValid?: boolean
  byteLength?: number
  errorCode?: string | null
}

/** 标签任务的轮询间隔与次数上限：默认 15 秒一轮、最多 3 次读取，约 30 秒后返回可重试状态。 */
const packageLabelPollDelayMs = 15_000
const packageLabelMaxPolls = 3
export type OzonProductListItem = { productId: string; offerId: string; platformProductSku: string | null }
export type OzonMetricResult<T> = { value: T; upstreamStatus: number }
export type OzonWarehouse = { warehouseId: string; isRfbs: boolean; active: boolean }
export type OzonProductPrice = {
  productId: string
  price: string | null
  marketingSellerPrice: string | null
  minPrice: string | null
  currencyCode: string | null
  volumeWeightKg: string | null
}
export type OzonProductListPage = { items: OzonProductListItem[]; nextCursor: string }
export type OzonProductSource = {
  productId: string
  name: string | null
  primaryImageUrl: string | null
  imageUrls: string[] | null
  sourceCreatedAt: string | null
  volumeWeightKg: string | null
  rawStatus: Record<string, unknown>
  rawResponse: Record<string, unknown>
}

type OzonFetch = (input: URL, init: RequestInit) => Promise<Response>
export type OzonObservation = {
  endpointPath: string
  attempt: number
  status: number | null
  sameOriginRedirect: boolean
  targetHost: string | null
  targetPath: string | null
  elapsedMs: number
  code: string
  category: 'success' | 'redirect_challenge' | 'redirect_rejected' | 'network_error' | 'upstream_error' | 'invalid_response'
  upstreamCode?: string | null
  upstreamMessage?: string | null
}
type OzonObserver = (observation: OzonObservation) => void
type Endpoint = 'verifyRoles' | 'sellerInfo' | 'listProducts' | 'productInfoList' | 'metric' | 'orders' | 'packageLabelCreate' | 'packageLabelGet'

const ozonOfficialOrigin = 'https://api-seller.ozon.ru'
const approvedPackageLabelFileHosts = new Set(['ozon.ru', 'ozone.ru', 'ir-21.ozonstatic.cn'])

const bodyCaps: Record<Endpoint, number> = {
  verifyRoles: 64 * 1024,
  sellerInfo: 64 * 1024,
  listProducts: 2 * 1024 * 1024,
  productInfoList: 4 * 1024 * 1024,
  metric: 8 * 1024 * 1024,
  orders: 8 * 1024 * 1024,
  packageLabelCreate: 64 * 1024,
  packageLabelGet: 64 * 1024,
}

const sensitiveKey = /(?:api[-_]?key|client[-_]?id|authorization|access[-_]?token|refresh[-_]?token|secret|password|credential)/i
const diagnosticBodyCap = 16 * 1024

/** 错误码只记录短数字代码，避免把自由格式标识符误当作安全诊断。 */
function sanitizeUpstreamCode(value: unknown) {
  const code = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value
  return typeof code === 'string' && /^\d{1,10}$/.test(code) ? code : null
}

/** 只把已识别的状态枚举校验错误映射为固定文案；其他原文一律丢弃。 */
function safeUpstreamValidationMessage(value: unknown) {
  if (typeof value !== 'string' || value.length > 2_048) return null
  const normalized = [...value].map(character => {
    const code = character.charCodeAt(0)
    return code <= 0x1f || (code >= 0x7f && code <= 0x9f) ? ' ' : character
  }).join('').replace(/\s+/g, ' ').trim()
  return /^invalid argument(?::\s*|\s+)(?:filter\.)?statuses(?:\b|[.:])/i.test(normalized)
    ? 'Invalid argument: statuses must contain only valid Ozon enum values.'
    : null
}

/** 仅读取有大小上限的 JSON 错误 envelope，并只保留两个诊断字段。 */
async function upstreamErrorDiagnostics(response: Response) {
  if (!response.headers.get('content-type')?.toLowerCase().includes('application/json')) return {}
  try {
    const raw = await readBounded(response.clone(), diagnosticBodyCap)
    const payload = object(JSON.parse(raw))
    if (!payload) return {}
    const error = object(payload.error) ?? payload
    const upstreamCode = sanitizeUpstreamCode(error.upstreamCode ?? error.code)
    const upstreamMessage = safeUpstreamValidationMessage(error.upstreamMessage ?? error.message)
    return { upstreamCode, upstreamMessage }
  } catch {
    return {}
  }
}

function boundedString(value: unknown, maximum: number) {
  return typeof value === 'string' && value.length > 0 && value.length <= maximum ? value : null
}

async function readBounded(response: Response, maximum: number) {
  const rawLength = response.headers.get('content-length')
  if (rawLength && /^\d+$/.test(rawLength) && Number(rawLength) > maximum) {
    await response.body?.cancel()
    throw new AppError('channel_ozon_invalid_response', 503)
  }
  if (!response.body) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > maximum) {
      await reader.cancel()
      throw new AppError('channel_ozon_invalid_response', 503)
    }
    chunks.push(value)
  }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength }
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes) } catch {
    throw new AppError('channel_ozon_invalid_response', 503)
  }
}

/** 二进制标签只在内存中读取，并在达到上限时中止响应流。 */
async function readBytesBounded(response: Response, maximum: number) {
  const rawLength = response.headers.get('content-length')
  if (rawLength && /^\d+$/.test(rawLength) && Number(rawLength) > maximum) {
    await response.body?.cancel()
    throw new AppError('ozon_package_label_invalid_response', 503)
  }
  if (!response.body) return Buffer.alloc(0)
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > maximum) {
      await reader.cancel()
      throw new AppError('ozon_package_label_invalid_response', 503)
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)), size)
}

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

/** success 观测必须经过对应 endpoint 的 envelope 和关键字段校验。 */
function validEndpointResponse(path: string, value: Record<string, unknown>, requestBody: unknown) {
  const arrayOfObjects = (items: unknown, maximum: number) => Array.isArray(items)
    && items.length <= maximum && items.every((item) => object(item) !== null)
  if (path === '/v3/product/list') {
    const result = object(value.result)
    return Boolean(result && Array.isArray(result.items) && result.items.length <= 1000
      && result.items.every((raw) => {
        const item = object(raw)
        const productId = item && (typeof item.product_id === 'string' && /^\d{1,40}$/.test(item.product_id)
          ? item.product_id : Number.isSafeInteger(item.product_id) && Number(item.product_id) >= 0 ? String(item.product_id) : null)
        return Boolean(productId && item && boundedString(item.offer_id, 200))
      })
      && (result.last_id === '' || boundedString(result.last_id, 500) !== null)
      && (object(requestBody) === null || result.items.length <= Number(object(requestBody)?.limit)))
  }
  if (path === '/v3/product/info/list') return Array.isArray(value.items) && value.items.length <= 1000
    && value.items.every((raw) => {
      const item = object(raw)
      return Boolean(item && productIdOf(item.id ?? item.product_id))
    })
  if (path === '/v4/posting/fbs/list' || path === '/v4/posting/fbs/unfulfilled/list') {
    return arrayOfObjects(value.postings, 100) && typeof value.has_next === 'boolean'
      && (value.cursor === undefined || typeof value.cursor === 'string')
  }
  if (path === '/v3/posting/fbs/get') {
    const detail = value.result === undefined ? value : object(value.result)
    if (!detail || !boundedString(detail.posting_number, 120) || typeof detail.status !== 'string') return false
    if (detail.products !== undefined && (!Array.isArray(detail.products) || detail.products.length > 100
      || !detail.products.every((product: unknown) => object(product) !== null))) return false
    if (detail.available_actions !== undefined && (!Array.isArray(detail.available_actions) || detail.available_actions.length > 50
      || !detail.available_actions.every((action: unknown) => boundedString(action, 100) !== null))) return false
    return true
  }
  if (path === '/v3/posting/fbs/package-label/create') {
    const tasks = value.tasks
    const requestedNumbers = object(requestBody)?.posting_numbers
    return Array.isArray(tasks) && tasks.length >= 1 && tasks.length <= 20
      && tasks.every((raw) => {
        const task = object(raw)
        if (!task) return false
        // Ozon 合同把 task_type 标为可选；缺失时只要求任务号可用，标签类型留空。
        const taskTypeValid = task.task_type === undefined || task.task_type === null || boundedString(task.task_type, 40) !== null
        return typeof task.task_id === 'number' && Number.isSafeInteger(task.task_id) && task.task_id > 0 && taskTypeValid
      })
      && Array.isArray(requestedNumbers) && requestedNumbers.length >= 1 && requestedNumbers.length <= 20
  }
  if (path === '/v2/posting/fbs/package-label/get') {
    const requestedTaskId = object(requestBody)?.task_id
    const status = value.status === undefined || value.status === null ? null : object(value.status)
    const error = value.error === undefined || value.error === null ? null : object(value.error)
    // 合同把三个顶层字段都标为可选：未就绪时 file_url 可能是空串，失败时可能只有 error 而没有 status。
    const fileUrlValid = value.file_url === undefined || value.file_url === null || value.file_url === ''
      || boundedString(value.file_url, 4_096) !== null
    const statusValid = value.status === undefined || value.status === null
      || (status !== null && (status.code === undefined || packageLabelStatusCode(status.code) !== null))
    const errorValid = value.error === undefined || value.error === null
      || (error !== null
        && (error.code === undefined || typeof error.code === 'string')
        && (error.message === undefined || typeof error.message === 'string'))
    // 至少要能读出状态码或错误码，否则无法判断任务进展，仍按无效响应拒绝。
    const hasProgressSignal = (status !== null && packageLabelStatusCode(status.code) !== null)
      || (error !== null && typeof error.code === 'string')
    return typeof requestedTaskId === 'number' && Number.isSafeInteger(requestedTaskId) && requestedTaskId > 0
      && fileUrlValid && statusValid && errorValid && hasProgressSignal
  }
  if (path === '/v1/roles') return (value.expires_at === undefined || typeof value.expires_at === 'string')
    && (value.roles === undefined || (Array.isArray(value.roles) && value.roles.length <= 1000
      && value.roles.every((raw: unknown) => {
        const role = object(raw)
        return Boolean(role && (role.name === undefined || typeof role.name === 'string')
          && (role.methods === undefined || (Array.isArray(role.methods) && role.methods.every((method) => typeof method === 'string'))))
      })))
  if (path === '/v1/seller/info') return (value.company === undefined || object(value.company) !== null)
    && (value.ratings === undefined || arrayOfObjects(value.ratings, 1000))
    && (value.subscription === undefined || object(value.subscription) !== null)
  if (path === '/v1/report/products/create') return object(value.result) !== null
    && boundedString(object(value.result)?.code, 300) !== null
  if (path === '/v1/report/info') {
    const report = object(value.result)
    return Boolean(report && ['failed', 'success', 'waiting', 'processing'].includes(String(report.status))
      && (report.status !== 'success' || boundedString(report.file, 4_096)))
  }
  if (path === '/v2/warehouse/list') return Array.isArray(value.warehouses) && value.warehouses.length <= 100
    && typeof value.has_next === 'boolean'
    && value.warehouses.every((raw: unknown) => {
      const warehouse = object(raw)
      return Boolean(warehouse && productIdOf(warehouse.warehouse_id)
        && typeof warehouse.is_rfbs === 'boolean' && typeof warehouse.status === 'string')
    })
  if (path === '/v4/product/info/stocks') return arrayOfObjects(value.items, 1000)
    && typeof value.cursor === 'string' && value.cursor.length <= 500
  if (path === '/v2/product/info/stocks-by-warehouse/fbs') return Array.isArray(value.products) && value.products.length <= 1000
    && typeof value.has_next === 'boolean'
    && value.products.every((raw: unknown) => {
      const item = object(raw)
      if (!item || !positiveInt64Sku(item.sku)) return item !== null
      return Boolean(productIdOf(item.warehouse_id) && nonNegativeInteger(item.present) !== null
        && nonNegativeInteger(item.reserved) !== null && nonNegativeInteger(item.free_stock) !== null)
    })
  if (path === '/v1/analytics/stocks') {
    const requestedSkus = new Set(Array.isArray(object(requestBody)?.skus) ? object(requestBody)!.skus as string[] : [])
    if (!arrayOfObjects(value.items, 1000)) return false
    return (value.items as unknown[]).every((raw) => {
      const item = object(raw)
      const sku = item ? positiveInt64Sku(item.sku) : null
      if (!sku || !requestedSkus.has(sku)) return item !== null
      return Boolean(productIdOf(item!.warehouse_id) && nonNegativeInteger(item!.available_stock_count) !== null
        && nonNegativeInteger(item!.valid_stock_count) !== null)
    })
  }
  if (path === '/v5/product/info/prices') return Array.isArray(value.items) && value.items.length <= 100
    && typeof value.cursor === 'string' && value.items.every((raw) => {
      const item = object(raw)
      return Boolean(item && productIdOf(item.product_id))
    })
  if (path === '/v1/product/rating-by-sku') return arrayOfObjects(value.products, 1000)
  if (path === '/v2/review/list') return Array.isArray(value.reviews) && value.reviews.length <= 100
    && typeof value.has_next === 'boolean'
    && value.reviews.every((raw: unknown) => {
      const review = object(raw)
      return Boolean(review && boundedString(review.id, 200))
    })
  return false
}

function invalidResponseCode(endpoint: Endpoint) {
  return endpoint === 'listProducts' || endpoint === 'productInfoList'
    ? 'ozon_products_invalid_response'
    : endpoint === 'orders' ? 'ozon_orders_invalid_response'
      : endpoint === 'packageLabelCreate' || endpoint === 'packageLabelGet' ? 'ozon_package_label_invalid_response' : 'channel_ozon_invalid_response'
}

/** 只根据短小、已知错误文本识别标签未生成；其余上游正文一律不进入日志或错误码。 */
async function packageLabelErrorCode(response: Response) {
  if (![400, 404, 409, 422].includes(response.status)) return null
  try {
    const raw = await readBounded(response.clone(), 16 * 1024)
    const payload = object(JSON.parse(raw))
    if (!payload) return null
    const error = object(payload.error) ?? payload
    const code = safePackageLabelErrorCode(error.code)
    const message = [error.message, error.error].filter((value): value is string => typeof value === 'string' && value.length <= 500).join(' ')
    return /not[_\s]+ready|postings_not_ready/i.test(code ?? '')
      || /not\s+ready|not\s+assembled|label(?:\s+is)?\s+not\s+(?:ready|generated|available)|posting\s+is\s+not\s+assembled|the\s+next\s+postings\s+aren't\s+ready/i.test(message)
      ? 'ozon_package_label_not_ready' : null
  } catch {
    return null
  }
}

/** 冒烟诊断只读出 HTTP 元数据、JSON 顶层字段、任务状态和错误码，不保留其他响应值。 */
async function observePackageLabelResponse(response: Response, endpoint: string, observer?: (value: OzonPackageLabelDiagnostic) => void) {
  if (!observer) return
  const contentType = response.headers.get('content-type')
  const diagnostic: OzonPackageLabelDiagnostic = {
    endpoint,
    httpStatus: response.status,
    contentType,
  }
  if (contentType?.toLowerCase().includes('application/json')) {
    try {
      const raw = await readBounded(response.clone(), 128 * 1024)
      const payload = object(JSON.parse(raw))
      if (payload) {
        diagnostic.jsonTopLevelKeys = Object.keys(payload).sort()
        const error = object(payload.error) ?? payload
        diagnostic.errorCode = safePackageLabelErrorCode(error.code)
        const status = object(payload.status)
        const statusCode = safePackageLabelErrorCode(status?.code)
        if (statusCode !== null) diagnostic.statusCode = statusCode
        // 仅当响应确实带有 file_url 字段时记录是否为空，从不复制签名 URL、文件名或路径。
        if (payload.file_url !== undefined) diagnostic.fileUrlPresent = typeof payload.file_url === 'string' && payload.file_url.length > 0
      }
    } catch {
      // 诊断解析失败时保留 HTTP/content type，不复制响应正文。
    }
  }
  try { observer(diagnostic) } catch { /* 冒烟诊断回调故障不得改变请求结果。 */ }
}

function validPackageLabelPostingNumbers(postingNumbers: string[]) {
  return Array.isArray(postingNumbers) && postingNumbers.length >= 1 && postingNumbers.length <= 20
    && postingNumbers.every((postingNumber) => typeof postingNumber === 'string'
      && postingNumber.length >= 1 && postingNumber.length <= 120 && !postingNumber.split('').some((character) => {
        const code = character.charCodeAt(0)
        return code <= 0x20 || code === 0x7f
      }))
    && new Set(postingNumbers).size === postingNumbers.length
}

function safePackageLabelErrorCode(value: unknown) {
  return typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,120}$/.test(value) ? value : null
}

/** 只把合同列出的状态码归一为小写；其他值保持无效，不使用猜测的状态。 */
function packageLabelStatusCode(value: unknown): PackageLabelStatusCode | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim().toLowerCase()
  return (packageLabelStatusCodes as readonly string[]).includes(normalized) ? normalized as PackageLabelStatusCode : null
}

/** 标签文件仅允许 Ozon 根域或 E2E 指定的精确 loopback origin。 */
function packageLabelFileUrlFailure(url: URL, testOrigin: string, loopbackTestTransport: boolean) {
  if (url.username || url.password || url.hash) return 'ozon_package_label_download_url_rejected'
  if (loopbackTestTransport) {
    return url.protocol === 'http:' && url.origin === testOrigin
      && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname.toLowerCase())
      ? null
      : 'ozon_package_label_download_url_rejected'
  }
  return url.protocol === 'https:' && !url.port && approvedPackageLabelFileHosts.has(url.hostname.toLowerCase())
    ? null
    : 'ozon_package_label_download_url_rejected'
}

function safePackageLabelHost(url: URL) {
  return `${url.protocol}//${url.host}`
}

/** 只分类 Ozon 官方已公布的固定错误文本，不将 provider 原文传给调用方或写入日志。 */
async function classifyForbiddenResponse(response: Response) {
  try {
    const raw = await readBounded(response, 16 * 1024)
    let payload: unknown = raw
    try { payload = JSON.parse(raw) } catch { /* 官方部分错误以纯文本返回。 */ }
    const messages: string[] = []
    const visit = (value: unknown) => {
      if (typeof value === 'string' && value.length <= 2_048) messages.push(value)
      else if (Array.isArray(value)) value.forEach(visit)
      else {
        const record = object(value)
        if (record) Object.values(record).forEach(visit)
      }
    }
    visit(payload)
    if (messages.some((message) => message.includes('Api-Key is missing a required role for a method'))) {
      return 'channel_ozon_permission_insufficient'
    }
    if (messages.some((message) => message.toLowerCase().includes('not available with existing subscription'))) {
      return 'channel_ozon_subscription_unavailable'
    }
    if (messages.some((message) => message.includes('Api-Key is restricted to specific IP addresses'))) {
      return 'channel_ozon_access_restricted'
    }
    if (messages.some((message) => message.includes('Api-Key is deactivated, use another one or generate a new one'))) {
      return 'channel_ozon_credentials_rejected'
    }
  } catch {
    // 无法安全解析时只返回通用拒绝类别。
  }
  return 'channel_ozon_request_rejected'
}

function retryDelay(response: Response) {
  const value = response.headers.get('retry-after')?.trim()
  if (!value) return 150
  const seconds = Number(value)
  if (/^\d+(?:\.\d+)?$/.test(value) && Number.isFinite(seconds)) {
    return Math.min(60_000, Math.max(0, seconds * 1_000))
  }
  const date = Date.parse(value)
  return Number.isFinite(date) ? Math.min(60_000, Math.max(0, date - Date.now())) : 150
}

/** 只把 Set-Cookie 的首个 name=value 部分提取到本次请求内存，不保留属性或写入日志。 */
function responseCookiePairs(headers: Headers) {
  const values = typeof headers.getSetCookie === 'function'
    ? headers.getSetCookie()
    : [headers.get('set-cookie')].filter((value): value is string => Boolean(value))
  const pairs = new Map<string, string>()
  for (const value of values) {
    const pair = value.split(';', 1)[0]?.trim() ?? ''
    const separator = pair.indexOf('=')
    if (separator < 1) continue
    const name = pair.slice(0, separator)
    const cookieValue = pair.slice(separator + 1)
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/.test(name)
      || !/^[\x21-\x3A\x3C-\x7E]{0,4096}$/.test(cookieValue)) continue
    pairs.set(name, cookieValue)
  }
  return pairs
}

/** 同源检查使用解析后的 URL 字段；跨 origin、凭证 URL、fragment 和路径变化一律拒绝。 */
function challengeTarget(location: string | null, original: URL, allowLoopback: boolean) {
  if (!location || location.length > 2_048 || /[\r\n\0]/.test(location)) return null
  let target: URL
  try { target = new URL(location, original) } catch { return null }
  if (target.protocol !== original.protocol || target.hostname.toLowerCase() !== original.hostname.toLowerCase()
    || target.port !== original.port || target.pathname !== original.pathname || target.origin !== original.origin
    || target.username || target.password || target.hash) return null
  const host = target.hostname.toLowerCase()
  if (!allowLoopback && ['localhost', '127.0.0.1', '[::1]'].includes(host)) return null
  return target
}

function defaultOzonObserver(observation: OzonObservation) {
  console.info('[ozon_upstream]', observation)
}

function redactSensitiveFields(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactSensitiveFields)
  const record = object(value)
  if (!record) return value
  return Object.fromEntries(Object.entries(record).map(([key, entry]) => [
    key,
    sensitiveKey.test(key) ? '[REDACTED]' : redactSensitiveFields(entry),
  ]))
}

function productIdOf(value: unknown) {
  if (typeof value === 'string' && /^\d{1,40}$/.test(value)) return value
  if (Number.isSafeInteger(value) && Number(value) >= 0) return String(value)
  return null
}

/** Ozon SKU 使用正 int64 的规范十进制文本；拒绝 0、前导零和超范围值。 */
function positiveInt64Sku(value: unknown) {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? String(value) : null
  if (typeof value !== 'string' || !/^[1-9]\d{0,18}$/.test(value)) return null
  return BigInt(value) <= 9_223_372_036_854_775_807n ? value : null
}

/** 仅接受商品详情中明确命名的图片 URL，不尝试解析未知对象结构。 */
function imageUrl(value: unknown) {
  if (typeof value !== 'string' || value.length > 4_096) return null
  try {
    const parsed = new URL(value)
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password ? parsed.toString() : null
  } catch {
    return null
  }
}

function imageUrls(value: unknown) {
  if (!Array.isArray(value) || value.length > 100) return null
  return value.map(imageUrl).filter((url): url is string => url !== null)
}

function sourceDate(value: unknown) {
  if (typeof value !== 'string' || value.length > 100) return null
  const timestamp = Date.parse(value)
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null
}

function productStatus(item: Record<string, unknown>) {
  const rawStatus: Record<string, unknown> = {}
  const visibility = object(item.visibility_details)
  for (const [key, value] of [
    ['has_price', visibility?.has_price],
    ['has_stock', visibility?.has_stock],
    ['is_archived', item.is_archived],
    ['is_autoarchived', item.is_autoarchived],
  ] as const) {
    rawStatus[key] = typeof value === 'boolean' ? value : null
  }
  const status = boundedString(item.status, 80)
  const statuses = Array.isArray(item.statuses) ? item.statuses : []
  rawStatus.ready_to_sell = status === 'ready_to_sell' || statuses.some((value) => object(value)?.status === 'ready_to_sell')
  // Ozon 可能在 statuses 中提供细化状态；先保留来源原值，不猜测未验证的枚举语义。
  if (item.statuses !== undefined) rawStatus.statuses = redactSensitiveFields(item.statuses)
  return rawStatus
}

export function normalizeOzonProductStatus(
  rawStatus: Record<string, unknown>,
  observedVisibility?: 'IN_SALE' | 'ARCHIVED' | 'ALL' | Array<'IN_SALE' | 'ARCHIVED' | 'ALL'>,
): 'on_sale' | 'archived' | 'unknown' {
  const observations = new Set(Array.isArray(observedVisibility) ? observedVisibility : observedVisibility ? [observedVisibility] : [])
  // 归档 flags 优先级最高，且不依赖各 visibility pass 的到达顺序。
  if (rawStatus.is_archived === true || rawStatus.is_autoarchived === true) return 'archived'
  if (rawStatus.ready_to_sell === true) return 'on_sale'
  if (observations.has('IN_SALE')) return 'on_sale'
  if (observations.has('ALL') && rawStatus.has_price === true) return 'on_sale'
  if (observations.has('ARCHIVED')) return 'archived'
  return 'unknown'
}

/** 共享的 Ozon Seller API client。生产 origin 只来自已校验的 RuntimeConfig。 */
export class OzonClient {
  private readonly origin: string
  private readonly loopbackTestTransport: boolean

  constructor(options: { sellerApiOrigin: string; testApiOrigin?: string }, private readonly fetcher: OzonFetch = fetch, private readonly observer: OzonObserver = defaultOzonObserver) {
    const testOrigin = options.testApiOrigin
    if (testOrigin) {
      const parsed = new URL(testOrigin)
      if (parsed.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)
        || parsed.pathname !== '/' || parsed.search || parsed.hash || parsed.username || parsed.password) {
        throw new Error('Ozon test origin must use loopback HTTP')
      }
      this.origin = parsed.origin
      this.loopbackTestTransport = true
    } else {
      this.origin = options.sellerApiOrigin
      this.loopbackTestTransport = false
    }
  }

  /** 创建或替换连接时验证本次提交的短暂凭证，不读写凭证库。 */
  async verifyCredentials(credentials: OzonCredentials): Promise<OzonVerification> {
    const roles = await this.post('verifyRoles', '/v1/roles', credentials, {})
    const seller = await this.post('sellerInfo', '/v1/seller/info', credentials, {})
    const rolesObject = object(roles)
    const sellerObject = object(seller)
    const company = object(sellerObject?.company)
    const expiry = typeof rolesObject?.expires_at === 'string' && Number.isFinite(Date.parse(rolesObject.expires_at))
      ? new Date(rolesObject.expires_at).toISOString() : null
    return { expiresAt: expiry, companyName: boundedString(company?.name, 240), country: boundedString(company?.country, 120) }
  }

  /** 仅读取在售商品；request/response 字段按 Ozon 官方 /v3/product/list 资料窄化校验。 */
  async listProducts(credentials: OzonCredentials, input: { visibility: 'IN_SALE' | 'ARCHIVED' | 'ALL'; lastId: string; limit: number }): Promise<OzonProductListPage> {
    if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 1000 || input.lastId.length > 500) {
      throw new AppError('ozon_products_invalid_input', 400)
    }
    const value = object(await this.post('listProducts', '/v3/product/list', credentials, {
      filter: { visibility: input.visibility }, last_id: input.lastId, limit: input.limit,
    }))
    const result = object(value?.result)
    if (!Array.isArray(result?.items) || result.items.length > input.limit) throw new AppError('ozon_products_invalid_response', 503)
    const items: OzonProductListItem[] = []
    for (const itemValue of result.items) {
      const item = object(itemValue)
      const productId = item && (typeof item.product_id === 'string' && /^\d{1,40}$/.test(item.product_id)
        ? item.product_id : Number.isSafeInteger(item.product_id) && Number(item.product_id) >= 0 ? String(item.product_id) : null)
      const offerId = item ? boundedString(item.offer_id, 200) : null
      const platformProductSku = item ? positiveInt64Sku(item.sku) : null
      if (!productId || !offerId) throw new AppError('ozon_products_invalid_response', 503)
      items.push({ productId, offerId, platformProductSku })
    }
    const nextCursor = result.last_id === '' ? '' : boundedString(result.last_id, 500)
    if (nextCursor === null) throw new AppError('ozon_products_invalid_response', 503)
    return { items, nextCursor }
  }

  /** 读取 Ozon 当前详情状态；仅在用户请求诊断时把脱敏的商品原始对象返回给页面。 */
  async productInfoList(credentials: OzonCredentials, productIds: string[]): Promise<OzonProductSource[]> {
    if (!productIds.length || productIds.length > 1000 || productIds.some((productId) => !/^\d{1,40}$/.test(productId))) {
      throw new AppError('ozon_products_invalid_input', 400)
    }
    const payload = object(await this.post('productInfoList', '/v3/product/info/list', credentials, { product_id: productIds }))
    const items = payload && Array.isArray(payload.items) ? payload.items : null
    if (!items || items.length > 1000) throw new AppError('ozon_products_invalid_response', 503)
    return items.map(object).flatMap((item) => {
      const productId = item ? productIdOf(item.id ?? item.product_id) : null
      if (!item || !productId) return []
      return [{
        productId,
        name: boundedString(item.name, 1_000),
        primaryImageUrl: imageUrls(item.primary_image)?.[0] ?? null,
        imageUrls: imageUrls(item.images),
        sourceCreatedAt: sourceDate(item.created_at),
        // Ozon 将 volume_weight 定义为商品的体积重量，产品清单以 kg 展示。
        volumeWeightKg: nonNegativeDecimal(item.volume_weight),
        rawStatus: productStatus(item),
        rawResponse: redactSensitiveFields(item) as Record<string, unknown>,
      }]
    })
  }

  async productInfo(credentials: OzonCredentials, productId: string): Promise<OzonProductSource> {
    const items = await this.productInfoList(credentials, [productId])
    const item = items.find((candidate) => candidate.productId === productId)
    if (!item) throw new AppError('ozon_products_info_not_found', 404)
    return item
  }

  /** 请求商品报告并等待有限时长；CSV 下载地址只作为不可信输入使用。 */
  async websitePriceReport(credentials: OzonCredentials): Promise<string> {
    const created = object(await this.post('metric', '/v1/report/products/create', credentials, {
      language: 'RU', offer_id: [], search: '', sku: [], visibility: 'ALL',
    }))
    const result = object(created?.result)
    const code = boundedString(result?.code, 300)
    if (!code) throw new AppError('channel_ozon_invalid_response', 503)
    const deadline = Date.now() + 60_000
    for (let attempt = 0; attempt < 40 && Date.now() < deadline; attempt += 1) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 1_500))
      const info = object(await this.post('metric', '/v1/report/info', credentials, { code }))
      const report = object(info?.result)
      const status = report?.status
      if (status === 'failed') throw new AppError('channel_ozon_report_failed', 503)
      if (status === 'success') {
        const file = boundedString(report?.file, 4_096)
        if (!file) throw new AppError('channel_ozon_report_file_missing', 503)
        return this.downloadReport(file)
      }
      if (status !== 'waiting' && status !== 'processing') throw new AppError('channel_ozon_report_invalid_status', 503)
    }
    throw new AppError('channel_ozon_report_pending', 503)
  }

  /** 获取 FBS/rFBS 仓库目录；只接受仓库 ID 与 is_rfbs 显式标记。 */
  async sellerWarehouses(credentials: OzonCredentials, onPage?: () => Promise<void>): Promise<OzonMetricResult<OzonWarehouse[]>> {
    const warehouses: OzonWarehouse[] = []
    const seenCursors = new Set<string>()
    let cursor = ''
    let upstreamStatus = 200
    for (let page = 0; page < 100; page += 1) {
      if (cursor && seenCursors.has(cursor)) throw new AppError('channel_ozon_warehouse_pagination_invalid', 503)
      if (cursor) seenCursors.add(cursor)
      const response = await this.postWithStatus('metric', '/v2/warehouse/list', credentials, { limit: 100, cursor })
      upstreamStatus = response.upstreamStatus
      const payload = object(response.value)
      if (!Array.isArray(payload?.warehouses) || payload.warehouses.length > 100 || typeof payload.has_next !== 'boolean') {
        throw new AppError('channel_ozon_invalid_response', 503, upstreamStatus)
      }
      for (const value of payload.warehouses) {
        const item = object(value)
        const warehouseId = item ? productIdOf(item.warehouse_id) : null
        if (!item || !warehouseId || typeof item.is_rfbs !== 'boolean' || typeof item.status !== 'string') {
          throw new AppError('channel_ozon_invalid_response', 503, upstreamStatus)
        }
        warehouses.push({ warehouseId, isRfbs: item.is_rfbs, active: item.status === 'created' })
      }
      await onPage?.()
      if (!payload.has_next) return { value: warehouses, upstreamStatus }
      const next = boundedString(payload.cursor, 500)
      if (!next || next === cursor || seenCursors.has(next)) {
        throw new AppError('channel_ozon_warehouse_pagination_invalid', 503, upstreamStatus)
      }
      cursor = next
    }
    throw new AppError('channel_ozon_warehouse_pagination_limit', 503, upstreamStatus)
  }

  /** Ozon Seller API aggregates FBS, rFBS and FBP; FBO is read separately via analytics. */
  async productStocks(credentials: OzonCredentials, productIds: string[]): Promise<OzonMetricResult<Array<{ productId: string; stocks: Array<{ type: string; present: string; reserved: string; available: string | null }> }>>> {
    if (!productIds.length || productIds.length > 1000 || productIds.some((id) => !/^\d{1,40}$/.test(id))) {
      throw new AppError('channel_ozon_invalid_input', 400)
    }
    const items: Array<{ productId: string; stocks: Array<{ type: string; present: string; reserved: string; available: string | null }> }> = []
    const expected = new Set(productIds)
    const seenCursors = new Set<string>()
    let cursor = ''
    let upstreamStatus = 200
    for (let page = 0; page < 100; page += 1) {
      if (cursor && seenCursors.has(cursor)) throw new AppError('channel_ozon_stock_pagination_invalid', 503)
      if (cursor) seenCursors.add(cursor)
      const response = await this.postWithStatus('metric', '/v4/product/info/stocks', credentials, {
        cursor, filter: { product_id: productIds, visibility: 'ALL' }, limit: 1000,
      })
      upstreamStatus = response.upstreamStatus
      const payload = object(response.value)
      if (!Array.isArray(payload?.items) || payload.items.length > 1000) throw new AppError('channel_ozon_invalid_response', 503, upstreamStatus)
      for (const value of payload.items) {
        const item = object(value)
        const productId = item ? productIdOf(item.product_id) : null
        if (!productId || !expected.has(productId) || !Array.isArray(item?.stocks)) continue
        const stocks = item.stocks.flatMap((stockValue) => {
          const stock = object(stockValue)
          if (!stock || !['fbs', 'rfbs', 'fbp'].includes(String(stock.type))) return []
          const present = nonNegativeInteger(stock.present)
          const reserved = nonNegativeInteger(stock.reserved)
          if (present === null || reserved === null) return []
          const available = BigInt(present) >= BigInt(reserved) ? (BigInt(present) - BigInt(reserved)).toString() : null
          return [{ type: String(stock.type), present, reserved, available }]
        })
        items.push({ productId, stocks })
      }
      if (payload.cursor === '') return { value: items, upstreamStatus }
      const next = boundedString(payload.cursor, 500)
      if (!next) throw new AppError('channel_ozon_invalid_response', 503, upstreamStatus)
      if (next === cursor || seenCursors.has(next)) throw new AppError('channel_ozon_stock_pagination_invalid', 503, upstreamStatus)
      cursor = next
    }
    throw new AppError('channel_ozon_stock_pagination_limit', 503, upstreamStatus)
  }

  /** FBS/rFBS 仓库清单只作为履约明细；不可与 v4 汇总再次相加。 */
  async fbsWarehouseStocks(credentials: OzonCredentials, skus: string[], onPage?: () => Promise<void>): Promise<OzonMetricResult<Array<{ sku: string; warehouseId: string; warehouseName: string | null; present: string; reserved: string; freeStock: string }>>> {
    if (!skus.length || skus.length > 1000 || skus.some((sku) => positiveInt64Sku(sku) !== sku)) {
      throw new AppError('channel_ozon_invalid_input', 400)
    }
    const products: Array<{ sku: string; warehouseId: string; warehouseName: string | null; present: string; reserved: string; freeStock: string }> = []
    const expected = new Set(skus)
    let cursor = ''
    const seen = new Set<string>()
    let upstreamStatus = 200
    for (let page = 0; page < 100; page += 1) {
      if (cursor && seen.has(cursor)) throw new AppError('channel_ozon_pagination_invalid', 503)
      if (cursor) seen.add(cursor)
      const response = await this.postWithStatus('metric', '/v2/product/info/stocks-by-warehouse/fbs', credentials, { cursor, limit: 1000, sku: skus })
      upstreamStatus = response.upstreamStatus
      const payload = object(response.value)
      if (!Array.isArray(payload?.products) || payload.products.length > 1000 || typeof payload.has_next !== 'boolean') {
        throw new AppError('channel_ozon_invalid_response', 503, upstreamStatus)
      }
      for (const value of payload.products) {
        const item = object(value)
        const sku = item ? positiveInt64Sku(item.sku) : null
        const warehouseId = item ? productIdOf(item.warehouse_id) : null
        const present = item ? nonNegativeInteger(item.present) : null
        const reserved = item ? nonNegativeInteger(item.reserved) : null
        const freeStock = item ? nonNegativeInteger(item.free_stock) : null
        if (!item) throw new AppError('channel_ozon_invalid_response', 503, upstreamStatus)
        if (!sku) continue
        if (!warehouseId || present === null || reserved === null || freeStock === null) {
          throw new AppError('channel_ozon_invalid_response', 503, upstreamStatus)
        }
        if (!expected.has(sku)) continue
        products.push({ sku, warehouseId, warehouseName: boundedString(item.warehouse_name, 240), present, reserved, freeStock })
      }
      await onPage?.()
      if (!payload.has_next) return { value: products, upstreamStatus }
      const next = boundedString(payload.cursor, 500)
      if (!next || next === cursor || seen.has(next)) throw new AppError('channel_ozon_pagination_invalid', 503, upstreamStatus)
      cursor = next
    }
    throw new AppError('channel_ozon_pagination_limit', 503)
  }

  /** FBO 可售量取 available_stock_count；valid_stock_count 不属于可售量，单独保留。 */
  async fboStocks(credentials: OzonCredentials, skus: string[]): Promise<OzonMetricResult<Array<{ sku: string; warehouseId: string; warehouseName: string | null; clusterId: string | null; available: string; valid: string }>>> {
    if (!skus.length || skus.length > 100 || skus.some((sku) => positiveInt64Sku(sku) !== sku)) {
      throw new AppError('channel_ozon_invalid_input', 400)
    }
    const response = await this.postWithStatus('metric', '/v1/analytics/stocks', credentials, { skus })
    const payload = object(response.value)
    if (!Array.isArray(payload?.items) || payload.items.length > 1000) throw new AppError('channel_ozon_invalid_response', 503, response.upstreamStatus)
    const expected = new Set(skus)
    const value = payload.items.flatMap((value) => {
      const item = object(value)
      const sku = item ? positiveInt64Sku(item.sku) : null
      if (sku && expected.has(sku)) {
        const warehouseId = productIdOf(item!.warehouse_id)
        const available = nonNegativeInteger(item!.available_stock_count)
        const valid = nonNegativeInteger(item!.valid_stock_count)
        if (!warehouseId || available === null || valid === null) throw new AppError('channel_ozon_invalid_response', 503, response.upstreamStatus)
        return [{
          sku, warehouseId, warehouseName: boundedString(item!.warehouse_name, 240),
          clusterId: productIdOf(item!.cluster_id), available, valid,
        }]
      }
      return []
    })
    return { value, upstreamStatus: response.upstreamStatus }
  }

  /** 按商品 ID 逐页读取 v5 价格对象；金额字段只接受明确返回的原值。 */
  async productPrices(
    credentials: OzonCredentials, productIds: string[], onPage?: () => Promise<void>,
  ): Promise<OzonMetricResult<OzonProductPrice[]>> {
    if (!productIds.length || productIds.length > 100 || productIds.some((id) => !/^\d{1,40}$/.test(id))) {
      throw new AppError('channel_ozon_invalid_input', 400)
    }
    const expected = new Set(productIds)
    const itemsByProductId = new Map<string, OzonProductPrice>()
    const seenCursors = new Set<string>()
    let cursor = ''
    let upstreamStatus = 200
    for (let page = 0; page < 100; page += 1) {
      if (cursor && seenCursors.has(cursor)) throw new AppError('channel_ozon_price_pagination_invalid', 503)
      if (cursor) seenCursors.add(cursor)
      const response = await this.postWithStatus('metric', '/v5/product/info/prices', credentials, {
        cursor, filter: { product_id: productIds, visibility: 'ALL' }, limit: 100,
      })
      upstreamStatus = response.upstreamStatus
      const payload = object(response.value)
      if (!Array.isArray(payload?.items) || payload.items.length > 100 || typeof payload.cursor !== 'string') {
        throw new AppError('channel_ozon_invalid_response', 503, upstreamStatus)
      }
      for (const value of payload.items) {
        const item = object(value)
        const productId = item ? productIdOf(item.product_id) : null
        if (!item || !productId) throw new AppError('channel_ozon_invalid_response', 503, upstreamStatus)
        if (!expected.has(productId)) continue
        const price = object(item.price)
        const parsed: OzonProductPrice = {
          productId,
          price: price ? nonNegativeDecimal(price.price) : null,
          marketingSellerPrice: price ? nonNegativeDecimal(price.marketing_seller_price) : null,
          minPrice: price ? nonNegativeDecimal(price.min_price) : null,
          currencyCode: price ? boundedString(price.currency_code, 16) : null,
          volumeWeightKg: nonNegativeDecimal(item.volume_weight),
        }
        const previous = itemsByProductId.get(productId)
        if (previous && JSON.stringify(previous) !== JSON.stringify(parsed)) {
          throw new AppError('channel_ozon_price_duplicate_conflict', 503, upstreamStatus)
        }
        itemsByProductId.set(productId, parsed)
      }
      await onPage?.()
      if (payload.cursor === '') return { value: [...itemsByProductId.values()], upstreamStatus }
      const next = boundedString(payload.cursor, 500)
      if (!next || next === cursor || seenCursors.has(next)) {
        throw new AppError('channel_ozon_price_pagination_invalid', 503, upstreamStatus)
      }
      cursor = next
    }
    throw new AppError('channel_ozon_price_pagination_limit', 503, upstreamStatus)
  }

  /** 对单独需要体积重量的调用方复用同一受限价格查询。 */
  async productVolumeWeights(credentials: OzonCredentials, productIds: string[]) {
    const prices = await this.productPrices(credentials, productIds)
    return prices.value.flatMap((item) => item.volumeWeightKg === null ? [] : [{
      productId: item.productId, volumeWeightKg: item.volumeWeightKg,
    }])
  }

  /** 内容评级以平台 SKU 查询；此值不代表消费者星级。 */
  async contentRatings(credentials: OzonCredentials, skus: string[]): Promise<OzonMetricResult<Array<{ sku: string; rating: string }>>> {
    if (!skus.length || skus.length > 1000 || skus.some((sku) => positiveInt64Sku(sku) !== sku)) {
      throw new AppError('channel_ozon_invalid_input', 400)
    }
    const response = await this.postWithStatus('metric', '/v1/product/rating-by-sku', credentials, { skus })
    const payload = object(response.value)
    if (!Array.isArray(payload?.products) || payload.products.length > 1000) throw new AppError('channel_ozon_invalid_response', 503, response.upstreamStatus)
    const expected = new Set(skus)
    const value = payload.products.flatMap((value) => {
      const item = object(value)
      const sku = item ? positiveInt64Sku(item.sku) : null
      const rating = item ? nonNegativeDecimal(item.rating) : null
      if (!sku || !expected.has(sku) || rating === null || Number(rating) > 100) return []
      return [{ sku, rating }]
    })
    return { value, upstreamStatus: response.upstreamStatus }
  }

  /** 逐页读取当前店铺 SKU 评论；只有 has_next=false 才返回完整、按 review ID 去重的计数。 */
  async reviewCountsBySku(credentials: OzonCredentials, skus: string[], onPage?: () => Promise<void>): Promise<OzonMetricResult<Map<string, number>>> {
    if (!skus.length || skus.length > 1000 || skus.some((sku) => positiveInt64Sku(sku) !== sku)) {
      throw new AppError('channel_ozon_invalid_input', 400)
    }
    const expected = new Set(skus)
    const reviewIdsBySku = new Map(skus.map((sku) => [sku, new Set<string>()]))
    const seenCursors = new Set<string>()
    let cursor = ''
    let reviewCount = 0
    let upstreamStatus = 200
    for (let page = 0; page < 1000; page += 1) {
      if (cursor && seenCursors.has(cursor)) throw new AppError('channel_ozon_review_pagination_invalid', 503)
      if (cursor) seenCursors.add(cursor)
      const response = await this.postWithStatus('metric', '/v2/review/list', credentials, {
        filters: { skus }, last_id: cursor, limit: 100, sort_dir: 'ASC',
      })
      upstreamStatus = response.upstreamStatus
      const payload = object(response.value)
      if (!Array.isArray(payload?.reviews) || payload.reviews.length > 100 || typeof payload.has_next !== 'boolean') {
        throw new AppError('channel_ozon_invalid_response', 503, upstreamStatus)
      }
      for (const value of payload.reviews) {
        const review = object(value)
        const id = boundedString(review?.id, 200)
        const sku = review ? positiveInt64Sku(review.sku) : null
        if (!review || !id) throw new AppError('channel_ozon_invalid_response', 503, upstreamStatus)
        if (!sku) continue
        if (!expected.has(sku)) continue
        const ids = reviewIdsBySku.get(sku)!
        if (!ids.has(id)) {
          ids.add(id)
          reviewCount += 1
          if (reviewCount > 100_000) throw new AppError('channel_ozon_review_limit', 503)
        }
      }
      await onPage?.()
      if (!payload.has_next) return { value: new Map([...reviewIdsBySku].map(([sku, ids]) => [sku, ids.size])), upstreamStatus }
      const next = boundedString(payload.last_id, 500)
      if (!next || next === cursor || seenCursors.has(next)) throw new AppError('channel_ozon_review_pagination_invalid', 503, upstreamStatus)
      cursor = next
    }
    throw new AppError('channel_ozon_review_pagination_limit', 503)
  }

  /** 订单读取限定为 FBS/rFBS 三个明确批准的 Seller API 方法。 */
  async listFbsPostings(credentials: OzonCredentials, body: { filter: { since: string; to: string; statuses?: string[] }; sort_dir: 'ASC' | 'DESC'; cursor: string; limit: number; with: { analytics_data: boolean; financial_data: boolean; barcodes: boolean; legal_info: false } }) {
    return this.post('orders', '/v4/posting/fbs/list', credentials, body)
  }

  /** 拉取仍未终结的 FBS/rFBS posting，补足历史时间窗以外的状态变化。 */
  async listFbsUnfulfilled(credentials: OzonCredentials, body: { sort_dir: 'ASC' | 'DESC'; filter: ({ cutoff_from: string; cutoff_to: string } | { delivering_date_from: string; delivering_date_to: string }) & { statuses: string[] }; limit: number; cursor: string; with: { analytics_data: boolean; financial_data: boolean; barcodes: boolean; legal_info: false } }) {
    return this.post('orders', '/v4/posting/fbs/unfulfilled/list', credentials, body)
  }

  /** 按当前 Ozon 合同创建 FBS 标签任务；生产请求固定走官方 Seller API origin。 */
  async createPackageLabelTasks(
    credentials: OzonCredentials,
    postingNumbers: string[],
    options: { maxRetries?: 0 | 1; allowChallengeRedirects?: boolean; onDiagnostic?: (value: OzonPackageLabelDiagnostic) => void } = {},
  ): Promise<{ tasks: Array<{ taskId: number; taskType: string | null }>; upstreamStatus: number }> {
    if (!validPackageLabelPostingNumbers(postingNumbers)) {
      throw new AppError('ozon_package_label_invalid_input', 400)
    }
    const response = await this.postWithStatus(
      'packageLabelCreate',
      '/v3/posting/fbs/package-label/create',
      credentials,
      { posting_numbers: [...postingNumbers] },
      options.maxRetries ?? 1,
      options.onDiagnostic,
      options.allowChallengeRedirects ?? true,
    )
    const tasks = response.value.tasks as Array<{ task_id: number; task_type?: unknown }>
    return {
      tasks: tasks.map((task) => ({ taskId: task.task_id, taskType: boundedString(task.task_type, 40), upstreamStatus: response.upstreamStatus })),
      upstreamStatus: response.upstreamStatus,
    }
  }

  /** 查询单个生成任务；文件链接保持在调用栈内存中，不能写日志或持久化。 */
  private async getPackageLabelTask(
    credentials: OzonCredentials,
    taskId: number,
    options: { maxRetries?: 0 | 1; allowChallengeRedirects?: boolean; onDiagnostic?: (value: OzonPackageLabelDiagnostic) => void } = {},
  ): Promise<OzonPackageLabelTaskStatus> {
    if (!Number.isSafeInteger(taskId) || taskId <= 0) throw new AppError('ozon_package_label_invalid_input', 400)
    const response = await this.postWithStatus(
      'packageLabelGet',
      '/v2/posting/fbs/package-label/get',
      credentials,
      { task_id: taskId },
      options.maxRetries ?? 1,
      options.onDiagnostic,
      options.allowChallengeRedirects ?? true,
    )
    const status = packageLabelStatusCode(object(response.value.status)?.code)
    const errorCode = safePackageLabelErrorCode(object(response.value.error)?.code)
    return {
      // 只有 error 而没有 status 时按失败处理；两种信号都缺时校验层已经拒绝，这里不猜测其他状态。
      status: status ?? (errorCode !== null ? 'error' : 'pending'),
      fileUrl: boundedString(response.value.file_url, 4_096),
      errorCode,
      upstreamStatus: response.upstreamStatus,
    }
  }

  /**
   * 下载 Ozon 标签文件且不发送 Seller 凭证。生产只允许精确的 Ozon 文件主机；
   * ir-21.ozonstatic.cn 由负责人按 api-seller.ozon.ru 的 TLS 认证响应指定链接批准，
   * 证书链对应 Ozon 运营主体 INTERNET SOLUTIONS LLC / *.ozon.ru；任何重定向都拒绝。
   */
  private async downloadPackageLabel(
    fileUrl: string,
    options: { onDiagnostic?: (value: OzonPackageLabelDiagnostic) => void } = {},
  ): Promise<{ contentType: 'application/pdf'; pdf: Buffer; upstreamStatus: number }> {
    let url: URL
    try { url = new URL(fileUrl) } catch { throw new AppError('ozon_package_label_invalid_response', 503) }
    for (let redirects = 0; redirects <= 3; redirects += 1) {
      const invalidUrl = packageLabelFileUrlFailure(url, this.origin, this.loopbackTestTransport)
      if (invalidUrl) {
        try { options.onDiagnostic?.({ endpoint: 'file-download', host: safePackageLabelHost(url), httpStatus: null, contentType: null, errorCode: invalidUrl }) } catch { /* diagnostic only */ }
        throw new AppError(invalidUrl, 503)
      }
      let response: Response
      try {
        response = await this.fetcher(url, {
          method: 'GET',
          headers: { accept: 'application/pdf,application/octet-stream' },
          redirect: 'manual',
          signal: AbortSignal.timeout(8_000),
        })
      } catch {
        throw new AppError('ozon_package_label_download_failed', 503)
      }
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location')
        let redirectHost: string | null = null
        if (location) {
          try { redirectHost = safePackageLabelHost(new URL(location, url)) } catch { /* URL 值不进入错误或日志。 */ }
        }
        try {
          options.onDiagnostic?.({ endpoint: 'file-download-redirect', host: redirectHost ?? safePackageLabelHost(url), httpStatus: response.status, contentType: response.headers.get('content-type'), errorCode: 'ozon_package_label_redirect_rejected' })
        } catch { /* diagnostic only */ }
        await response.body?.cancel()
        throw new AppError('ozon_package_label_redirect_rejected', 503, response.status)
      }
      const contentType = response.headers.get('content-type')
      if (!response.ok) {
        try { options.onDiagnostic?.({ endpoint: 'file-download', host: safePackageLabelHost(url), httpStatus: response.status, contentType, errorCode: 'ozon_package_label_download_failed' }) } catch { /* diagnostic only */ }
        await response.body?.cancel()
        throw new AppError('ozon_package_label_download_failed', 503, response.status)
      }
      if (!contentType?.toLowerCase().includes('application/pdf')
        && !contentType?.toLowerCase().includes('application/octet-stream')) {
        try { options.onDiagnostic?.({ endpoint: 'file-download', host: safePackageLabelHost(url), httpStatus: response.status, contentType, errorCode: 'ozon_package_label_invalid_response' }) } catch { /* diagnostic only */ }
        await response.body?.cancel()
        throw new AppError('ozon_package_label_invalid_response', 503, response.status)
      }
      let pdf: Buffer
      try { pdf = await readBytesBounded(response, 15 * 1024 * 1024) } catch {
        try { options.onDiagnostic?.({ endpoint: 'file-download', host: safePackageLabelHost(url), httpStatus: response.status, contentType, errorCode: 'ozon_package_label_size_limit_exceeded' }) } catch { /* diagnostic only */ }
        throw new AppError('ozon_package_label_size_limit_exceeded', 503, response.status)
      }
      const pdfMagicValid = pdf.subarray(0, 4).toString('ascii') === '%PDF'
      try {
        options.onDiagnostic?.({ endpoint: 'file-download', host: safePackageLabelHost(url), httpStatus: response.status, contentType, pdfMagicValid, byteLength: pdf.length })
      } catch { /* 诊断回调故障不改变下载结果。 */ }
      if (!pdfMagicValid) {
        pdf.fill(0)
        throw new AppError('ozon_package_label_invalid_response', 503, response.status)
      }
      return { contentType: 'application/pdf', pdf, upstreamStatus: response.status }
    }
    throw new AppError('ozon_package_label_redirect_rejected', 503)
  }

  /**
   * 创建并轮询单个 Ozon 标签任务，成功后只在内存中返回校验过的 PDF。
   * Ozon 标签生成是异步任务：create 返回 task_id 后，get 会先返回 pending/in_progress，
   * 文件链接（file_url）此时常为空串；因此这里对同一个任务有界轮询而不是重新建任务，
   * 超过轮询上限时返回可重试的 409，避免把“尚未生成”误报成无效响应。
   */
  async packageLabels(
    credentials: OzonCredentials,
    postingNumbers: string[],
    options: { maxRetries?: 0 | 1; allowChallengeRedirects?: boolean; pollDelayMs?: number; onDiagnostic?: (value: OzonPackageLabelDiagnostic) => void } = {},
  ): Promise<OzonPackageLabels> {
    const maxRetries = options.maxRetries ?? 1
    const pollDelayMs = options.pollDelayMs ?? packageLabelPollDelayMs
    let created: Awaited<ReturnType<OzonClient['createPackageLabelTasks']>> | null = null
    for (let attempt = 0; created === null; attempt += 1) {
      try {
        created = await this.createPackageLabelTasks(credentials, postingNumbers, { ...options, maxRetries })
      } catch (error) {
        // 货件刚进入待发运时 Ozon 可能直接返回 not_ready；按配置重试一次，仍失败则交由调用方提示稍后再试。
        if (!(error instanceof AppError) || error.code !== 'ozon_package_label_not_ready' || attempt >= maxRetries) throw error
        await new Promise((resolve) => setTimeout(resolve, pollDelayMs))
      }
    }
    if (created.tasks.length !== 1) throw new AppError('ozon_package_label_task_invalid_response', 503, created.upstreamStatus)
    return this.waitForPackageLabelFile(credentials, created.tasks[0]!.taskId, {
      maxPolls: maxRetries === 0 ? 1 : packageLabelMaxPolls,
      pollDelayMs,
      ...options,
    })
  }

  /** 轮询同一个生成任务；仍在队列中时按可重试的 409 返回，错误与缺失文件链接分别映射固定错误码。 */
  private async waitForPackageLabelFile(
    credentials: OzonCredentials,
    taskId: number,
    options: { maxPolls: number; pollDelayMs: number; maxRetries?: 0 | 1; allowChallengeRedirects?: boolean; onDiagnostic?: (value: OzonPackageLabelDiagnostic) => void },
  ): Promise<OzonPackageLabels> {
    let result = await this.getPackageLabelTask(credentials, taskId, options)
    for (let poll = 1; result.status === 'pending' || result.status === 'in_progress'; poll += 1) {
      if (poll >= options.maxPolls) throw new AppError('ozon_package_label_pending', 409, result.upstreamStatus)
      await new Promise((resolve) => setTimeout(resolve, options.pollDelayMs))
      result = await this.getPackageLabelTask(credentials, taskId, options)
    }
    if (result.status === 'error' || result.errorCode !== null) {
      const notReady = result.errorCode !== null && /not[_\s]+ready|postings_not_ready/i.test(result.errorCode)
      throw new AppError(notReady ? 'ozon_package_label_not_ready' : 'ozon_package_label_task_failed', notReady ? 409 : 503, result.upstreamStatus)
    }
    if (!result.fileUrl) throw new AppError('ozon_package_label_invalid_response', 503, result.upstreamStatus)
    return this.downloadPackageLabel(result.fileUrl, options)
  }

  /** 详情接口仅由可信 posting number 调用；请求不包含 legal_info。 */
  async getFbsPosting(credentials: OzonCredentials, postingNumber: string) {
    return this.post('orders', '/v3/posting/fbs/get', credentials, { posting_number: postingNumber, with: { analytics_data: true, financial_data: true, barcodes: true, legal_info: false } })
  }

  /** 只允许 Ozon 控制域名的 HTTPS 报告文件；该请求绝不附带 Seller 凭证。 */
  private async downloadReport(value: string) {
    let url: URL
    try { url = new URL(value) } catch { throw new OzonReportUrlRejection('channel_ozon_report_url_parse_failed', null) }
    for (let redirects = 0; redirects <= 3; redirects += 1) {
      const initialFailure = safeOzonDownloadUrlFailure(url, this.origin, this.loopbackTestTransport)
      if (initialFailure) {
        const prefix = redirects ? 'channel_ozon_report_redirect_' : 'channel_ozon_report_url_'
        throw new OzonReportUrlRejection(`${prefix}${initialFailure}`, safeReportHostname(url.hostname))
      }
      let response: Response
      try {
        response = await this.fetcher(url, { method: 'GET', headers: { accept: 'text/csv,text/plain,application/octet-stream' }, redirect: 'manual', signal: AbortSignal.timeout(8_000) })
      } catch {
        throw new AppError('channel_ozon_report_download_failed', 503)
      }
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get('location')
        if (!location || redirects === 3) throw new AppError('channel_ozon_report_redirect_rejected', 503)
        try { url = new URL(location, url) } catch { throw new AppError('channel_ozon_report_redirect_parse_failed', 503) }
        continue
      }
      if (!response.ok) throw new AppError('channel_ozon_report_download_failed', 503)
      const contentType = response.headers.get('content-type')?.toLowerCase() ?? ''
      if (!contentType.includes('csv') && !contentType.includes('text/plain') && !contentType.includes('octet-stream') && !contentType.includes('vnd.ms-excel')) {
        await response.body?.cancel()
        throw new AppError('channel_ozon_report_invalid_format', 503)
      }
      const raw = await readBounded(response, 20 * 1024 * 1024)
      if (!raw) throw new AppError('channel_ozon_report_empty', 503)
      return raw
    }
    throw new AppError('channel_ozon_report_redirect_rejected', 503)
  }

  private async post(endpoint: Endpoint, path: '/v1/roles' | '/v1/seller/info' | '/v3/product/list' | '/v3/product/info/list' | '/v1/report/products/create' | '/v1/report/info' | '/v2/warehouse/list' | '/v4/product/info/stocks' | '/v2/product/info/stocks-by-warehouse/fbs' | '/v1/analytics/stocks' | '/v1/product/rating-by-sku' | '/v5/product/info/prices' | '/v2/review/list' | '/v4/posting/fbs/list' | '/v4/posting/fbs/unfulfilled/list' | '/v3/posting/fbs/get' | '/v3/posting/fbs/package-label/create' | '/v2/posting/fbs/package-label/get', credentials: OzonCredentials, body: unknown, maxRetries: 0 | 1 = 1) {
    return (await this.postWithStatus(endpoint, path, credentials, body, maxRetries)).value
  }

  private async postWithStatus(endpoint: Endpoint, path: '/v1/roles' | '/v1/seller/info' | '/v3/product/list' | '/v3/product/info/list' | '/v1/report/products/create' | '/v1/report/info' | '/v2/warehouse/list' | '/v4/product/info/stocks' | '/v2/product/info/stocks-by-warehouse/fbs' | '/v1/analytics/stocks' | '/v1/product/rating-by-sku' | '/v5/product/info/prices' | '/v2/review/list' | '/v4/posting/fbs/list' | '/v4/posting/fbs/unfulfilled/list' | '/v3/posting/fbs/get' | '/v3/posting/fbs/package-label/create' | '/v2/posting/fbs/package-label/get', credentials: OzonCredentials, body: unknown, maxRetries: 0 | 1 = 1, packageLabelDiagnostic?: (value: OzonPackageLabelDiagnostic) => void, allowPackageLabelChallengeRedirects = true): Promise<{ value: Record<string, unknown>; upstreamStatus: number }> {
    const packageLabelEndpoint = endpoint === 'packageLabelCreate' || endpoint === 'packageLabelGet'
    const url = new URL(path, packageLabelEndpoint && !this.loopbackTestTransport ? ozonOfficialOrigin : this.origin)
    const productEndpoint = endpoint === 'listProducts' || endpoint === 'productInfoList'
    const visited = new Set<string>([url.href])
    let challengeCount = 0
    let requestAttempt = 0
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      let response: Response | null = null
      let responseCode = 'ok'
      let responseStartedAt = 0
      const cookies = new Map<string, string>()
      let requestUrl = url
      while (true) {
        const startedAt = performance.now()
        responseStartedAt = startedAt
        requestAttempt += 1
        response = null
        try {
          const headers = new Headers({ 'Client-Id': credentials.clientId, 'Api-Key': credentials.apiKey, 'Content-Type': 'application/json' })
          if (cookies.size) headers.set('Cookie', [...cookies].map(([name, value]) => `${name}=${value}`).join('; '))
          response = await this.fetcher(requestUrl, {
            method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(8_000), redirect: 'manual',
          })
        } catch (error) {
          const timeout = error instanceof DOMException && error.name === 'TimeoutError'
          const code = endpoint === 'listProducts' || endpoint === 'productInfoList'
            ? timeout ? 'ozon_products_timeout' : 'ozon_products_unavailable'
            : timeout ? 'channel_ozon_timeout' : 'channel_ozon_unavailable'
          this.observe({ endpointPath: path, attempt: requestAttempt, status: null, sameOriginRedirect: false, targetHost: null, targetPath: null, elapsedMs: Math.round(performance.now() - startedAt), code, category: 'network_error' })
          if (attempt < maxRetries) {
            await new Promise((resolve) => setTimeout(resolve, 150)); break
          }
          throw new AppError(code, 503)
        }

        if (response.status === 307 || response.status === 308) {
          const target = challengeTarget(response.headers.get('location'), url, this.loopbackTestTransport)
          const nextCookiePairs = responseCookiePairs(response.headers)
          if (!target || visited.has(target.href) || (packageLabelEndpoint && !allowPackageLabelChallengeRedirects)
            || challengeCount >= 2) {
            await response.body?.cancel()
            this.observe({ endpointPath: path, attempt: requestAttempt, status: response.status, sameOriginRedirect: Boolean(target), targetHost: target?.hostname ?? null, targetPath: target?.pathname ?? null, elapsedMs: Math.round(performance.now() - startedAt), code: 'channel_ozon_challenge_redirect_rejected', category: 'redirect_rejected' })
            throw new AppError('channel_ozon_challenge_redirect_rejected', 503, response.status)
          }
          this.observe({ endpointPath: path, attempt: requestAttempt, status: response.status, sameOriginRedirect: true, targetHost: target.hostname, targetPath: target.pathname, elapsedMs: Math.round(performance.now() - startedAt), code: 'channel_ozon_challenge_redirect', category: 'redirect_challenge' })
          for (const [name, value] of nextCookiePairs) cookies.set(name, value)
          await response.body?.cancel()
          visited.add(target.href)
          requestUrl = target
          challengeCount += 1
          continue
        }
        if (response.status >= 300 && response.status < 400) {
          await response.body?.cancel()
          this.observe({ endpointPath: path, attempt: requestAttempt, status: response.status, sameOriginRedirect: false, targetHost: null, targetPath: null, elapsedMs: Math.round(performance.now() - startedAt), code: 'channel_ozon_redirect_rejected', category: 'redirect_rejected' })
          throw new AppError('channel_ozon_redirect_rejected', 503, response.status)
        }
        if (packageLabelEndpoint) await observePackageLabelResponse(response, path, packageLabelDiagnostic)
        const diagnostics = response.ok || packageLabelEndpoint ? {} : await upstreamErrorDiagnostics(response)
        const packageLabelCode = packageLabelEndpoint && !response.ok ? await packageLabelErrorCode(response) : null
        responseCode = response.ok ? 'ok'
          : packageLabelCode ?? (response.status === 401 ? 'channel_ozon_credentials_rejected'
            : response.status === 403 ? productEndpoint ? 'channel_ozon_credentials_rejected' : await classifyForbiddenResponse(response)
              : response.status === 429 ? 'channel_ozon_rate_limited'
                : response.status >= 500 ? productEndpoint ? 'ozon_products_unavailable' : 'channel_ozon_unavailable'
                  : response.status >= 400 ? packageLabelEndpoint ? 'ozon_package_label_request_rejected' : productEndpoint ? 'ozon_products_request_rejected' : 'channel_ozon_request_rejected' : 'channel_ozon_request_rejected')
        if (!response.ok) this.observe({ endpointPath: path, attempt: requestAttempt, status: response.status, sameOriginRedirect: false, targetHost: null, targetPath: null, elapsedMs: Math.round(performance.now() - startedAt), code: responseCode, category: 'upstream_error', ...diagnostics })
        break
      }
      // A network retry exits the inner loop; the second outer iteration retries the original URL.
      if (!response) continue
      if ((response.status === 429 || response.status >= 500) && attempt < maxRetries) {
        await new Promise((resolve) => setTimeout(resolve, retryDelay(response))); continue
      }
      if (responseCode === 'ozon_package_label_not_ready') throw new AppError(responseCode, 409, response.status)
      if (response.status === 401 || response.status === 403) throw new AppError(responseCode, 400, response.status)
      if (response.status === 429) throw new AppError(responseCode, 429, response.status)
      if (response.status >= 500) throw new AppError(responseCode, 503, response.status)
      if (!response.ok) throw new AppError(responseCode, 400, response.status)
      let jsonTopLevelKeys: string[] | undefined
      try {
        if (!response.headers.get('content-type')?.toLowerCase().includes('application/json')) {
          throw new AppError('channel_ozon_invalid_response', 503, response.status)
        }
        const raw = await readBounded(response, bodyCaps[endpoint])
        const parsed: unknown = JSON.parse(raw)
        const record = object(parsed)
        jsonTopLevelKeys = record ? Object.keys(record).sort() : undefined
        if (!record || !validEndpointResponse(path, record, body)) {
          throw new AppError(invalidResponseCode(endpoint), 503, response.status)
        }
        this.observe({ endpointPath: path, attempt: requestAttempt, status: response.status, sameOriginRedirect: false, targetHost: null, targetPath: null, elapsedMs: Math.round(performance.now() - responseStartedAt), code: 'ok', category: 'success' })
        return { value: record, upstreamStatus: response.status }
      } catch {
        const code = invalidResponseCode(endpoint)
        // 额外发一次只含固定字段的标签诊断，让运维能从日志判断是非 JSON、解析失败还是字段校验失败。
        if (packageLabelEndpoint) {
          try {
            packageLabelDiagnostic?.({ endpoint: path, httpStatus: response.status, contentType: response.headers.get('content-type'), jsonTopLevelKeys, errorCode: code })
          } catch { /* diagnostic only */ }
        }
        this.observe({ endpointPath: path, attempt: requestAttempt, status: response.status, sameOriginRedirect: false, targetHost: null, targetPath: null, elapsedMs: Math.round(performance.now() - responseStartedAt), code, category: 'invalid_response' })
        throw new AppError(code, 503, response.status)
      }
    }
    throw new AppError(endpoint === 'listProducts' || endpoint === 'productInfoList' ? 'ozon_products_unavailable' : 'channel_ozon_unavailable', 503)
  }

  /** 观测回调失败不能改变上游调用结果；事件字段均由固定路径和校验后的 URL 构造。 */
  private observe(observation: OzonObservation) {
    try { this.observer(observation) } catch { /* 诊断日志故障不得改变业务调用结果。 */ }
  }
}

/** DNS 名最多 253 字节；超界时放弃诊断值，避免异常输入扩大日志字段。 */
function safeReportHostname(hostname: string) {
  return hostname.length > 0 && hostname.length <= 253 ? hostname : null
}

function nonNegativeInteger(value: unknown) {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : NaN
  return Number.isSafeInteger(parsed) && parsed >= 0 ? String(parsed) : null
}

function nonNegativeDecimal(value: unknown) {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' && /^(?:0|[1-9]\d{0,14})(?:\.\d{1,6})?$/.test(value) ? Number(value) : NaN
  return Number.isFinite(parsed) && parsed >= 0 ? String(value) : null
}

function safeOzonDownloadUrlFailure(url: URL, testOrigin: string, loopbackTestTransport: boolean): 'protocol_or_port_rejected' | 'host_rejected' | null {
  const host = url.hostname.toLowerCase()
  if (loopbackTestTransport) {
    if (url.protocol !== 'http:' || url.origin !== testOrigin || url.port !== new URL(testOrigin).port) return 'protocol_or_port_rejected'
    return ['localhost', '127.0.0.1', '[::1]'].includes(host) && !url.username && !url.password ? null : 'host_rejected'
  }
  if (url.protocol !== 'https:' || url.port || url.username || url.password) return 'protocol_or_port_rejected'
  return host === 'ozon.ru' || host.endsWith('.ozon.ru') || host === 'ozone.ru' || host.endsWith('.ozone.ru') ? null : 'host_rejected'
}
