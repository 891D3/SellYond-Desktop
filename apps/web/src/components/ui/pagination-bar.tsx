import * as React from "react";
import { cn } from "@/lib/utils";
import "./pagination-bar.css";

/** 用于列表页的通用分页框架；业务页提供各插槽内容与分页行为。 */
export function PaginationBar({
  summary,
  pageSize,
  controls,
  meta,
  range,
  pageSummary,
  jump,
  className,
  children,
  ...props
}: React.ComponentProps<"footer"> & {
  summary?: React.ReactNode;
  pageSize?: React.ReactNode;
  controls?: React.ReactNode;
  meta?: React.ReactNode;
  range?: React.ReactNode;
  pageSummary?: React.ReactNode;
  jump?: React.ReactNode;
}): React.ReactElement {
  const hasNamedSlots = [summary, pageSize, controls, meta, range, pageSummary, jump].some((slot) => slot !== undefined);
  const fallbackChildren = React.Children.toArray(children);
  return (
    <footer
      className={cn(
        "grid min-h-12 min-w-0 grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-3 border-0 border-t border-border bg-muted px-3 py-2 text-xs text-muted-foreground [font-variant-numeric:tabular-nums] max-[640px]:grid-cols-1 max-[640px]:grid-rows-[auto_auto]",
        className,
      )}
      data-slot="pagination-bar"
      {...props}
    >
      {hasNamedSlots ? (
        <>
          <div data-slot="pagination-bar-sides" className="pagination-bar-sides contents max-[640px]:col-start-1 max-[640px]:row-start-1 max-[640px]:grid max-[640px]:grid-cols-1 max-[640px]:min-w-0 max-[640px]:gap-2">
            <div data-slot="pagination-bar-start" className="col-start-1 row-start-1 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 max-[640px]:w-full max-[640px]:basis-auto max-[640px]:justify-start">
              {summary}
              {pageSize}
              {pageSummary}
            </div>
            <div data-slot="pagination-bar-end" className="col-start-3 row-start-1 flex min-w-0 flex-wrap items-center justify-end gap-x-3 gap-y-1 text-right max-[640px]:w-full max-[640px]:basis-auto max-[640px]:justify-start max-[640px]:text-left">
              {meta}
              {range}
            </div>
          </div>
          <div data-slot="pagination-bar-controls" className="col-start-2 row-start-1 flex min-w-0 items-center justify-center gap-2 max-[640px]:col-start-1 max-[640px]:row-start-2 max-[640px]:w-full max-[640px]:[&_[data-slot=pagination]]:mx-0 max-[640px]:[&_[data-slot=pagination]]:w-full">
            {jump}
            {controls}
          </div>
        </>
      ) : fallbackChildren.length === 3 ? (
        <>
          <div data-slot="pagination-bar-sides" className="pagination-bar-sides contents max-[640px]:col-start-1 max-[640px]:row-start-1 max-[640px]:grid max-[640px]:grid-cols-1 max-[640px]:min-w-0 max-[640px]:gap-2">
            <div data-slot="pagination-bar-start" className="col-start-1 row-start-1 min-w-0 max-[640px]:w-full max-[640px]:basis-auto">{fallbackChildren[0]}</div>
            <div data-slot="pagination-bar-end" className="col-start-3 row-start-1 min-w-0 text-right max-[640px]:w-full max-[640px]:basis-auto max-[640px]:text-left">{fallbackChildren[2]}</div>
          </div>
          <div data-slot="pagination-bar-controls" className="col-start-2 row-start-1 min-w-0 max-[640px]:col-start-1 max-[640px]:row-start-2 max-[640px]:w-full max-[640px]:[&_[data-slot=pagination]]:mx-0 max-[640px]:[&_[data-slot=pagination]]:w-full">{fallbackChildren[1]}</div>
        </>
      ) : children}
    </footer>
  );
}
