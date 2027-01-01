import { createHash } from 'node:crypto'

/** 俄语停用词只用于稳定 token set 匹配，不影响原始展示文本。 */
const RUSSIAN_STOPWORDS = new Set([
  'а', 'без', 'бы', 'в', 'во', 'для', 'до', 'же', 'за', 'и', 'из', 'или', 'к', 'как', 'ко',
  'ли', 'на', 'над', 'не', 'ни', 'но', 'о', 'об', 'от', 'по', 'под', 'при', 'с', 'со', 'так',
  'то', 'у', 'что', 'это',
])

/** 先转换 NFC，再执行大小写与空白归一化，让等价俄语文本拥有一致的规范值。 */
export function normalizeRussianQuery(raw: string) {
  return raw.normalize('NFC').trim().toLocaleLowerCase('ru-RU').replaceAll('ё', 'е').replace(/\s+/gu, ' ')
}

/** 对归一化分词去重、移除俄语停用词并排序，以匹配不同语序的同一关键词。 */
export function normalizeRussianTokenSet(raw: string) {
  return [...new Set(normalizeRussianQuery(raw).split(' ').filter((token) => token && !RUSSIAN_STOPWORDS.has(token)))].sort().join(' ')
}

/** 递归按键排序对象，让请求摘要不受 JSON 属性输入顺序影响。 */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

export function requestSha256(value: unknown) {
  return createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex')
}
