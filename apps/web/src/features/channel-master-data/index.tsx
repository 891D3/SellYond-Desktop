import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardHeader, CardPanel, CardTitle } from '@/components/ui/card'
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from '@/components/ui/dialog'
import { Field, FieldDescription, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { LoadingStatus } from '@/components/ui/loading-status'
import { Tabs, TabsList, TabsPanel, TabsTab } from '@/components/ui/tabs'
import { toastManager } from '@/components/ui/toast'
import { isDesktopRuntime } from '@/lib/ipc-client'
import './channel-master-data.css'

type ChannelAccount = {
  id: string
  platformType: 'ozon'
  accountName: string
  accountCode: string
  marketplaceCode: string
  currency: string
  timezone: string
  fulfillmentMode: string
  platformAccountName: string | null
  platformCountry: string | null
  accountStatus: 'active' | 'archived'
  connectionStatus: 'unconnected' | 'connected' | 'reauthorization_required'
  credentialsConfigured: boolean
  lastVerifiedAt: string | null
  apiKeyExpiresAt: string | null
}

type Draft = { accountName: string; clientId: string; apiKey: string }
const emptyDraft: Draft = { accountName: '', clientId: '', apiKey: '' }

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    ...init,
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json', ...init?.headers },
  })
  const payload = await response.json().catch(() => ({})) as { error?: string } & T
  if (!response.ok) throw new Error(payload.error ?? 'request_failed')
  return payload
}

function notify(title: string, description: string, type: 'success' | 'error') {
  toastManager.add({ title, description, type, timeout: 3200, priority: type === 'error' ? 'high' : 'low' })
}

function errorMessage(error: unknown) {
  const code = error instanceof Error ? error.message : 'request_failed'
  const messages: Record<string, string> = {
    channel_invalid_input: '请检查门店名称和凭证长度。',
    channel_ozon_credentials_rejected: 'Ozon 未接受这组凭证，请检查 Client ID 和 API Key。',
    channel_ozon_rate_limited: 'Ozon 请求频率受限，请稍后重试。',
    channel_ozon_timeout: 'Ozon 响应超时，原有连接资料未更改。',
    channel_ozon_unavailable: '暂时无法连接 Ozon，原有连接资料未更改。',
    channel_ozon_invalid_response: 'Ozon 返回的数据暂时无法读取，原有连接资料未更改。',
    channel_ozon_account_conflict: '该 Ozon 卖家身份已在此组织连接。',
    channel_credential_changed: '凭证已被其他管理员更新，请重新读取门店状态后再试。',
    channel_credential_storage_unavailable: '凭证安全配置暂不可用，请联系管理员。',
    not_authorized: '当前账号没有配置 Ozon 门店的权限。',
    service_unavailable: '门店服务暂时不可用，请稍后重试。',
  }
  return messages[code] ?? '操作未完成，请稍后重试。'
}

function dateLabel(value: string | null) {
  if (!value) return '暂不可用'
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '暂不可用' : new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' }).format(date)
}

function connectionLabel(account: ChannelAccount) {
  if (account.connectionStatus === 'reauthorization_required') return '需要重新授权'
  if (account.connectionStatus === 'connected') return '已连接'
  return '未连接'
}

