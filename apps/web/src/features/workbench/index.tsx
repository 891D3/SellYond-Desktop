import { useId } from 'react'
import type { CSSProperties } from 'react'
import { Building2, ClipboardList, FileText, Package, ShoppingBag, Store, type LucideIcon } from 'lucide-react'
import './workbench.css'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardAction, CardDescription, CardHeader, CardPanel, CardTitle } from '@/components/ui/card'
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty'
import { LoadingStatus } from '@/components/ui/loading-status'
import { IconGlyph, type IconGlyphName } from '@/components/ui/icon-glyph'
import type { AppPage } from '@/shell/types'

// 原型用浏览器存储模拟“组织管理员已完成哪些初始化步骤”；正式实现以服务端保存的组织级引导状态和真实数据为准。
type SetupState = { completed: boolean; completedSteps: string[]; visitedSteps: string[] }
type ActivityEvent = { id: string; action: string; created_at: string }

// 看板配色：只在工作台图表中使用的一组强调色，通过 CSS 变量名引用，深浅色主题共用。
type Accent = 'blue' | 'violet' | 'emerald' | 'amber' | 'rose'
const accentVar = (accent: Accent) => `var(--wb-${accent})`

/** 把自定义 CSS 变量写进 style，供样式表读取当前元素的强调色、宽度或高度。 */
function cssVars(vars: Record<string, string>): CSSProperties {
  return vars as CSSProperties
}

// 初始化引导固定 4 步，与评审参考图一致；每一步有独立的语义图标和强调色，打开对应页面完成设置。
const setupSteps: Array<{ id: string; page: AppPage; icon: IconGlyphName; accent: Accent; title: string; description: string; estimate: string }> = [
  { id: 'organization', page: 'organization', icon: 'building', accent: 'blue', title: '完善组织资料', description: '填写组织名称、网站和说明，完成基础信息设置。', estimate: '约 2 分钟' },
  { id: 'business', page: 'business', icon: 'settings', accent: 'violet', title: '设置业务参数', description: '确认商品编码规则、计量单位和规格参数。', estimate: '约 3 分钟' },
  { id: 'members', page: 'members', icon: 'users', accent: 'emerald', title: '成员设置', description: '查看组织成员，并确认 Admin 与 Member 角色。', estimate: '约 1 分钟' },
  { id: 'roles', page: 'roles', icon: 'shield', accent: 'amber', title: '确认角色与权限', description: '检查 Member 可以使用的业务能力。', estimate: '约 1 分钟' },
]

// 看板指标全部为明确标注的模拟数据；订单与销售卡突出当天值，并显示最近 12 个月的走势。
const orderMonthly = [1820, 1960, 2130, 2050, 2340, 2210, 2470, 2580, 2390, 2710, 2846, 2846]
const salesMonthly = [168, 182, 194, 188, 216, 205, 232, 241, 226, 258, 286.4, 286.4]
const monthlyLabels = ['12月', '1月', '2月', '3月', '4月', '5月', '6月', '7月', '8月', '9月', '10月', '11月']
const metricCards: Array<{ title: string; value: string; delta: string; good: boolean; note: string; icon: IconGlyphName; accent: Accent; trend?: number[]; detail?: string }> = [
  { title: '今日订单数', value: '126', delta: '+8.4% 较昨日', good: true, note: '本月累计 2,846 单', icon: 'shopping-cart', accent: 'blue', trend: orderMonthly, detail: '近 12 个月订单数趋势' },
  { title: '今日销售额', value: '¥ 8,642', delta: '+6.8% 较昨日', good: true, note: '本月累计 ¥ 286,400', icon: 'coins', accent: 'violet', trend: salesMonthly, detail: '近 12 个月销售额趋势（千元）' },
  { title: '商品档案数据', value: '28', delta: '76 个 SKU', good: true, note: '本月新增 6 个商品档案', icon: 'box-open', accent: 'emerald' },
  { title: '待办事项汇总', value: '', delta: '5 项任务', good: true, note: '任务状态汇总', icon: 'list-check', accent: 'amber' },
]

// 近 12 个月的订单与销售额走势。销售额以千元计；全部为演示用模拟值。
const monthlyTrend = monthlyLabels.map((month, index) => ({ month, orders: orderMonthly[index], sales: salesMonthly[index] }))

