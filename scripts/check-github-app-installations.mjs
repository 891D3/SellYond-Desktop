import { createGitHubInstallationToken, loadGitHubAppPrivateKey } from './github-app-auth.mjs'

/** 每个职责使用单独 Client ID 与私钥路径；路径来自 developer 私有配置，不放进仓库。 */
const applications = Object.freeze([
  Object.freeze({
    role: 'ci',
    clientId: 'Iv23liiWz7qY89NwRAyp',
    pathVariable: 'SELLYOND_GITHUB_CI_PRIVATE_KEY_PATH',
  }),
  Object.freeze({
    role: 'qa',
    clientId: 'Iv23li8BQbhTGH8iCRvU',
    pathVariable: 'SELLYOND_GITHUB_QA_PRIVATE_KEY_PATH',
  }),
  Object.freeze({
    role: 'mergeGate',
    clientId: 'Iv23liM9F5snvFFJhq0q',
    pathVariable: 'SELLYOND_GITHUB_MERGE_GATE_PRIVATE_KEY_PATH',
  }),
])

/** 只验证安装与短期权限 token；不输出、不持久化 token 或私钥内容。 */
async function main() {
  for (const application of applications) {
    const keyPath = process.env[application.pathVariable]?.trim()
    if (!keyPath) throw new Error(`缺少私钥路径变量 ${application.pathVariable}`)

    const privateKey = await loadGitHubAppPrivateKey(keyPath)
    let installationToken = await createGitHubInstallationToken({
      role: application.role,
      clientId: application.clientId,
      privateKey,
    })

    // 尽量缩短 token 在宿主内存中的持有时间；JS 字符串不可覆写，只丢弃引用。
    installationToken = undefined
    console.log(`GitHub App ${application.role}: 安装与最小权限验证通过`)
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : 'GitHub App 安装验证失败')
  process.exitCode = 1
})
