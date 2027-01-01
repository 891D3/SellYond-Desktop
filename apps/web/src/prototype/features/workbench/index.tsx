import { useId, useState } from 'react'
import type { CSSProperties } from 'react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardAction, CardDescription, CardHeader, CardPanel, CardTitle } from '@/components/ui/card'
import type { PageKey } from '../../shared/types'

// 原型用浏览器存储模拟“组织管理员已完成哪些初始化步骤”；正式实现以服务端保存的组织级引导状态和真实数据为准。
const setupStorageKey = 'sellyond.prototype.workbench-setup.v1'

type SetupState = { doneSteps: string[] }

// 看板配色：只在工作台图表中使用的一组强调色，通过 CSS 变量名引用，深浅色主题共用。
type Accent = 'blue' | 'violet' | 'emerald' | 'amber' | 'rose'
const accentVar = (accent: Accent) => `var(--wb-${accent})`

/** 把自定义 CSS 变量写进 style，供样式表读取当前元素的强调色、宽度或高度。 */
function cssVars(vars: Record<string, string>): CSSProperties {
  return vars as CSSProperties
}

// 初始化引导固定 4 步，与评审参考图一致；每一步有独立的语义图标和强调色，打开对应页面完成设置。
const setupSteps: Array<{ id: string; page: PageKey; icon: string; accent: Accent; title: string; description: string; estimate: string }> = [
  { id: 'organization', page: 'organization', icon: 'fi-rr-building', accent: 'blue', title: '完善组织资料', description: '填写组织名称、网站和说明，完成基础信息设置。', estimate: '约 2 分钟' },
  { id: 'business', page: 'business', icon: 'fi-rr-settings', accent: 'violet', title: '设置业务参数', description: '确认商品编码规则、计量单位和规格参数。', estimate: '约 3 分钟' },
  { id: 'members', page: 'members', icon: 'fi-rr-users', accent: 'emerald', title: '成员设置', description: '查看组织成员，并确认 Admin 与 Member 角色。', estimate: '约 1 分钟' },
  { id: 'roles', page: 'roles', icon: 'fi-rr-shield-check', accent: 'amber', title: '确认角色与权限', description: '检查 Member 可以使用的业务能力。', estimate: '约 1 分钟' },
]

// 看板指标全部为明确标注的模拟数据；订单与销售卡突出当天值，并显示最近 12 个月的走势。
const orderMonthly = [1820, 1960, 2130, 2050, 2340, 2210, 2470, 2580, 2390, 2710, 2846, 2846]
const salesMonthly = [168, 182, 194, 188, 216, 205, 232, 241, 226, 258, 286.4, 286.4]
const monthlyLabels = ['12月', '1月', '2月', '3月', '4月', '5月', '6月', '7月', '8月', '9月', '10月', '11月']
const metricCards: Array<{ title: string; value: string; delta: string; good: boolean; note: string; icon: string; accent: Accent; trend?: number[]; detail?: string }> = [
  { title: '今日订单数', value: '126', delta: '+8.4% 较昨日', good: true, note: '本月累计 2,846 单', icon: 'fi-rr-shopping-cart', accent: 'blue', trend: orderMonthly, detail: '近 12 个月订单数趋势' },
  { title: '今日销售额', value: '¥ 8,642', delta: '+6.8% 较昨日', good: true, note: '本月累计 ¥ 286,400', icon: 'fi-rr-coins', accent: 'violet', trend: salesMonthly, detail: '近 12 个月销售额趋势（千元）' },
  { title: '商品档案数据', value: '28', delta: '76 个 SKU', good: true, note: '本月新增 6 个商品档案', icon: 'fi-rr-box-open', accent: 'emerald' },
  { title: '待办事项汇总', value: '5', delta: '项任务', good: true, note: '任务状态汇总', icon: 'fi-rr-list-check', accent: 'amber' },
]

// 近 12 个月的订单与销售额走势。销售额以千元计；全部为演示用模拟值。
const monthlyTrend = monthlyLabels.map((month, index) => ({ month, orders: orderMonthly[index], sales: salesMonthly[index] }))

