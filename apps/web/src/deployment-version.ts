import { normalizeDeploymentSha } from './deployment-sha.js'

/**
 * 侧栏版本只读取构建期注入的部署 SHA。浏览器环境没有任何当前提交信息，
 * 因此缺失或异常值必须保留为明确占位，不能猜测成一次真实部署。
 */
export type DeploymentVersion = {
  fullSha: string
  shortSha: string
  hasDeploymentSha: boolean
}

/** 从构建上下文中取得部署 SHA，并限制为 Git 提交的 40 位十六进制格式。 */
export function readDeploymentVersion(rawSha: string | undefined): DeploymentVersion {
  const fullSha = normalizeDeploymentSha(rawSha)
  const hasDeploymentSha = Boolean(fullSha)
  return {
    fullSha: hasDeploymentSha ? fullSha : '',
    shortSha: hasDeploymentSha ? fullSha.slice(0, 7) : 'unknown',
    hasDeploymentSha,
  }
}

/** 本地开发未注入构建 SHA 时显示 local；发布产物缺少有效 SHA 时显示 unknown。 */
export function deploymentDisplayLabel(version: DeploymentVersion) {
  if (version.hasDeploymentSha) return version.shortSha
  return import.meta.env.DEV ? 'local' : 'unknown'
}