// 数据完整度：按主数据类型统计已补全比例，点击名称跳转到对应页面继续维护。
const completeness: Array<{ label: string; page: AppPage; done: number; total: number; accent: Accent; icon: IconGlyphName }> = [
  { label: '商品包装信息', page: 'catalog', done: 64, total: 76, accent: 'blue', icon: 'ruler' },
  { label: '商品供货信息', page: 'catalog', done: 58, total: 76, accent: 'violet', icon: 'coins' },
  { label: '供应商联系方式', page: 'suppliers', done: 10, total: 12, accent: 'emerald', icon: 'address-book' },
  { label: '门店 SKU 映射', page: 'channels', done: 35, total: 56, accent: 'amber', icon: 'link' },
]

// 任务分类标签的图标：与指标卡、动态使用同一套语义图标，保证全页“商品/供应商/店铺”识别一致。
const tagIcons: Record<string, IconGlyphName> = { 商品: 'box-open', 供应商: 'truck', 店铺: 'shop', 初始化: 'rocket' }

// 任务看板：按状态分三列；任务来源为系统检查出的待补资料和成员手动创建的待办。
type Task = { title: string; tag: string; tagAccent: Accent; owner: string; ownerAccent: Accent; due: string; progress?: number }
const taskColumns: Array<{ title: string; accent: Accent; icon: IconGlyphName; done?: boolean; tasks: Task[] }> = [
  { title: '待处理', accent: 'amber', icon: 'hourglass', tasks: [
    { title: '补充 3 个商品的包装尺寸', tag: '商品', tagAccent: 'blue', owner: '未分配', ownerAccent: 'amber', due: '11/26' },
    { title: '确认 2 个供应商的税点', tag: '供应商', tagAccent: 'violet', owner: '李强', ownerAccent: 'violet', due: '11/27' },
  ] },
  { title: '处理中', accent: 'blue', icon: 'spinner', tasks: [
    { title: '建立 Ozon 店铺 SKU 映射', tag: '店铺', tagAccent: 'emerald', owner: '王敏', ownerAccent: 'blue', due: '今天', progress: 63 },
  ] },
  { title: '已完成', accent: 'emerald', icon: 'badge-check', done: true, tasks: [
    { title: '导入首批商品档案', tag: '商品', tagAccent: 'blue', owner: '王敏', ownerAccent: 'blue', due: '11/22' },
    { title: '设置商品编码规则', tag: '初始化', tagAccent: 'rose', owner: '管理员', ownerAccent: 'rose', due: '11/20' },
  ] },
]

/** 环形进度：SVG 圆环 + 渐变描边，中心显示百分比；用于初始化进度和整体完整度。 */
function ProgressRing({ percent, caption, from, to, size = 'lg' }: { percent: number; caption: string; from: Accent; to: Accent; size?: 'lg' | 'sm' }) {
  const gradientId = useId()
  const radius = 42
  const circumference = 2 * Math.PI * radius
  return <div className="workbench-ring" data-size={size} role="img" aria-label={`${caption} ${percent}%`}>
    <svg viewBox="0 0 100 100" aria-hidden="true">
      <defs><linearGradient id={gradientId} x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stopColor={accentVar(from)} /><stop offset="100%" stopColor={accentVar(to)} /></linearGradient></defs>
      <circle className="workbench-ring-track" cx="50" cy="50" r={radius} />
      <circle className="workbench-ring-value" cx="50" cy="50" r={radius} stroke={`url(#${gradientId})`} strokeDasharray={circumference} strokeDashoffset={circumference * (1 - percent / 100)} />
    </svg>
    <div className="workbench-ring-label" aria-hidden="true"><strong>{percent}%</strong><span>{caption}</span></div>
  </div>
}