function CredentialDialog({
  open,
  account,
  busy,
  onOpenChange,
  onSubmit,
}: {
  open: boolean
  account: ChannelAccount | null
  busy: boolean
  onOpenChange: (open: boolean) => void
  onSubmit: (draft: Draft) => Promise<void>
}) {
  const [draft, setDraft] = useState<Draft>(() => ({ ...emptyDraft, accountName: account?.accountName ?? '' }))

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    await onSubmit(draft)
  }

  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogPopup className="channel-dialog" aria-describedby="channel-dialog-description">
      <DialogHeader>
        <DialogTitle>{account ? '编辑 Ozon 门店配置' : '连接 Ozon 门店'}</DialogTitle>
        <DialogDescription id="channel-dialog-description">
          {isDesktopRuntime() ? '凭证保存在本机桌面应用配置文件中；列表只显示脱敏值。' : account ? '输入要替换的凭证；留空的字段会在服务端与现有凭证组合验证。' : '凭证只发送至 SellYond 服务端验证，不会在页面中保存或回显。'}
        </DialogDescription>
      </DialogHeader>
      <form className="channel-dialog-form" onSubmit={(event) => void submit(event)}>
        <DialogPanel className="channel-dialog-panel">
          <Field>
            <FieldLabel htmlFor="ozon-account-name">门店显示名称</FieldLabel>
            <Input id="ozon-account-name" type="text" maxLength={120} required value={draft.accountName} onChange={(event) => setDraft((current) => ({ ...current, accountName: event.target.value }))} size="compact" />
          </Field>
          <Field>
            <FieldLabel htmlFor="ozon-client-id">Client ID</FieldLabel>
            <Input id="ozon-client-id" type="password" autoComplete="off" maxLength={256} required={!account} value={draft.clientId} onChange={(event) => setDraft((current) => ({ ...current, clientId: event.target.value }))} size="compact" />
            {account && <FieldDescription>留空表示保留当前 Client ID。</FieldDescription>}
          </Field>
          <Field>
            <FieldLabel htmlFor="ozon-api-key">API Key</FieldLabel>
            <Input id="ozon-api-key" type="password" autoComplete="new-password" maxLength={2048} required={!account} value={draft.apiKey} onChange={(event) => setDraft((current) => ({ ...current, apiKey: event.target.value }))} size="compact" />
            {account && <FieldDescription>留空表示保留当前 API Key。</FieldDescription>}
          </Field>
        </DialogPanel>
        <DialogFooter>
          <Button type="button" variant="outline" disabled={busy} onClick={() => onOpenChange(false)} size="compact">取消</Button>
          <Button type="submit" loading={busy} size="compact">{busy ? '验证中…' : account ? '验证并替换' : '验证并连接'}</Button>
        </DialogFooter>
      </form>
    </DialogPopup>
  </Dialog>
}

