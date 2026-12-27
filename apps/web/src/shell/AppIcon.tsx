import { IconGlyph } from '@/components/ui/icon-glyph'

const iconNames: Record<string, string> = {
  grid: 'apps', building: 'building', boxes: 'boxes', settings: 'settings', document: 'document',
  people: 'users', shield: 'shield', chevron: 'angle-down', info: 'info', chart: 'chart-simple',
  clock: 'clock', person: 'user', menu: 'menu', sidebar: 'sidebar', check: 'check', logout: 'logout',
}

/** 绘制装饰性 SVG 图标；可选尺寸仅用于侧栏折叠按钮的紧凑尺寸。 */
export function AppIcon({ name, className = 'nav-icon', size }: { name: string; className?: string; size?: number }) {
  return <IconGlyph name={iconNames[name] ?? 'info'} className={className} size={size ?? '1em'} />
}