/** 迷你折线：把订单数或销售额归一化到 100×32 画布，供月度趋势指标卡使用。 */
function Sparkline({ values, label }: { values: number[]; label: string }) {
  const gradientId = useId()
  const max = Math.max(...values)
  const min = Math.min(...values)
  const range = max - min || 1
  const step = values.length > 1 ? 100 / (values.length - 1) : 100
  const points = values.map((value, index) => `${(index * step).toFixed(1)},${(28 - ((value - min) / range) * 24).toFixed(1)}`).join(' ')
  return <svg className="workbench-sparkline" viewBox="0 0 100 32" preserveAspectRatio="none" role="img" aria-label={label}>
    <defs><linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stopColor="var(--kpi-color)" stopOpacity=".28" /><stop offset="100%" stopColor="var(--kpi-color)" stopOpacity="0" /></linearGradient></defs>
    <polygon points={`0,32 ${points} 100,32`} fill={`url(#${gradientId})`} />
    <polyline className="workbench-sparkline-line" points={points} />
  </svg>
}

/** 双序列月度趋势图：各序列独立归一化，用线型、图例和文字补充说明，避免混淆单位。 */
function MonthlyTrendChart() {
  const makePoints = (values: number[]) => {
    const min = Math.min(...values)
    const max = Math.max(...values)
    const span = max - min || 1
    return values.map((value, index) => `${(20 + index * (560 / (values.length - 1))).toFixed(1)},${(184 - ((value - min) / span) * 150).toFixed(1)}`).join(' ')
  }
  const orders = monthlyTrend.map((item) => item.orders)
  const sales = monthlyTrend.map((item) => item.sales)
  const orderPoints = makePoints(orders)
  const salesPoints = makePoints(sales)

  return <div className="workbench-monthly-chart-wrap">
    <svg className="workbench-monthly-chart" viewBox="0 0 600 220" role="img" aria-label={`近 12 个月订单与销售额趋势。订单从 ${orders[0]} 单变化到 ${orders.at(-1)} 单，销售额从 ${sales[0]} 千元变化到 ${sales.at(-1)} 千元。`}>
      {[34, 84, 134, 184].map((y) => <line key={y} x1="0" x2="600" y1={y} y2={y} className="workbench-monthly-gridline" />)}
      <polyline points={orderPoints} className="workbench-monthly-line workbench-monthly-orders" />
      <polyline points={salesPoints} className="workbench-monthly-line workbench-monthly-sales" />
      {monthlyTrend.map((item, index) => {
          const x = 20 + index * (560 / (monthlyTrend.length - 1))
        const orderY = Number(orderPoints.split(' ')[index].split(',')[1])
        const salesY = Number(salesPoints.split(' ')[index].split(',')[1])
        return <g key={item.month}>
          <circle cx={x} cy={orderY} r="3.5" className="workbench-monthly-point workbench-monthly-point-orders"><title>{item.month}：{item.orders} 单</title></circle>
          <circle cx={x} cy={salesY} r="3.5" className="workbench-monthly-point workbench-monthly-point-sales"><title>{item.month}：销售额 {item.sales} 千元</title></circle>
          <text x={x} y="210" textAnchor="middle" className="workbench-monthly-label">{item.month}</text>
        </g>
      })}
    </svg>
  </div>
}

/** 页面逻辑说明：左侧细黑线 + 文字，仅用于原型评审说明交互规则，正式页面不显示。 */
/**
 * 图标色块：浅色底 + 同色图标，是全页统一的图标容器；solid 为渐变实心版，用于区块标题和指标卡。
 * 图标只表达含义，统一 aria-hidden，文字说明由旁边的标题承担。
 */
function IconChip({ icon, accent, to, solid = false, size = 'md' }: { icon: IconGlyphName; accent: Accent; to?: Accent; solid?: boolean; size?: 'sm' | 'md' | 'lg' }) {
  return <span className="workbench-icon-chip" data-solid={solid ? 'true' : undefined} data-size={size} style={cssVars({ '--c': accentVar(accent), '--c2': accentVar(to ?? accent) })} aria-hidden="true">
    <IconGlyph name={icon} />
  </span>
}

