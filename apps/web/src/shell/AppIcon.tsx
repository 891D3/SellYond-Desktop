/** 正式页面与应用外壳共用的 Flaticon UIcons 映射。 */
const iconClasses: Record<string, string> = {
  grid: 'fi-rr-apps', building: 'fi-rr-building', boxes: 'fi-rr-boxes', settings: 'fi-rr-settings',
  document: 'fi-rr-document', people: 'fi-rr-users', shield: 'fi-rr-shield-check', chevron: 'fi-rr-angle-down',
  info: 'fi-rr-info', chart: 'fi-rr-chart-simple', clock: 'fi-rr-clock', person: 'fi-rr-user',
  menu: 'fi-rr-menu-burger', sidebar: 'fi-rr-sidebar', check: 'fi-rr-check', logout: 'fi-rr-exit-alt',
}

/** 绘制装饰性 UIcons 图标；可选尺寸仅用于侧栏折叠按钮的原型尺寸。 */
export function AppIcon({ name, className = 'nav-icon', size }: { name: string; className?: string; size?: number }) {
  return <i className={`${iconClasses[name] ?? 'fi-rr-info'} ${className}`} style={size ? { fontSize: size } : undefined} aria-hidden="true"/>
}
