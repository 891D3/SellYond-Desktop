/**
 * 应用错误携带稳定错误码和 HTTP 状态，路由层无需解析数据库原文。
 * 数据库异常文本可能包含内部细节，不能直接返回给浏览器。
 */
export class AppError extends Error {
  constructor(
    readonly code: string,
    readonly status: 400 | 401 | 403 | 404 | 409 | 413 | 429 | 503,
    /** 上游状态仅用于服务端脱敏诊断；客户端仍只收到稳定的应用错误码。 */
    readonly upstreamStatus: number | null = null,
  ) {
    super(code)
  }
}

type PostgreSqlError = Error & {
  code?: string
  constraint?: string
}

/** PostgreSQL 驱动错误只在基础设施边界内识别。 */
export function postgresError(error: unknown): PostgreSqlError | null {
  return error instanceof Error ? error as PostgreSqlError : null
}

/** 唯一约束冲突通常表示邮箱已存在或重复资源。 */
export function isUniqueViolation(error: unknown) {
  return postgresError(error)?.code === '23505'
}

/** check_violation 用于把数据库约束失败转换为通用校验错误；组织 Admin 数量由组织服务单独映射。 */
export function isCheckViolation(error: unknown) {
  return postgresError(error)?.code === '23514'
}

/**
 * Hono 统一错误处理器使用的转换函数。
 * 已知应用错误原样保留；数据库连接或未知故障统一返回 503，避免泄漏 SQL。
 */
export function publicError(error: unknown): AppError {
  if (error instanceof AppError) return error
  if (postgresError(error)?.constraint === 'supplier_skus_code_unique') {
    return new AppError('catalog_supplier_sku_code_conflict', 409)
  }
  if (postgresError(error)?.constraint === 'suppliers_name_normalized_unique') {
    return new AppError('catalog_supplier_name_conflict', 409)
  }
  if (isCheckViolation(error)) return new AppError('validation_failed', 400)
  if (isUniqueViolation(error)) return new AppError('conflict', 409)
  if (error instanceof Error && error.message.includes('编码规则不可用')) {
    return new AppError('catalog_code_failed', 409)
  }
  return new AppError('service_unavailable', 503)
}