/** 状态一：初始化引导。左侧为欢迎语与进度环，右侧为 4 个步骤的时间线；全部完成前工作台只显示这张卡片。 */
function SetupGuide({ setup, onVisitStep }: { setup: SetupState; onVisitStep: (stepId: string, page: AppPage) => void }) {
  const doneCount = setupSteps.filter((step) => setup.completedSteps.includes(step.id)).length
  const percent = Math.round((doneCount / setupSteps.length) * 100)
  // 当前步骤：第一个未完成的步骤，高亮并使用主按钮，引导用户按顺序完成。
  const currentStepId = setupSteps.find((step) => !setup.completedSteps.includes(step.id))?.id

  return <Card className="workbench-setup-card">
    <div className="workbench-setup-hero">
      <span className="workbench-setup-eyebrow"><IconGlyph name="sparkles" />开始使用</span>
      <div className="workbench-setup-hero-copy">
        <h3>欢迎使用 SellYond</h3>
        <p>完成以下设置后，工作台将展示业务指标。</p>
      </div>
      <div className="workbench-setup-hero-progress">
        <ProgressRing percent={percent} caption="完成度" from="blue" to="violet" />
        <div>
          <strong className="workbench-setup-count" aria-live="polite">{doneCount} / {setupSteps.length} 已完成</strong>
          <span>{doneCount === setupSteps.length ? '全部完成，下次进入将显示看板。' : `还剩 ${setupSteps.length - doneCount} 项，完成后自动切换为看板模式。`}</span>
        </div>
      </div>
      {/* 仅原型评审使用：一键重置或模拟完成，便于反复查看引导的各种进度。 */}
      <div className="workbench-setup-tools">
        <span className="workbench-setup-note">进度由组织共享，保存设置后自动更新。</span>
      </div>
    </div>
    <ol className="workbench-setup-timeline" aria-label="初始化设置步骤">
      {setupSteps.map((step, index) => {
        const done = setup.completedSteps.includes(step.id)
        const state = done ? 'done' : step.id === currentStepId ? 'current' : 'todo'
        return <li key={step.id} className="workbench-setup-item" data-testid="setup-step" data-state={state} style={cssVars({ '--step': accentVar(step.accent) })}>
          {/* 节点：未开始为该步骤颜色的浅色图标块；当前步骤为同色实心 + 外发光；已完成为绿色实心对勾。 */}
          <span className="workbench-setup-node" aria-hidden="true"><IconGlyph name={done ? 'check' : step.icon} /></span>
          <div className="workbench-setup-item-copy">
            <span className="workbench-setup-item-step">第 {index + 1} 步<IconGlyph name="clock" />{step.estimate}</span>
            <strong>{step.title}</strong>
            <p>{step.description}</p>
          </div>
          <div className="workbench-setup-item-action">
            {done ? <Badge variant="success">已完成</Badge> : state === 'current' ? <Badge variant="info">下一步</Badge> : null}
            <Button type="button" variant={!done && state === 'current' ? 'default' : 'outline'} size="compact" aria-label={`去设置：${step.title}`} onClick={() => onVisitStep(step.id, step.page)}>{done ? '再次查看' : '去设置'}</Button>
          </div>
        </li>
      })}
    </ol>
  </Card>
}

