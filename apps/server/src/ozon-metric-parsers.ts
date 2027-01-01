/** Ozon 的在线指标来源解析器。这里只识别已知字段，不从相似价格或单位推断指标。 */
export type OzonWebsitePrice = { productId: string; offerId: string; skus: string[]; amount: string; currencyCode: string | null }

/** 解析标准 quoted CSV 记录，支持字段中引号、分隔符和换行符。 */
function parseCsvRecords(value: string, delimiter: string) {
  const rows: string[][] = []
  let fields: string[] = []
  let field = ''
  let quoted = false
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index]!
    if (char === '"') {
      if (quoted && value[index + 1] === '"') { field += '"'; index += 1 }
      else quoted = !quoted
    } else if (char === delimiter && !quoted) {
      fields.push(field); field = ''
    } else if ((char === '\n' || char === '\r') && !quoted) {
      fields.push(field); field = ''
      if (fields.some((cell) => cell.length > 0)) rows.push(fields)
      fields = []
      if (char === '\r' && value[index + 1] === '\n') index += 1
    } else field += char
  }
  if (quoted) throw new Error('ozon_report_invalid_csv')
  fields.push(field)
  if (fields.some((cell) => cell.length > 0)) rows.push(fields)
  return rows
}

function headerKey(value: string) {
  return value.replace(/^\uFEFF/, '').trim().toLocaleLowerCase('ru-RU').replace(/[\s_]+/g, ' ')
}

/** 比较前几条记录的未引用分隔符数量，兼容俄文分号与英文逗号导出。 */
function detectDelimiter(csv: string) {
  const sample = csv.split(/\r?\n/, 8).filter(Boolean)
  const candidates = [';', ',', '\t']
  const scored = candidates.map((delimiter) => {
    let total = 0
    let rows = 0
    for (const line of sample) {
      let quoted = false
      let count = 0
      for (let index = 0; index < line.length; index += 1) {
        const char = line[index]!
        if (char === '"') {
          if (quoted && line[index + 1] === '"') index += 1
          else quoted = !quoted
        } else if (char === delimiter && !quoted) count += 1
      }
      if (count > 0) { total += count; rows += 1 }
    }
    return { delimiter, total, rows }
  })
  scored.sort((left, right) => right.rows - left.rows || right.total - left.total || (left.delimiter === ';' ? -1 : 1))
  return scored[0]!.rows > 0 ? scored[0]!.delimiter : ';'
}

function column(headers: string[], accepted: string[]) {
  const normalized = headers.map(headerKey)
  const matches = accepted.flatMap((name) => {
    const index = normalized.indexOf(headerKey(name))
    return index < 0 ? [] : [index]
  })
  return matches.length === 1 ? matches[0]! : null
}

function columns(headers: string[], accepted: string[]) {
  const normalized = headers.map(headerKey)
  return normalized.flatMap((header, index) => accepted.some((name) => header === headerKey(name)) ? [index] : [])
}

/** 只有明确携带币种的“网站价格”表头才能产生币种；不会使用 Seller API 卖家价回退。 */
function websitePriceColumn(headers: string[]) {
  const candidates = headers.flatMap((header, index) => {
    const normalized = headerKey(header)
    if (!['цена на сайте', 'website price', 'price on website'].some((label) => normalized.startsWith(label))) return []
    const suffix = normalized.slice(normalized.search(/[,([]/) + 1).replace(/[)\]]/g, '').trim()
    const currency = currencyFromLabel(suffix)
    return [{ index, currency }]
  })
  return candidates.length === 1 ? candidates[0]! : null
}

