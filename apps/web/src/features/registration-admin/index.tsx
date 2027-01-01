import { useCallback, useEffect, useState, type ComponentProps, type FormEvent } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Badge } from '@/components/ui/badge'
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell } from '@/components/ui/table'
import { Switch } from '@/components/ui/switch'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { LoadingStatus } from '@/components/ui/loading-status'
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty'
import { Tabs, TabsList, TabsTab } from '@/components/ui/tabs'

type RegistrationRow = { id: string; email: string; display_name: string; status: string; email_verified_at: string | null; created_at: string; rejection_reason: string | null }
type InviteCodeRow = { id: string; code: string | null; codeHint: string; recoverable: boolean; status: string; max_uses: number; used_count: number; expires_at: string | null; note: string; created_at: string }
type RegistrationSettings = { inviteCodesRequired: boolean; inviteCodesOverriddenByEnv: boolean; aliyunCaptchaEnabled: boolean; aliyunCaptchaEnvConfigured: boolean }
type OrderSyncSettings = { enabled: boolean; intervalHours: 1 | 2 | 4; windowDays: 30 }
type PlatformPage = 'registrations' | 'invites' | 'registration-settings' | 'order-sync'

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { ...init, credentials: 'same-origin', headers: { 'content-type': 'application/json', ...init?.headers } })
  const payload = await response.json().catch(() => ({})) as { error?: string } & T
  if (!response.ok) throw new Error(payload.error ?? 'request_failed')
  return payload
}

function errorMessage(error: unknown) {
  const code = error instanceof Error ? error.message : 'request_failed'
  const messages: Record<string, string> = {
    env_overridden: '邀请码设置由环境变量控制，当前无法修改。',
    captcha_env_missing: '请先配置阿里云 Captcha 服务端环境变量。',
    registration_not_pending: '该申请已被其他管理员处理，请刷新列表。',
    invalid_invite_code_input: '请检查邀请码次数、有效期和备注。',
    invite_code_encryption_unavailable: '邀请码加密配置不可用，请联系系统管理员检查服务端密钥。',
    service_unavailable: '操作未完成，请稍后重试。',
  }
  return messages[code] ?? '操作暂时未完成，请稍后重试。'
}

function formatRegistrationTimestamp(value: string) {
  return new Intl.DateTimeFormat('sv-SE', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).format(new Date(value)).replace(/-/g, '/')
}

function ActionButton(props: ComponentProps<typeof Button>) {
  return <Button size={props.size ?? 'compact'} variant={props.variant ?? 'outline'} {...props}/>
}

function EmptyState({ title, description }: { title: string; description: string }) {
  return <Empty><EmptyHeader><EmptyTitle>{title}</EmptyTitle><EmptyDescription>{description}</EmptyDescription></EmptyHeader></Empty>
}

