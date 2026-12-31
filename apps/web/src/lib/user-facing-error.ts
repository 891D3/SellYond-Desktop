/** 将请求异常转换为安全、简洁的用户可读文案；未知英文错误与上游原文不直接展示。 */
export function userFacingError(error: unknown, fallback = '请求未能完成，请稍后重试。') {
  const message = error instanceof Error ? error.message : ''
  if (message.startsWith('desktop_upstream_error:')) return fallback
  if (!message || /^[a-z][a-z0-9_:-]*$/.test(message)) return fallback
  return /[\u3400-\u9fff]/.test(message) ? message : fallback
}
