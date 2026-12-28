import {
  BadgeCheck, BarChart3, Boxes, Building2, CalendarDays, ChartPie, Check, ChevronDown, ClipboardList, ContactRound,
  Clock3, Coins, FileText, Gauge, History, Hourglass, Info, Link2, ListChecks, LoaderCircle, LogOut,
  Database, Globe, KeyRound, Landmark, LayoutGrid, Menu, Package, PackageOpen, PanelLeft, Rocket, Ruler, Settings, ShieldCheck, ShoppingBag, ShoppingCart, SlidersHorizontal, Sparkles, Store,
  Trash2, TrendingDown, TrendingUp, Truck, UserRound, UsersRound, X,
  type LucideIcon,
} from 'lucide-react'

const glyphs = {
  'address-book': ContactRound, 'angle-down': ChevronDown, apps: LayoutGrid, 'arrow-trend-down': TrendingDown,
  'arrow-trend-up': TrendingUp, 'badge-check': BadgeCheck, 'box-open': PackageOpen, boxes: Boxes,
  building: Building2, calendar: CalendarDays, 'chart-histogram': BarChart3, 'chart-pie': ChartPie,
  'chart-simple': BarChart3, check: Check, clock: Clock3, coins: Coins, close: X, dashboard: Gauge,
  'clipboard-list': ClipboardList, database: Database, document: FileText, globe: Globe, key: KeyRound, logout: LogOut, hourglass: Hourglass, info: Info, landmark: Landmark, link: Link2, 'list-check': ListChecks,
  menu: Menu, package: Package, 'package-open': PackageOpen, rocket: Rocket, ruler: Ruler, settings: Settings, shield: ShieldCheck, shop: Store, 'shopping-bag': ShoppingBag, 'sliders-horizontal': SlidersHorizontal,
  'shopping-cart': ShoppingCart, sidebar: PanelLeft, sparkles: Sparkles, spinner: LoaderCircle,
  history: History, trash: Trash2, truck: Truck, user: UserRound, users: UsersRound,
} satisfies Record<string, LucideIcon>
export type IconGlyphName = keyof typeof glyphs

/** 所有桌面工作区图标统一通过已安装的 Lucide SVG，保持当前尺寸和可访问名称。 */
export function IconGlyph({ name, className = '', size = '1em' }: { name: IconGlyphName; className?: string; size?: number | string }) {
  const Glyph = glyphs[name]
  return <Glyph className={`icon-glyph ${className}`.trim()} data-icon-name={name} size={size} strokeWidth={1.8} aria-hidden="true" />
}