/** 只映射明确出现于网站价格列名中的已知币种/符号，不做默认币种推断。 */
function currencyFromLabel(value: string): string | null {
  const normalized = value.toLocaleLowerCase('ru-RU').replace(/[.\s]/g, '')
  const names: Record<string, string> = {
    rub: 'RUB', '₽': 'RUB', руб: 'RUB', рубль: 'RUB', рублей: 'RUB',
    usd: 'USD', '$': 'USD', 'us$': 'USD',
    eur: 'EUR', '€': 'EUR',
    cny: 'CNY', юань: 'CNY', юаней: 'CNY',
    kzt: 'KZT', тенге: 'KZT',
    byn: 'BYN', 'бел.руб': 'BYN',
    try: 'TRY', '₺': 'TRY',
    azn: 'AZN', manat: 'AZN',
  }
  return names[normalized] ?? null
}

/** 将逗号或点小数转换为精确十进制文本，拒绝指数、负值和超精度内容。 */
function amount(value: string) {
  const normalized = value.trim().replace(/[\u00a0\u202f ]/g, '').replace(',', '.')
  if (!/^(?:0|[1-9]\d{0,14})(?:\.\d{1,6})?$/.test(normalized)) return null
  return normalized
}

/** 使用当前店铺的 Product ID 与 offer_id 匹配商品，并按商品隔离格式异常的报告行。 */
export function parseOzonWebsitePriceReport(csv: string, expected: Map<string, { offerId: string; sku: string }>) {
  if (!csv || csv.length > 20 * 1024 * 1024) throw new Error('ozon_report_invalid_size')
  const delimiter = detectDelimiter(csv)
  const rows = parseCsvRecords(csv.replace(/^\uFEFF/, ''), delimiter)
  if (rows.length < 1) throw new Error('ozon_report_invalid_csv')
  const headers = rows[0]!
  const productIdIndex = column(headers, ['Ozon Product ID', 'Ozon ID', 'ID товара Ozon', 'Идентификатор товара Ozon'])
  const offerIdIndex = column(headers, ['Артикул', 'Артикул продавца', 'Offer ID', 'Seller offer ID'])
  const skuIndexes = columns(headers, ['Ozon SKU', 'FBS Ozon SKU ID', 'FBO Ozon SKU ID', 'CrossBorder Ozon SKU', 'SKU'])
  const price = websitePriceColumn(headers)
  if (productIdIndex === null || offerIdIndex === null || price === null) throw new Error('ozon_report_schema_unknown')
  const results = new Map<string, OzonWebsitePrice>()
  const unknownProductIds = new Set<string>()
  for (const cells of rows.slice(1)) {
    const productId = cells[productIdIndex]?.trim()
    if (!productId || !/^\d{1,40}$/.test(productId)) continue
    const expectedIdentity = expected.get(productId)
    if (!expectedIdentity || unknownProductIds.has(productId)) continue
    const offerId = cells[offerIdIndex]?.trim()
    if (cells.length !== headers.length || !offerId || offerId.length > 200 || expectedIdentity.offerId !== offerId) {
      unknownProductIds.add(productId)
      results.delete(productId)
      continue
    }
    // FBO、FBS 和 CrossBorder SKU 是同一 Listing 的合法履约标识，不要求它们彼此相同。
    const suppliedSkus = skuIndexes.map((index) => cells[index]!.trim()).filter(Boolean)
    if (suppliedSkus.some((sku) => !/^\d{1,40}$/.test(sku))) { unknownProductIds.add(productId); results.delete(productId); continue }
    const parsedAmount = amount(cells[price.index]!)
    if (parsedAmount === null || price.currency === null) { unknownProductIds.add(productId); results.delete(productId); continue }
    const previous = results.get(productId)
    if (previous && (previous.amount !== parsedAmount || previous.currencyCode !== price.currency)) {
      unknownProductIds.add(productId)
      results.delete(productId)
      continue
    }
    results.set(productId, {
      productId, offerId, skus: [...new Set([...(previous?.skus ?? []), ...suppliedSkus])],
      amount: parsedAmount, currencyCode: price.currency,
    })
  }
  return { prices: results, unknownProductIds }
}