// 数据完整度：按主数据类型统计已补全比例，点击名称跳转到对应页面继续维护。
const completeness: Array<{ label: string; page: PageKey; done: number; total: number; accent: Accent; icon: string }> = [
  { label: '商品包装信息', page: 'products', done: 64, total: 76, accent: 'blue', icon: 'fi-rr-ruler-combined' },
  { label: '商品供货信息', page: 'products', done: 58, total: 76, accent: 'violet', icon: 'fi-rr-coins' },
  { label: '供应商联系方式', page: 'suppliers', done: 10, total: 12, accent: 'emerald', icon: 'fi-rr-address-book' },
  { label: '店铺 SKU 映射', page: 'channels', done: 35, total: 56, accent: 'amber', icon: 'fi-rr-link-alt' },
]

// 近期动态：当前组织最近的主数据维护记录，来源为审计记录。
const recentActivities: Array<{ title: string; meta: string; icon: string; accent: Accent }> = [
  { title: '新建商品「保暖针织帽」，生成 4 个 SKU', meta: '王敏 · 10 分钟前', icon: 'fi-rr-box-open', accent: 'blue' },
  { title: '更新供应商「义乌织造」的供货单价', meta: '李强 · 1 小时前', icon: 'fi-rr-truck-side', accent: 'violet' },
  { title: '导入 32 条店铺 SKU 映射', meta: '王敏 · 昨天 16:20', icon: 'fi-rr-upload', accent: 'emerald' },
  { title: '新增成员 陈晨（Member）', meta: '管理员 · 昨天 10:05', icon: 'fi-rr-user-add', accent: 'rose' },
]

// 任务分类标签的图标：与指标卡、动态使用同一套语义图标，保证全页“商品/供应商/店铺”识别一致。
const tagIcons: Record<string, string> = { 商品: 'fi-rr-box-open', 供应商: 'fi-rr-truck-side', 店铺: 'fi-rr-shop', 初始化: 'fi-rr-rocket-lunch' }

// 任务看板：按状态分三列；任务来源为系统检查出的待补资料和成员手动创建的待办。
type Task = { title: string; tag: string; tagAccent: Accent; owner: string; ownerAccent: Accent; due: string; progress?: number }
const taskColumns: Array<{ title: string; accent: Accent; icon: string; done?: boolean; tasks: Task[] }> = [
  { title: '待处理', accent: 'amber', icon: 'fi-rr-hourglass-end', tasks: [
    { title: '补充 3 个商品的包装尺寸', tag: '商品', tagAccent: 'blue', owner: '未分配', ownerAccent: 'amber', due: '11/26' },
    { title: '确认 2 个供应商的税点', tag: '供应商', tagAccent: 'violet', owner: '李强', ownerAccent: 'violet', due: '11/27' },
  ] },
  { title: '处理中', accent: 'blue', icon: 'fi-rr-spinner', tasks: [
    { title: '建立 Ozon 店铺 SKU 映射', tag: '店铺', tagAccent: 'emerald', owner: '王敏', ownerAccent: 'blue', due: '今天', progress: 63 },
  ] },
  { title: '已完成', accent: 'emerald', icon: 'fi-rr-badge-check', done: true, tasks: [
    { title: '导入首批商品档案', tag: '商品', tagAccent: 'blue', owner: '王敏', ownerAccent: 'blue', due: '11/22' },
    { title: '设置商品编码规则', tag: '初始化', tagAccent: 'rose', owner: '管理员', ownerAccent: 'rose', due: '11/20' },
  ] },
]

/** 读取引导进度；存储不可用或内容损坏时从零开始，并过滤掉已不存在的步骤 id。 */
function readSetupState(): SetupState {
  const fallback: SetupState = { doneSteps: [] }
  if (typeof window === 'undefined') return fallback
  try {
    const saved = JSON.parse(window.localStorage.getItem(setupStorageKey) ?? '{}') as Partial<SetupState>
    const doneSteps = Array.isArray(saved.doneSteps) ? saved.doneSteps.filter((id) => setupSteps.some((step) => step.id === id)) : []
    return { doneSteps }
  } catch {
    return fallback
  }
}