/** 平台管理内容只请求 /api/system 接口，由平台模式 AppShell 提供隔离导航。 */
export function RegistrationAdminScreen({ page }: { page: PlatformPage }) {
  const [registrationStatus, setRegistrationStatus] = useState<'pending_approval' | 'active' | 'rejected'>('pending_approval')
  const [registrations, setRegistrations] = useState<RegistrationRow[]>([])
  const [registrationCounts, setRegistrationCounts] = useState<Record<'pending_approval' | 'active' | 'rejected', number>>({ pending_approval: 0, active: 0, rejected: 0 })
  const [search, setSearch] = useState('')
  const [inviteCodes, setInviteCodes] = useState<InviteCodeRow[]>([])
  const [copiedInviteId, setCopiedInviteId] = useState<string | null>(null)
  const [settings, setSettings] = useState<RegistrationSettings>({ inviteCodesRequired: true, inviteCodesOverriddenByEnv: false, aliyunCaptchaEnabled: false, aliyunCaptchaEnvConfigured: false })
  const [orderSync, setOrderSync] = useState<OrderSyncSettings>({ enabled: false, intervalHours: 2, windowDays: 30 })
  const [orderSyncDraft, setOrderSyncDraft] = useState<OrderSyncSettings>(orderSync)
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)

  const reload = useCallback(async () => {
    setBusy(true)
    try {
      if (page === 'registration-settings') setSettings(await api<RegistrationSettings>('/api/system/registration-settings'))
      else if (page === 'order-sync') {
        const next = await api<OrderSyncSettings>('/api/system/ozon-order-sync-settings')
        setOrderSync(next); setOrderSyncDraft(next)
      } else if (page === 'invites') setInviteCodes((await api<{ inviteCodes: InviteCodeRow[] }>('/api/system/invite-codes')).inviteCodes)
      else {
        const statuses = ['pending_approval', 'active', 'rejected'] as const
        const results = await Promise.all(statuses.map((status) => api<{ registrations: RegistrationRow[] }>(`/api/system/registrations?status=${status}`)))
        setRegistrationCounts(Object.fromEntries(statuses.map((status, index) => [status, results[index]?.registrations.length ?? 0])) as Record<typeof statuses[number], number>)
        setRegistrations(results[statuses.indexOf(registrationStatus)]?.registrations ?? [])
      }
    } catch (error) { setNotice(errorMessage(error)) }
    finally { setBusy(false) }
  }, [page, registrationStatus])
  useEffect(() => { void reload() }, [reload])

  useEffect(() => { setSearch('') }, [registrationStatus])

  async function review(row: RegistrationRow, action: 'approve' | 'reject') {
    setBusy(true); setNotice('')
    try {
      const reason = action === 'reject' ? window.prompt('请输入拒绝原因（可留空，最多 200 字）') : undefined
      if (action === 'reject' && reason === null) return
      await api(`/api/system/registrations/${row.id}/${action}`, { method: 'POST', body: JSON.stringify(reason === undefined ? {} : { reason }) })
      setNotice(action === 'approve' ? '已通过该注册申请。' : '已拒绝申请并返还邀请码次数。')
      await reload()
    } catch (error) { setNotice(errorMessage(error)) }
    finally { setBusy(false) }
  }

  async function updateSetting(key: 'inviteCodesRequired' | 'aliyunCaptchaEnabled', value: boolean) {
    setBusy(true); setNotice('')
    try {
      await api('/api/system/registration-settings', { method: 'PUT', body: JSON.stringify({ [key]: value }) })
      await reload()
    } catch (error) { setNotice(errorMessage(error)) }
    finally { setBusy(false) }
  }

  async function saveOrderSync() {
    setBusy(true); setNotice('')
    try {
      await api('/api/system/ozon-order-sync-settings', { method: 'PUT', body: JSON.stringify({ enabled: orderSyncDraft.enabled, intervalHours: orderSyncDraft.intervalHours }) })
      setOrderSync(orderSyncDraft)
      setNotice('订单自动同步设置已保存，审计记录已写入。')
    } catch (error) { setNotice(errorMessage(error)) }
    finally { setBusy(false) }
  }

  async function createInvite(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setBusy(true); setNotice('')
    const form = new FormData(event.currentTarget)
    try {
      await api('/api/system/invite-codes', { method: 'POST', body: JSON.stringify({ maxUses: Number(form.get('maxUses') ?? 1), expiresInDays: form.get('expiresInDays') === 'forever' ? null : Number(form.get('expiresInDays')), note: String(form.get('note') ?? '') }) })
      await reload()
      setNotice('邀请码已生成，可在列表中查看并复制。')
    } catch (error) { setNotice(errorMessage(error)) }
    finally { setBusy(false) }
  }

  async function copyInviteCode(row: InviteCodeRow) {
    if (!row.code) return
    try {
      await navigator.clipboard.writeText(row.code)
      setCopiedInviteId(row.id)
      setNotice('邀请码已复制。')
    } catch {
      setNotice('复制失败，请检查浏览器剪贴板权限。')
    }
  }

  const visibleRegistrations = registrations.filter((row) => `${row.email} ${row.display_name}`.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()))

  const pageTitle = page === 'registrations' ? '注册审核' : page === 'invites' ? '邀请码' : page === 'registration-settings' ? '注册设置' : '订单自动同步'

  return <section className={`registration-admin-screen registration-admin-screen-${page}`} aria-label={pageTitle}>
    <h1 className="sr-only">{pageTitle}</h1>
    {notice && <Alert variant="info" className="feedback"><AlertDescription>{notice}</AlertDescription></Alert>}
    {page === 'registration-settings' ? <section className="platform-flat-panel" aria-label="注册配置">
      <header className="platform-flat-panel-header"><div><h2>注册配置</h2><p>调整邀请码与人机验证通道</p></div></header>
      <div className="registration-admin-settings">
        <label><span><strong>注册需邀请码</strong>{settings.inviteCodesOverriddenByEnv && <Badge size="sm" variant="warning">由环境变量控制</Badge>}</span><Switch checked={settings.inviteCodesRequired} disabled={busy || settings.inviteCodesOverriddenByEnv} onCheckedChange={(checked) => void updateSetting('inviteCodesRequired', checked)}/></label>
        <label><span><strong>启用阿里云 Captcha 2.0</strong><small>{settings.aliyunCaptchaEnvConfigured ? '通过阿里云安全验证保护注册流程' : '未配置服务端环境'}</small></span><Switch checked={settings.aliyunCaptchaEnabled} disabled={busy || !settings.aliyunCaptchaEnvConfigured} onCheckedChange={(checked) => void updateSetting('aliyunCaptchaEnabled', checked)}/></label>
      </div>
      <p className="platform-settings-footnote">INVITE_CODES_DISABLED 等环境变量可覆盖对应设置。</p>
    </section> : null}
    {page === 'order-sync' ? <section className="platform-flat-panel" aria-label="订单自动同步设置">
      <header className="platform-flat-panel-header"><div><h2>订单自动同步</h2><p>系统级开关与调度频率</p></div><Badge variant={orderSync.enabled ? 'success' : 'secondary'}>{orderSync.enabled ? `已开启 · 每 ${orderSync.intervalHours} 小时` : '已关闭'}</Badge></header>
      <div className="registration-admin-settings">
        <label><span><strong>启用全局自动同步</strong><small>对所有已配置有效凭证的活跃门店生效</small></span><Switch aria-label="启用全局自动同步" checked={orderSyncDraft.enabled} disabled={busy} onCheckedChange={(enabled) => setOrderSyncDraft((current) => ({ ...current, enabled }))}/></label>
        <div className="platform-sync-setting-row"><span><strong>调度频率</strong><small>修改后从下一调度周期按新频率生效</small></span><div className="platform-sync-interval" role="radiogroup" aria-label="调度频率">{([1, 2, 4] as const).map((hours, index) => <button key={hours} type="button" role="radio" aria-checked={orderSyncDraft.intervalHours === hours} aria-label={`${hours} 小时`} data-value={hours} tabIndex={orderSyncDraft.intervalHours === hours ? 0 : -1} disabled={busy} onClick={() => setOrderSyncDraft((current) => ({ ...current, intervalHours: hours }))} onKeyDown={(event) => {
          const key = event.key
          if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(key)) return
          event.preventDefault()
          const nextIndex = key === 'Home' ? 0 : key === 'End' ? 2 : (index + (key === 'ArrowRight' || key === 'ArrowDown' ? 1 : -1) + 3) % 3
          const nextHours = ([1, 2, 4] as const)[nextIndex]!
          setOrderSyncDraft((current) => ({ ...current, intervalHours: nextHours }))
          event.currentTarget.parentElement?.querySelector<HTMLButtonElement>(`button[data-value="${nextHours}"]`)?.focus()
        }}>{hours} 小时</button>)}</div></div>
        <Alert variant="info" className="platform-sync-notice"><AlertDescription>开启后默认拉取近 30 天订单，不会立即触发全站同步。本页不展示任何租户门店或订单数据。</AlertDescription></Alert>
      </div>
      <footer className="platform-flat-panel-footer"><p>保存后记录平台审计事件。</p><ActionButton variant="default" disabled={busy || (orderSync.enabled === orderSyncDraft.enabled && orderSync.intervalHours === orderSyncDraft.intervalHours)} onClick={() => void saveOrderSync()}>{busy ? '保存中…' : '保存设置'}</ActionButton></footer>
    </section> : null}
    {page === 'invites' ? <>
      <section className="registration-admin-invite-create" aria-label="生成邀请码"><form className="registration-admin-invite-form" onSubmit={createInvite}><label>使用次数<Input size="compact" name="maxUses" type="number" min={1} max={100} defaultValue={1}/></label><label>有效期<Select name="expiresInDays" defaultValue="7"><SelectTrigger size="compact"><SelectValue/></SelectTrigger><SelectContent><SelectItem value="1">1 天</SelectItem><SelectItem value="7">7 天</SelectItem><SelectItem value="30">30 天</SelectItem><SelectItem value="forever">永久</SelectItem></SelectContent></Select></label><label>备注<Input size="compact" name="note" maxLength={200}/></label><ActionButton type="submit" disabled={busy}>生成</ActionButton></form></section>
      <InviteTable rows={inviteCodes} busy={busy} reload={reload} copiedInviteId={copiedInviteId} copyCode={copyInviteCode}/>
    </> : null}
    {page === 'registrations' ? <>
      <header className="registration-admin-topbar"><Tabs className="registration-admin-status-tabs" value={registrationStatus} onValueChange={(value) => setRegistrationStatus(value as typeof registrationStatus)}><div className="registration-admin-tabs-scroll"><TabsList size="compact" aria-label="注册状态">{([['pending_approval', '待审核'], ['active', '已通过'], ['rejected', '已拒绝']] as const).map(([status, label]) => <TabsTab size="compact" key={status} value={status}>{label} <Badge variant="secondary">{registrationCounts[status]}</Badge></TabsTab>)}</TabsList></div></Tabs><ActionButton className="registration-admin-refresh" variant="outline" disabled={busy} onClick={() => void reload()}>{busy ? '刷新中…' : '刷新'}</ActionButton></header>
      <div className="registration-admin-toolbar"><Input size="compact" aria-label="搜索注册申请" placeholder="搜索邮箱或姓名" value={search} onChange={(event) => setSearch(event.target.value)}/></div>
      <div className="registration-admin-table-frame"><Table className="registration-admin-table"><TableHeader><TableRow><TableHead>邮箱</TableHead><TableHead className="registration-admin-name-column">姓名</TableHead><TableHead className="registration-admin-verified-column">邮箱验证</TableHead><TableHead className="registration-admin-created-column">申请时间</TableHead><TableHead className="registration-admin-result-column">审核结果</TableHead><TableHead className="registration-admin-actions-column">操作</TableHead></TableRow></TableHeader><TableBody>{busy ? <TableRow><TableCell colSpan={6}><LoadingStatus>正在读取注册记录…</LoadingStatus></TableCell></TableRow> : visibleRegistrations.length ? visibleRegistrations.map((row) => <TableRow key={row.id}><TableCell>{row.email}</TableCell><TableCell className="registration-admin-name-column">{row.display_name}</TableCell><TableCell className="registration-admin-verified-column">{row.email_verified_at ? '已验证' : row.status === 'pending_approval' ? '未验证（已暂停）' : '—'}</TableCell><TableCell className="registration-admin-created-column">{formatRegistrationTimestamp(row.created_at)}</TableCell><TableCell className="registration-admin-result-column">{row.rejection_reason ?? '—'}</TableCell><TableCell className="registration-admin-actions-column">{registrationStatus === 'pending_approval' ? <><ActionButton size="compact" disabled={busy} onClick={() => void review(row, 'approve')}>通过</ActionButton> <ActionButton size="compact" disabled={busy} onClick={() => void review(row, 'reject')}>拒绝</ActionButton></> : '—'}</TableCell></TableRow>) : <TableRow><TableCell colSpan={6}><div className="platform-compact-empty"><EmptyState title="暂无注册记录" description="符合当前页签与搜索条件的申请会显示在这里。"/></div></TableCell></TableRow>}</TableBody><tfoot className="registration-admin-table-footer"><tr><td colSpan={3}>共 {visibleRegistrations.length} 条申请</td><td colSpan={3}>当前：{registrationStatus === 'pending_approval' ? '待审核' : registrationStatus === 'active' ? '已通过' : '已拒绝'} · {registrationCounts[registrationStatus]} 条</td></tr></tfoot></Table></div>
    </> : null}
  </section>
}