export function ChannelMasterDataFeature({ organizationId, canManage }: { organizationId: string; canManage: boolean }) {
  const desktopRuntime = isDesktopRuntime()
  const [accounts, setAccounts] = useState<ChannelAccount[]>([])
  const [selectedId, setSelectedId] = useState('')
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [dialogOpen, setDialogOpen] = useState(false)
  const [editing, setEditing] = useState<ChannelAccount | null>(null)
  const [saving, setSaving] = useState(false)
  const selected = accounts.find((account) => account.id === selectedId) ?? accounts[0] ?? null

  const load = useCallback(async () => {
    setLoading(true)
    setLoadError('')
    try {
      const result = await api<{ accounts: ChannelAccount[] }>(`/api/organizations/${organizationId}/channel-accounts`)
      setAccounts(result.accounts)
      setSelectedId((current) => result.accounts.some((account) => account.id === current) ? current : result.accounts[0]?.id ?? '')
    } catch (error) {
      setAccounts([])
      setSelectedId('')
      setLoadError(errorMessage(error))
    } finally {
      setLoading(false)
    }
  }, [organizationId])

  useEffect(() => { void load() }, [load])

  async function save(draft: Draft) {
    if (editing && !draft.clientId.trim() && !draft.apiKey) {
      notify('需要输入新凭证', '至少填写 Client ID 或 API Key 中的一项。', 'error')
      return
    }
    setSaving(true)
    try {
      const isEditing = Boolean(editing)
      const path = isEditing
        ? `/api/organizations/${organizationId}/channel-accounts/${editing!.id}/ozon-credentials`
        : `/api/organizations/${organizationId}/channel-accounts/ozon`
      const body = isEditing
        ? { ...(draft.accountName !== editing!.accountName ? { accountName: draft.accountName } : {}), ...(draft.clientId ? { clientId: draft.clientId } : {}), ...(draft.apiKey ? { apiKey: draft.apiKey } : {}) }
        : draft
      const result = await api<{ account: ChannelAccount }>(path, { method: isEditing ? 'PUT' : 'POST', body: JSON.stringify(body) })
      setAccounts((current) => isEditing ? current.map((account) => account.id === result.account.id ? result.account : account) : [...current, result.account])
      setSelectedId(result.account.id)
      setDialogOpen(false)
      setEditing(null)
      notify(isEditing ? '凭证已更新' : 'Ozon 门店已连接', '门店连接状态已保存。', 'success')
    } catch (error) {
      notify('门店配置未完成', errorMessage(error), 'error')
    } finally {
      setSaving(false)
    }
  }

  function openCreate() {
    setEditing(null)
    setDialogOpen(true)
  }

  function openEdit() {
    if (!selected) return
    setEditing(selected)
    setDialogOpen(true)
  }

  return <div className="channel-workspace">
    <Card className="channel-list-card">
      <CardHeader className="channel-list-header">
        <CardTitle>门店列表</CardTitle>
        {canManage && <Button type="button" size="compact" onClick={openCreate}>新增门店</Button>}
      </CardHeader>
      <CardPanel className="channel-list-panel">
        {loading ? <LoadingStatus>正在读取门店…</LoadingStatus>
          : loadError ? <div className="channel-empty" role="alert"><p>{loadError}</p><Button type="button" variant="outline" onClick={() => void load()} size="compact">重试</Button></div>
            : accounts.length === 0 ? <div className="channel-empty"><p>{canManage ? '尚未连接 Ozon 门店。' : '当前组织还没有可查看的门店。'}</p>{canManage && <Button type="button" variant="outline" onClick={openCreate} size="compact">连接 Ozon 门店</Button>}</div>
              : <div className="channel-account-list" role="list" aria-label="Ozon 门店">
                {accounts.map((account) => <Button key={account.id} type="button" variant={selected?.id === account.id ? 'secondary' : 'ghost'} className="channel-account-row" onClick={() => setSelectedId(account.id)} role="listitem" aria-current={selected?.id === account.id ? 'true' : undefined}>
                  <span className="channel-account-copy"><strong>{account.accountName}</strong><span>{['Ozon', String(account.marketplaceCode ?? '').trim(), String(account.currency ?? '').trim()].filter(Boolean).join(' · ')}</span></span>
                  <Badge variant={account.connectionStatus === 'connected' ? 'success' : 'warning'}>{connectionLabel(account)}</Badge>
                </Button>)}
              </div>}
      </CardPanel>
    </Card>

    <Card className="channel-detail-card">
      {!selected ? <CardPanel className="channel-detail-empty">选择或连接一家 Ozon 门店以查看详情。</CardPanel> : <>
        <CardHeader className="channel-detail-header">
          <div><CardTitle>{selected.accountName}</CardTitle><p className="channel-detail-subtitle">{['Ozon', String(selected.marketplaceCode ?? '').trim(), selected.fulfillmentMode === 'seller_managed_with_platform_line' ? 'realFBS' : String(selected.fulfillmentMode ?? '').trim()].filter(Boolean).join(' · ')}</p></div>
          <Badge variant={selected.connectionStatus === 'connected' ? 'success' : 'warning'}>{connectionLabel(selected)}</Badge>
        </CardHeader>
        <CardPanel className="channel-detail-panel">
          <Tabs defaultValue="overview" className="channel-tabs">
            <TabsList variant="underline" aria-label="门店详情" size="compact">
              <TabsTab value="overview" size="compact">连接概览</TabsTab>
              <TabsTab value="credentials" size="compact">凭证管理</TabsTab>
            </TabsList>
            <TabsPanel value="overview" className="channel-tab-panel">
              <dl className="channel-summary-grid">
                <div><dt>连接状态</dt><dd>{connectionLabel(selected)}</dd></div>
                <div><dt>卖家资料</dt><dd>{selected.platformAccountName ?? 'Ozon 未返回公司名称'}</dd></div>
                <div><dt>国家/地区</dt><dd>{selected.platformCountry ?? '暂不可用'}</dd></div>
                <div><dt>最近验证</dt><dd>{dateLabel(selected.lastVerifiedAt)}</dd></div>
                <div><dt>API Key 到期</dt><dd>{dateLabel(selected.apiKeyExpiresAt)}</dd></div>
                <div><dt>账户编码</dt><dd><code>{selected.accountCode}</code></dd></div>
              </dl>
              {!selected.credentialsConfigured && <p className="channel-muted">此门店尚未保存连接凭证。</p>}
            </TabsPanel>
            <TabsPanel value="credentials" className="channel-tab-panel">
              <div className="channel-credential-summary">
                <div><strong>连接凭证</strong><p>{selected.credentialsConfigured ? desktopRuntime ? 'Client ID 与 API Key 明文保存在本机 app_data_dir/config.json 中；列表仅显示脱敏值。Unix 系统文件权限为 0600。' : 'Client ID 与 API Key 已由服务端加密保存。页面不会读取或回显原值。' : '尚未配置凭证。'}</p></div>
                {canManage && selected.credentialsConfigured && <Button type="button" variant="outline" onClick={openEdit} size="compact">替换凭证</Button>}
              </div>
              {canManage && !selected.credentialsConfigured && <Button type="button" onClick={openEdit} size="compact">配置凭证</Button>}
              {!canManage && <p className="channel-muted">只有组织 Admin 可以配置或替换门店凭证。</p>}
            </TabsPanel>
          </Tabs>
        </CardPanel>
      </>}
    </Card>

    <CredentialDialog key={`${editing?.id ?? 'new'}-${dialogOpen}`} open={dialogOpen} account={editing} busy={saving} onOpenChange={(open) => { if (!saving) setDialogOpen(open) }} onSubmit={save} />
  </div>
}