/** 保存引导进度；浏览器存储不可用时只在当前会话保留。 */
function writeSetupState(state: SetupState) {
  try {
    window.localStorage.setItem(setupStorageKey, JSON.stringify(state))
  } catch {
    // 存储失败不影响当前页面使用，进度只保留在内存中。
  }
}

/** 环形进度：SVG 圆环 + 渐变描边，中心显示百分比；用于初始化进度和整体完整度。 */
function ProgressRing({ percent, caption, from, to, size = 'lg' }: { percent: number; caption: string; from: Accent; to: Accent; size?: 'lg' | 'sm' }) {
  const gradientId = useId()
  const radius = 42
  const circumference = 2 * Math.PI * radius
  return <div className="prototype-ring" data-size={size} role="img" aria-label={`${caption} ${percent}%`}>
    <svg viewBox="0 0 100 100" aria-hidden="true">
      <defs><linearGradient id={gradientId} x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stopColor={accentVar(from)} /><stop offset="100%" stopColor={accentVar(to)} /></linearGradient></defs>
      <circle className="prototype-ring-track" cx="50" cy="50" r={radius} />
      <circle className="prototype-ring-value" cx="50" cy="50" r={radius} stroke={`url(#${gradientId})`} strokeDasharray={circumference} strokeDashoffset={circumference * (1 - percent / 100)} />
    </svg>
    <div className="prototype-ring-label" aria-hidden="true"><strong>{percent}%</strong><span>{caption}</span></div>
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
  return <svg className="prototype-sparkline" viewBox="0 0 100 32" preserveAspectRatio="none" role="img" aria-label={label}>
    <defs><linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stopColor="var(--kpi-color)" stopOpacity=".28" /><stop offset="100%" stopColor="var(--kpi-color)" stopOpacity="0" /></linearGradient></defs>
    <polygon points={`0,32 ${points} 100,32`} fill={`url(#${gradientId})`} />
    <polyline className="prototype-sparkline-line" points={points} />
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

  return <div className="prototype-monthly-chart-wrap">
    <svg className="prototype-monthly-chart" viewBox="0 0 600 220" role="img" aria-label={`近 12 个月订单与销售额趋势。订单从 ${orders[0]} 单变化到 ${orders.at(-1)} 单，销售额从 ${sales[0]} 千元变化到 ${sales.at(-1)} 千元。`}>
      {[34, 84, 134, 184].map((y) => <line key={y} x1="0" x2="600" y1={y} y2={y} className="prototype-monthly-gridline" />)}
      <polyline points={orderPoints} className="prototype-monthly-line prototype-monthly-orders" />
      <polyline points={salesPoints} className="prototype-monthly-line prototype-monthly-sales" />
      {monthlyTrend.map((item, index) => {
          const x = 20 + index * (560 / (monthlyTrend.length - 1))
        const orderY = Number(orderPoints.split(' ')[index].split(',')[1])
        const salesY = Number(salesPoints.split(' ')[index].split(',')[1])
        return <g key={item.month}>
          <circle cx={x} cy={orderY} r="3.5" className="prototype-monthly-point prototype-monthly-point-orders"><title>{item.month}：{item.orders} 单</title></circle>
          <circle cx={x} cy={salesY} r="3.5" className="prototype-monthly-point prototype-monthly-point-sales"><title>{item.month}：销售额 {item.sales} 千元</title></circle>
          <text x={x} y="210" textAnchor="middle" className="prototype-monthly-label">{item.month}</text>
        </g>
      })}
    </svg>
  </div>
}

/** 页面逻辑说明：左侧细黑线 + 文字，仅用于原型评审说明交互规则，正式页面不显示。 */
function LogicGroup({ title, items }: { title: string; items: string[] }) {
  return <div className="prototype-logic-group">
    <h3>{title}</h3>
    <ul>{items.map((item) => <li key={item}>{item}</li>)}</ul>
  </div>
}

