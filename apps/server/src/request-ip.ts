import { isIP } from 'node:net'

/** 将 IPv4-mapped IPv6 统一为 IPv4，避免同一代理因 socket 表示不同绕过信任匹配。 */
function normalizeIp(value: string) {
  const address = value.trim()
  const mappedIpv4 = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address)?.[1]
  return mappedIpv4 && isIP(mappedIpv4) === 4 ? mappedIpv4 : address
}

/**
 * 只在 socket 对端精确匹配已配置代理时接受 X-Forwarded-For。
 * Caddy 必须覆盖该请求头；其他直连来源一律忽略它并使用 socket 地址。
 */
export function extractRequestIp(
  peerAddress: string | undefined,
  forwardedFor: string | undefined,
  trustedProxyAddresses: readonly string[],
) {
  if (!peerAddress || isIP(peerAddress) === 0) return 'unknown'
  const peer = normalizeIp(peerAddress)
  const trusted = trustedProxyAddresses.some((address) => normalizeIp(address) === peer)
  if (!trusted || !forwardedFor) return peer

  // 配套部署约定要求受信任的 Caddy 清理并重写 XFF；只接受第一个合法 IP。
  const clientAddress = normalizeIp(forwardedFor.split(',')[0] ?? '')
  return isIP(clientAddress) === 0 ? peer : clientAddress
}
