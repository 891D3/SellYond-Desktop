import { Component, type ErrorInfo, type ReactNode } from 'react'
import { Button } from '@/components/ui/button'

type Props = { children: ReactNode }
type State = { failed: boolean }

/** 页面渲染异常时显示可恢复的中文说明，避免整个桌面应用变成白屏。 */
export class AppErrorBoundary extends Component<Props, State> {
  state: State = { failed: false }

  static getDerivedStateFromError(): State {
    return { failed: true }
  }

  componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // 只记录固定事件名；错误消息和组件栈可能带有本机业务值。
    console.error('[app_render_error]')
  }

  render(): ReactNode {
    if (!this.state.failed) return this.props.children
    return (
      <main className="mx-auto flex min-h-screen w-full max-w-3xl items-center justify-center p-6" data-testid="app-error-boundary">
        <section className="grid w-full gap-4 rounded-xl border bg-card p-6 text-card-foreground shadow-sm" role="alert">
          <div className="grid gap-2">
            <h1 className="text-lg font-semibold">页面暂时无法显示</h1>
            <p className="text-sm text-muted-foreground">页面数据或界面状态出现异常。请重新加载后再试；如果问题仍然存在，请联系管理员并说明你打开的页面。</p>
          </div>
          <div><Button type="button" onClick={() => window.location.reload()}>重新加载</Button></div>
        </section>
      </main>
    )
  }
}