/** 数据看板：经营指标卡、月度订单与销售额走势、数据完整度和任务汇总。 */
function DataBoard({ onOpenPage, canViewCatalog }: { onOpenPage: (page: AppPage) => void; canViewCatalog: boolean }) {
  const visibleCompleteness = completeness.filter((item) => item.page !== 'catalog' || canViewCatalog)
  const visibleMetrics = metricCards.filter((metric) => metric.title !== '商品档案数据' || canViewCatalog)
  const totalDone = visibleCompleteness.reduce((sum, item) => sum + item.done, 0)
  const totalAll = visibleCompleteness.reduce((sum, item) => sum + item.total, 0)
  const overall = Math.round((totalDone / totalAll) * 100)
  const todoCounts = taskColumns.map((column) => ({ title: column.title, count: column.tasks.length, accent: column.accent }))

  return <div className="workbench-board">
    <div className="workbench-kpi-grid">
      {visibleMetrics.map((metric) => <Card key={metric.title} className="workbench-kpi" style={cssVars({ '--kpi-color': accentVar(metric.accent) })}>
        <div className="workbench-kpi-head">
          <span className="workbench-kpi-label-group"><IconChip icon={metric.icon} accent={metric.accent} solid /><span className="workbench-kpi-label">{metric.title}</span></span>
          {metric.value && <strong className="workbench-kpi-number">{metric.value}</strong>}
        </div>
        <div className="workbench-kpi-value">
          {/* 变化胶囊：箭头表示增减方向，颜色表示好坏（正向为绿色，负向为红色）。 */}
          <span className="workbench-kpi-delta" data-good={metric.good ? 'true' : 'false'}><IconGlyph name={metric.delta.startsWith('-') ? 'arrow-trend-down' : 'arrow-trend-up'} />{metric.delta}</span>
        </div>
        <div className="workbench-kpi-foot">
          <span>{metric.note}</span>
          {metric.trend ? <Sparkline values={metric.trend} label={metric.detail ?? `${metric.title}近 12 个月趋势`} /> : null}
        </div>
        {metric.title === '待办事项汇总' ? <div className="workbench-kpi-breakdown" aria-label="待办事项状态汇总">
          {todoCounts.map((item) => <span key={item.title} style={cssVars({ '--status-color': accentVar(item.accent) })}><i />{item.title} {item.count}</span>)}
        </div> : null}
        {metric.title === '商品档案数据' ? <div className="workbench-kpi-breakdown" aria-label="商品档案数量汇总">
          <span style={cssVars({ '--status-color': accentVar('emerald') })}><i />商品 28</span>
          <span style={cssVars({ '--status-color': accentVar('blue') })}><i />SKU 76</span>
          <span style={cssVars({ '--status-color': accentVar('violet') })}><i />本月新增 6</span>
        </div> : null}
      </Card>)}
    </div>
    <div className="workbench-board-row">
      <Card>
        <CardHeader>
          <CardTitle className="workbench-card-title"><IconChip icon="chart-histogram" accent="blue" size="sm" />月度订单与销售额走势</CardTitle>
          <CardDescription>近 12 个月经营趋势 · 两条曲线按各自区间展示 · 模拟数据</CardDescription>
          <CardAction>
            <div className="workbench-chart-legend">
              <span><i className="workbench-legend-dot" style={cssVars({ '--dot': accentVar('blue') })} />订单数（单）</span>
              <span><i className="workbench-legend-line" style={cssVars({ '--dot': accentVar('violet') })} />销售额（千元）</span>
            </div>
          </CardAction>
        </CardHeader>
        <CardPanel>
          <MonthlyTrendChart />
        </CardPanel>
      </Card>
      <Card>
        <CardHeader><CardTitle className="workbench-card-title"><IconChip icon="chart-pie" accent="emerald" size="sm" />数据完整度</CardTitle><CardDescription>按主数据类型统计已补全比例</CardDescription></CardHeader>
        <CardPanel>
          <div className="workbench-complete-summary">
            <ProgressRing percent={overall} caption="整体" from="emerald" to="blue" size="sm" />
            <div><strong>{totalDone} / {totalAll}</strong><span>项资料已补全</span></div>
          </div>
          <ul className="workbench-complete-list">
            {visibleCompleteness.map((item) => {
              const itemPercent = Math.round((item.done / item.total) * 100)
              return <li key={item.label}>
                <div className="workbench-complete-row">
                  <span className="workbench-complete-name">
                    <IconChip icon={item.icon} accent={item.accent} size="sm" />
                    <Button type="button" variant="link" size="sm" className="h-auto p-0" onClick={() => onOpenPage(item.page)}>{item.label}</Button>
                  </span>
                  <span>{itemPercent}%</span>
                </div>
                <div className="workbench-meter" role="img" aria-label={`${item.label}完整度 ${itemPercent}%`} style={cssVars({ '--c': accentVar(item.accent), '--w': `${itemPercent}%` })}><span /></div>
              </li>
            })}
          </ul>
        </CardPanel>
      </Card>
    </div>
  </div>
}

