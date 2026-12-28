import { useEffect, useState, type FormEvent } from 'react'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { AlertDialog, AlertDialogPopup, AlertDialogHeader, AlertDialogTitle, AlertDialogDescription, AlertDialogFooter } from '@/components/ui/alert-dialog'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardDescription, CardHeader, CardPanel, CardTitle } from '@/components/ui/card'
import { Dialog, DialogPopup, DialogHeader, DialogTitle, DialogDescription, DialogPanel, DialogFooter } from '@/components/ui/dialog'
import { Field, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { Tooltip, TooltipPopup, TooltipTrigger } from '@/components/ui/tooltip'
import { invoke, isDesktopRuntime } from '@/lib/ipc-client'
import { Check, Clipboard, Download, Plus, RefreshCw, RotateCw, Save, Trash2, Upload } from 'lucide-react'
import './desktop-settings.css'

type StoreCredential = { id: string; name: string; clientId: string; clientSecretMasked: string; environment: 'production' | 'testing' }
type DesktopSettingsSnapshot = { stores: StoreCredential[]; httpEnabled: boolean; httpPort: number; closeAction: 'tray' | 'quit'; version: string; updaterStatus: string }
type TokenResult = { token: string; port: number }
type McpStatus = { enabled: boolean; port: number; tokenConfigured: boolean; tokenSuffix?: string | null }
type BackupResult = { path?: string; fileName?: string }
type UpdaterResult = { status: string; latestVersion?: string; message?: string }

const previewSnapshot: DesktopSettingsSnapshot = {
  stores: [
    { id: 'preview-ozon-production', name: '演示 Ozon 正式门店', clientId: 'demo-client-8421', clientSecretMasked: '****7K2M', environment: 'production' },
    { id: 'preview-ozon-testing', name: '演示 Ozon 测试门店', clientId: 'demo-client-7635', clientSecretMasked: '****4P9Q', environment: 'testing' },
  ],
  httpEnabled: false,
  httpPort: 37621,
  closeAction: 'tray',
  version: 'V1.0.0-preview',
  updaterStatus: '浏览器预览，不会访问桌面更新服务。',
}

function maskSecret(value: string): string {
  const tail = value.slice(-4)
  return `****${tail || '••••'}`
}

function CopyAction({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false)
  async function copy() {
    try {
      await navigator.clipboard.writeText(value)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1600)
    } catch {
      setCopied(false)
    }
  }
  return <Tooltip><TooltipTrigger render={<Button type="button" variant="outline" size="icon" className="desktop-settings-copy" aria-label={copied ? `${label}已复制` : `复制${label}`} onClick={() => void copy()} />}><span aria-hidden="true">{copied ? <Check/> : <Clipboard/>}</span></TooltipTrigger><TooltipPopup>{copied ? '已复制' : `复制${label}`}</TooltipPopup></Tooltip>
}