/**
 * 图标色块：浅色底 + 同色图标，是全页统一的图标容器；solid 为渐变实心版，用于区块标题和指标卡。
 * 图标只表达含义，统一 aria-hidden，文字说明由旁边的标题承担。
 */
function IconChip({ icon, accent, to, solid = false, size = 'md' }: { icon: string; accent: Accent; to?: Accent; solid?: boolean; size?: 'sm' | 'md' | 'lg' }) {
  return <span className="prototype-icon-chip" data-solid={solid ? 'true' : undefined} data-size={size} style={cssVars({ '--c': accentVar(accent), '--c2': accentVar(to ?? accent) })} aria-hidden="true">
    <i className={icon} />
  </span>
}

/** 状态一：初始化引导。左侧为欢迎语与进度环，右侧为 4 个步骤的时间线；全部完成前工作台只显示这张卡片。 */
function SetupGuide({ onOpenPage }: { onOpenPage: (page: PageKey) => void }) {
  const [setup, setSetup] = useState(readSetupState)
  const updateSetup = (next: SetupState) => {
    setSetup(next)
    writeSetupState(next)
  }
  const doneCount = setupSteps.filter((step) => setup.doneSteps.includes(step.id)).length
  const percent = Math.round((doneCount / setupSteps.length) * 100)
  // 当前步骤：第一个未完成的步骤，高亮并使用主按钮，引导用户按顺序完成。
  const currentStepId = setupSteps.find((step) => !setup.doneSteps.includes(step.id))?.id

  return <Card className="prototype-setup-card">
    <div className="prototype-setup-hero">
      <span className="prototype-setup-eyebrow"><i className="fi-rr-sparkles" aria-hidden="true" />开始使用</span>
      <div className="prototype-setup-hero-copy">
        <h3>欢迎使用 SellYond</h3>
        <p>完成以下设置后，工作台将展示业务指标。</p>
      </div>
      <div className="prototype-setup-hero-progress">
        <ProgressRing percent={percent} caption="完成度" from="blue" to="violet" />
        <div>
          <strong className="prototype-setup-count" aria-live="polite">{doneCount} / {setupSteps.length} 已完成</strong>
          <span>{doneCount === setupSteps.length ? '全部完成，下次进入将显示看板。' : `还剩 ${setupSteps.length - doneCount} 项，完成后自动切换为看板模式。`}</span>
        </div>
      </div>
      {/* 仅原型评审使用：一键重置或模拟完成，便于反复查看引导的各种进度。 */}
      <div className="prototype-setup-tools">
        <Button type="button" variant="ghost" size="sm" onClick={() => updateSetup({ doneSteps: [] })}>重置进度（原型）</Button>
        <Button type="button" variant="outline" size="sm" onClick={() => updateSetup({ doneSteps: setupSteps.map((step) => step.id) })}>模拟全部完成（原型）</Button>
      </div>
    </div>
    <ol className="prototype-setup-timeline" aria-label="初始化设置步骤">
      {setupSteps.map((step, index) => {
        const done = setup.doneSteps.includes(step.id)
        const state = done ? 'done' : step.id === currentStepId ? 'current' : 'todo'
        return <li key={step.id} className="prototype-setup-item" data-state={state} style={cssVars({ '--step': accentVar(step.accent) })}>
          {/* 节点：未开始为该步骤颜色的浅色图标块；当前步骤为同色实心 + 外发光；已完成为绿色实心对勾。 */}
          <span className="prototype-setup-node" aria-hidden="true"><i className={done ? 'fi-rr-check' : step.icon} /></span>
          <div className="prototype-setup-item-copy">
            <span className="prototype-setup-item-step">第 {index + 1} 步<i className="fi-rr-clock" aria-hidden="true" />{step.estimate}</span>
            <strong>{step.title}</strong>
            <p>{step.description}</p>
          </div>
          <div className="prototype-setup-item-action">
            {done ? <Badge variant="success">已完成</Badge> : state === 'current' ? <Badge variant="info">下一步</Badge> : null}
            {!done ? <Button type="button" variant={state === 'current' ? 'default' : 'outline'} size="sm" aria-label={`去设置：${step.title}`} onClick={() => {
              // 原型中点击即视为完成；正式实现由对应页面保存成功后回写完成状态。
              updateSetup({ doneSteps: [...new Set([...setup.doneSteps, step.id])] })
              onOpenPage(step.page)
            }}>去设置</Button> : null}
          </div>
        </li>
      })}
    </ol>
  </Card>
}