/** 任务看板：三列看板（带分类标签、负责人、截止日期和进度）+ 右侧近期动态时间线。 */
function TaskBoard({ events }: { events: ActivityEvent[] }) {
  const actionLabels: Record<string, string> = {
    'organization.created': '组织已创建',
    'organization.profile_updated': '组织资料已更新',
    'organization.role_capabilities_updated': 'Member 能力已更新',
    'catalog.product_created': '商品档案已创建',
    'catalog.supplier_created': '供应商已创建',
    'member.updated': '成员权限已更新',
    'procurement.import_committed': '采购快照已导入',
    'procurement.purpose_marked': '采购用途已确认',
    'procurement.sku_linked': '采购 SKU 关联已确认',
    'procurement.sku_mapping_deactivated': '采购 SKU 映射记忆已停用',
  }
  return <div className="workbench-task-layout">
    <div className="workbench-task-board">
      {taskColumns.map((column) => <section key={column.title} className="workbench-task-column" aria-label={`${column.title}任务`} style={cssVars({ '--col': accentVar(column.accent) })}>
        <header className="workbench-task-column-head">
          <IconChip icon={column.icon} accent={column.accent} solid size="sm" />
          <span>{column.title}</span>
          <span className="workbench-task-count">{column.tasks.length}</span>
        </header>
        {column.tasks.map((task) => <article key={task.title} className="workbench-task-card" data-done={column.done ? 'true' : undefined}>
          <span className="workbench-task-tag" style={cssVars({ '--tag': accentVar(task.tagAccent) })}>{tagIcons[task.tag] ? <IconGlyph name={tagIcons[task.tag]!} /> : null}{task.tag}</span>
          <strong>{task.title}</strong>
          {task.progress !== undefined ? <div className="workbench-task-progress">
            <div className="workbench-meter" role="img" aria-label={`进度 ${task.progress}%`} style={cssVars({ '--c': accentVar(column.accent), '--w': `${task.progress}%` })}><span /></div>
            <span>{task.progress}%</span>
          </div> : null}
          <div className="workbench-task-foot">
            <span className="workbench-task-owner"><i className="workbench-task-avatar" style={cssVars({ '--av': accentVar(task.ownerAccent) })} aria-hidden="true">{task.owner.slice(0, 1)}</i>{task.owner}</span>
            <span className="workbench-task-due" data-done={column.done ? 'true' : undefined}><IconGlyph name={column.done ? 'check' : 'calendar'} />{task.due}</span>
          </div>
        </article>)}
      </section>)}
    </div>
    <Card data-testid="recent-activity">
      <CardHeader><CardTitle className="workbench-card-title"><IconChip icon="history" accent="violet" size="sm" />近期动态</CardTitle><CardDescription>当前组织最近的主数据维护记录</CardDescription></CardHeader>
      <CardPanel>
        {events.length > 0 ? <ol className="workbench-activity">{events.slice(0, 10).map((event) => <li key={event.id}>
          <span className="workbench-activity-icon" style={cssVars({ '--c': accentVar('blue') })} aria-hidden="true"><IconGlyph name="history" /></span>
          <div><p>{actionLabels[event.action] ?? '最近有一条工作区动态'}</p><span>{new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(event.created_at))}</span></div>
        </li>)}</ol> : <Empty><EmptyHeader><EmptyTitle>暂无近期动态</EmptyTitle><EmptyDescription>开始维护组织资料后，这里会显示最近的更新记录。</EmptyDescription></EmptyHeader></Empty>}
      </CardPanel>
    </Card>
  </div>
}

