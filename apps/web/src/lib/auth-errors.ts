/** 将浏览器网络异常归一化为稳定的服务端错误码，避免把原始 TypeError 展示给用户。 */
export function classifyAuthError(error: unknown): string {
  const code = error instanceof Error ? error.message : ''
  if (code === 'Failed to fetch' || code === 'NetworkError' || (error instanceof TypeError && /network|fetch/i.test(code))) {
    return 'network_error'
  }
  return code || 'request_failed'
}