/** 数据看板：经营指标卡、月度订单与销售额走势、数据完整度和任务汇总。 */
function DataBoard({ onOpenPage }: { onOpenPage: (page: PageKey) => void }) {
  const totalDone = completeness.reduce((sum, item) => sum + item.done, 0)
  const totalAll = completeness.reduce((sum, item) => sum + item.total, 0)
  const overall = Math.round((totalDone / totalAll) * 100)
  const todoCounts = taskColumns.map((column) => ({ title: column.title, count: column.tasks.length, accent: column.accent }))

  return <div className="prototype-board">
    <div className="prototype-kpi-grid">
      {metricCards.map((metric) => <Card key={metric.title} className="prototype-kpi" style={cssVars({ '--kpi-color': accentVar(metric.accent) })}>
        <div className="prototype-kpi-head">
          <span className="prototype-kpi-label">{metric.title}</span>
          <IconChip icon={metric.icon} accent={metric.accent} solid />
        </div>
        <div className="prototype-kpi-value">
          <strong>{metric.value}</strong>
          {/* 变化胶囊：箭头表示增减方向，颜色表示好坏（正向为绿色，负向为红色）。 */}
          <span className="prototype-kpi-delta" data-good={metric.good ? 'true' : 'false'}><i className={metric.delta.startsWith('-') ? 'fi-rr-arrow-trend-down' : 'fi-rr-arrow-trend-up'} aria-hidden="true" />{metric.delta}</span>
        </div>
        <div className="prototype-kpi-foot">
          <span>{metric.note}</span>
          {metric.trend ? <Sparkline values={metric.trend} label={metric.detail ?? `${metric.title}近 12 个月趋势`} /> : null}
        </div>
        {metric.title === '待办事项汇总' ? <div className="prototype-kpi-breakdown" aria-label="待办事项状态汇总">
          {todoCounts.map((item) => <span key={item.title} style={cssVars({ '--status-color': accentVar(item.accent) })}><i />{item.title} {item.count}</span>)}
        </div> : null}
        {metric.title === '商品档案数据' ? <div className="prototype-kpi-breakdown" aria-label="商品档案数量汇总">
          <span style={cssVars({ '--status-color': accentVar('emerald') })}><i />商品 28</span>
          <span style={cssVars({ '--status-color': accentVar('blue') })}><i />SKU 76</span>
          <span style={cssVars({ '--status-color': accentVar('violet') })}><i />本月新增 6</span>
        </div> : null}
      </Card>)}
    </div>
    <div className="prototype-board-row">
      <Card>
        <CardHeader>
          <CardTitle className="prototype-card-title"><IconChip icon="fi-rr-chart-histogram" accent="blue" size="sm" />月度订单与销售额走势</CardTitle>
          <CardDescription>近 12 个月经营趋势 · 两条曲线按各自区间展示 · 模拟数据</CardDescription>
          <CardAction>
            <div className="prototype-chart-legend">
              <span><i className="prototype-legend-dot" style={cssVars({ '--dot': accentVar('blue') })} />订单数（单）</span>
              <span><i className="prototype-legend-line" style={cssVars({ '--dot': accentVar('violet') })} />销售额（千元）</span>
            </div>
          </CardAction>
        </CardHeader>
        <CardPanel>
          <MonthlyTrendChart />
        </CardPanel>
      </Card>
      <Card>
        <CardHeader><CardTitle className="prototype-card-title"><IconChip icon="fi-rr-chart-pie-alt" accent="emerald" size="sm" />数据完整度</CardTitle><CardDescription>按主数据类型统计已补全比例</CardDescription></CardHeader>
        <CardPanel>
          <div className="prototype-complete-summary">
            <ProgressRing percent={overall} caption="整体" from="emerald" to="blue" size="sm" />
            <div><strong>{totalDone} / {totalAll}</strong><span>项资料已补全</span></div>
          </div>
          <ul className="prototype-complete-list">
            {completeness.map((item) => {
              const itemPercent = Math.round((item.done / item.total) * 100)
              return <li key={item.label}>
                <div className="prototype-complete-row">
                  <span className="prototype-complete-name">
                    <IconChip icon={item.icon} accent={item.accent} size="sm" />
                    <Button type="button" variant="link" size="sm" className="h-auto p-0" onClick={() => onOpenPage(item.page)}>{item.label}</Button>
                  </span>
                  <span>{itemPercent}%</span>
                </div>
                <div className="prototype-meter" role="img" aria-label={`${item.label}完整度 ${itemPercent}%`} style={cssVars({ '--c': accentVar(item.accent), '--w': `${itemPercent}%` })}><span /></div>
              </li>
            })}
          </ul>
        </CardPanel>
      </Card>
    </div>
  </div>
}