/** 正式工作台按组织进度展示一个状态；Admin 完成初始化后显示看板，Member 直接进入看板。 */
export function WorkbenchFeature({ role, setup, setupLoading, desktopStatus, events, canViewCatalog, onOpenPage, onVisitStep }: {
  role: 'admin' | 'member'
  setup: SetupState
  setupLoading: boolean
  desktopStatus?: { available: boolean; initialized: boolean; stores: number; products: number; suppliers: number; procurement: number; onlineProducts: number; orders: number } | null
  events: ActivityEvent[]
  canViewCatalog: boolean
  onOpenPage: (page: AppPage) => void
  onVisitStep: (stepId: string, page: AppPage) => void
}) {
  // 使用步骤集合即时判断完成态，避免服务端 completed 汇总字段更新稍晚时留在引导页。
  const setupCompleted = setup.completed || setupSteps.every((step) => setup.completedSteps.includes(step.id))
  const showSetup = role === 'admin' && !setupCompleted
  const doneCount = setupSteps.filter((step) => setup.completedSteps.includes(step.id)).length
  if (setupLoading && role === 'admin') return <LoadingStatus>正在读取组织设置进度…</LoadingStatus>
  if (desktopStatus) return <DesktopWorkbench status={desktopStatus} onOpenPage={onOpenPage}/>
  // 工作台渲染在应用壳的 <main id="main"> 内，根元素使用 div，保证页面只有一个主内容地标（Issue #117）。
  if (showSetup) return <div className="workbench-workbench" data-testid="workbench-setup">
    <section className="workbench-workbench-section" aria-labelledby="workbench-setup-title">
      <div className="workbench-workbench-section-heading"><IconChip icon="rocket" accent="blue" to="violet" solid size="lg"/><h2 id="workbench-setup-title">初始化引导</h2><Badge variant="outline">新注册组织</Badge><p>组织已创建，请先设置以下信息，完成后就可以开始使用系统了。</p></div>
      <SetupGuide setup={setup} onVisitStep={onVisitStep}/>
      <span className="sr-only" data-testid="setup-progress-count">{doneCount} / {setupSteps.length} 已完成</span>
    </section>
  </div>
  return <div className="workbench-workbench" data-testid="workbench-dashboard">
    <section className="workbench-workbench-section" aria-labelledby="workbench-dashboard-title">
      <div className="workbench-workbench-section-heading"><IconChip icon="dashboard" accent="emerald" to="blue" solid size="lg"/><h2 id="workbench-dashboard-title">看板模式</h2>{setupCompleted ? <Badge variant="outline">4 项设置已完成</Badge> : null}<p>初始化完成后，工作台展示数据看板和任务看板。</p></div>
      <div className="workbench-workbench-subheading"><IconChip icon="chart-histogram" accent="blue" size="sm"/><h2>数据看板</h2><Badge variant="secondary">模拟数据</Badge></div>
      <DataBoard onOpenPage={onOpenPage} canViewCatalog={canViewCatalog}/>
      <div className="workbench-workbench-subheading"><IconChip icon="list-check" accent="amber" size="sm"/><h2>任务看板</h2><Badge variant="secondary">模拟数据</Badge></div>
      <TaskBoard events={events}/>
    </section>
  </div>
}

