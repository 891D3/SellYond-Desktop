import {
  BadgeCheck, BarChart3, Boxes, Building2, CalendarDays, ChartPie, Check, ChevronDown, ContactRound,
  Clock3, Coins, FileText, Gauge, History, Hourglass, Info, Link2, ListChecks, LoaderCircle, LogOut,
  Menu, PackageOpen, PanelLeft, Rocket, Ruler, Settings, ShieldCheck, ShoppingCart, Sparkles, Store,
  Trash2, TrendingDown, TrendingUp, Truck, UserRound, UsersRound, X,
  type LucideIcon,
} from 'lucide-react'

const glyphs: Record<string, LucideIcon> = {
  'address-book': ContactRound, 'angle-down': ChevronDown, apps: Boxes, 'arrow-trend-down': TrendingDown,
  'arrow-trend-up': TrendingUp, 'badge-check': BadgeCheck, 'box-open': PackageOpen, boxes: Boxes,
  building: Building2, calendar: CalendarDays, 'chart-histogram': BarChart3, 'chart-pie': ChartPie,
  'chart-simple': BarChart3, check: Check, clock: Clock3, coins: Coins, close: X, dashboard: Gauge,
  document: FileText, logout: LogOut, hourglass: Hourglass, info: Info, link: Link2, 'list-check': ListChecks,
  menu: Menu, rocket: Rocket, ruler: Ruler, settings: Settings, shield: ShieldCheck, shop: Store,
  'shopping-cart': ShoppingCart, sidebar: PanelLeft, sparkles: Sparkles, spinner: LoaderCircle,
  history: History, trash: Trash2, truck: Truck, user: UserRound, users: UsersRound,
}

/** 所有桌面工作区图标统一通过已安装的 Lucide SVG，保持当前尺寸和可访问名称。 */
export function IconGlyph({ name, className = '', size = '1em' }: { name: string; className?: string; size?: number | string }) {
  const Glyph = glyphs[name] ?? Info
  return <Glyph className={`icon-glyph ${className}`.trim()} size={size} strokeWidth={1.8} aria-hidden="true" />
}
