import { IconGlyph, type IconGlyphName } from '@/components/ui/icon-glyph'

const iconNames = {
  grid: 'apps', database: 'database', package: 'package', building: 'building', store: 'shop', boxes: 'boxes', settings: 'settings', document: 'document',
  clipboard: 'clipboard-list', people: 'users', shield: 'shield', landmark: 'landmark', sliders: 'sliders-horizontal', chevron: 'angle-down', info: 'info', chart: 'chart-simple', cart: 'shopping-cart', bag: 'shopping-bag', globe: 'globe',
  clock: 'clock', person: 'user', menu: 'menu', sidebar: 'sidebar', check: 'check', logout: 'logout', key: 'key',
} as const satisfies Record<string, IconGlyphName>
export type AppIconName = keyof typeof iconNames

/** 绘制装饰性 SVG 图标；可选尺寸仅用于侧栏折叠按钮的紧凑尺寸。 */
export function AppIcon({ name, className = 'nav-icon', size }: { name: AppIconName; className?: string; size?: number }) {
  return <IconGlyph name={iconNames[name]} className={className} size={size ?? '1em'} />
}
