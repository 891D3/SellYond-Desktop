/** 为订单列表请求绑定查询条件，并拒绝已过期的闭包及响应。 */
export class LatestOrdersRequestGuard {
  private currentKey: string | null = null
  private latestRequestId = 0

  /** 查询条件变化时立即作废旧请求，避免其迟到结果覆盖新视图。 */
  setCurrentKey(key: string) {
    if (key === this.currentKey) return
    this.currentKey = key
    this.latestRequestId += 1
  }

  /** 只允许当前查询键启动请求；旧 render 闭包即使晚启动也会被拒绝。 */
  begin(key: string) {
    if (key !== this.currentKey) return null
    this.latestRequestId += 1
    return this.latestRequestId
  }

  /** 响应、错误和 loading 收尾都必须同时匹配查询键和请求序号。 */
  isCurrent(key: string, requestId: number) {
    return key === this.currentKey && requestId === this.latestRequestId
  }
}