function InviteTable({ rows, busy, reload, copiedInviteId, copyCode }: { rows: InviteCodeRow[]; busy: boolean; reload: () => Promise<void>; copiedInviteId: string | null; copyCode: (row: InviteCodeRow) => Promise<void> }) {
  return <div className="registration-admin-table-frame registration-admin-invite-table-frame"><Table className="registration-admin-table registration-admin-invite-table"><TableHeader><TableRow><TableHead>邀请码</TableHead><TableHead>状态</TableHead><TableHead>已用 / 总量</TableHead><TableHead>到期</TableHead><TableHead>备注</TableHead><TableHead className="registration-admin-actions-column">操作</TableHead></TableRow></TableHeader><TableBody>{busy ? <TableRow><TableCell colSpan={6}><LoadingStatus>正在读取邀请码…</LoadingStatus></TableCell></TableRow> : rows.length ? rows.map((row) => <TableRow key={row.id}><TableCell><div className="registration-admin-invite-code-cell">{row.code ? <><code>{row.code}</code><ActionButton size="compact" aria-label={`复制邀请码 ${row.code}`} disabled={busy} onClick={() => void copyCode(row)}>{copiedInviteId === row.id ? '已复制' : '复制'}</ActionButton></> : <span className="registration-admin-legacy-invite" title="历史邀请码仅存不可逆摘要，如需完整查看请作废并重新生成">••••{row.codeHint}<small>旧码不可恢复</small></span>}</div></TableCell><TableCell><Badge variant={row.status === 'active' ? 'success' : 'secondary'}>{row.status === 'active' ? '有效' : '已作废'}</Badge></TableCell><TableCell>{row.used_count} / {row.max_uses}</TableCell><TableCell>{row.expires_at ? new Date(row.expires_at).toLocaleDateString() : '永久'}</TableCell><TableCell>{row.note || '—'}</TableCell><TableCell className="registration-admin-actions-column">{row.status === 'active' && <ActionButton size="compact" disabled={busy} onClick={() => void api(`/api/system/invite-codes/${row.id}/revoke`, { method: 'POST', body: '{}' }).then(reload)}>作废</ActionButton>}</TableCell></TableRow>) : <TableRow><TableCell colSpan={6}><div className="platform-compact-empty"><EmptyState title="还没有邀请码" description="生成后可按次数和有效期限制使用。"/></div></TableCell></TableRow>}</TableBody><tfoot className="registration-admin-table-footer"><tr><td colSpan={3}>共 {rows.length} 个邀请码</td><td colSpan={3}>有效 {rows.filter((row) => row.status === 'active').length} 个</td></tr></tfoot></Table></div>
}
