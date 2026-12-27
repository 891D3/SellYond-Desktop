/** 只允许来自干净且精确同步的 main checkout 预热跨轮只读缓存。 */
export function canPromoteCiCache({
  branch,
  isPrCi,
  headSha,
  upstreamRef,
  currentSha,
  upstreamSha,
  worktreeClean,
}) {
  return branch === 'main'
    && isPrCi === false
    && !headSha
    && upstreamRef === 'origin/main'
    && /^[a-f0-9]{40}$/i.test(currentSha ?? '')
    && currentSha === upstreamSha
    && worktreeClean === true
}
