/** 桌面 IPC 调用成功时携带的类型化结果。 */
export type IpcSuccess<T> = { ok: true; data: T }

/** 桌面 IPC 调用失败时使用稳定错误码与可展示说明。 */
export type IpcFailure = { ok: false; code: string; message: string }

/** 浏览器和桌面端共用的 IPC 返回约定。 */
export type IpcResult<T> = IpcSuccess<T> | IpcFailure

/** system_desktop_ping 命令的桌面环境信息。 */
export interface DesktopPing {
  app_version: string
  platform: string
  app_data_dir: string
  organization_id: string | null
}

/** Tauri v2 withGlobalTauri 提供的公开 core.invoke 接口，不引入 Web 端依赖。 */
interface TauriGlobal {
  core?: {
    invoke?: <T>(command: string, args?: Record<string, unknown>) => Promise<T>
    convertFileSrc?: (path: string) => string
  }
  event?: {
    listen?: <T = unknown>(
      event: string,
      handler: (event: { event: string; payload: T }) => void,
    ) => Promise<() => void>
  }
}

/** 将 SQLite 中的本地媒体路径转换为 Tauri asset protocol URL。 */
export function desktopAssetUrl(path: string | null | undefined): string | null {
  if (!path) return null
  const convert = typeof window === 'undefined' ? undefined : window.__TAURI__?.core?.convertFileSrc
  return typeof convert === 'function' ? convert(path) : null
}

declare global {
  interface Window {
    __TAURI__?: TauriGlobal
  }
}

/** 仅当 Tauri 已注入可调用的 IPC bridge 时，才视为桌面运行时。 */
export function isDesktopRuntime(): boolean {
  return typeof window !== 'undefined' && typeof window.__TAURI__?.core?.invoke === 'function'
}

/** 桌面预览只切换应用入口与只读 mock，不声明拥有 Tauri 写入能力。 */
export function isDesktopMode(): boolean {
  // V1 已切换为本机单用户入口；默认浏览器访问和 `?desktop=1` 预览共用本地壳。
  return true
}

/**
 * 通过 Tauri IPC 调用桌面命令，并把异常统一转换成稳定结果。
 * 浏览器调用方可提供明确的 fallback 值或异步函数；未提供时返回 desktop_unavailable。
 */
export async function invoke<T>(
  command: string,
  args?: Record<string, unknown>,
  browserFallback?: T | (() => T | Promise<T>),
): Promise<IpcResult<T>> {
  const bridge = typeof window === 'undefined' ? undefined : window.__TAURI__?.core?.invoke
  if (typeof bridge !== 'function') {
    if (browserFallback !== undefined) {
      try {
        const data = typeof browserFallback === 'function'
          ? await (browserFallback as () => T | Promise<T>)()
          : browserFallback
        return { ok: true, data }
      } catch (error) {
        return { ok: false, code: 'browser_fallback_failed', message: errorMessage(error) }
      }
    }
    return { ok: false, code: 'desktop_unavailable', message: '此功能需要在 SellYond 桌面应用中使用。' }
  }

  try {
    return { ok: true, data: await bridge<T>(command, args) }
  } catch (error) {
    return { ok: false, code: 'ipc_failed', message: errorMessage(error) }
  }
}

/** 在桌面运行时订阅 Tauri 后端事件；纯浏览器模式下安全退化为空操作。 */
export async function listenDesktopEvent<T = unknown>(
  eventName: string,
  handler: (payload: T) => void,
): Promise<() => void> {
  const listen = typeof window === 'undefined' ? undefined : window.__TAURI__?.event?.listen
  if (typeof listen !== 'function') return () => {}
  try {
    return await listen<T>(eventName, (event) => handler(event.payload))
  } catch {
    return () => {}
  }
}

/** 将 Tauri 或浏览器抛出的未知错误收敛为普通文本。 */
function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return typeof error === 'string' ? error : '桌面请求失败。'
}
