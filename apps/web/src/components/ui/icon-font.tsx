import type { SVGProps } from 'react'

/**
 * 本地 SVG symbol 图标入口。symbol 名称与尺寸保持稳定，后续可由正式 iconfont.js
 * 注册同名 symbol，而不需要逐页替换图标调用。
 */
export type IconFontSize = 14 | 15 | 16

export type IconFontProps = Omit<SVGProps<SVGSVGElement>, 'name'> & {
  name: string
  size?: IconFontSize
}

export function IconFont({ name, size = 16, ...props }: IconFontProps) {
  return (
    <svg aria-hidden="true" focusable="false" width={size} height={size} viewBox="0 0 24 24" {...props}>
      <use href={`/icons.svg#${encodeURIComponent(name)}`} />
    </svg>
  )
}
