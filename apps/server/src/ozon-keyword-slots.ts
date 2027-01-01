/** slots.json 解析只接受受限大小的 JSON 数组或 slots 数组，不执行文件内容。 */
export function parseKeywordSlots(source: string) {
  if (new TextEncoder().encode(source).byteLength > 1_048_576) throw new Error('file_too_large')
  let parsed: unknown
  try { parsed = JSON.parse(source) as unknown } catch { throw new Error('invalid_json') }
  const values = Array.isArray(parsed) ? parsed : parsed && typeof parsed === 'object' && 'slots' in parsed ? (parsed as { slots?: unknown }).slots : null
  if (!Array.isArray(values) || values.length > 2000 || values.some((item) => typeof item !== 'string' || item.length > 500)) throw new Error('invalid_slots')
  const unique = [...new Set(values.map((item) => (item as string).trim()).filter(Boolean))]
  return { values: unique, duplicates: values.length - unique.length, count: unique.length }
}
