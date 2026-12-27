/** 构建期与浏览器端共用的部署 SHA 校验，避免两处复制同一份格式规则。 */
export const DEPLOYMENT_SHA_PATTERN = /^[0-9a-f]{40}$/

/** 规范化构建上下文注入的值，只保留完整 Git 提交 SHA。 */
export function normalizeDeploymentSha(rawSha: string | undefined) {
  const normalized = rawSha?.trim().toLowerCase() ?? ''
  return DEPLOYMENT_SHA_PATTERN.test(normalized) ? normalized : ''
}

/** 构建部署产物时校验注入值，避免无效 SHA 被发布后伪装成已验证的部署标识。 */
export function assertBuildDeploymentSha(rawSha: string | undefined, isDevelopment: boolean) {
  if (isDevelopment || !rawSha?.trim()) return
  if (!DEPLOYMENT_SHA_PATTERN.test(rawSha.trim().toLowerCase())) {
    throw new Error('VITE_DEPLOYMENT_SHA 必须是 40 位十六进制提交 SHA')
  }
}
