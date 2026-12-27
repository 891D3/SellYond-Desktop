/**
 * LAN CI 检查状态解析：从 GitHub PR `statusCheckRollup` JSON 中定位
 * `ci/lan-runner` 这一项的当前结果。
 *
 * GitHub 对 PR 检查有两种形状（都可能出现在同一个 rollup 里）：
 * - StatusContext（commit status）：`{ __typename, context, state, targetUrl? }`，
 *   state 取值 EXPECTED / ERROR / FAILURE / PENDING / SUCCESS。
 * - CheckRun：`{ __typename, name, status, conclusion, detailsUrl? }`，
 *   conclusion 取值 SUCCESS / FAILURE / CANCELLED / NEUTRAL / SKIPPED / TIMED_OUT 等。
 *
 * 本模块只做形状识别与判定，不发起任何网络请求，便于用真实 gh JSON 形状做单元测试。
 */

/** LAN CI 写回 PR 的固定检查标识（见 docs/runbooks/lan-ci-runner.md 与协议文档）。 */
export const lanCiCheckName = 'ci/lan-runner'

/** 从 rollup 中找出 lan-runner 检查项；未找到返回 null。 */
export function findLanCiCheck(rollup) {
  if (!Array.isArray(rollup)) return null
  return rollup.find((check) => check
    && (check.context === lanCiCheckName || check.name === lanCiCheckName)) ?? null
}

/**
 * 判断当前 head 的 lan-runner 检查是否为“明确失败”：
 * StatusContext 的 FAILURE/ERROR，或 CheckRun 的 FAILURE/CANCELLED/TIMED_OUT conclusion。
 * 找不到该项、仍在进行中或结果未知时都视为“未失败”，由调用方 fail closed。
 */
export function findLanCiFailure(rollup) {
  const entry = findLanCiCheck(rollup)
  if (!entry) return null
  if (entry.__typename === 'StatusContext') {
    return entry.state === 'FAILURE' || entry.state === 'ERROR' ? entry : null
  }
  // CheckRun：必须已完成才谈得上“明确失败”；未完成的检查不算失败信号。
  if (entry.__typename === 'CheckRun') {
    return entry.status === 'COMPLETED'
      && (entry.conclusion === 'FAILURE'
        || entry.conclusion === 'TIMED_OUT'
        || entry.conclusion === 'CANCELLED')
      ? entry
      : null
  }
  return null
}

/**
 * 判断当前 head 的 lan-runner 检查是否为“明确成功”：
 * StatusContext 的 SUCCESS，或 CheckRun 的 COMPLETED + SUCCESS。
 * Draft 阶段的失败续修成功后，只有新的成功结果才能进入自动合并。
 */
export function findLanCiSuccess(rollup) {
  const entry = findLanCiCheck(rollup)
  if (!entry) return null
  if (entry.__typename === 'StatusContext') {
    return entry.state === 'SUCCESS' ? entry : null
  }
  if (entry.__typename === 'CheckRun') {
    return entry.status === 'COMPLETED' && entry.conclusion === 'SUCCESS' ? entry : null
  }
  return null
}

/**
 * 提取检查项的人类可读失败位置（run/job 链接）；
 * StatusContext 用 targetUrl，CheckRun 用 detailsUrl，缺失时返回 null。
 */
export function lanCiCheckUrl(entry) {
  if (!entry) return null
  const url = entry.targetUrl ?? entry.detailsUrl ?? null
  return typeof url === 'string' && url.startsWith('https://') ? url : null
}