/** V1 桌面应用配置入口；浏览器下只展示预览，不执行任何真实设置写入。 */
export function DesktopSettingsFeature() {
  const desktop = isDesktopRuntime()
  const [snapshot, setSnapshot] = useState(previewSnapshot)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [editorOpen, setEditorOpen] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [storeName, setStoreName] = useState('')
  const [clientId, setClientId] = useState('')
  const [clientSecret, setClientSecret] = useState('')
  const [portValue, setPortValue] = useState(String(previewSnapshot.httpPort))
  const [environment, setEnvironment] = useState<'production' | 'testing'>('production')
  const [restoreOpen, setRestoreOpen] = useState(false)
  const [restorePath, setRestorePath] = useState('')
  const [tokenDialogOpen, setTokenDialogOpen] = useState(false)
  const [newToken, setNewToken] = useState('')
  const [tokenConfigured, setTokenConfigured] = useState(false)
  const [tokenSuffix, setTokenSuffix] = useState('')

  useEffect(() => {
    if (!desktop) return
    void invoke<DesktopSettingsSnapshot>('config_get_desktop_settings').then((result) => {
      if (result.ok === true) {
        setSnapshot(result.data)
        setPortValue(String(result.data.httpPort))
      }
      else setNotice(result.message)
    })
    void invoke<McpStatus>('mcp_get_status').then((result) => {
      if (result.ok === true) {
        setSnapshot((current) => ({ ...current, httpEnabled: result.data.enabled, httpPort: result.data.port }))
        setTokenConfigured(result.data.tokenConfigured)
        setTokenSuffix(result.data.tokenSuffix ?? '')
      } else setNotice(result.message)
    })
  }, [desktop])

  async function saveStore(event: FormEvent) {
    event.preventDefault()
    if (!desktop) { setNotice('浏览器预览不会保存门店凭据。请在 SellYond 桌面应用中操作。'); return }
    setBusy(true)
    const result = await invoke<StoreCredential>('config_save_desktop_store', { input: { id: editingId, name: storeName.trim(), clientId: clientId.trim(), clientSecret, environment } })
    setBusy(false)
    if (result.ok === false) { setNotice(result.message); return }
    setSnapshot((current) => ({ ...current, stores: [...current.stores.filter((store) => store.id !== result.data.id), result.data] }))
    setEditorOpen(false)
    setClientSecret('')
    setNotice('Ozon 门店配置已保存。')
  }

  async function removeStore(store: StoreCredential) {
    if (!desktop) { setNotice('浏览器预览不会删除门店配置。'); return }
    const result = await invoke<void>('config_remove_desktop_store', { id: store.id })
    if (result.ok === false) { setNotice(result.message); return }
    setSnapshot((current) => ({ ...current, stores: current.stores.filter((entry) => entry.id !== store.id) }))
    setNotice('Ozon 门店配置已删除。')
  }

  function openEditor(store?: StoreCredential) {
    setEditingId(store?.id ?? null)
    setStoreName(store?.name ?? '')
    setClientId('')
    setClientSecret('')
    setEnvironment(store?.environment ?? 'production')
    setEditorOpen(true)
  }

  async function toggleHttp(enabled: boolean) {
    if (!desktop) { setNotice('浏览器预览不会启动本地 MCP HTTP 服务。'); return }
    const result = await invoke<{ enabled: boolean; port: number }>('mcp_set_http_enabled', { enabled })
    if (result.ok === false) { setNotice(result.message); return }
    setSnapshot((current) => ({ ...current, httpEnabled: result.data.enabled, httpPort: result.data.port }))
    setNotice(enabled ? 'MCP HTTP 服务已启用。' : 'MCP HTTP 服务已关闭。')
  }

  async function savePort(event: FormEvent) {
    event.preventDefault()
    if (!desktop) { setNotice('浏览器预览不会修改 MCP 端口。'); return }
    const port = Number(portValue)
    if (!Number.isInteger(port) || port < 1 || port > 65535) { setNotice('端口必须在 1–65535 之间。'); return }
    const result = await invoke<number>('mcp_set_http_port', { port })
    if (result.ok === false) { setNotice(result.message); return }
    setSnapshot((current) => ({ ...current, httpPort: result.data }))
    setNotice('MCP HTTP 端口已保存。')
  }

  async function saveCloseAction(action: 'tray' | 'quit') {
    if (!desktop) { setNotice('浏览器预览不会修改关闭动作。'); return }
    const result = await invoke<string>('desktop_set_close_action', { action })
    if (result.ok === false) { setNotice(result.message); return }
    setSnapshot((current) => ({ ...current, closeAction: action }))
    setNotice(action === 'tray' ? '关闭窗口时将继续在系统托盘运行。' : '关闭窗口时将退出 SellYond。')
  }

  async function rotateToken() {
    if (!desktop) { setNotice('浏览器预览不会生成或轮换 MCP token。'); return }
    setBusy(true)
    const result = await invoke<TokenResult>('mcp_rotate_http_token')
    if (result.ok === false) { setBusy(false); setNotice(result.message); return }
    setNewToken(result.data.token)
    setTokenDialogOpen(true)
    const status = await invoke<McpStatus>('mcp_get_status')
    setBusy(false)
    if (status.ok === true) {
      setSnapshot((current) => ({ ...current, httpEnabled: status.data.enabled, httpPort: status.data.port }))
      setTokenConfigured(status.data.tokenConfigured)
      setTokenSuffix(status.data.tokenSuffix ?? '')
    } else setNotice(status.message)
  }

  async function backup() {
    if (!desktop) { setNotice('浏览器预览不会生成备份文件。'); return }
    setBusy(true)
    const result = await invoke<BackupResult>('backup_export_zip')
    setBusy(false)
    setNotice(result.ok === true ? `备份已导出${result.data.fileName ? `：${result.data.fileName}` : ''}。` : result.message)
  }

  async function restore() {
    if (!desktop) { setNotice('浏览器预览不会导入备份。'); setRestoreOpen(false); return }
    setBusy(true)
    const result = await invoke<BackupResult>('backup_restore_zip', { path: restorePath })
    setBusy(false)
    setRestoreOpen(false)
    setNotice(result.ok === true ? '备份已恢复，请检查配置状态。' : result.message)
  }

  async function checkUpdates() {
    if (!desktop) { setNotice('浏览器预览不会连接 SellYond-Desktop 更新端点。'); return }
    setBusy(true)
    const result = await invoke<UpdaterResult>('updater_check_for_updates')
    setBusy(false)
    if (result.ok === true) setSnapshot((current) => ({ ...current, updaterStatus: result.data.message ?? (result.data.latestVersion ? `发现版本 ${result.data.latestVersion}` : result.data.status) }))
    else setSnapshot((current) => ({ ...current, updaterStatus: result.message }))
  }

  async function installUpdate() {
    if (!desktop) { setNotice('浏览器预览不会安装桌面更新。'); return }
    setBusy(true)
    const result = await invoke<void>('updater_install_available')
    setBusy(false)
    setNotice(result.ok === true ? '更新已下载，应用将重新启动。' : result.message)
  }

  return <main className="desktop-settings" data-testid="desktop-settings">
    <header className="desktop-settings-heading"><div><p className="desktop-settings-eyebrow">SellYond Desktop</p><h1>桌面应用设置</h1><p>管理 Ozon 连接、本地 MCP、备份和应用更新。</p></div><Badge variant={desktop ? 'success' : 'warning'}>{desktop ? '桌面端已连接' : '浏览器预览'}</Badge></header>
    {!desktop && <Alert variant="warning" data-testid="desktop-settings-preview"><AlertTitle>浏览器模拟预览</AlertTitle><AlertDescription>当前没有桌面 IPC 连接。页面展示演示数据；保存、服务控制、备份和更新操作不会执行。</AlertDescription></Alert>}
    {notice && <Alert variant="info" role="status"><AlertDescription>{notice}</AlertDescription></Alert>}

    <Card><CardHeader><div className="desktop-settings-section-head"><div><CardTitle>Ozon 门店凭据</CardTitle><CardDescription>密钥只在保存时提交，列表始终脱敏。</CardDescription></div><Button size="compact" onClick={() => openEditor()}><Plus/>添加门店</Button></div></CardHeader><CardPanel className="desktop-settings-store-list">{snapshot.stores.map((store) => <article className="desktop-settings-store" key={store.id}><div className="desktop-settings-store-icon" aria-hidden="true">O</div><div className="desktop-settings-store-info"><strong>{store.name}</strong><span>Client ID：{store.clientId}</span><span>API Key：{maskSecret(store.clientSecretMasked)}</span></div><Badge className="desktop-settings-environment-badge" variant={store.environment === 'production' ? 'success' : 'warning'}>{store.environment === 'production' ? '正式环境' : '测试环境'}</Badge><Button variant="outline" size="compact" onClick={() => openEditor(store)}>编辑</Button><Button variant="outline" size="compact" aria-label={`删除${store.name}`} onClick={() => void removeStore(store)}><Trash2/>删除</Button></article>)}</CardPanel></Card>

    <Card><CardHeader><div className="desktop-settings-section-head"><div><CardTitle>双通道 MCP</CardTitle><CardDescription>本地命令通道与受控的 localhost HTTP 服务。</CardDescription></div></div></CardHeader><CardPanel className="desktop-settings-mcp"><section><div><h3>stdio · 本地命令</h3><p>将命令添加到本地 Agent 的 MCP 配置。</p></div><div className="desktop-settings-command"><code>sellyond mcp</code><CopyAction value="sellyond mcp" label="stdio 命令"/></div></section><section><div><h3>HTTP · localhost</h3><p>只监听本机回环地址。</p></div><Switch aria-label="启用本地 MCP HTTP 服务" checked={snapshot.httpEnabled} disabled={!tokenConfigured || busy} onCheckedChange={(enabled) => void toggleHttp(enabled)} /></section><form className="desktop-settings-http-detail" onSubmit={(event) => void savePort(event)}><Field><FieldLabel htmlFor="mcp-port">本地端口</FieldLabel><Input id="mcp-port" name="mcp-port" type="number" min="1" max="65535" size="compact" value={portValue} onChange={(event) => setPortValue(event.target.value)} aria-label="本地 MCP 端口"/></Field><Button type="submit" variant="outline" size="compact">保存端口</Button><Button type="button" variant="outline" size="compact" disabled={busy} onClick={() => void rotateToken()}><RotateCw/>{tokenConfigured ? '轮换 token' : '生成 token'}{tokenConfigured && <Badge variant="outline" className="desktop-settings-token-suffix">…{tokenSuffix || '已配置'}</Badge>}</Button></form></CardPanel></Card>

    <Card><CardHeader><CardTitle>数据备份与恢复</CardTitle><CardDescription>ZIP 备份默认排除敏感凭据和 MCP token。</CardDescription></CardHeader><CardPanel className="desktop-settings-backup"><div className="desktop-settings-actions"><Button disabled={busy} onClick={() => void backup()}><Download/>导出 ZIP 备份</Button><Button variant="outline" onClick={() => setRestoreOpen(true)}><Upload/>恢复备份</Button></div></CardPanel></Card>

    <Card><CardHeader><CardTitle>关闭窗口行为</CardTitle><CardDescription>选择关闭主窗口时留在系统托盘，或直接退出应用。</CardDescription></CardHeader><CardPanel><Select value={snapshot.closeAction} onValueChange={(value) => { if (value === 'tray' || value === 'quit') void saveCloseAction(value) }}><SelectTrigger size="compact" aria-label="关闭窗口行为"><SelectValue>{snapshot.closeAction === 'tray' ? '最小化到系统托盘' : '退出应用'}</SelectValue></SelectTrigger><SelectContent><SelectItem value="tray">最小化到系统托盘</SelectItem><SelectItem value="quit">退出应用</SelectItem></SelectContent></Select></CardPanel></Card>

    <Card><CardHeader><CardTitle>应用更新</CardTitle><CardDescription>更新来源：SellYond-Desktop GitHub Releases。</CardDescription></CardHeader><CardPanel className="desktop-settings-updater"><div><span>当前版本</span><strong data-testid="desktop-settings-version">{snapshot.version}</strong></div><Alert variant="info"><AlertTitle>更新状态</AlertTitle><AlertDescription role="status">{snapshot.updaterStatus}</AlertDescription></Alert><Button variant="outline" disabled={busy} onClick={() => void checkUpdates()}><RefreshCw/>检查更新</Button><Button disabled={busy || !snapshot.updaterStatus.startsWith('发现版本')} onClick={() => void installUpdate()}><Download/>安装更新</Button></CardPanel></Card>

    <Dialog open={editorOpen} onOpenChange={setEditorOpen}><DialogPopup><DialogHeader><DialogTitle>{editingId ? '编辑 Ozon 门店' : '添加 Ozon 门店'}</DialogTitle><DialogDescription>凭证保存在本机桌面应用配置文件中；列表脱敏显示，不回显原值。</DialogDescription></DialogHeader><form onSubmit={(event) => void saveStore(event)} className="desktop-settings-form"><Field><FieldLabel htmlFor="ozon-store-name">门店名称</FieldLabel><Input id="ozon-store-name" size="compact" value={storeName} onChange={(event) => setStoreName(event.target.value)} required/></Field><Field><FieldLabel htmlFor="ozon-client-id">Client ID</FieldLabel><Input id="ozon-client-id" size="compact" value={clientId} onChange={(event) => setClientId(event.target.value)} required/></Field><Field><FieldLabel htmlFor="ozon-client-secret">API Key</FieldLabel><Input id="ozon-client-secret" size="compact" type="password" value={clientSecret} onChange={(event) => setClientSecret(event.target.value)} placeholder={editingId ? '留空则保留现有密钥' : ''} required={!editingId}/></Field><Field><FieldLabel>环境</FieldLabel><Select value={environment} onValueChange={(value) => setEnvironment(value as 'production' | 'testing')}><SelectTrigger size="compact" aria-label="Ozon API 环境"><SelectValue>{environment === 'production' ? '正式环境' : '测试环境'}</SelectValue></SelectTrigger><SelectContent><SelectItem value="production">正式环境</SelectItem><SelectItem value="testing">测试环境</SelectItem></SelectContent></Select></Field><DialogFooter><Button type="button" variant="outline" onClick={() => setEditorOpen(false)}>取消</Button><Button type="submit" disabled={busy}><Save/>保存配置</Button></DialogFooter></form></DialogPopup></Dialog>

    <AlertDialog open={restoreOpen} onOpenChange={setRestoreOpen}><AlertDialogPopup><AlertDialogHeader><AlertDialogTitle>确认恢复备份？</AlertDialogTitle><AlertDialogDescription>恢复会覆盖当前本地配置和数据。请先确认选择了正确的 ZIP 备份文件。</AlertDialogDescription></AlertDialogHeader><div className="desktop-settings-restore-path"><Field><FieldLabel htmlFor="restore-zip-path">ZIP 文件路径</FieldLabel><Input id="restore-zip-path" size="compact" value={restorePath} onChange={(event) => setRestorePath(event.target.value)} required placeholder="选择或输入备份文件路径"/></Field></div><AlertDialogFooter><Button type="button" variant="outline" onClick={() => setRestoreOpen(false)}>取消</Button><Button type="button" variant="destructive" disabled={!restorePath || busy} onClick={() => void restore()}>确认恢复</Button></AlertDialogFooter></AlertDialogPopup></AlertDialog>

    <Dialog open={tokenDialogOpen} onOpenChange={(open) => { setTokenDialogOpen(open); if (!open) setNewToken('') }}><DialogPopup data-testid="desktop-settings-token-dialog" className="desktop-settings-token-popup"><DialogHeader><DialogTitle>HTTP token 已轮换</DialogTitle><DialogDescription>一次性令牌 · 请复制并保存到可信的本地 Agent 配置中。</DialogDescription></DialogHeader><DialogPanel className="desktop-settings-token-panel"><Alert variant="warning"><AlertTitle>仅显示一次</AlertTitle><AlertDescription>关闭后无法再次查看，请确认已安全保存。</AlertDescription></Alert><div className="desktop-settings-token"><Input aria-label="新 MCP token" value={newToken} readOnly/><CopyAction value={newToken} label="MCP token"/></div></DialogPanel><DialogFooter><Button onClick={() => { setTokenDialogOpen(false); setNewToken('') }}>我已保存</Button></DialogFooter></DialogPopup></Dialog>
  </main>
}
