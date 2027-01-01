import type React from "react";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";

/**
 * 为页面和数据请求提供统一的动态加载反馈；保留可见状态文字，避免只靠图标传达进度。
 * 中心使用 COSS Spinner，外层轨道强化加载动感；动画尊重系统的减少动态效果偏好。
 */
export function LoadingStatus({
  children,
  className,
}: {
  children: React.ReactNode;
  className?: string;
}): React.ReactElement {
  return (
    <div
      className={cn(
        "flex min-h-28 flex-col items-center justify-center gap-3 text-muted-foreground",
        className,
      )}
      role="status"
      aria-live="polite"
      data-testid="loading-status"
    >
      <span className="relative grid size-14 place-items-center" data-testid="loading-status-graphic" aria-hidden="true">
        <span className="absolute inset-0 rounded-full border border-border" />
        <span className="loading-status-orbit-primary absolute inset-0 rounded-full border-2 border-transparent border-t-primary animate-spin motion-reduce:animate-none" />
        <span className="loading-status-orbit-secondary absolute inset-2 rounded-full border border-transparent border-b-primary/60 animate-[spin_1.8s_linear_infinite_reverse] motion-reduce:animate-none" />
        <span className="loading-status-orbit-dot absolute inset-1 animate-[spin_2.4s_linear_infinite] motion-reduce:animate-none">
          <span className="absolute left-1/2 top-0 size-1.5 -translate-x-1/2 rounded-full bg-primary" />
        </span>
        <span className="grid size-8 place-items-center rounded-full bg-primary/10">
          <Spinner className="size-5 text-primary" aria-hidden="true" role={undefined} aria-label={undefined} />
        </span>
      </span>
      <span className="text-sm font-medium text-muted-foreground">{children}</span>
    </div>
  );
}