/** 任务看板：三列看板（带分类标签、负责人、截止日期和进度）+ 右侧近期动态时间线。 */
function TaskBoard() {
  return <div className="prototype-task-layout">
    <div className="prototype-task-board">
      {taskColumns.map((column) => <section key={column.title} className="prototype-task-column" aria-label={`${column.title}任务`} style={cssVars({ '--col': accentVar(column.accent) })}>
        <header className="prototype-task-column-head">
          <IconChip icon={column.icon} accent={column.accent} solid size="sm" />
          <span>{column.title}</span>
          <span className="prototype-task-count">{column.tasks.length}</span>
        </header>
        {column.tasks.map((task) => <article key={task.title} className="prototype-task-card" data-done={column.done ? 'true' : undefined}>
          <span className="prototype-task-tag" style={cssVars({ '--tag': accentVar(task.tagAccent) })}>{tagIcons[task.tag] ? <i className={tagIcons[task.tag]} aria-hidden="true" /> : null}{task.tag}</span>
          <strong>{task.title}</strong>
          {task.progress !== undefined ? <div className="prototype-task-progress">
            <div className="prototype-meter" role="img" aria-label={`进度 ${task.progress}%`} style={cssVars({ '--c': accentVar(column.accent), '--w': `${task.progress}%` })}><span /></div>
            <span>{task.progress}%</span>
          </div> : null}
          <div className="prototype-task-foot">
            <span className="prototype-task-owner"><i className="prototype-task-avatar" style={cssVars({ '--av': accentVar(task.ownerAccent) })} aria-hidden="true">{task.owner.slice(0, 1)}</i>{task.owner}</span>
            <span className="prototype-task-due" data-done={column.done ? 'true' : undefined}>{column.done ? <i className="fi-rr-check" aria-hidden="true" /> : <i className="fi-rr-calendar" aria-hidden="true" />}{task.due}</span>
          </div>
        </article>)}
      </section>)}
    </div>
    <Card>
      <CardHeader><CardTitle className="prototype-card-title"><IconChip icon="fi-rr-time-past" accent="violet" size="sm" />近期动态</CardTitle><CardDescription>当前组织最近的主数据维护记录</CardDescription></CardHeader>
      <CardPanel>
        <ol className="prototype-activity">
          {recentActivities.map((activity) => <li key={activity.title}>
            <span className="prototype-activity-icon" style={cssVars({ '--c': accentVar(activity.accent) })} aria-hidden="true"><i className={activity.icon} /></span>
            <div><p>{activity.title}</p><span>{activity.meta}</span></div>
          </li>)}
        </ol>
      </CardPanel>
    </Card>
  </div>
}