/** 桌面工作台只呈现本地 IPC 返回的真实数量；无记录时保留可操作的初始化入口。 */
function DesktopWorkbench({ status, onOpenPage }: { status: NonNullable<Parameters<typeof WorkbenchFeature>[0]['desktopStatus']>; onOpenPage: (page: AppPage) => void }) {
  const steps: Array<{ title: string; kpiLabel: string; description: string; page: AppPage; count: number; icon: LucideIcon; accent: Accent; action: string }> = [
    { title: '连接本地 Ozon 店铺', kpiLabel: 'Ozon 门店', description: '在桌面设置中管理本机店铺连接。', page: 'desktop-settings', count: status.stores, icon: Store, accent: 'blue', action: '去设置' },
    { title: '维护商品主数据', kpiLabel: '商品主数据', description: '创建商品与 SKU，作为后续采购和映射的基础。', page: 'catalog', count: status.products, icon: Package, accent: 'violet', action: '去维护' },
    { title: '维护供应商资料', kpiLabel: '供应商', description: '保存实际使用的供应商信息。', page: 'suppliers', count: status.suppliers, icon: Building2, accent: 'emerald', action: '去维护' },
    { title: '查看采购单据', kpiLabel: '采购单据', description: '查看保存在本机的采购记录。', page: 'procurement-orders', count: status.procurement, icon: FileText, accent: 'amber', action: '去查看' },
    { title: '查看在线商品', kpiLabel: '在线商品', description: '同步后查看保存在本机的在线商品记录。', page: 'ozon-online-products', count: status.onlineProducts, icon: ShoppingBag, accent: 'rose', action: '去查看' },
    { title: '查看订单', kpiLabel: 'Ozon 订单', description: '同步后查看保存在本机的订单记录。', page: 'ozon-orders', count: status.orders, icon: ClipboardList, accent: 'blue', action: '去查看' },
  ]
  const setupSteps = status.stores === 0 ? steps.slice(0, 1) : steps
  if (!status.available) return <div className="workbench-workbench" data-testid="workbench-status-unavailable"><Empty><EmptyHeader><EmptyTitle>本机状态暂时无法读取</EmptyTitle><EmptyDescription>桌面 IPC 请求失败，请检查应用状态后重试。</EmptyDescription></EmptyHeader><Button type="button" variant="outline" onClick={() => onOpenPage('desktop-settings')}>打开桌面设置</Button></Empty></div>
  if (!status.initialized) return <div className="workbench-workbench" data-testid="workbench-setup">
    <section className="workbench-workbench-section" aria-labelledby="desktop-workbench-setup-title">
      <div className="workbench-workbench-section-heading"><IconChip icon="rocket" accent="blue" to="violet" solid size="lg"/><h2 id="desktop-workbench-setup-title">本机初始化</h2><Badge variant="outline">尚无本地业务数据</Badge><p>先连接店铺或录入主数据。工作台会在本机出现真实记录后显示实际统计。</p></div>
      <ol className="workbench-setup-timeline" aria-label="本机初始化步骤">{setupSteps.map((step, index) => { const StepIcon = step.icon; return <li key={step.title} className="workbench-setup-item" data-testid="desktop-setup-step" data-state={index === 0 ? 'current' : 'todo'} style={cssVars({ '--step': accentVar(step.accent) })}>
        <span className="workbench-setup-node" aria-hidden="true"><StepIcon size={18} strokeWidth={2}/></span>
        <div className="workbench-setup-item-copy"><span className="workbench-setup-item-step">第 {index + 1} 步</span><strong>{step.title}</strong><p>{step.description}</p></div>
        <div className="workbench-setup-item-action"><Badge variant="secondary">{step.count} 条记录</Badge><Button type="button" variant={index === 0 ? 'default' : 'outline'} size="compact" onClick={() => onOpenPage(step.page)}>{step.action}</Button></div>
      </li> })}</ol>
      {!status.initialized && status.stores === 0 && status.products === 0 ? <p className="workbench-setup-note">当前本机数据为空，尚未生成业务指标或任务。</p> : null}
    </section>
  </div>
  return <div className="workbench-workbench" data-testid="workbench-dashboard">
    <section className="workbench-workbench-section" aria-labelledby="desktop-workbench-dashboard-title">
      <div className="workbench-workbench-section-heading"><IconChip icon="dashboard" accent="emerald" to="blue" solid size="lg"/><h2 id="desktop-workbench-dashboard-title">本机数据概览</h2><Badge variant="outline">真实本地记录</Badge><p>统计来自此设备保存的数据；没有记录的类别显示为 0。</p></div>
      <div className="workbench-kpi-grid workbench-desktop-kpi-grid" data-testid="desktop-workbench-kpis">{[
        { label: 'Ozon 订单', count: status.orders, page: 'ozon-orders' as const },
        { label: '在线商品', count: status.onlineProducts, page: 'ozon-online-products' as const },
        { label: '商品主数据', count: status.products, page: 'catalog' as const },
        { label: '供应商', count: status.suppliers, page: 'suppliers' as const },
      ].map((metric) => <Card key={metric.label} className="workbench-desktop-kpi"><CardPanel><Button type="button" variant="ghost" onClick={() => onOpenPage(metric.page)}>{metric.label}</Button><strong>{metric.count}</strong><small>本机记录</small></CardPanel></Card>)}</div>
      <div className="workbench-board-row">
        <Card><CardHeader><CardTitle>近期趋势</CardTitle><CardDescription>本地目前没有可展示的历史汇总。</CardDescription></CardHeader><CardPanel><Empty><EmptyHeader><EmptyTitle>暂无趋势数据</EmptyTitle><EmptyDescription>保存或同步实际业务记录后，这里会显示趋势。</EmptyDescription></EmptyHeader></Empty></CardPanel></Card>
        <Card><CardHeader><CardTitle>待办事项</CardTitle><CardDescription>只显示本机实际保存的任务。</CardDescription></CardHeader><CardPanel><Empty><EmptyHeader><EmptyTitle>暂无待办事项</EmptyTitle><EmptyDescription>当前没有可展示的本地任务。</EmptyDescription></EmptyHeader></Empty></CardPanel></Card>
      </div>
    </section>
  </div>
}