/** 工作台评审页：上方展示状态一（初始化引导），下方展示状态二（看板模式），各自附逻辑说明。 */
export function WorkbenchView({ onOpenPage }: { onOpenPage: (page: PageKey) => void }) {
  return <div className="prototype-workbench">
    <section className="prototype-workbench-section" aria-labelledby="workbench-state-setup">
      <div className="prototype-workbench-section-heading">
        <IconChip icon="fi-rr-rocket-lunch" accent="blue" to="violet" solid size="lg" />
        <h2 id="workbench-state-setup">状态一：初始化引导</h2>
        <Badge variant="outline">新注册组织</Badge>
        <p>组织刚创建、4 项设置未全部完成时，工作台只显示这张引导卡片。</p>
      </div>
      <SetupGuide onOpenPage={onOpenPage} />
      <div className="prototype-logic-notes">
        <LogicGroup title="显示条件" items={[
          '组织 Admin 进入工作台时，4 项设置未全部完成则显示引导。',
          'Member 不显示引导，直接进入看板；看板暂无数据时显示空状态，并提示联系 Admin 完成设置。',
          '引导进度按组织保存，同组织的多位 Admin 共享同一进度。',
        ]} />
        <LogicGroup title="完成判定（正式实现）" items={[
          '完善组织资料：组织名称已保存。',
          '设置业务参数：商品编码规则已保存。',
          '成员设置：Admin 已在成员页确认成员与角色（单人组织也可确认）。',
          '确认角色与权限：Admin 已确认 Member 的业务能力。',
        ]} />
        <LogicGroup title="交互" items={[
          '第一个未完成的步骤为“下一步”：节点蓝色高亮，按钮为主按钮；其余未完成步骤为描边按钮。',
          '“去设置”打开对应页面；在该页保存成功后，回到工作台该步骤变为已完成。',
          '已完成步骤：节点变为实心对勾并显示“已完成”；如需再次维护，可从左侧导航进入对应页面。',
          '进度环和“x / 4 已完成”实时更新；4 项全部完成后自动切换为看板模式。',
        ]} />
      </div>
    </section>

    <section className="prototype-workbench-section" aria-labelledby="workbench-state-board">
      <div className="prototype-workbench-section-heading">
        <IconChip icon="fi-rr-dashboard" accent="emerald" to="blue" solid size="lg" />
        <h2 id="workbench-state-board">状态二：看板模式</h2>
        <Badge variant="outline">4 项设置已完成</Badge>
        <p>初始化完成后，工作台展示数据看板和任务看板。</p>
      </div>
      <div className="prototype-workbench-subheading"><IconChip icon="fi-rr-chart-histogram" accent="blue" size="sm" /><h2>数据看板</h2><Badge variant="secondary">模拟数据</Badge></div>
      <DataBoard onOpenPage={onOpenPage} />
      <div className="prototype-workbench-subheading"><IconChip icon="fi-rr-list-check" accent="amber" size="sm" /><h2>任务看板</h2><Badge variant="secondary">模拟数据</Badge></div>
      <TaskBoard />
      <div className="prototype-logic-notes">
        <LogicGroup title="数据看板" items={[
          '指标卡显示今日订单数、今日销售额、商品档案数据及待办事项汇总；订单和销售额卡附近 12 个月走势。',
          '月度趋势展示订单数与销售额的走势；两条曲线各按自身范围缩放，具体金额和订单量以指标卡及月度明细为准。',
          '数据完整度显示整体比例和各类型比例，点击名称跳转到对应页面。',
        ]} />
        <LogicGroup title="任务看板" items={[
          '任务分为待处理、处理中、已完成三列，列头显示任务数量。',
          '卡片显示分类标签、负责人和截止日期；处理中的任务显示进度。',
          '系统检查出的待补资料自动生成待处理任务；补全后自动移到已完成，已完成只保留最近 7 天。',
          '近期动态显示最近 10 条主数据变更，来源为审计记录。',
        ]} />
        <LogicGroup title="数据与空状态" items={[
          '暂无真实业务数据时，看板显示模拟数据，并标注“模拟数据”。',
          '有真实数据后不再显示模拟数据；某个模块没有数据时显示该模块的空状态。',
          'Member 只看到自己有权限的模块，无权限的模块不显示。',
        ]} />
      </div>
    </section>
  </div>
}
