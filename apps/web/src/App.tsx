import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState, type ComponentProps, type FormEvent, type ReactNode } from 'react'
import { Button as CossButton } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { Field as CossField, FieldLabel as CossFieldLabel } from '@/components/ui/field'
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from '@/components/ui/select'
import { Card as CossCard, CardHeader, CardTitle, CardDescription, CardPanel } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell } from '@/components/ui/table'
import { Tabs, TabsList, TabsTab, TabsPanel } from '@/components/ui/tabs'
import { SegmentedControl, SegmentedControlItem } from '@/components/ui/segmented-control'
import { Collapsible, CollapsibleTrigger, CollapsiblePanel } from '@/components/ui/collapsible'
import { Switch } from '@/components/ui/switch'
import { Avatar, AvatarFallback } from '@/components/ui/avatar'
import { Alert, AlertAction, AlertDescription } from '@/components/ui/alert'
import { AlertDialog, AlertDialogPopup, AlertDialogHeader, AlertDialogTitle, AlertDialogDescription, AlertDialogFooter } from '@/components/ui/alert-dialog'
import { LoadingStatus } from '@/components/ui/loading-status'
import { Spinner } from '@/components/ui/spinner'
import { Fieldset, FieldsetLegend } from '@/components/ui/fieldset'
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty'
import { toastManager } from '@/components/ui/toast'
import { CheckCircle2, ShieldCheck } from 'lucide-react'
import { deploymentDisplayLabel, readDeploymentVersion } from './deployment-version.js'
import { classifyAuthError } from './lib/auth-errors.js'
import { sha256Utf8 } from './lib/sha256.js'
import { AppShell } from './shell/AppShell'
import { AppIcon as Icon } from './shell/AppIcon'
import { invoke, isDesktopMode, isDesktopRuntime } from './lib/ipc-client'
import type { AppPage } from './shell/types'
import './business-parameters.css'

// 商品档案体量较大，只在用户打开主数据模块后加载对应页面代码。
const ProductMasterDataFeature = lazy(() => import('./features/product-master-data/index.js').then((module) => ({ default: module.ProductMasterDataFeature })))
const SupplierMasterDataFeature = lazy(() => import('./features/supplier-master-data/index.js').then((module) => ({ default: module.SupplierMasterDataFeature })))
const ChannelMasterDataFeature = lazy(() => import('./features/channel-master-data/index.js').then((module) => ({ default: module.ChannelMasterDataFeature })))
const OzonOnlineProductsFeature = lazy(() => import('./features/ozon-online-products/index.js').then((module) => ({ default: module.OzonOnlineProductsFeature })))
const OzonOrdersFeature = lazy(() => import('./features/ozon-orders/index.js').then((module) => ({ default: module.OzonOrdersFeature })))
const OzonKeywordsFeature = lazy(() => import('./features/ozon-keywords/index.js').then((module) => ({ default: module.OzonKeywordsFeature })))
const ProcurementOrdersFeature = lazy(() => import('./features/procurement-orders/index.js').then((module) => ({ default: module.ProcurementOrdersFeature })))
const WorkbenchFeature = lazy(() => import('./features/workbench/index.js').then((module) => ({ default: module.WorkbenchFeature })))
const RegistrationAdminFeature = lazy(() => import('./features/registration-admin/index.js').then((module) => ({ default: module.RegistrationAdminScreen })))
const DesktopSettingsFeature = lazy(() => import('./features/desktop-settings/index.js').then((module) => ({ default: module.DesktopSettingsFeature })))

type Page = AppPage
type PlatformPage = 'registrations' | 'invites' | 'registration-settings' | 'order-sync'
type WorkbenchSetup = { completed: boolean; completedSteps: string[]; visitedSteps: string[] }
type DesktopWorkbenchStatus = { available: boolean; initialized: boolean; stores: number; products: number; suppliers: number; procurement: number; onlineProducts: number; orders: number }
type User = { id: string; email: string; isSystemManager?: boolean }
type RegistrationOptions = { emailVerificationRequired: boolean; signupsEnabled: boolean; inviteCodesRequired: boolean; captchaProvider: string; captchaSiteKey: string; captchaPrefix: string; captchaRegion: string; captchaWidgetStub: boolean }

/** 兼容未返回邮箱验证开关的旧服务端配置，缺失时继续要求验证。 */
function normalizeRegistrationOptions(options: RegistrationOptions): RegistrationOptions {
  return { ...options, emailVerificationRequired: options.emailVerificationRequired !== false }
}
type Profile = { user_id: string; email: string | null; display_name: string }
type Organization = { id: string; name: string; website: string | null; description: string | null; status: 'active' | 'suspended'; created_by: string; role: 'admin' | 'member'; membershipId: string; capabilities: string[] }
type Member = { id: string; organization_id: string; user_id: string; role: 'admin' | 'member'; status: 'active' | 'inactive'; joined_at: string; profile: Profile | null }
type UserSettings = { preferences: Record<string, unknown> }
type ActivityEvent = { id: string; action: string; subject_type: string; created_at: string }
type Capability = {
  code: string
  module: string
  name: string
  description: string
  riskLevel: 'low' | 'medium' | 'high' | 'critical'
  defaultMemberEnabled: boolean
  assignableToMember: boolean
  memberConfigurable: boolean
  protectedForAdmin: boolean
  status: 'active' | 'planned' | 'retired'
  enabled: boolean
  configurable: boolean
}
type RoleCapabilityConfig = {
  catalogVersion: number
  configVersion: number
  roles: { role: 'admin' | 'member'; capabilities: Capability[] }[]
}
type Supplier = {
  id: string
  supplier_code: string
  name: string
  status: 'active' | 'archived'
  updated_at: string
}
type OrganizationPanelStatus = 'idle' | 'loading' | 'refreshing' | 'ready' | 'error'
type OrganizationPanelState = {
  organizationId: string
  members: Member[]
  events: ActivityEvent[]
  status: OrganizationPanelStatus
  error: string
}

const labels: Record<Page, string> = { workbench: '工作台', organization: '组织资料', members: '成员设置', roles: '角色与权限', catalog: '商品主数据', suppliers: '供应商主数据', channels: '门店主数据', 'procurement-orders': '采购单据', 'ozon-online-products': '在线商品', 'ozon-orders': '订单管理', 'ozon-keywords': '关键词分析', business: '业务参数', settings: '个人设置', 'desktop-settings': '桌面设置' }
const emptyOrganizationPanel: OrganizationPanelState = { organizationId: '', members: [], events: [], status: 'idle', error: '' }
const emptyWorkbenchSetup: WorkbenchSetup = { completed: false, completedSteps: [], visitedSteps: [] }
let aliyunCaptchaOwnerSequence = 0
const activeAliyunCaptchaOwners = new Set<string>()
const staleCaptchaNotices = new Set([
  '请先完成人机验证后再登录。',
  '请先完成人机验证。',
  '请先完成人机验证，然后重试。',
  '验证方式已更新，请完成人机验证后重试。',
  '验证方式已更新，请重试。',
])

/** 为页面操作明确指定 COSS 官方变体；调用点按语义选择 outline、ghost 或 default。 */
function ActionButton({ variant = 'outline', ...props }: ComponentProps<typeof CossButton>) {
  return <CossButton variant={variant} {...props}/>
}

/** 只接受应用声明过的页面键，避免任意 hash 被当成页面名称。 */
function isPage(value: string): value is Page {
  return Object.prototype.hasOwnProperty.call(labels, value)
}

/** 从当前 URL hash 读取页面；未知或空 hash 返回 null，由调用方决定回退页面。 */
function pageFromLocation(): Page | null {
  const hashCandidate = window.location.hash.slice(1).split('?', 1)[0] ?? ''
  const pathCandidate = window.location.pathname.split('/').filter(Boolean).at(-1) ?? ''
  const pathRoutes: Record<string, Page> = {
    'ozon-orders': 'ozon-orders',
    'item410-ozon-orders': 'ozon-orders',
    'procurement-orders': 'procurement-orders',
    'item410-procurement': 'procurement-orders',
  }
  const hashRoutes: Record<string, Page> = { keywords: 'ozon-keywords', procurement: 'procurement-orders' }
  const candidate = hashRoutes[hashCandidate] || hashCandidate || pathRoutes[pathCandidate] || ''
  const localPages = new Set<Page>(['workbench', 'catalog', 'suppliers', 'channels', 'procurement-orders', 'ozon-online-products', 'ozon-orders', 'ozon-keywords', 'desktop-settings'])
  return isPage(candidate) && localPages.has(candidate) ? candidate : null
}

function platformPageFromLocation(): PlatformPage | null {
  const candidate = window.location.hash.slice(1).replace(/^system\//, '')
  return ['registrations', 'invites', 'registration-settings', 'order-sync'].includes(candidate) ? candidate as PlatformPage : null
}

/** 将常见的裸域名补成 HTTPS 网址；空值保持为空，其他协议、凭证和无效网址均拒绝。 */
function normalizeOrganizationWebsite(value: string): string | null {
  const trimmed = value.trim()
  if (!trimmed) return null
  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`
  try {
    const url = new URL(candidate)
    if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || /[%\s]/.test(url.hostname) || url.username || url.password) return null
    const normalized = url.toString()
    return normalized.length <= 2048 ? normalized : null
  } catch {
    return null
  }
}

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { ...init, credentials: 'same-origin', headers: { 'content-type': 'application/json', ...init?.headers } })
  const payload = await response.json().catch(() => ({})) as { error?: string } & T
  if (!response.ok) throw new Error(payload.error ?? 'request_failed')
  return payload
}

/** 使用 ALTCHA nonce 做轻量 PoW；WebCrypto 缺失时支持非安全上下文内的本地开发页面。 */
async function solveCaptchaChallenge(purpose: 'registration' | 'login' | 'email'): Promise<Record<string, unknown>> {
  const result = await api<{ provider: string; ticket: Record<string, unknown>; challenge?: { nonce: string; difficulty: number }; siteKey?: string }>(`/api/auth/captcha/challenge?purpose=${purpose}`)
  // challenge 返回的新 provider 说明页面上的验证码配置已过期；调用方刷新注册选项，
  // 不把 provider 切换误报成“组件尚未加载”。ALTCHA 自身缺少 challenge 才是组件异常。
  if (result.provider !== 'altcha') throw new Error('captcha_provider_mismatch')
  if (!result.challenge) throw new Error('captcha_widget_required')
  const { nonce, difficulty } = result.challenge
  for (let proof = 0; proof < 2_000_000; proof += 1) {
    const bytes = await sha256Utf8(`${nonce}:${proof}`)
    let zeroBits = 0
    for (const byte of bytes) {
      if (byte === 0) zeroBits += 8
      else {
        zeroBits += Math.clz32(byte) - 24
        break
      }
    }
    if (zeroBits >= difficulty) return { captchaTicket: result.ticket, captchaProof: String(proof) }
  }
  throw new Error('captcha_verification_failed')
}

function captchaRefreshMessage(provider: string) {
  return provider === 'aliyun_captcha' || provider === 'hcaptcha'
    ? '验证方式已更新，请完成人机验证后重试。'
    : '验证方式已更新，请重试。'
}

function humanError(error: unknown) {
  const code = classifyAuthError(error)
  const messages: Record<string, string> = {
    invalid_credentials: '邮箱或密码不正确。', invalid_signup_input: '请检查注册信息。密码至少 6 位，且包含大写字母、小写字母、数字和特殊字符。',
    signups_disabled: '当前暂不开放注册。', captcha_verification_failed: '人机验证未通过，请重试。', captcha_provider_mismatch: '验证码设置已更新，请重新完成人机验证后重试。', captcha_crypto_unavailable: '当前浏览器无法完成安全验证，请使用 HTTPS 或更新浏览器后重试。', captcha_widget_required: '当前验证码组件尚未加载，请稍后重试。', captcha_widget_pending: '安全验证正在准备，请稍后重试。',
    email_not_verified: '请先完成邮箱验证后再登录。', account_pending_approval: '账号正在等待管理员审核，审核通过后即可登录。', email_verification_paused: '当前已暂停邮箱验证，注册申请将直接进入管理员审核。', account_rejected: '注册申请未被通过，可获取新邀请码后重新注册。', account_disabled: '账号已被停用，请联系管理员。',
    invalid_invite_code: '邀请码无效、已过期或次数已用尽。', invalid_verification_code: '验证码不正确，请检查后重试。', verification_code_expired: '验证码已过期，请重新发送。', auth_rate_limited: '尝试次数过多，请稍后再试。', verification_email_unavailable: '验证邮件暂时无法发送，请稍后重试。',
    invalid_signup_email: '该邮箱地址不能用于注册，请使用常用真实邮箱。',
    email_already_registered: '该邮箱已经注册，请直接返回登录。',
    signup_failed: '注册暂时未成功，请检查邮箱是否已注册或稍后重试。',
    invalid_organization_input: '请检查组织名称和资料长度。', invalid_profile_input: '请检查个人资料填写内容。',
    organization_admin_limit: '每个组织须保留 1–3 名活跃 Admin。', not_authorized: '当前账号没有执行此操作的权限。',
    validation_failed: '数据未通过校验，请检查填写内容后重试。',
    invalid_workbench_setup_step: '设置步骤无效，请刷新页面后重试。',
    business_parameters_invalid_input: '编码前缀需要为 2–8 位大写英文字母。',
    business_parameters_version_conflict: '配置已被其他成员修改，请重新读取后再保存。',
    business_parameters_no_changes: '配置没有变化。',
    authentication_required: '登录状态已失效，请重新登录。', request_failed: '请求未完成，请稍后重试。', network_error: '网络连接失败，请检查网络后重试。',
    members_unavailable: '成员数据暂时无法读取。', organizations_unavailable: '组织数据暂时无法读取。',
    oauth_authorization_unavailable: '授权请求已失效，请回到你的 Agent 重新发起连接。',
    oauth_consent_failed: '授权操作未完成，请稍后重试或拒绝本次授权。',
    invalid_oauth_consent_action: '授权操作无效。', not_found: '授权请求不存在或已经过期。',
    invalid_capability_input: '请检查能力变更和变更原因。', invalid_capability_reason: '请填写至少 3 个字符的变更原因。',
    capability_not_found: '能力编码不存在，请刷新页面后重试。', capability_not_configurable: '该能力当前不可配置。',
    capability_not_assignable: '该能力只能由 Admin 使用。', protected_capability: 'Admin 受保护能力不能被关闭。',
    catalog_required_field: '请填写必填字段。', catalog_invalid_field: '字段格式不正确。',
    catalog_field_too_long: '字段内容过长。', catalog_invalid_url: '链接必须是合法 HTTP(S) 地址且不能包含账号密码。',
    catalog_invalid_decimal: '请输入有效的非负数字。', catalog_invalid_integer: '请输入有效的非负整数。',
    catalog_invalid_prefix: '编码前缀需要 2–8 位字母。', catalog_invalid_skus: '请至少添加一个 SKU。',
    catalog_invalid_attributes: '规格属性必须是合法 JSON 对象。', catalog_invalid_packaging: '包装规格格式不正确。',
    catalog_invalid_offers: '供应商报价格式不正确。', catalog_invalid_csv: 'CSV 格式不正确或行数超出限制。',
    catalog_missing_header: 'CSV 缺少必需列。', catalog_code_failed: '编码生成失败，请稍后重试。',
    catalog_invalid_tax_mode: '请选择有效的报价含税方式。', catalog_tax_rate_required: '不含税报价必须填写税点。',
    catalog_delivery_days_required: '请填写预计送货天数。',
    catalog_invalid_input: '请求内容无效。', catalog_import_failed: '导入任务创建失败。',
  }
  return messages[code] ?? '请求处理失败，请刷新页面或稍后重试。'
}

const consentAuthorizationId = window.location.pathname === '/oauth/consent'
  ? new URLSearchParams(window.location.search).get('authorization_id')?.trim() ?? ''
  : ''

// 部署版本只在构建期注入一次，模块级读取即可，无需随渲染重复计算。
const deploymentVersion = readDeploymentVersion(import.meta.env.VITE_DEPLOYMENT_SHA)
const deploymentLabel = deploymentDisplayLabel(deploymentVersion)

export default function App() {
  const desktopMode = isDesktopMode()
  const desktopRuntimeOnly = isDesktopRuntime()
  useEffect(() => {
    if (!desktopRuntimeOnly) return
    const openDevtools = (event: KeyboardEvent) => {
      if (!event.altKey || !event.metaKey || event.key.toLowerCase() !== 'i') return
      event.preventDefault()
      void invoke('diagnostics_open_devtools')
    }
    window.addEventListener('keydown', openDevtools)
    return () => window.removeEventListener('keydown', openDevtools)
  }, [desktopRuntimeOnly])
  const desktopCapabilities = ['catalog.view', 'catalog.edit', 'sales.view', 'ozon.keyword-analysis.view', 'ozon.keyword-analysis.edit', 'purchase.view', 'purchase.edit', 'integration.manage']
  const [page, setPage] = useState<Page>(() => {
    const initial = pageFromLocation() ?? 'workbench'
    return desktopRuntimeOnly && initial === 'channels' ? 'desktop-settings' : initial
  })
  const [platformPage, setPlatformPage] = useState<PlatformPage>(() => platformPageFromLocation() ?? 'registrations')
  // 已打开页签只保存在当前会话；工作台始终保留，刷新时保留 URL 当前页。
  const [openPages, setOpenPages] = useState<Page[]>(() => {
    const initial = pageFromLocation() ?? 'workbench'
    return [...new Set<Page>(['workbench', desktopRuntimeOnly && initial === 'channels' ? 'desktop-settings' : initial])]
  })
  // 记录当前已提交的页面，供 hashchange 遇到非页面锚点时恢复页面路由，避免为此重新订阅监听器（沿用 #43 修复）。
  const pageRef = useRef<Page>(page)
  const [routeRevision, setRouteRevision] = useState(0)
  const focusMainAfterRouteChangeRef = useRef(false)
  const [authChecked, setAuthChecked] = useState(desktopMode)
  const [user, setUser] = useState<User | null>(desktopMode ? { id: 'local-user', email: '桌面用户' } : null)
  const userRef = useRef<User | null>(null)
  useLayoutEffect(() => { userRef.current = user }, [user])
  const [profile, setProfile] = useState<Profile | null>(desktopMode ? { user_id: 'local-user', email: null, display_name: '桌面用户' } : null)
  const [settings, setSettings] = useState<UserSettings>({ preferences: {} })
  const [organizations, setOrganizations] = useState<Organization[]>(desktopMode ? [{ id: 'local', name: 'SellYond Desktop', website: null, description: null, status: 'active', created_by: 'local-user', role: 'admin', membershipId: 'local-admin', capabilities: desktopCapabilities }] : [])
  const [currentOrganizationId, setCurrentOrganizationId] = useState(desktopMode ? 'local' : '')
  const [organizationPanel, setOrganizationPanel] = useState<OrganizationPanelState>(emptyOrganizationPanel)
  const organizationPanelRequestRef = useRef(0)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [rolesHaveUnsavedChanges, setRolesHaveUnsavedChanges] = useState(false)
  const [pendingRoleNavigation, setPendingRoleNavigation] = useState<{ type: 'navigate'; page: Page } | { type: 'close'; page: Page } | { type: 'logout' } | null>(null)
  const rolesHaveUnsavedChangesRef = useRef(false)
  const [authMode, setAuthMode] = useState<'sign-in' | 'sign-up'>('sign-in')
  const [registrationOptions, setRegistrationOptions] = useState<RegistrationOptions>({ signupsEnabled: true, inviteCodesRequired: true, captchaProvider: 'altcha', captchaSiteKey: '', captchaPrefix: '', captchaRegion: 'cn', captchaWidgetStub: false, emailVerificationRequired: true })
  const registrationOptionsRequestRef = useRef(0)
  const [captchaRefreshGeneration, setCaptchaRefreshGeneration] = useState(0)
  const [loginCaptchaRequired, setLoginCaptchaRequired] = useState(false)
  const [verificationEmail, setVerificationEmail] = useState('')
  const [verificationFailures, setVerificationFailures] = useState(0)
  const [workbenchSetup, setWorkbenchSetup] = useState<WorkbenchSetup>(desktopMode ? { completed: true, completedSteps: [], visitedSteps: [] } : emptyWorkbenchSetup)
  const [workbenchSetupLoading, setWorkbenchSetupLoading] = useState(false)
  const [desktopWorkbenchStatus, setDesktopWorkbenchStatus] = useState<DesktopWorkbenchStatus | null>(null)
  const clearStaleCaptchaNotice = useCallback(() => {
    setNotice((current) => staleCaptchaNotices.has(current) ? '' : current)
  }, [])

  /**
   * 页面打开后验证码 provider 可能被管理员切换。提交失败时只刷新一次配置，
   * 让当前表单切换到新组件并等待用户重新验证，避免用旧 ticket 无限重试。
   */
  const refreshCaptchaOptions = useCallback(async () => {
    try {
      const requestId = ++registrationOptionsRequestRef.current
      const next = await api<RegistrationOptions>('/api/auth/registration-options')
      if (requestId === registrationOptionsRequestRef.current) {
        setRegistrationOptions(normalizeRegistrationOptions(next))
        setCaptchaRefreshGeneration((generation) => generation + 1)
      }
      return next
    } catch {
      return null
    }
  }, [])

  function isCaptchaRefreshError(error: unknown) {
    if (!(error instanceof Error)) return false
    return error.message === 'captcha_verification_failed' || error.message === 'captcha_provider_mismatch' || error.message === 'captcha_provider_changed'
  }

  const currentOrganization = organizations.find((organization) => organization.id === currentOrganizationId) ?? organizations[0] ?? null
  const organizationCapabilities = currentOrganization?.capabilities ?? []
  const canViewMembers = organizationCapabilities.includes('organization.member_view')
  const canViewActivity = organizationCapabilities.includes('organization.audit_view')
  const canEditOrganization = organizationCapabilities.includes('organization.profile_edit')
  const canManageSettings = organizationCapabilities.includes('organization.settings_manage')
  const canManageMembers = organizationCapabilities.includes('organization.member_manage')
  const canConfigureRoles = organizationCapabilities.includes('organization.role_configure')
  const canViewCatalog = organizationCapabilities.includes('catalog.view')
  const canEditCatalog = organizationCapabilities.includes('catalog.edit')
  const canEditProcurement = organizationCapabilities.includes('purchase.edit')
  const canViewProcurement = organizationCapabilities.includes('purchase.view')
  const visibleOrganizationPanel = (canViewMembers || canViewActivity) && organizationPanel.organizationId === currentOrganizationId
    ? organizationPanel
    : emptyOrganizationPanel
  const handleRolesDirtyChange = useCallback((dirty: boolean) => {
    rolesHaveUnsavedChangesRef.current = dirty
    setRolesHaveUnsavedChanges(dirty)
  }, [])
  const members = visibleOrganizationPanel.members
  const events = visibleOrganizationPanel.events

  /**
   * 把一次路由提交收敛到同一入口。页面切换后统一移动焦点，避免桌面导航、
   * 移动抽屉和浏览器历史各自维护不同行为；routeRevision 也允许重复点击
   * 当前页面时再次执行焦点恢复。
   */
  const commitPage = useCallback((requested: Page) => {
    const next = desktopRuntimeOnly && requested === 'channels' ? 'desktop-settings' : requested
    focusMainAfterRouteChangeRef.current = true
    setPage(next)
    setOpenPages((current) => current.includes(next) ? current : [...current, next])
    setNotice('')
    setRouteRevision((revision) => revision + 1)
  }, [desktopRuntimeOnly])

  const loadData = useCallback(async (userId?: string) => {
    const me = await api<{ user: User; profile: Profile | null; settings: UserSettings | null }>('/api/me')
    if (userId && userId !== me.user.id) throw new Error('authentication_required')
    setUser(me.user)
    setProfile(me.profile)
    setSettings(me.settings ?? { preferences: {} })
    if (me.user.isSystemManager) {
      setOrganizations([])
      setCurrentOrganizationId('')
      const route = platformPageFromLocation()
      const target = route ?? 'registrations'
      if (!route) {
        const nextUrl = new URL(window.location.href)
        nextUrl.hash = `system/${target}`
        window.history.replaceState(window.history.state, '', nextUrl)
      }
      setPlatformPage(target)
      setAuthChecked(true)
      return
    }
    const orgResult = await api<{ organizations: Organization[] }>('/api/organizations')
    setOrganizations(orgResult.organizations)
    // 首版没有组织切换器，当前组织由服务端返回的成员顺序固定选择，不从浏览器参数恢复租户。
    const selected = orgResult.organizations[0]
    setCurrentOrganizationId(selected?.id ?? '')
    const preferredPage = me.settings?.preferences.startPage
    const requestedPage = pageFromLocation()
    const urlPage = desktopRuntimeOnly && requestedPage === 'channels' ? 'desktop-settings' : requestedPage
    const currentHash = window.location.hash
    const hasInvalidPageHash = currentHash.length > 1 && currentHash !== '#main' && !urlPage
    if (hasInvalidPageHash) {
      // 无效深链优先回到工作台；不能让个人默认页掩盖错误路由，也不额外制造历史记录。
      const nextUrl = new URL(window.location.href)
      nextUrl.hash = 'workbench'
      window.history.replaceState(window.history.state, '', nextUrl)
      setPage('workbench')
      setOpenPages((current) => current.includes('workbench') ? current : [...current, 'workbench'])
    } else if (requestedPage !== urlPage) {
      const nextUrl = new URL(window.location.href)
      nextUrl.hash = urlPage
      window.history.replaceState(window.history.state, '', nextUrl)
      setPage(urlPage ?? 'desktop-settings')
      setOpenPages((current) => current.includes(urlPage ?? 'desktop-settings') ? current : [...current, urlPage ?? 'desktop-settings'])
    } else if (!urlPage && typeof preferredPage === 'string' && isPage(preferredPage)) {
      const nextUrl = new URL(window.location.href)
      nextUrl.hash = preferredPage
      // 默认页是登录后的规范化地址，不新增历史记录，也不抢走首次登录焦点。
      window.history.replaceState(window.history.state, '', nextUrl)
      setPage(preferredPage as Page)
      setOpenPages((current) => current.includes(preferredPage as Page) ? current : [...current, preferredPage as Page])
    }
    setAuthChecked(true)
  }, [desktopRuntimeOnly])

  const loadOrganizationPanel = useCallback(async (
    organizationId: string,
    canReadMembers: boolean,
    canReadActivity: boolean,
  ) => {
    const [result, activity] = await Promise.all([
      canReadMembers
        ? api<{ members: Member[] }>(`/api/organizations/${organizationId}/members`)
        : Promise.resolve({ members: [] as Member[] }),
      canReadActivity
        ? api<{ events: ActivityEvent[] }>(`/api/organizations/${organizationId}/activity`)
        : Promise.resolve({ events: [] as ActivityEvent[] }),
    ])
    return { members: result.members, events: activity.events }
  }, [])

  /** 发起组织面板请求，并用序号隔离快速切换组织和连续保存造成的竞态。 */
  const requestOrganizationPanel = useCallback(async (organizationId: string) => {
    const requestId = organizationPanelRequestRef.current + 1
    organizationPanelRequestRef.current = requestId

    try {
      const panel = await loadOrganizationPanel(organizationId, canViewMembers, canViewActivity)
      if (organizationPanelRequestRef.current !== requestId) return false
      setOrganizationPanel({
        organizationId,
        members: panel.members,
        events: panel.events,
        status: 'ready',
        error: '',
      })
      return true
    } catch (error) {
      if (organizationPanelRequestRef.current !== requestId) return false
      const message = humanError(error)
      setOrganizationPanel((previous) => ({
        organizationId,
        members: previous.organizationId === organizationId ? previous.members : [],
        events: previous.organizationId === organizationId ? previous.events : [],
        status: 'error',
        error: message,
      }))
      setNotice(message)
      return false
    }
  }, [canViewActivity, canViewMembers, loadOrganizationPanel])

  /**
   * 用户保存或点击重试时显式刷新。同组织已有数据时进入 refreshing，
   * 保留成员清单与动态，避免常规保存让页面闪回空白。
   */
  const refreshOrganizationPanel = useCallback(async (organizationId: string) => {
    setOrganizationPanel((previous) => {
      const sameOrganization = previous.organizationId === organizationId
      const hasLoadedData = sameOrganization && (previous.status === 'ready' || previous.status === 'refreshing')
      return {
        organizationId,
        members: sameOrganization ? previous.members : [],
        events: sameOrganization ? previous.events : [],
        status: hasLoadedData ? 'refreshing' : 'loading',
        error: '',
      }
    })
    return requestOrganizationPanel(organizationId)
  }, [requestOrganizationPanel])

  useEffect(() => {
    let cancelled = false
    if (!desktopMode) {
      const requestId = ++registrationOptionsRequestRef.current
      const registrationOptionsReady = api<RegistrationOptions>('/api/auth/registration-options')
        .then((next) => { if (requestId === registrationOptionsRequestRef.current) setRegistrationOptions(normalizeRegistrationOptions(next)) }).catch(() => undefined)
      api<{ authenticated: boolean; user: User | null }>('/api/auth/session')
        .then(async (result) => {
          await registrationOptionsReady
          if (!cancelled && result.authenticated) await loadData(result.user?.id)
        })
        .then(() => { if (!cancelled) setAuthChecked(true) })
        .catch(() => {
          if (!cancelled) {
            setUser({ id: 'local-user', email: '桌面用户' })
            setAuthChecked(true)
          }
        })
    }
    const update = () => {
      const hash = window.location.hash
      if (userRef.current?.isSystemManager) {
        const platformRoute = platformPageFromLocation()
        if (platformRoute) {
          setPlatformPage(platformRoute)
          focusMainAfterRouteChangeRef.current = true
          setRouteRevision((revision) => revision + 1)
          return
        }
        const nextUrl = new URL(window.location.href)
        nextUrl.hash = 'system/registrations'
        window.history.replaceState(window.history.state, '', nextUrl)
        setPlatformPage('registrations')
        focusMainAfterRouteChangeRef.current = true
        setRouteRevision((revision) => revision + 1)
        return
      }
      const urlPage = pageFromLocation()
      if (urlPage) {
        if (pageRef.current === 'roles' && urlPage !== 'roles' && rolesHaveUnsavedChangesRef.current) {
          // 浏览器前进/后退也先还原当前 URL，再由角色页的 COSS 确认框处理离开。
          const currentUrl = new URL(window.location.href)
          currentUrl.hash = 'roles'
          window.history.replaceState(window.history.state, '', currentUrl)
          setPendingRoleNavigation({ type: 'navigate', page: urlPage })
          return
        }
        // 有效页面 hash（点击导航、浏览器前进后退、手动深链）统一提交页面。
        commitPage(urlPage)
        return
      }
      if (hash === '' || hash === '#') {
        // 显式清空 hash 时回到工作台，保持原有行为。
        commitPage('workbench')
        return
      }
      // 其他 hash（如无脚本兜底的 #main 锚点）只是页面内定位，不能解释为页面切换。
      // 用 replaceState 把地址恢复为当前页面路由，保证刷新后仍停留在同一页，且不新增历史记录。
      const nextUrl = new URL(window.location.href)
      nextUrl.hash = pageRef.current
      window.history.replaceState(window.history.state, '', nextUrl)
    }
    window.addEventListener('hashchange', update)
    update()
    return () => { cancelled = true; window.removeEventListener('hashchange', update) }
  }, [commitPage, desktopMode, loadData])

  useEffect(() => {
    if (!rolesHaveUnsavedChanges) return
    const warnBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', warnBeforeUnload)
    return () => window.removeEventListener('beforeunload', warnBeforeUnload)
  }, [rolesHaveUnsavedChanges])

  useEffect(() => {
    if (!authChecked) {
      document.title = 'SellYond'
      return
    }
    if (!user) {
      document.title = authMode === 'sign-in' ? '登录 SellYond' : '创建账户 · SellYond'
      return
    }
    if (window.location.pathname === '/oauth/consent') {
      document.title = 'Agent 授权 · SellYond'
      return
    }
    document.title = user.isSystemManager
      ? `${({ registrations: '注册审核', invites: '邀请码', 'registration-settings': '注册设置', 'order-sync': '订单自动同步' } satisfies Record<PlatformPage, string>)[platformPage]} · SellYond`
      : `${labels[page]} · SellYond`
  }, [authChecked, authMode, page, platformPage, user])

  useEffect(() => {
    // 页面提交后同步引用，供 hashchange 回调读取最新页面。
    pageRef.current = page
  }, [page])

  useEffect(() => {
    if (desktopMode) return
    if (!currentOrganization || currentOrganization.role !== 'admin') {
      setWorkbenchSetup(emptyWorkbenchSetup)
      return
    }
    let cancelled = false
    setWorkbenchSetupLoading(true)
    api<{ setup: WorkbenchSetup }>(`/api/organizations/${currentOrganization.id}/workbench-setup`)
      .then(({ setup }) => { if (!cancelled) setWorkbenchSetup(setup) })
      .catch((error: unknown) => { if (!cancelled) setNotice(humanError(error)) })
      .finally(() => { if (!cancelled) setWorkbenchSetupLoading(false) })
    return () => { cancelled = true }
  }, [currentOrganization?.id, currentOrganization?.role, desktopMode])

  useEffect(() => {
    if (!desktopRuntimeOnly) return
    let cancelled = false
    setDesktopWorkbenchStatus(null)
    api<DesktopWorkbenchStatus>('/api/desktop/workbench-status')
      .then((status) => { if (!cancelled) setDesktopWorkbenchStatus({ ...status, available: true }) })
      .catch(() => { if (!cancelled) setDesktopWorkbenchStatus({ available: false, initialized: false, stores: 0, products: 0, suppliers: 0, procurement: 0, onlineProducts: 0, orders: 0 }) })
    return () => { cancelled = true }
  }, [desktopRuntimeOnly, page])

  // 工作台可能在页签保持挂载期间离开；返回时刷新组织共享的初始化进度。
  useEffect(() => {
    if (desktopMode) return
    if (page !== 'workbench' || !currentOrganization || currentOrganization.role !== 'admin') return
    let cancelled = false
    setWorkbenchSetupLoading(true)
    api<{ setup: WorkbenchSetup }>(`/api/organizations/${currentOrganization.id}/workbench-setup`)
      .then(({ setup }) => { if (!cancelled) setWorkbenchSetup(setup) })
      .catch((error: unknown) => { if (!cancelled) setNotice(humanError(error)) })
      .finally(() => { if (!cancelled) setWorkbenchSetupLoading(false) })
    return () => { cancelled = true }
  }, [currentOrganization?.id, currentOrganization?.role, desktopMode, page])

  useEffect(() => {
    if (!focusMainAfterRouteChangeRef.current) return
    focusMainAfterRouteChangeRef.current = false
    const focusFrame = requestAnimationFrame(() => {
      // preventScroll 保留面包屑和导航位置；焦点移动只负责让辅助技术进入新页面内容。
      document.getElementById('main')?.focus({ preventScroll: true })
    })
    return () => cancelAnimationFrame(focusFrame)
  }, [routeRevision])

  useEffect(() => {
    if (!currentOrganizationId || (!canViewMembers && !canViewActivity)) {
      // 无成员/审计能力、无组织或退出状态会取消进行中的请求，避免把旧组织数据写回当前视图。
      organizationPanelRequestRef.current += 1
      return
    }
    // 该 effect 只同步远端组织数据；状态更新发生在请求完成或失败之后。
    // oxlint-disable-next-line react/set-state-in-effect
    void requestOrganizationPanel(currentOrganizationId)
    return () => { organizationPanelRequestRef.current += 1 }
  }, [canViewActivity, canViewMembers, currentOrganizationId, requestOrganizationPanel])

  function navigate(next: Page) {
    if (desktopRuntimeOnly && next === 'channels') next = 'desktop-settings'
    if (pageRef.current === 'roles' && next !== 'roles' && rolesHaveUnsavedChangesRef.current) {
      setPendingRoleNavigation({ type: 'navigate', page: next })
      return
    }
    setNotice('')
    if (window.location.hash === `#${next}`) {
      commitPage(next)
      return
    }
    // 实际页面提交由 hashchange 统一完成，使点击导航和浏览器历史走同一路径。
    window.location.hash = next
  }

  /** 页签可关闭，但工作台固定保留；关闭当前页时回到左侧相邻页签。 */
  function closePage(closing: Page) {
    if (closing === 'workbench') return
    if (pageRef.current === 'roles' && closing === 'roles' && rolesHaveUnsavedChangesRef.current) {
      const closingIndex = openPages.indexOf(closing)
      const remaining = openPages.filter((candidate) => candidate !== closing)
      const fallback = remaining[Math.max(0, closingIndex - 1)] ?? 'workbench'
      setPendingRoleNavigation({ type: 'close', page: fallback })
      return
    }
    const closingIndex = openPages.indexOf(closing)
    const remaining = openPages.filter((candidate) => candidate !== closing)
    setOpenPages(remaining.length > 0 ? remaining : ['workbench'])
    if (page === closing) {
      const fallback = remaining[Math.max(0, closingIndex - 1)] ?? 'workbench'
      if (window.location.hash === `#${fallback}`) commitPage(fallback)
      else window.location.hash = fallback
    }
  }
  async function submitAuth(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setBusy(true); setNotice('')
    const data = new FormData(event.currentTarget)
    const payload = { email: String(data.get('email') ?? ''), password: String(data.get('password') ?? ''), displayName: String(data.get('displayName') ?? '') }
    const submittedCaptchaProvider = registrationOptions.captchaProvider
    let captchaRefreshAttempted = false
    const refreshAfterCaptchaError = async (error: unknown, returnForUnchangedProvider = false) => {
      if (captchaRefreshAttempted) return false
      captchaRefreshAttempted = true
      const next = await refreshCaptchaOptions()
      if (!next) {
        setNotice('验证码设置更新失败，请刷新页面后重试。')
        return true
      }
      const changed = next.captchaProvider !== submittedCaptchaProvider
      if (changed || error instanceof Error && error.message !== 'captcha_verification_failed' || returnForUnchangedProvider) {
        setNotice(captchaRefreshMessage(next.captchaProvider))
        return true
      }
      return false
    }
    try {
      const submit = async (captcha: Record<string, unknown> = {}) => api<{ authenticated?: boolean; status?: string; user?: User }>(`/api/auth/${authMode}`, { method: 'POST', body: JSON.stringify({ ...payload, ...(authMode === 'sign-up' && registrationOptions.inviteCodesRequired ? { inviteCode: String(data.get('inviteCode') ?? '') } : {}), ...captcha }) })
      let result
      let captchaPayload: Record<string, unknown> = {}
      if (registrationOptions.captchaProvider !== 'altcha' && (authMode === 'sign-up' || loginCaptchaRequired)) {
        const token = String(data.get(registrationOptions.captchaProvider === 'aliyun_captcha' ? 'aliyunCaptchaToken' : 'hcaptchaToken') ?? '')
        const ticket = String(data.get('captchaTicket') ?? '')
        if (!ticket) { setNotice('安全验证正在准备，请稍后重试。'); return }
        if (registrationOptions.captchaProvider !== 'honeypot' && !token) { setNotice('请先完成人机验证。'); return }
        captchaPayload = { captchaTicket: JSON.parse(ticket) }
        if (registrationOptions.captchaProvider === 'aliyun_captcha') captchaPayload.aliyunCaptchaToken = token
        else if (registrationOptions.captchaProvider === 'hcaptcha') captchaPayload.hcaptchaToken = token
        else captchaPayload.website = String(data.get('website') ?? '')
      } else {
        captchaPayload = authMode === 'sign-up' ? await solveCaptchaChallenge('registration') : {}
      }
      try { result = await submit(captchaPayload) }
      catch (error) {
        if (authMode !== 'sign-in' || !(error instanceof Error) || !isCaptchaRefreshError(error)) throw error
        if (!loginCaptchaRequired) setLoginCaptchaRequired(true)
        if (registrationOptions.captchaProvider !== 'altcha' && !loginCaptchaRequired) {
          if (await refreshAfterCaptchaError(error)) return
          setNotice('请先完成人机验证后再登录。')
          return
        }
        if (await refreshAfterCaptchaError(error)) return
        if (registrationOptions.captchaProvider !== 'altcha') {
          const token = String(data.get(registrationOptions.captchaProvider === 'aliyun_captcha' ? 'aliyunCaptchaToken' : 'hcaptchaToken') ?? '')
          const ticket = String(data.get('captchaTicket') ?? '')
          if (!ticket) { setNotice('安全验证正在准备，请稍后重试。'); return }
          if (registrationOptions.captchaProvider !== 'honeypot' && !token) { setNotice('请先完成人机验证，然后重试。'); return }
          captchaPayload = { captchaTicket: JSON.parse(ticket) }
          if (registrationOptions.captchaProvider === 'aliyun_captcha') captchaPayload.aliyunCaptchaToken = token
          else if (registrationOptions.captchaProvider === 'hcaptcha') captchaPayload.hcaptchaToken = token
          else captchaPayload.website = String(data.get('website') ?? '')
        } else captchaPayload = await solveCaptchaChallenge('login')
        result = await submit(captchaPayload)
      }
      if (authMode === 'sign-up') {
        if (!registrationOptions.emailVerificationRequired) { setVerificationEmail(''); setAuthMode('sign-in'); setNotice('邮箱验证已暂停，注册申请已提交，等待管理员审核；审核通过后即可登录。') }
        else { setVerificationEmail(payload.email); setNotice('验证邮件已发送，请查收（检查垃圾邮件）。') }
      } else {
        await loadData(result.user?.id)
        setNotice('')
      }
    } catch (error) {
      if (isCaptchaRefreshError(error)) {
        if (authMode === 'sign-in' && !loginCaptchaRequired) {
          setLoginCaptchaRequired(true)
        }
        if (authMode === 'sign-in' && registrationOptions.captchaProvider !== 'altcha' && !loginCaptchaRequired) {
          if (await refreshAfterCaptchaError(error)) return
          setNotice('请先完成人机验证后再登录。')
          return
        }
        if (await refreshAfterCaptchaError(error, error instanceof Error && error.message === 'captcha_provider_mismatch')) return
        // 同一次提交已经刷新过配置，第二次 provider 变化只提示用户重新验证，
        // 不再次 GET 或复用可能已经失效的 ticket，避免刷新循环。
        if (captchaRefreshAttempted && error instanceof Error && error.message === 'captcha_provider_mismatch') { setNotice(captchaRefreshMessage(registrationOptions.captchaProvider)); return }
      }
      if (error instanceof Error && error.message === 'email_not_verified' && registrationOptions.emailVerificationRequired) setVerificationEmail(payload.email)
      setNotice(error instanceof Error && error.message === 'email_not_verified' && !registrationOptions.emailVerificationRequired ? '当前已暂停邮箱验证，请联系管理员处理该未验证账号。' : humanError(error))
    }
    finally { setBusy(false) }
  }

  async function verifySignupEmail(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setBusy(true); setNotice('')
    const data = new FormData(event.currentTarget)
    try {
      await api('/api/auth/verify-email', { method: 'POST', body: JSON.stringify({ email: verificationEmail, code: String(data.get('code') ?? '') }) })
      setNotice('注册申请已提交，等待管理员审核；审核通过后即可登录。')
      setVerificationEmail('')
      setVerificationFailures(0)
      setAuthMode('sign-in')
    } catch (error) { setVerificationFailures((count) => count + 1); setNotice(humanError(error)) }
    finally { setBusy(false) }
  }

  async function resendSignupCode(formData?: FormData) {
    setBusy(true); setNotice('')
    const submittedCaptchaProvider = registrationOptions.captchaProvider
    let captchaRefreshAttempted = false
    try {
      const ticketText = String(formData?.get('captchaTicket') ?? '')
      const token = registrationOptions.captchaProvider === 'aliyun_captcha'
        ? String(formData?.get('aliyunCaptchaToken') ?? '')
        : registrationOptions.captchaProvider === 'hcaptcha' ? String(formData?.get('hcaptchaToken') ?? '') : ''
      const missingTicket = registrationOptions.captchaProvider !== 'altcha' && !ticketText
      const missingToken = (registrationOptions.captchaProvider === 'aliyun_captcha' || registrationOptions.captchaProvider === 'hcaptcha') && !token
      if (missingTicket || missingToken) {
        captchaRefreshAttempted = true
        const next = await refreshCaptchaOptions()
        if (!next) { setNotice('验证码设置更新失败，请刷新页面后重试。'); return }
        if (next.captchaProvider !== submittedCaptchaProvider) { setNotice(captchaRefreshMessage(next.captchaProvider)); return }
        setNotice(missingTicket ? '安全验证正在准备，请稍后重试。' : '请先完成人机验证，然后重试。')
        return
      }
      const captcha = registrationOptions.captchaProvider !== 'altcha'
        ? {
          captchaTicket: JSON.parse(ticketText),
          ...(registrationOptions.captchaProvider === 'aliyun_captcha' ? { aliyunCaptchaToken: String(formData?.get('aliyunCaptchaToken') ?? '') } : {}),
          ...(registrationOptions.captchaProvider === 'hcaptcha' ? { hcaptchaToken: String(formData?.get('hcaptchaToken') ?? '') } : {}),
          ...(registrationOptions.captchaProvider === 'honeypot' ? { website: String(formData?.get('website') ?? '') } : {}),
        }
        : await solveCaptchaChallenge('email')
      await api('/api/auth/resend-verification', { method: 'POST', body: JSON.stringify({ email: verificationEmail, ...captcha }) })
      setNotice('验证邮件已发送，请查收（检查垃圾邮件）。')
    } catch (error) {
      if (isCaptchaRefreshError(error) && !captchaRefreshAttempted) {
        captchaRefreshAttempted = true
        const next = await refreshCaptchaOptions()
        if (!next) setNotice('验证码设置更新失败，请刷新页面后重试。')
        else if (next.captchaProvider !== submittedCaptchaProvider || error instanceof Error && error.message === 'captcha_provider_mismatch') setNotice(captchaRefreshMessage(next.captchaProvider))
        else setNotice(humanError(error))
      } else if (isCaptchaRefreshError(error) && error instanceof Error && error.message === 'captcha_provider_mismatch') {
        setNotice(captchaRefreshMessage(registrationOptions.captchaProvider))
      } else setNotice(humanError(error))
    }
    finally { setBusy(false) }
  }

  async function signOut() {
    setBusy(true)
    try {
      await api('/api/auth/sign-out', { method: 'POST', body: '{}' })
      organizationPanelRequestRef.current += 1
      setUser(null)
      setProfile(null)
      setOrganizations([])
      setCurrentOrganizationId('')
      setOrganizationPanel(emptyOrganizationPanel)
      setAuthMode('sign-in')
      setLoginCaptchaRequired(false)
      setVerificationEmail('')
      setVerificationFailures(0)
      setNotice('')
    }
    catch (error) { setNotice(humanError(error)) }
    finally { setBusy(false) }
  }

  async function createOrganization(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setBusy(true); setNotice('')
    const data = new FormData(event.currentTarget)
    try {
      const result = await api<{ organization: { id: string } }>('/api/organizations', { method: 'POST', body: JSON.stringify({ name: data.get('name') }) })
      await loadData(user?.id)
      setCurrentOrganizationId(result.organization.id)
      navigate('workbench')
    } catch (error) { setNotice(humanError(error)) }
    finally { setBusy(false) }
  }

  /** 打开引导对应页面；浏览步骤本身不会改变完成进度。 */
  async function visitSetupStep(stepId: string, target: Page) {
    void stepId
    navigate(target)
  }

  /** 仅在设置保存成功或用户明确确认后写入完成状态，并回到工作台。 */
  async function completeSetupStep(stepId: string) {
    if (!currentOrganization || currentOrganization.role !== 'admin' || workbenchSetup.completed || workbenchSetup.completedSteps.includes(stepId)) return true
    try {
      const result = await api<{ setup: WorkbenchSetup }>(`/api/organizations/${currentOrganization.id}/workbench-setup`, {
        method: 'PATCH', body: JSON.stringify({ stepId }),
      })
      setWorkbenchSetup(result.setup)
      navigate('workbench')
      if (result.setup.completed) setNotice('全部初始化设置已完成，工作台已切换为看板模式。')
      return true
    } catch (error) {
      setNotice(`设置已保存，但初始化进度未能更新：${humanError(error)}。请返回工作台重试完成步骤。`)
      return false
    }
  }

  if (!authChecked) return <LoadingStatus className="loading-screen">正在连接账户…</LoadingStatus>
  if (!user) return <AuthScreen mode={authMode} setMode={(nextMode) => { setAuthMode(nextMode); setLoginCaptchaRequired(false); setNotice('') }} loginCaptchaRequired={loginCaptchaRequired} busy={busy} notice={notice} onSubmit={submitAuth}
    signupsEnabled={registrationOptions.signupsEnabled} inviteCodesRequired={registrationOptions.inviteCodesRequired} emailVerificationRequired={registrationOptions.emailVerificationRequired}
    captcha={{ ...registrationOptions, refreshGeneration: captchaRefreshGeneration }}
    verificationEmail={verificationEmail} verificationFailures={verificationFailures} onVerify={verifySignupEmail} onResend={resendSignupCode} onCaptchaVerified={clearStaleCaptchaNotice}/>
  if (!desktopMode && window.location.pathname === '/oauth/consent') return <OAuthConsentScreen authorizationId={consentAuthorizationId} user={user}/>
  if (user.isSystemManager && !isDesktopRuntime()) return <AppShell key={`platform-${user.id}`}
    page="workbench" openPages={['workbench']} organization={null} user={{ email: user.email }} profile={null}
    canViewCatalog={false} canViewOrders={false} canViewKeywords={false} canViewProcurement={false} busy={busy} notice=""
    deploymentLabel={deploymentLabel} deploymentSha={deploymentVersion.fullSha ?? ''} developmentBuild={import.meta.env.DEV}
    onNavigate={() => undefined} onClosePage={() => undefined} onSignOut={() => void signOut()} onDismissNotice={() => undefined}
    platform={{ page: platformPage, userEmail: user.email, onNavigate: (next) => { if (next === platformPage) return; window.location.hash = `system/${next}` } }}
  ><Suspense fallback={<LoadingStatus className="loading-screen">正在读取平台管理…</LoadingStatus>}><RegistrationAdminFeature key={user.id} page={platformPage}/></Suspense></AppShell>
  return <AppShell
    page={page}
    openPages={openPages}
    organization={currentOrganization ? { id: currentOrganization.id, name: currentOrganization.name, role: currentOrganization.role } : null}
    user={{ email: user.email }}
    profile={profile ? { display_name: profile.display_name } : null}
    canViewCatalog={canViewCatalog}
    canViewOrders={Boolean(currentOrganization?.capabilities.includes('sales.view'))}
    canViewKeywords={Boolean(currentOrganization?.capabilities.includes('ozon.keyword-analysis.view'))}
    canViewProcurement={canViewProcurement}
    busy={busy}
    notice={notice}
    deploymentLabel={deploymentLabel}
    deploymentSha={deploymentVersion.fullSha ?? ''}
    developmentBuild={import.meta.env.DEV}
    onNavigate={navigate}
    onClosePage={closePage}
    onSignOut={() => {
      if (pageRef.current === 'roles' && rolesHaveUnsavedChangesRef.current) setPendingRoleNavigation({ type: 'logout' })
      else void signOut()
    }}
    onDismissNotice={() => setNotice('')}
  >
            {openPages.map((panelPage) => (
            <TabsPanel key={panelPage} value={panelPage} keepMounted role="tabpanel" aria-label={labels[panelPage]} className="page-tab-panel">{!currentOrganization && panelPage !== 'desktop-settings' ? (panelPage === page ? <NoOrganization busy={busy} onSubmit={createOrganization}/> : null) : <>
            {panelPage === 'workbench' && <Suspense fallback={<LoadingStatus>正在加载工作台…</LoadingStatus>}><WorkbenchFeature role={currentOrganization.role} events={canViewActivity ? events : []} setup={workbenchSetup} setupLoading={workbenchSetupLoading || desktopRuntimeOnly && desktopWorkbenchStatus === null} desktopStatus={desktopRuntimeOnly ? desktopWorkbenchStatus : null} canViewCatalog={canViewCatalog} onOpenPage={(target) => navigate(desktopRuntimeOnly && target === 'channels' ? 'desktop-settings' : target)} onVisitStep={(stepId, target) => void visitSetupStep(stepId, target)}/></Suspense>}
            {panelPage === 'organization' && <OrganizationPage key={currentOrganization.id} organization={currentOrganization} canEdit={canEditOrganization} setupIncomplete={!workbenchSetup.completed && !workbenchSetup.completedSteps.includes('organization') && currentOrganization.role === 'admin'} busy={busy} onSave={async (patch) => {
              setBusy(true); setNotice('')
              try {
                await api(`/api/organizations/${currentOrganization.id}`, { method: 'PATCH', body: JSON.stringify(patch) })
                await loadData(user.id)
                if (canViewMembers || canViewActivity) await refreshOrganizationPanel(currentOrganization.id)
                if (!workbenchSetup.completed && !workbenchSetup.completedSteps.includes('organization')) {
                  if (!await completeSetupStep('organization')) return
                } else setNotice('组织资料已保存。')
              }
              catch (error) { setNotice(humanError(error)) } finally { setBusy(false) }
            }}/>}
            {panelPage === 'members' && <MembersPage members={members} currentUserId={user.id} canView={canViewMembers} canEdit={canManageMembers} busy={busy} setupIncomplete={!workbenchSetup.completed && !workbenchSetup.completedSteps.includes('members') && currentOrganization.role === 'admin'} onComplete={() => completeSetupStep('members')} loading={canViewMembers && (visibleOrganizationPanel.status === 'idle' || visibleOrganizationPanel.status === 'loading')} loadError={canViewMembers && visibleOrganizationPanel.status === 'error' ? visibleOrganizationPanel.error : ''} onRetry={() => { void refreshOrganizationPanel(currentOrganization.id) }} onUpdate={async (member, patch) => {
              setBusy(true); setNotice('')
              try {
                await api(`/api/organizations/${currentOrganization.id}/members/${member.id}`, { method: 'PATCH', body: JSON.stringify(patch) })
                if (member.user_id === user.id) await loadData(user.id)
                await refreshOrganizationPanel(currentOrganization.id)
                setNotice('成员信息已更新。')
              }
              catch (error) { setNotice(humanError(error)) } finally { setBusy(false) }
            }}/>}
            {panelPage === 'roles' && <RolesPage key={currentOrganization.id} organizationId={currentOrganization.id} canConfigure={canConfigureRoles} setupIncomplete={!workbenchSetup.completed && !workbenchSetup.completedSteps.includes('roles') && currentOrganization.role === 'admin'} onComplete={() => completeSetupStep('roles')} pendingNavigation={pendingRoleNavigation} onDirtyChange={handleRolesDirtyChange} onCancelLeave={() => setPendingRoleNavigation(null)} onConfirmLeave={() => {
              const pending = pendingRoleNavigation
              rolesHaveUnsavedChangesRef.current = false
              setRolesHaveUnsavedChanges(false)
              setPendingRoleNavigation(null)
              if (!pending) return
              if (pending.type === 'navigate') navigate(pending.page)
              else if (pending.type === 'close') closePage('roles')
              else void signOut()
            }} />}
            {panelPage === 'catalog' && <CatalogPage key={`${currentOrganization.id}-${panelPage}`} initialTab="products" organizationId={currentOrganization.id} canRead={canViewCatalog} canEdit={canEditCatalog}/>}
            {panelPage === 'suppliers' && <Suspense key={currentOrganization.id} fallback={<LoadingStatus>正在加载供应商主数据…</LoadingStatus>}><div className="catalog-page"><h1 className="sr-only">供应商主数据</h1><SupplierMasterDataFeature organizationId={currentOrganization.id} canRead={canViewCatalog} canEdit={canEditCatalog}/></div></Suspense>}
            {panelPage === 'channels' && !desktopRuntimeOnly && <Suspense key={currentOrganization.id} fallback={<LoadingStatus>正在加载门店主数据…</LoadingStatus>}><ChannelMasterDataFeature organizationId={currentOrganization.id} canManage={currentOrganization.role === 'admin' && currentOrganization.capabilities.includes('integration.manage')}/></Suspense>}
            {panelPage === 'ozon-online-products' && <Suspense key={currentOrganization.id} fallback={<LoadingStatus>正在加载 Ozon 在线商品…</LoadingStatus>}><OzonOnlineProductsFeature organizationId={currentOrganization.id} onOpenDesktopSettings={() => navigate('desktop-settings')}/></Suspense>}
            {panelPage === 'ozon-orders' && (currentOrganization.capabilities.includes('sales.view') ? <Suspense key={currentOrganization.id} fallback={<LoadingStatus>正在加载 Ozon 订单…</LoadingStatus>}><OzonOrdersFeature organizationId={currentOrganization.id} onOpenDesktopSettings={() => navigate('desktop-settings')}/></Suspense> : <div role="alert" className="ozon-orders-no-access">当前组织未向你开放订单查看权限，请联系组织 Admin。</div>)}
            {panelPage === 'ozon-keywords' && (currentOrganization.capabilities.includes('ozon.keyword-analysis.view') ? <Suspense key={currentOrganization.id} fallback={<LoadingStatus>正在加载 Ozon 关键词分析…</LoadingStatus>}><OzonKeywordsFeature organizationId={currentOrganization.id} canEdit={currentOrganization.capabilities.includes('ozon.keyword-analysis.edit')}/></Suspense> : <div role="alert" className="ozon-orders-no-access">当前组织未向你开放关键词分析权限，请联系组织 Admin。</div>)}
            {panelPage === 'procurement-orders' && (canViewProcurement ? <Suspense key={currentOrganization.id} fallback={<LoadingStatus>正在加载采购单据…</LoadingStatus>}><ProcurementOrdersFeature organizationId={currentOrganization.id} canEdit={canEditProcurement} canCreateCatalog={canEditCatalog} active={panelPage === page}/></Suspense> : <Alert variant="error" role="alert"><AlertDescription>当前组织未向你开放采购查看权限，请联系组织 Admin。</AlertDescription></Alert>)}
            {panelPage === 'business' && <BusinessParametersPage key={currentOrganization.id} organizationId={currentOrganization.id} canEdit={canManageSettings} setupIncomplete={!workbenchSetup.completed && !workbenchSetup.completedSteps.includes('business') && currentOrganization.role === 'admin'} onNotice={notifyBusinessParameters} onCompleted={() => completeSetupStep('business')}/>}
            {panelPage === 'desktop-settings' && <Suspense fallback={<LoadingStatus>正在加载桌面应用设置…</LoadingStatus>}><DesktopSettingsFeature key={user.id}/></Suspense>}
            {panelPage === 'settings' && <PersonalSettings key={user.id} profile={profile} settings={settings} busy={busy} onSave={async (displayName, preferences) => {
              setBusy(true); setNotice('')
              try {
                await api('/api/me', { method: 'PATCH', body: JSON.stringify({ displayName, preferences }) })
                await loadData(user.id)
                if (canViewMembers || canViewActivity) await refreshOrganizationPanel(currentOrganization.id)
                setNotice('个人设置已保存。')
              }
              catch (error) { setNotice(humanError(error)) } finally { setBusy(false) }
            }}/>}
          </>}</TabsPanel>
            ))}
  </AppShell>
}

type OAuthConsentDetails = Record<string, unknown>

function recordValue(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function stringValue(value: unknown) {
  return typeof value === 'string' && value.trim() ? value.trim() : ''
}

function consentScopes(details: OAuthConsentDetails | null) {
  if (!details) return []
  for (const value of [details.scopes, details.scope, details.requested_scopes]) {
    if (Array.isArray(value)) return value.filter((entry): entry is string => typeof entry === 'string')
    if (typeof value === 'string') return value.split(/\s+/).filter(Boolean)
  }
  return []
}

function OAuthConsentScreen({ authorizationId, user }: { authorizationId: string; user: User }) {
  const [details, setDetails] = useState<OAuthConsentDetails | null>(null)
  const [loading, setLoading] = useState(Boolean(authorizationId))
  const [busyAction, setBusyAction] = useState<'approve' | 'deny' | null>(null)
  const [notice, setNotice] = useState(authorizationId ? '' : '授权请求缺少 authorization_id，请回到你的 Agent 重新发起连接。')

  useEffect(() => {
    if (!authorizationId) return
    let cancelled = false
    api<OAuthConsentDetails>(`/api/oauth/authorizations/${encodeURIComponent(authorizationId)}`)
      .then((result) => {
        if (cancelled) return
        const redirectUrl = stringValue(result.redirect_url)
        if (redirectUrl && Object.keys(result).length === 1) {
          window.location.assign(redirectUrl)
          return
        }
        setDetails(result)
      })
      .catch((error: unknown) => { if (!cancelled) setNotice(humanError(error)) })
      .finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [authorizationId])

  async function submitConsent(action: 'approve' | 'deny') {
    if (!authorizationId) return
    setBusyAction(action)
    setNotice('')
    try {
      const result = await api<{ redirect_url?: string }>(`/api/oauth/authorizations/${encodeURIComponent(authorizationId)}/consent`, {
        method: 'POST',
        body: JSON.stringify({ action }),
      })
      const redirectUrl = stringValue(result.redirect_url)
      if (!redirectUrl) throw new Error('oauth_consent_failed')
      window.location.assign(redirectUrl)
    } catch (error) {
      setNotice(humanError(error))
      setBusyAction(null)
    }
  }

  const client = recordValue(details?.client) ?? recordValue(details?.oauth_client)
  const clientName = stringValue(client?.name) || stringValue(client?.client_name) || stringValue(details?.client_name) || '本地 Agent'
  const clientId = stringValue(client?.client_id) || stringValue(details?.client_id)
  const redirectUri = stringValue(client?.redirect_uri) || stringValue(details?.redirect_uri)
  const scopes = consentScopes(details)

  return <main className="consent-screen">
    <CossCard render={<section aria-labelledby="consent-title"/>} className="consent-card">
      <a className="brand consent-brand" href="/"><img className="brand-mark" src={`${import.meta.env.BASE_URL}sellyond-globe-arrow.png`} alt="" aria-hidden="true" width="44" height="44"/><span className="brand-lockup"><span className="brand-name">SellYond</span><span className="brand-caption">CROSS-BORDER DESK</span></span></a>
      <p className="eyebrow">Agent 连接授权</p>
      <h1 id="consent-title">允许本地 Agent 连接</h1>
      {/* 授权确认页是用户判断是否信任 Agent 的安全界面，品牌名必须与全站一致写作 SellYond（Issue #42）。 */}
      <p className="auth-copy">你正在以 {user.email} 的身份授权本地工具访问 SellYond 的受限 MCP 服务。系统业务数据工具目前仍保持关闭。</p>
      {notice && <Alert variant="info" className="feedback"><AlertDescription>{notice}</AlertDescription></Alert>}
      {loading ? <LoadingStatus className="consent-loading">正在读取授权请求…</LoadingStatus> : details ? <>
        <dl className="consent-summary">
          <div><dt>客户端</dt><dd>{clientName}</dd></div>
          {clientId && <div><dt>客户端标识</dt><dd className="consent-code">{clientId}</dd></div>}
          {redirectUri && <div><dt>返回地址</dt><dd className="consent-code">{redirectUri}</dd></div>}
        </dl>
        <div className="consent-scopes">
          <h2>本次授权</h2>
          {scopes.length ? <ul>{scopes.map((scope) => <li key={scope}>{scope}</li>)}</ul> : <p>验证你的账户身份，并允许调用当前已开放的只读系统状态工具。</p>}
        </div>
        <div className="consent-actions">
          <ActionButton variant="outline" type="button" loading={busyAction === 'deny'} disabled={Boolean(busyAction) && busyAction !== 'deny'} onClick={() => void submitConsent('deny')}>{busyAction === 'deny' ? '正在拒绝…' : '拒绝'}</ActionButton>
          <ActionButton variant="default" type="button" loading={busyAction === 'approve'} disabled={Boolean(busyAction) && busyAction !== 'approve'} onClick={() => void submitConsent('approve')}>{busyAction === 'approve' ? '正在授权…' : '允许连接'}</ActionButton>
        </div>
      </> : null}
    </CossCard>
  </main>
}


function AuthScreen({ mode, setMode, loginCaptchaRequired, busy, notice, onSubmit, signupsEnabled, inviteCodesRequired, verificationEmail, verificationFailures, onVerify, onResend, onCaptchaVerified, captcha, emailVerificationRequired }: { mode: 'sign-in' | 'sign-up'; setMode: (mode: 'sign-in' | 'sign-up') => void; loginCaptchaRequired: boolean; busy: boolean; notice: string; onSubmit: (event: FormEvent<HTMLFormElement>) => void; signupsEnabled: boolean; inviteCodesRequired: boolean; emailVerificationRequired: boolean; verificationEmail: string; verificationFailures: number; onVerify: (event: FormEvent<HTMLFormElement>) => void; onResend: (formData?: FormData) => void; onCaptchaVerified: () => void; captcha: { captchaProvider: string; captchaSiteKey: string; captchaPrefix: string; captchaRegion: string; captchaWidgetStub: boolean; refreshGeneration: number } }) {
  const [resendCooldown, setResendCooldown] = useState(0)
  useEffect(() => {
    if (!verificationEmail) { setResendCooldown(0); return }
    const until = Date.now() + 60_000
    const update = () => setResendCooldown(Math.max(0, Math.ceil((until - Date.now()) / 1000)))
    update()
    const timer = window.setInterval(update, 250)
    return () => window.clearInterval(timer)
  }, [verificationEmail])
  return <main className="auth-screen"><div className="auth-card">
    <section className="auth-brand-panel" aria-label="SellYond 品牌">
      <a className="auth-brand-lockup" href="#workbench" aria-label="SellYond">
        <img className="auth-brand-mark" src={`${import.meta.env.BASE_URL}sellyond-globe-arrow.png`} alt="" aria-hidden="true" width="80" height="80"/>
        <img className="auth-brand-wordmark" src={`${import.meta.env.BASE_URL}sellyond-wordmark-transparent.png`} alt="SellYond"/>
      </a>
      <p className="auth-tagline">让跨境业务可以更高效、更AI</p>
    </section>
    <section className="auth-form-panel" aria-labelledby="auth-title">
      <h1 id="auth-title" className="auth-title">{mode === 'sign-in' ? '登录' : '创建账户'}</h1>
      {notice && <Alert variant="info" className="feedback"><AlertDescription>{notice}</AlertDescription></Alert>}
      <form className="form-stack auth-form" onSubmit={verificationEmail ? onVerify : onSubmit}>
        {verificationEmail ? <>
          <p className="form-description">验证邮件已发送至 {verificationEmail}。请输入邮件中的 6 位验证码。</p>
          <VerificationCodeField/>
          <p className="form-description">{verificationFailures ? `验证码错误 ${verificationFailures} 次；连续失败 5 次后需重新发送。` : '验证码 15 分钟内有效。'}</p>
          <ActionButton variant="default" size="sm" className="auth-submit" type="submit" loading={busy}>验证邮箱</ActionButton>
          {captcha.captchaProvider === 'aliyun_captcha' && <AliyunCaptchaWidget key={`aliyun-email-${captcha.refreshGeneration}`} purpose="email" sceneId={captcha.captchaSiteKey} prefix={captcha.captchaPrefix} region={captcha.captchaRegion} stub={captcha.captchaWidgetStub} onVerified={onCaptchaVerified}/>}
          {captcha.captchaProvider === 'hcaptcha' && <HcaptchaWidget key={`hcaptcha-email-${captcha.refreshGeneration}`} purpose="email" siteKey={captcha.captchaSiteKey} onVerified={onCaptchaVerified}/>}
          {captcha.captchaProvider === 'honeypot' && <HoneypotWidget key={`honeypot-email-${captcha.refreshGeneration}`} purpose="email"/>}
          <ActionButton size="sm" type="button" loading={busy} disabled={busy || resendCooldown > 0} onClick={(event) => { setResendCooldown(60); const form = event.currentTarget.form; if (form) onResend(new FormData(form)); }}>{resendCooldown > 0 ? `${resendCooldown} 秒后可重发` : '重新发送验证码'}</ActionButton>
        </> : <>
          {mode === 'sign-up' && <>
            {inviteCodesRequired && <Field label="邀请码" name="inviteCode" icon="shield" autoComplete="off" maxLength={100} required/>}
            <Field label="姓名" name="displayName" icon="person" autoComplete="name" maxLength={80} required/>
          </>}
          <Field label="邮箱" name="email" icon="email" type="email" autoComplete="email" maxLength={254} required/>
          <Field label="密码" name="password" icon="shield" type="password" autoComplete={mode === 'sign-in' ? 'current-password' : 'new-password'} minLength={mode === 'sign-in' ? 1 : 6} maxLength={128} required/>
          {mode === 'sign-up' && <><p className="form-description auth-password-description">密码至少 6 位，且包含大写字母、小写字母、数字和特殊字符</p>{!emailVerificationRequired && <p className="form-description">当前暂停邮箱验证，提交后直接进入管理员审核。</p>}</>}
          {(mode === 'sign-up' || loginCaptchaRequired) && captcha.captchaProvider === 'aliyun_captcha' && <AliyunCaptchaWidget key={`aliyun-${mode === 'sign-up' ? 'registration' : 'login'}-${captcha.refreshGeneration}`} purpose={mode === 'sign-up' ? 'registration' : 'login'} sceneId={captcha.captchaSiteKey} prefix={captcha.captchaPrefix} region={captcha.captchaRegion} stub={captcha.captchaWidgetStub} onVerified={onCaptchaVerified}/>}
          {(mode === 'sign-up' || loginCaptchaRequired) && captcha.captchaProvider === 'hcaptcha' && <HcaptchaWidget key={`hcaptcha-${mode === 'sign-up' ? 'registration' : 'login'}-${captcha.refreshGeneration}`} purpose={mode === 'sign-up' ? 'registration' : 'login'} siteKey={captcha.captchaSiteKey} onVerified={onCaptchaVerified}/>}
          {(mode === 'sign-up' || loginCaptchaRequired) && captcha.captchaProvider === 'honeypot' && <HoneypotWidget key={`honeypot-${mode === 'sign-up' ? 'registration' : 'login'}-${captcha.refreshGeneration}`} purpose={mode === 'sign-up' ? 'registration' : 'login'}/>}
          <ActionButton variant="default" size="sm" className="auth-submit" type="submit" loading={busy}>{busy ? '请稍候…' : mode === 'sign-in' ? '登录' : '创建账户'}</ActionButton>
        </>}
      </form>
      {!verificationEmail && (mode === 'sign-up' || signupsEnabled) && <div className="auth-switch">{mode === 'sign-in' ? '还没有账户？' : '已有账户？'} <ActionButton size="sm" type="button" onClick={() => { setMode(mode === 'sign-in' ? 'sign-up' : 'sign-in') }}>{mode === 'sign-in' ? '创建账户' : '返回登录'}</ActionButton></div>}
    </section>
  </div></main>
}

/** 六格邮箱验证码输入支持逐位跳转、整码粘贴和键盘退格。 */
function VerificationCodeField() {
  const [digits, setDigits] = useState<string[]>(Array(6).fill(''))
  const inputs = useRef<Array<HTMLInputElement | null>>([])
  const code = digits.join('')
  function setFrom(index: number, value: string) {
    const numbers = value.replace(/\D/g, '').slice(0, 6)
    if (numbers.length > 1) {
      const next = Array(6).fill('') as string[]
      for (let offset = 0; offset < numbers.length && index + offset < 6; offset += 1) next[index + offset] = numbers[offset]!
      setDigits(next)
      inputs.current[Math.min(index + numbers.length, 5)]?.focus()
      return
    }
    const next = [...digits]
    next[index] = numbers
    setDigits(next)
    if (numbers && index < 5) inputs.current[index + 1]?.focus()
  }
  return <CossField className="form-field auth-field verification-code-field">
    <CossFieldLabel htmlFor="email-code-digit-0">邮箱验证码</CossFieldLabel>
    <div className="verification-code-inputs" role="group" aria-label="邮箱验证码">
      {digits.map((digit, index) => <Input key={index} ref={(node) => { inputs.current[index] = node }} id={`email-code-digit-${index}`} data-testid={`email-code-digit-${index}`} aria-label={`验证码第 ${index + 1} 位`} inputMode="numeric" autoComplete={index === 0 ? 'one-time-code' : 'off'} maxLength={1} value={digit} onPaste={(event) => { event.preventDefault(); setFrom(index, event.clipboardData.getData('text')) }} onKeyDown={(event) => { if (event.key === 'Backspace' && !digit && index > 0) inputs.current[index - 1]?.focus() }} onChange={(event) => setFrom(index, event.target.value)}/>)}
    </div>
    <input type="hidden" name="code" value={code}/>
  </CossField>
}

/** 按阿里云 Captcha 2.0 V3 Web SDK 回调取 token；ticket 由服务端签发且固定 provider 用途。 */
function isVisibleCaptchaNode(node: HTMLElement) {
  const style = window.getComputedStyle(node)
  const rect = node.getBoundingClientRect()
  return style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity || '1') > 0 && rect.width > 0 && rect.height > 0
}

/** 只把 SDK 的可见窗口/遮罩作为“弹窗已打开”，不把按钮或占位元素误判为弹窗。 */
function isAliyunCaptchaPopupVisible() {
  const candidates = document.querySelectorAll<HTMLElement>('#aliyunCaptcha-mask, #aliyunCaptcha-window-popup, [id*="aliyuncaptcha" i], [class*="window-show"], [class*="mask-show"], [class*="captcha-window" i], [class*="captcha-mask" i], [id*="captcha-window" i], [id*="captcha-mask" i], .nc-container')
  return Array.from(candidates).some((node) => isVisibleCaptchaNode(node))
}

function AliyunCaptchaWidget({ purpose, sceneId, prefix, region, stub, onVerified }: { purpose: 'registration' | 'login' | 'email'; sceneId: string; prefix: string; region: string; stub: boolean; onVerified: () => void }) {
  type CaptchaState = 'loading' | 'ready' | 'verifying' | 'verified' | 'error' | 'expired'
  type CaptchaInstance = { show?: () => void; hide?: () => void; close?: () => void; destroyCaptcha?: () => void; destroy?: () => void }
  const [ownerId] = useState(() => `captcha-${++aliyunCaptchaOwnerSequence}`)
  const [token, setToken] = useState('')
  const [ticket, setTicket] = useState<Record<string, unknown> | null>(null)
  const [error, setError] = useState('')
  const [state, setState] = useState<CaptchaState>('loading')
  const [challengeGeneration, setChallengeGeneration] = useState(0)
  // 仅记录无敏感内容的最后一个生命周期事件，便于开发诊断回调丢失问题。
  const [lastEvent, setLastEvent] = useState('')
  const timersRef = useRef<{ readiness?: number; noPopup?: number; hard?: number }>({})
  const verifyingRef = useRef(false)
  const retryInFlightRef = useRef(false)
  const successRef = useRef(false)
  const sdkActiveRef = useRef(false)
  const instanceRef = useRef<CaptchaInstance | null>(null)
  const clearVerificationTimers = useCallback(() => {
    if (timersRef.current.readiness !== undefined) window.clearTimeout(timersRef.current.readiness)
    if (timersRef.current.noPopup !== undefined) window.clearTimeout(timersRef.current.noPopup)
    if (timersRef.current.hard !== undefined) window.clearTimeout(timersRef.current.hard)
    timersRef.current = {}
  }, [])
  const hideAndDestroyInstance = useCallback(() => {
    const instance = instanceRef.current
    try { instance?.hide?.() } catch { /* SDK cleanup must not block retry */ }
    try { instance?.close?.() } catch { /* SDK cleanup must not block retry */ }
    try { instance?.destroyCaptcha?.() } catch { /* SDK cleanup must not block retry */ }
    try { instance?.destroy?.() } catch { /* SDK cleanup must not block retry */ }
    instanceRef.current = null
    activeAliyunCaptchaOwners.delete(ownerId)
    if (activeAliyunCaptchaOwners.size === 0) {
      document.getElementById('aliyunCaptcha-mask')?.remove()
      document.getElementById('aliyunCaptcha-window-popup')?.remove()
    }
    // 只清理由本组件 owner 标记的全局节点，不碰 SDK 脚本或其他组件的节点。
    document.querySelectorAll<HTMLElement>(`[data-sellyond-aliyun-captcha-owned="${ownerId}"]`).forEach((node) => node.remove())
  }, [ownerId])
  const setCaptchaError = useCallback((event: string, message: string) => {
    clearVerificationTimers()
    verifyingRef.current = false
    retryInFlightRef.current = false
    successRef.current = false
    sdkActiveRef.current = false
    hideAndDestroyInstance()
    setState('error')
    setError(message)
    setLastEvent(event)
  }, [clearVerificationTimers, hideAndDestroyInstance])
  useEffect(() => {
    let disposed = false
    sdkActiveRef.current = true
    const mark = (event: string) => { if (!disposed) setLastEvent(event) }
    const recoverReady = (event: string, message = '') => {
      if (disposed) return
      clearVerificationTimers()
      verifyingRef.current = false
      retryInFlightRef.current = false
      successRef.current = false
      setState((current) => current === 'verifying' ? 'ready' : current)
      if (message) setError(message)
      mark(event)
    }
    const recoverError = (event: string, message: string) => {
      if (disposed) return
      clearVerificationTimers()
      verifyingRef.current = false
      retryInFlightRef.current = false
      successRef.current = false
      sdkActiveRef.current = false
      hideAndDestroyInstance()
      setState('error')
      setError(message)
      mark(event)
    }
    setToken('')
    setTicket(null)
    setError('')
    setState('loading')
    setLastEvent('loading')
    successRef.current = false
    retryInFlightRef.current = false
    const captchaWindow = window as Window & {
      AliyunCaptchaConfig?: { region: string; prefix: string }
      initAliyunCaptcha?: (options: Record<string, unknown>) => void
    }
    const setExpired = () => {
      if (disposed || !sdkActiveRef.current) return
      clearVerificationTimers()
      verifyingRef.current = false
      retryInFlightRef.current = false
      successRef.current = false
      sdkActiveRef.current = false
      hideAndDestroyInstance()
      setToken('')
      setTicket(null)
      setState('expired')
      setError('验证已过期，请重新完成安全验证。')
      mark('expired')
    }
    void api<{ ticket: Record<string, unknown> }>(`/api/auth/captcha/challenge?purpose=${purpose}`)
      .then((challenge) => {
        if (disposed) return
        setTicket(challenge.ticket)
        if (stub) { setState('ready'); retryInFlightRef.current = false; mark('ready'); return }
        if (!sceneId || !prefix) { recoverError('config-error', '安全验证服务尚未配置，请联系管理员。'); return }
        captchaWindow.AliyunCaptchaConfig = { region, prefix }
        timersRef.current.readiness = window.setTimeout(() => recoverError('readiness-timeout', '安全验证服务准备超时，请重试。'), 9_000)
        const script = document.querySelector<HTMLScriptElement>('script[data-sellyond-aliyun-captcha]') ?? document.createElement('script')
        const initialize = () => {
          if (disposed) return
          if (!captchaWindow.initAliyunCaptcha) { recoverError('sdk-missing', '安全验证服务暂时不可用，请重试。'); return }
          try {
            captchaWindow.initAliyunCaptcha({
              SceneId: sceneId,
              mode: 'popup',
              element: '#sellyond-aliyun-captcha-element',
              // SDK 绑定独立的隐藏触发器，避免 React 在可见 COSS 按钮进入
              // verifying 状态时同步 disabled 重绘，打断 SDK 的原生 click。
              button: '#sellyond-aliyun-captcha-sdk-button',
              language: 'cn',
              timeout: 5000,
              sellyondOwnerId: ownerId,
              success: (captchaVerifyParam: unknown) => {
                if (disposed || !sdkActiveRef.current) return
                clearVerificationTimers()
                verifyingRef.current = false
                retryInFlightRef.current = false
                successRef.current = true
                const nextToken = typeof captchaVerifyParam === 'string' ? captchaVerifyParam : ''
                if (!nextToken) { setToken(''); recoverError('success-empty', '安全验证未返回有效结果，请重试。'); return }
                setToken(nextToken)
                setError('')
                setState('verified')
                mark('success')
                onVerified()
              },
              fail: () => recoverError('fail', '安全验证未完成，请重试。'),
              expired: setExpired,
              expire: setExpired,
              // verifyComplete 可能先于 success 到达；微任务让 success 有机会先提交 token。
              close: (reason?: unknown) => {
                if (reason === 'verifyComplete') {
                  queueMicrotask(() => { if (!disposed && !successRef.current) recoverReady('close-verifyComplete') })
                  return
                }
                recoverReady('close')
              },
              onClose: (reason?: unknown) => {
                if (reason === 'verifyComplete') {
                  queueMicrotask(() => { if (!disposed && !successRef.current) recoverReady('onClose-verifyComplete') })
                  return
                }
                recoverReady('onClose')
              },
              getInstance: (instance: unknown) => {
                if (disposed || !sdkActiveRef.current) return
                instanceRef.current = instance && typeof instance === 'object' ? instance as CaptchaInstance : null
                activeAliyunCaptchaOwners.add(ownerId)
                if (timersRef.current.readiness !== undefined) window.clearTimeout(timersRef.current.readiness)
                timersRef.current.readiness = undefined
                retryInFlightRef.current = false
                setState('ready')
                mark('instance-ready')
              },
              onError: () => recoverError('onError', '安全验证服务暂时不可用，请重试。'),
            })
          } catch {
            recoverError('init-error', '安全验证服务暂时不可用，请重试。')
          }
        }
        if (!script.src) {
          script.src = 'https://o.alicdn.com/captcha-frontend/aliyunCaptcha/AliyunCaptcha.js'
          script.async = true
          script.dataset.sellyondAliyunCaptcha = 'true'
          script.addEventListener('load', initialize, { once: true })
          script.addEventListener('error', () => {
            recoverError('script-error', '安全验证服务暂时不可用，请重试。')
            if (activeAliyunCaptchaOwners.size === 0 && script.dataset.sellyondAliyunCaptcha === 'true') script.remove()
          }, { once: true })
          document.head.append(script)
        } else if (captchaWindow.initAliyunCaptcha) initialize()
        else script.addEventListener('load', initialize, { once: true })
      })
      .catch(() => recoverError('challenge-error', '无法创建安全验证，请重试。'))
    const onEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && verifyingRef.current) {
        try { instanceRef.current?.hide?.() } catch { /* SDK cleanup must not block retry */ }
        recoverReady('escape', '验证弹窗已关闭，请重试。')
      }
    }
    window.addEventListener('keydown', onEscape)
    return () => { disposed = true; sdkActiveRef.current = false; clearVerificationTimers(); hideAndDestroyInstance(); window.removeEventListener('keydown', onEscape) }
  }, [challengeGeneration, clearVerificationTimers, hideAndDestroyInstance, onVerified, ownerId, prefix, purpose, region, sceneId, stub])
  const verified = state === 'verified'
  const loading = state === 'loading' || state === 'verifying'
  const label = verified ? (stub ? '模拟安全验证已完成' : '安全验证已完成') : state === 'loading' ? '安全验证准备中…' : state === 'verifying' ? '安全验证进行中…' : state === 'ready' ? (stub ? '完成模拟阿里云安全验证' : '进行安全验证') : '重新进行安全验证'
  const retry = () => {
    if (retryInFlightRef.current || verifyingRef.current || state === 'loading' || state === 'verifying' || state === 'verified') return
    if (state === 'error' || state === 'expired') {
      retryInFlightRef.current = true
      clearVerificationTimers()
      hideAndDestroyInstance()
      setToken('')
      setTicket(null)
      setError('')
      setState('loading')
      verifyingRef.current = false
      setLastEvent('retry')
      // 递增 generation 重新获取一次性 ticket，并重新注册 SDK 回调，避免旧 popup 继续写入旧 token。
      setChallengeGeneration((generation) => generation + 1)
      return
    }
    if (state !== 'ready') return
    retryInFlightRef.current = true
    verifyingRef.current = true
    successRef.current = false
    setState('verifying')
    clearVerificationTimers()
    timersRef.current.noPopup = window.setTimeout(() => {
      if (!verifyingRef.current) return
      if (isAliyunCaptchaPopupVisible()) {
        timersRef.current.noPopup = undefined
        setLastEvent('popup-visible')
        return
      }
      setCaptchaError('no-popup-timeout', '安全验证弹窗未打开，请重试。')
    }, 3_000)
    timersRef.current.hard = window.setTimeout(() => {
      if (!verifyingRef.current) return
      setCaptchaError('hard-timeout', '安全验证超时，请重试。')
    }, 30_000)
    if (stub) {
      clearVerificationTimers()
      verifyingRef.current = false
      setToken(`synthetic-${Date.now()}-${Math.random()}`)
      setState('verified')
      successRef.current = true
      setLastEvent('success')
      onVerified()
    } else {
      // 由业务按钮转发一次原生 click；SDK 不直接绑定 React 控件，避免
      // disabled 重绘导致真实弹窗已打开但回调链没有继续执行。
      document.getElementById('sellyond-aliyun-captcha-sdk-button')?.click()
    }
  }
  return <div className={`auth-form-captcha${verified ? ' captcha-verified' : ''}`} data-captcha-state={state} data-captcha-event={lastEvent}>
    <div id="sellyond-aliyun-captcha-element" data-sellyond-aliyun-captcha-owner={ownerId}/>
    <button id="sellyond-aliyun-captcha-sdk-button" type="button" hidden aria-hidden="true" tabIndex={-1} data-sellyond-aliyun-captcha-owner={ownerId}/>
    <CossButton id="sellyond-aliyun-captcha-button" className={`captcha-trigger${verified ? ' captcha-trigger-verified' : ''}`} variant="outline" size="sm" type="button" disabled={loading || verified} onClick={retry} aria-label={label}>
      {loading ? <Spinner aria-hidden="true" className="captcha-spinner"/> : verified ? <CheckCircle2 aria-hidden="true"/> : <ShieldCheck aria-hidden="true"/>}{label}
    </CossButton>
    <input type="hidden" name="captchaTicket" value={ticket ? JSON.stringify(ticket) : ''}/>
    <input type="hidden" name="aliyunCaptchaToken" value={token}/>{error && <p role="alert" className="captcha-error">{error}</p>}
  </div>
}

/** hCaptcha 备用 provider 的网页组件；服务端仍通过 siteverify 独立验证一次性 token。 */
function HcaptchaWidget({ purpose, siteKey, onVerified }: { purpose: 'registration' | 'login' | 'email'; siteKey: string; onVerified: () => void }) {
  const [token, setToken] = useState('')
  const [ticket, setTicket] = useState<Record<string, unknown> | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    let disposed = false
    setToken('')
    setTicket(null)
    setError('')
    type HcaptchaApi = { render: (element: HTMLElement, options: Record<string, unknown>) => void }
    const captchaWindow = window as Window & { hcaptcha?: HcaptchaApi }
    void api<{ ticket: Record<string, unknown> }>(`/api/auth/captcha/challenge?purpose=${purpose}`)
      .then((challenge) => {
        if (disposed) return
        setTicket(challenge.ticket)
        if (!siteKey) { setError('hCaptcha 尚未配置，请联系管理员。'); return }
        const mount = () => {
          const element = document.getElementById('sellyond-hcaptcha-element')
          if (!element || !captchaWindow.hcaptcha) return
          captchaWindow.hcaptcha.render(element, { sitekey: siteKey, callback: (value: string) => { setToken(value); setError(''); onVerified() }, 'expired-callback': () => { setToken(''); setTicket(null); setError('验证已过期，请重新完成安全验证。') }, 'error-callback': () => setError('安全验证服务暂时不可用，请重试。') })
        }
        const script = document.querySelector<HTMLScriptElement>('script[data-sellyond-hcaptcha]') ?? document.createElement('script')
        if (!script.src) {
          script.src = 'https://js.hcaptcha.com/1/api.js?render=explicit'
          script.async = true
          script.defer = true
          script.dataset.sellyondHcaptcha = 'true'
          script.addEventListener('load', mount, { once: true })
          script.addEventListener('error', () => setError('安全验证服务暂时不可用，请重试。'), { once: true })
          document.head.append(script)
        } else if (captchaWindow.hcaptcha) mount()
        else script.addEventListener('load', mount, { once: true })
      })
      .catch(() => { if (!disposed) setError('无法创建安全验证，请重试。') })
    return () => { disposed = true }
  }, [onVerified, purpose, siteKey])
  return <div className="auth-form-captcha"><div id="sellyond-hcaptcha-element"/><input type="hidden" name="captchaTicket" value={ticket ? JSON.stringify(ticket) : ''}/><input type="hidden" name="hcaptchaToken" value={token}/>{error && <p role="alert">{error}</p>}</div>
}

/** Honeypot provider is invisible to users; the signed ticket binds its server start time and intent. */
function HoneypotWidget({ purpose }: { purpose: 'registration' | 'login' | 'email' }) {
  const [ticket, setTicket] = useState<Record<string, unknown> | null>(null)
  useEffect(() => {
    let disposed = false
    void api<{ ticket: Record<string, unknown> }>(`/api/auth/captcha/challenge?purpose=${purpose}`)
      .then((challenge) => { if (!disposed) setTicket(challenge.ticket) })
      .catch(() => undefined)
    return () => { disposed = true }
  }, [purpose])
  return <div className="honeypot-field" aria-hidden="true"><label htmlFor="website">Website</label><input id="website" name="website" tabIndex={-1} autoComplete="off"/><input type="hidden" name="captchaTicket" value={ticket ? JSON.stringify(ticket) : ''}/></div>
}

function Field({ label, name, type = 'text', icon, compact = false, autoComplete, inputMode, maxLength, minLength, required = false, value, onChange, error, disabled = false }: { label: string; name: string; type?: string; icon?: 'person' | 'email' | 'shield'; compact?: boolean; autoComplete?: string; inputMode?: ComponentProps<'input'>['inputMode']; maxLength?: number; minLength?: number; required?: boolean; value?: string; onChange?: (value: string) => void; error?: string; disabled?: boolean }) {
  return <CossField className={`form-field${icon ? ' auth-field' : ''}`}><CossFieldLabel>{icon ? <span className="auth-field-label">{icon === 'email' ? <svg className="auth-mail-icon" viewBox="0 0 16 16" aria-hidden="true"><rect x="1.4" y="2.7" width="13.2" height="10.6" rx="1.7"/><path d="m2.1 4 5.9 4.4L13.9 4"/></svg> : <Icon name={icon} size={14}/>}<span>{label}</span></span> : label}</CossFieldLabel><Input size={compact ? 'compact' : icon ? 'sm' : undefined} name={name} type={type} inputMode={inputMode} autoComplete={autoComplete} maxLength={maxLength} minLength={minLength} required={required} value={value} onChange={onChange ? (event) => onChange(event.target.value) : undefined} disabled={disabled} aria-invalid={error ? true : undefined} aria-describedby={error ? `${name}-error` : undefined}/>{error && <p id={`${name}-error`} role="alert" className="text-destructive-foreground text-xs">{error}</p>}</CossField>
}

function FormField({ label, children, className = '' }: { label: string; children: ReactNode; className?: string }) {
  return <CossField className={`form-field ${className}`.trim()}><CossFieldLabel>{label}</CossFieldLabel>{children}</CossField>
}

/** 以 COSS Card 承载页面语义容器，保留原生 section 的可访问结构。 */
function Surface({ children, className = '', ...props }: ComponentProps<'section'>) {
  return <CossCard render={<section {...props}/>} className={className}>{children}</CossCard>
}

/** Badge 只转发 COSS 官方变体；调用处按分类、风险、固定或可配置语义选择。 */
function StatusBadge({ children, tone = 'outline' }: { children: ReactNode; tone?: 'outline' | 'success' | 'warning' | 'error' | 'info' | 'secondary' }) {
  return <Badge variant={tone} size="sm">{children}</Badge>
}

function FormSection({ title, children, className = '' }: { title: string; children: ReactNode; className?: string }) {
  return <Fieldset className={`page-form-group ${className}`.trim()}><FieldsetLegend>{title}</FieldsetLegend>{children}</Fieldset>
}

function EmptyState({ title, description }: { title: string; description: string }) {
  return <Empty className="empty-state"><EmptyHeader><EmptyTitle>{title}</EmptyTitle><EmptyDescription>{description}</EmptyDescription></EmptyHeader></Empty>
}

function NoOrganization({ busy, onSubmit }: { busy: boolean; onSubmit: (event: FormEvent<HTMLFormElement>) => void }) {
  return <Surface className="content-card empty-org"><span className="placeholder-mark"><Icon name="building" size={21}/></span><p className="eyebrow">组织空间</p><h1>创建你的组织</h1><p className="muted-copy">组织创建后，你将成为首位 Admin。之后可以在这里维护组织资料和成员权限。</p><form className="form-stack compact-form" onSubmit={onSubmit}><Field label="组织名称" name="name" maxLength={120} required/><ActionButton variant="default" type="submit" loading={busy}>{busy ? '正在创建…' : '创建组织'}</ActionButton></form></Surface>
}

/** 页面级标题统一承载导航层级、标题、说明和状态；样式类只由需要明确层级的页面传入。 */
function PageHeading({ eyebrow, title, description, meta, titleClassName, descriptionClassName }: { eyebrow: string; title: string; description?: string; meta?: ReactNode; titleClassName?: string; descriptionClassName?: string }) {
  return <header className="page-heading">
    <div className="page-heading-copy">
      <p className="eyebrow text-xs leading-4 font-medium text-muted-foreground">{eyebrow}</p>
      <h1 className={titleClassName}>{title}</h1>
      {description && <p className={`page-description text-sm leading-5 font-normal text-muted-foreground ${descriptionClassName ?? ''}`.trim()}>{description}</p>}
    </div>
    {meta && <div className="page-heading-meta">{meta}</div>}
  </header>
}

type BusinessCodeConfig = {
  productPrefix: string
  supplierPrefix: string
  version: number
  updatedAt: string | null
  editable: boolean
  yearMonth: string
  year: string
}

/** 业务参数反馈沿用应用级顶部 Toast，避免落入页签内容区的静态提示。 */
function notifyBusinessParameters(message: string, type: 'success' | 'error') {
  toastManager.add({
    title: type === 'success' ? message : '业务参数操作失败',
    description: type === 'error' ? message : undefined,
    type,
    timeout: 3_600,
    priority: type === 'error' ? 'high' : 'low',
  })
}

/** 编码段采用 COSS Badge 表示语义，等宽字体仅用于规则值。 */
function BusinessCodeSegment({ label, value, tone }: { label: string; value: string; tone: 'info' | 'success' | 'warning' | 'outline' }) {
  return <span className="business-code-segment"><Badge variant={tone}>{label}</Badge><code>{value}</code></span>
}

/** 每一列固定标题、值和辅助说明的垂直轨道，保持商品与供应商行对齐。 */
function BusinessCodeDetail({ title, description, children }: { title: string; description: string; children: ReactNode }) {
  return <div className="business-code-detail"><span className="business-code-detail-title">{title}</span><div className="business-code-detail-content">{children}</div><small className="business-code-note">{description}</small></div>
}

/** 正式业务参数页只读写服务端组织规则，不复用 UI 原型的浏览器存储。 */
function BusinessParametersPage({ organizationId, canEdit, setupIncomplete, onNotice, onCompleted }: { organizationId: string; canEdit: boolean; setupIncomplete: boolean; onNotice: (message: string, type: 'success' | 'error') => void; onCompleted: () => Promise<boolean> }) {
  const [config, setConfig] = useState<BusinessCodeConfig | null>(null)
  const [productPrefix, setProductPrefix] = useState('PD')
  const [supplierPrefix, setSupplierPrefix] = useState('SP')
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [loadFailed, setLoadFailed] = useState(false)
  const [dirty, setDirty] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    setLoadFailed(false)
    try {
      const result = await api<{ config: BusinessCodeConfig }>(`/api/organizations/${organizationId}/business-parameters/codes`)
      setConfig(result.config)
      setProductPrefix(result.config.productPrefix)
      setSupplierPrefix(result.config.supplierPrefix)
      setDirty(false)
    } catch (error) {
      setLoadFailed(true)
      onNotice(humanError(error), 'error')
    } finally {
      setLoading(false)
    }
  }, [organizationId, onNotice])

  useEffect(() => {
    const timer = window.setTimeout(() => { void load() }, 0)
    return () => window.clearTimeout(timer)
  }, [load])

  const save = async () => {
    if (!config || !canEdit || saving) return
    if (productPrefix === config.productPrefix && supplierPrefix === config.supplierPrefix) {
      setDirty(false)
      return
    }
    if (!/^[A-Z]{2,8}$/.test(productPrefix) || !/^[A-Z]{2,8}$/.test(supplierPrefix)) {
      onNotice('编码前缀需要 2–8 位大写英文字母。', 'error')
      return
    }
    setSaving(true)
    try {
      const result = await api<{ config: Pick<BusinessCodeConfig, 'productPrefix' | 'supplierPrefix' | 'version' | 'updatedAt'> }>(
        `/api/organizations/${organizationId}/business-parameters/codes`,
        { method: 'PUT', body: JSON.stringify({ productPrefix, supplierPrefix, version: config.version }) },
      )
      setConfig((current) => current ? { ...current, ...result.config } : current)
      setDirty(false)
      onNotice('业务参数已保存。', 'success')
      await onCompleted()
    } catch (error) {
      onNotice(error instanceof Error && error.message === 'business_parameters_version_conflict'
        ? '配置已被其他成员修改，请重新读取后再保存。'
        : humanError(error), 'error')
    } finally {
      setSaving(false)
    }
  }

  const yearMonth = config?.yearMonth || 'YYYYMM'
  const year = config?.year || 'YYYY'
  const productCodeExample = `${productPrefix || 'PD'}${yearMonth}0001`
  const supplierCodeExample = `${supplierPrefix || 'SP'}${year}000001`
  const updatePrefix = (value: string, setter: (next: string) => void) => {
    setter(value.toUpperCase().replace(/[^A-Z]/g, '').slice(0, 8))
    setDirty(true)
  }
  return <Surface className="content-card page-card business-parameters-page" data-testid="business-parameters-page">
    {setupIncomplete && <Alert variant="info" role="status" className="inline-note"><AlertDescription>保存当前业务参数，或确认使用默认配置，即可完成此初始化步骤。</AlertDescription></Alert>}
    {loading ? <LoadingStatus>正在读取业务参数…</LoadingStatus> : loadFailed ? <div className="business-parameters-load-error"><p>业务参数暂时无法读取。</p><ActionButton size="compact" type="button" onClick={() => void load()}>重新读取</ActionButton></div> : config && <>
      <CossCard render={<section aria-labelledby="business-code-title"/>} className="business-parameters-card">
        <CardHeader><CardTitle render={<h2 id="business-code-title"/>}>主数据编码规则</CardTitle><CardDescription className="business-code-note">编码用于组织内唯一识别主数据。已分配编码不可编辑、不可复用；变更规则只应用于新建记录。</CardDescription></CardHeader>
        <CardPanel className="business-parameters-panel">
          <div className="business-code-row">
            <BusinessCodeDetail title="商品编码前缀" description="2–8 位大写字母，变更仅影响新商品"><Input size="compact" className="business-prefix-input" aria-label="商品编码前缀" value={productPrefix} maxLength={8} disabled={!canEdit || !config.editable} onChange={(event) => updatePrefix(event.target.value, setProductPrefix)}/></BusinessCodeDetail>
            <BusinessCodeDetail title="商品编码结构" description="按组织和服务端年月递增，序号由服务端分配。"><div className="business-code-structure"><BusinessCodeSegment label="固定前缀" value={productPrefix || 'PD'} tone="info"/><span aria-hidden="true">+</span><BusinessCodeSegment label="服务端年月" value="YYYYMM" tone="success"/><span aria-hidden="true">+</span><BusinessCodeSegment label="月序号" value="4 位数字" tone="warning"/></div></BusinessCodeDetail>
            <BusinessCodeDetail title="商品编码示例" description="预览不占用序号。"><code>{productCodeExample}</code></BusinessCodeDetail>
          </div>
          <div className="business-code-row business-code-row-separated">
            <BusinessCodeDetail title="供应商编码前缀" description="2–8 位大写字母，变更仅影响新供应商"><Input size="compact" className="business-prefix-input" aria-label="供应商编码前缀" value={supplierPrefix} maxLength={8} disabled={!canEdit || !config.editable} onChange={(event) => updatePrefix(event.target.value, setSupplierPrefix)}/></BusinessCodeDetail>
            <BusinessCodeDetail title="供应商编码结构" description="按组织和服务端年份递增，新年度从 000001 开始。"><div className="business-code-structure"><BusinessCodeSegment label="固定前缀" value={supplierPrefix || 'SP'} tone="info"/><span aria-hidden="true">+</span><BusinessCodeSegment label="服务端年份" value="YYYY" tone="success"/><span aria-hidden="true">+</span><BusinessCodeSegment label="年度序号" value="6 位数字" tone="warning"/></div></BusinessCodeDetail>
            <BusinessCodeDetail title="供应商编码示例" description="序号宽度固定为 6 位。"><code>{supplierCodeExample}</code></BusinessCodeDetail>
          </div>
          <section className="business-sku-section"><h2>SKU / 变体</h2><p className="business-code-note">按商品独立计数</p><div className="business-code-row business-sku-row">
            <BusinessCodeDetail title="编码组成" description="所属商品编码变化只影响新建商品。"><div className="business-code-structure"><BusinessCodeSegment label="所属商品编码" value={productCodeExample} tone="info"/><span aria-hidden="true">+</span><BusinessCodeSegment label="分隔符" value="-" tone="outline"/><span aria-hidden="true">+</span><BusinessCodeSegment label="商品内序号" value="1、2、3…" tone="success"/></div></BusinessCodeDetail>
            <BusinessCodeDetail title="序号规则" description="序号在每个商品内分别计算。"><span>从 1 开始递增，不另行消耗商品编码序列。</span></BusinessCodeDetail>
            <BusinessCodeDetail title="编码示例" description="SKU 示例仅说明编码结构。"><div className="business-sku-examples"><code>{productCodeExample}-1</code><code>{productCodeExample}-2</code></div></BusinessCodeDetail>
          </div></section>
        </CardPanel>
      </CossCard>
      <CossCard render={<section aria-labelledby="business-future-title"/>} className="business-parameters-card">
        <CardHeader><div className="business-future-heading"><CardTitle id="business-future-title">后续业务参数</CardTitle><Badge variant="secondary">当前未启用</Badge></div><CardDescription className="business-code-note">以下设置需要对应的业务单据与流程后再定义，不影响商品和供应商主数据编码。</CardDescription></CardHeader>
        <CardPanel className="business-future-panel"><section><strong>单据编号规则</strong><Badge variant="outline">业务单据</Badge><p className="business-code-note">用于采购单、收货单、库存调整单等流程记录的编号，方便查找、追踪和审计。它与商品编码、供应商编码分开计数，也不决定 SKU 编码。</p></section><section><strong>库存控制</strong><Badge variant="outline">库存业务</Badge><p className="business-code-note">用于库存上下限、预警阈值等库存流程参数。当前没有对应的可配置库存流程，因此不显示无效开关。</p></section></CardPanel>
      </CossCard>
      {!config.editable && <p className="business-code-note">当前规则仅供查看。只有具备组织设置管理权限的成员可以修改。</p>}
    </>}
    <div className="business-parameters-toolbar"><ActionButton size="compact" type="button" variant="default" loading={saving} disabled={!config || !canEdit || !config.editable || !dirty || saving} onClick={() => void save()}>{saving ? '保存中…' : '保存配置'}</ActionButton>{setupIncomplete && !dirty && config && <ActionButton size="compact" type="button" variant="outline" disabled={!canEdit || saving} onClick={() => void onCompleted()}>确认使用默认配置并返回工作台</ActionButton>}</div>
  </Surface>
}

function OrganizationPage({ organization, canEdit, setupIncomplete, busy, onSave }: { organization: Organization; canEdit: boolean; setupIncomplete: boolean; busy: boolean; onSave: (patch: Record<string, string | null>) => Promise<void> }) {
  const [name, setName] = useState(organization.name)
  const [website, setWebsite] = useState(organization.website ?? '')
  const [websiteError, setWebsiteError] = useState('')
  const [description, setDescription] = useState(organization.description ?? '')
  return <Surface className="content-card form-card page-card"><PageHeading eyebrow="组织管理" title="组织资料" description="维护团队可见的组织基本信息。" meta={<StatusBadge tone={organization.status === 'active' ? 'success' : 'error'}>{organization.status === 'active' ? '正常使用' : '已停用'}</StatusBadge>}/>
    {setupIncomplete && <Alert variant="info" role="status" className="inline-note"><AlertDescription>保存组织资料后将完成此初始化步骤，并返回工作台。</AlertDescription></Alert>}
    <form className="form-stack organization-form" onSubmit={(event) => {
      event.preventDefault()
      const normalizedWebsite = normalizeOrganizationWebsite(website)
      if (website.trim() && !normalizedWebsite) {
        setWebsiteError('请输入有效网址，例如 www.example.com 或 https://example.com。')
        return
      }
      setWebsiteError('')
      void onSave({ name, website: normalizedWebsite, description: description || null })
    }}>
      <FormSection title="基础信息"><div className="form-grid organization-form-grid">
        <Field compact label="组织名称" name="organizationName" value={name} onChange={setName} maxLength={120} required disabled={!canEdit}/>
        <Field compact label="官方网站" name="website" type="text" inputMode="url" value={website} onChange={(value) => { setWebsite(value); if (websiteError) setWebsiteError('') }} error={websiteError} maxLength={2048} disabled={!canEdit}/>
        <FormField label="组织说明" className="wide"><Textarea name="description" rows={4} maxLength={2000} value={description} onChange={(event) => setDescription(event.target.value)} disabled={!canEdit}/></FormField>
      </div></FormSection>
      {canEdit ? <div className="form-actions"><ActionButton size="compact" variant="default" type="submit" loading={busy}>{busy ? '保存中…' : '保存资料'}</ActionButton></div> : <p className="form-description">只有组织 Admin 可以修改组织资料。</p>}
    </form>
  </Surface>
}

function MembersPage({ members, currentUserId, canView, canEdit, busy, loading, loadError, setupIncomplete, onComplete, onRetry, onUpdate }: { members: Member[]; currentUserId: string; canView: boolean; canEdit: boolean; busy: boolean; loading: boolean; loadError: string; setupIncomplete: boolean; onComplete: () => Promise<boolean>; onRetry: () => void; onUpdate: (member: Member, patch: { role?: 'admin' | 'member'; status?: 'active' | 'inactive' }) => Promise<void> }) {
  const [pendingRoles, setPendingRoles] = useState<Record<string, 'admin' | 'member'>>({})
  const activeAdmins = members.filter((member) => member.role === 'admin' && member.status === 'active').length
  return <Surface className="content-card list-card page-card" data-testid="members-page"><PageHeading eyebrow="设置" title="成员设置" description={canEdit ? '查看成员状态并维护组织角色。' : canView ? '只读查看当前组织成员清单。' : '当前角色无权查看组织成员清单。'} meta={canView && !loading && !loadError ? <StatusBadge>{members.length} 位成员</StatusBadge> : undefined}/>
    {canView && !loading && !loadError && <div className="member-summary" role="group" aria-label="成员概况">
      <article className="member-summary-item"><span>组织成员</span><strong>{members.length}</strong></article>
      <article className="member-summary-item"><span>活跃 Admin</span><strong>{activeAdmins}<small> / 3</small></strong></article>
      <article className="member-summary-item"><span>已停用</span><strong>{members.filter((member) => member.status === 'inactive').length}</strong></article>
    </div>}
    {!canView ? <Alert variant="info" className="permission-state" role="status"><AlertDescription><strong>无权限查看成员清单</strong><p>你当前是 Member。成员清单和角色调整仅对组织 Admin 开放。</p></AlertDescription></Alert> : loading ? <LoadingStatus>正在读取成员…</LoadingStatus> : loadError ? <Alert variant="error" className="inline-note"><AlertDescription><span>{loadError}</span></AlertDescription><AlertAction><ActionButton size="compact" variant="ghost" type="button" onClick={onRetry}>重新读取</ActionButton></AlertAction></Alert> : members.length === 0 ? <EmptyState title="暂无成员" description="当前组织还没有可显示的成员记录。"/> : <div className="table-scroll" tabIndex={0} aria-label="成员清单，可横向滚动查看更多列"><Table><TableHeader><TableRow><TableHead scope="col">成员</TableHead><TableHead scope="col">角色</TableHead><TableHead scope="col">状态</TableHead><TableHead scope="col">加入时间</TableHead><TableHead scope="col"><span className="sr-only">成员操作</span></TableHead></TableRow></TableHeader><TableBody>{members.map((member) => {
      const role = pendingRoles[member.id] ?? member.role
      const self = member.user_id === currentUserId
      return <TableRow key={member.id}><TableCell><div className="member-cell"><Avatar><AvatarFallback>{(member.profile?.display_name ?? member.profile?.email ?? '成').slice(0, 1)}</AvatarFallback></Avatar><span><strong>{member.profile?.display_name ?? '未命名成员'}</strong><small>{member.profile?.email ?? '邮箱暂不可见'}</small></span></div></TableCell>
        <TableCell>{canEdit ? <AppSelect size="compact" label={`${member.profile?.display_name ?? member.profile?.email ?? '成员'}角色`} value={role} options={[{ value: 'admin', label: 'Admin' }, { value: 'member', label: 'Member' }]} onChange={(nextRole) => setPendingRoles((previous) => ({ ...previous, [member.id]: nextRole as 'admin' | 'member' }))}/> : <span>{member.role === 'admin' ? 'Admin' : 'Member'}</span>}</TableCell>
        <TableCell><StatusBadge tone={member.status === 'active' ? 'success' : 'error'}>{member.status === 'active' ? '活跃' : '已停用'}</StatusBadge></TableCell><TableCell>{new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium' }).format(new Date(member.joined_at))}</TableCell>
        <TableCell className="table-actions">{canEdit && <><ActionButton size="compact" variant="ghost" className="table-row-action" disabled={busy || role === member.role} onClick={() => void onUpdate(member, { role }).then(() => setPendingRoles((previous) => { const next = { ...previous }; delete next[member.id]; return next }))}>保存角色</ActionButton><ActionButton size="compact" variant="ghost" className="table-row-action" disabled={busy || (self && member.role === 'admin' && activeAdmins <= 1)} onClick={() => void onUpdate(member, { status: member.status === 'active' ? 'inactive' : 'active' })}>{member.status === 'active' ? '停用' : '恢复'}</ActionButton></>}</TableCell>
      </TableRow>
    })}</TableBody></Table><span className="table-scroll-hint">横向滚动查看角色、状态和操作</span></div>}
    {canView && <p className="form-description">组织须保留 1–3 名活跃 Admin。成员仅停用，不会删除历史记录；邀请与主动离开暂未开放。{!canEdit && ' 当前能力为只读查看。'}</p>}
    {setupIncomplete && canEdit && !loading && !loadError && <div className="form-actions"><ActionButton size="compact" type="button" onClick={() => void onComplete()}>确认成员设置并返回工作台</ActionButton></div>}
  </Surface>
}

/** 统一封装 COSS Select 的已知选项，供组织、角色和个人偏好字段复用。 */
function AppSelect({ label, value, options, onChange, size = 'field', disabled = false }: {
  label: string
  value: string
  options: { value: string; label: string }[]
  onChange: (value: string) => void
  size?: 'compact' | 'field'
  disabled?: boolean
}) {
  const selectedOption = options.find((option) => option.value === value) ?? null
  return <Select items={options} value={selectedOption} itemToStringValue={(option) => option?.label ?? ''} onValueChange={(option) => { if (option) onChange(option.value) }} disabled={disabled}>
    <SelectTrigger aria-label={label} size={size === 'compact' ? 'compact' : 'default'}>
      <SelectValue/>
    </SelectTrigger>
    <SelectContent>
      {options.map((option) => <SelectItem key={option.value} value={option}>{option.label}</SelectItem>)}
    </SelectContent>
  </Select>
}

const moduleLabels: Record<string, string> = {
  organization: '组织', member: '成员', audit: '审计', catalog: '主数据', purchase: '采购',
  inventory: '库存', sales: '销售', finance: '财务', integration: '集成',
}
// 固定现有模块顺序；目录以后增加模块时追加到末尾，避免已发布能力在页面中跳动。
const roleModuleOrder = ['catalog', 'member', 'audit', 'organization', 'integration', 'purchase', 'inventory', 'sales', 'finance']
const riskLabels: Record<Capability['riskLevel'], string> = {
  low: '低风险', medium: '中风险', high: '高风险', critical: '关键风险',
}

function CapabilityRow({ capability, checked, onToggle, role = 'member', dirty = false, saving = false }: {
  capability: Capability
  checked: boolean
  onToggle?: (enabled: boolean) => void
  role?: 'admin' | 'member' | 'planned'
  dirty?: boolean
  saving?: boolean
}) {
  // 角色状态只读表达，能力分类由分组标题承载，避免行内重复贴模块徽标。
  const state = role === 'admin'
    ? capability.protectedForAdmin ? '始终可用 · 不可关闭' : '固定启用'
    : role === 'planned' ? '待上线'
      : capability.assignableToMember && !capability.memberConfigurable && checked ? '固定启用'
        : !capability.assignableToMember ? '仅 Admin' : '不可配置'
  return <li className="capability-row">
    <div className="capability-copy">
      <div className="capability-title"><strong className="text-sm font-medium">{capability.name}</strong><Badge size="sm" variant={capability.riskLevel === 'low' ? 'success' : capability.riskLevel === 'medium' ? 'warning' : 'error'}>{riskLabels[capability.riskLevel]}</Badge></div>
      <p className="text-sm">{capability.description}</p>
    </div>
    {onToggle
      ? <label htmlFor={`role-member-${capability.code}`} className="capability-switch"><Switch id={`role-member-${capability.code}`} aria-label={`允许 Member：${capability.name}`} checked={checked} disabled={saving} onCheckedChange={onToggle}/><span className="capability-switch-label text-sm">{checked ? '已启用' : '未启用'}</span>{dirty && <Badge size="sm" variant="warning">待保存</Badge>}</label>
      : <span className="capability-state text-sm">{state}</span>}
  </li>
}

function RolesPage({ organizationId, canConfigure, setupIncomplete, onComplete, pendingNavigation, onDirtyChange, onCancelLeave, onConfirmLeave }: {
  organizationId: string
  canConfigure: boolean
  setupIncomplete: boolean
  onComplete: () => Promise<boolean>
  pendingNavigation: { type: 'navigate'; page: Page } | { type: 'close'; page: Page } | { type: 'logout' } | null
  onDirtyChange: (dirty: boolean) => void
  onCancelLeave: () => void
  onConfirmLeave: () => void
}) {
  const [config, setConfig] = useState<RoleCapabilityConfig | null>(null)
  // 角色页签、筛选和编辑草稿统一放在页面级，切换隐藏面板时仍保留全部输入。
  const [activeRoleTab, setActiveRoleTab] = useState<'member' | 'admin'>('member')
  const [memberFilter, setMemberFilter] = useState<'all' | 'configurable'>('all')
  const [draftEnabledByCode, setDraftEnabledByCode] = useState<Record<string, boolean>>({})
  const [changeReason, setChangeReason] = useState('')
  const [reasonTouched, setReasonTouched] = useState(false)
  const [loading, setLoading] = useState(canConfigure)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<{ type: 'load' | 'permission' | 'save' | 'validation'; message: string } | null>(null)
  const [notice, setNotice] = useState('')
  const [discardDialogOpen, setDiscardDialogOpen] = useState(false)
  const [plannedOpen, setPlannedOpen] = useState(false)
  const [errorFocusRequest, setErrorFocusRequest] = useState(0)
  const [returnToMemberRequest, setReturnToMemberRequest] = useState(false)
  const [memberSaveVisible, setMemberSaveVisible] = useState(false)
  const requestRef = useRef(0)
  const memberSaveRef = useRef<HTMLFormElement | null>(null)

  const applyConfig = useCallback((next: RoleCapabilityConfig) => {
    setConfig(next)
    const member = next.roles.find((group) => group.role === 'member')
    setDraftEnabledByCode(Object.fromEntries((member?.capabilities ?? []).filter((capability) => capability.status === 'active' && capability.configurable && capability.assignableToMember && capability.memberConfigurable)
      .map((capability) => [capability.code, capability.enabled])))
  }, [])

  const resetDraft = useCallback(() => {
    if (!config) return
    const member = config.roles.find((group) => group.role === 'member')
    setDraftEnabledByCode(Object.fromEntries((member?.capabilities ?? []).filter((capability) => capability.status === 'active' && capability.configurable && capability.assignableToMember && capability.memberConfigurable)
      .map((capability) => [capability.code, capability.enabled])))
    setChangeReason('')
    setReasonTouched(false)
    setError(null)
    setNotice('')
  }, [config])

  const load = useCallback(async () => {
    const requestId = ++requestRef.current
    try {
      const result = await api<{ config: RoleCapabilityConfig }>(`/api/organizations/${organizationId}/role-capabilities`)
      if (requestId === requestRef.current) {
        setError(null)
        applyConfig(result.config)
      }
    } catch (loadError) {
      if (requestId === requestRef.current) {
        setError(loadError instanceof Error && loadError.message === 'not_authorized'
          ? { type: 'permission', message: '你无法配置角色权限。只有本组织 Admin 可以调整 Member 能力；需要调整时请联系本组织 Admin。' }
          : { type: 'load', message: '暂时无法读取角色权限配置，请检查连接后重试。' })
      }
    } finally {
      if (requestId === requestRef.current) setLoading(false)
    }
  }, [organizationId, applyConfig])

  useEffect(() => {
    if (!canConfigure) return
    // 延迟到下一轮事件循环，让初始加载与首屏渲染解耦。
    const timer = window.setTimeout(() => { void load() }, 0)
    return () => window.clearTimeout(timer)
  }, [canConfigure, load])

  useEffect(() => {
    if (!errorFocusRequest || !error) return
    document.getElementById('role-error-summary')?.focus()
  }, [error, errorFocusRequest])

  useEffect(() => {
    if (!returnToMemberRequest || activeRoleTab !== 'member') return
    // 等 Member 面板完成显示后再滚动和聚焦，避免焦点留在刚隐藏的 Admin 页签。
    const frame = window.requestAnimationFrame(() => {
      memberSaveRef.current?.scrollIntoView({ behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'center' })
      document.getElementById('role-change-reason')?.focus({ preventScroll: true })
      setReturnToMemberRequest(false)
    })
    return () => window.cancelAnimationFrame(frame)
  }, [activeRoleTab, returnToMemberRequest])

  const adminGroup = config?.roles.find((group) => group.role === 'admin')
  const memberGroup = config?.roles.find((group) => group.role === 'member')
  const adminActive = adminGroup?.capabilities.filter((capability) => capability.status === 'active') ?? []
  const memberActive = memberGroup?.capabilities.filter((capability) => capability.status === 'active') ?? []
  const memberConfigurable = memberActive.filter((capability) => capability.configurable && capability.assignableToMember && capability.memberConfigurable)
  const planned = [...new Map((config?.roles.flatMap((group) => group.capabilities) ?? [])
    .filter((capability) => capability.status === 'planned').map((capability) => [capability.code, capability])).values()]
  const changes = (memberGroup?.capabilities ?? [])
    .filter((capability) => capability.status === 'active' && capability.configurable && capability.assignableToMember && capability.memberConfigurable
      && typeof draftEnabledByCode[capability.code] === 'boolean' && draftEnabledByCode[capability.code] !== capability.enabled)
    .map((capability) => ({ capability, enabled: draftEnabledByCode[capability.code] as boolean }))
  const enabledConfigurableCount = memberConfigurable.filter((capability) => draftEnabledByCode[capability.code] ?? capability.enabled).length
  const memberFixedCount = memberActive.filter((capability) => capability.assignableToMember && !capability.memberConfigurable && capability.enabled).length
  const adminProtectedCount = adminActive.filter((capability) => capability.protectedForAdmin).length
  const canSave = changes.length > 0 && changeReason.trim().length >= 3 && changeReason.length <= 500 && !saving
  const hasUnsavedChanges = changes.length > 0 || changeReason.trim().length > 0
  const reasonError = error?.type === 'validation' ? error.message
    : reasonTouched && changeReason.trim().length < 3 ? '请填写至少 3 个字符的变更原因。' : ''
  // 按模块分组并稳定排序，筛选后不存在的模块自然不会生成空分组。
  const groupByModule = (capabilities: Capability[]) => {
    const groups = capabilities.reduce<Record<string, Capability[]>>((result, capability) => {
      ;(result[capability.module] ??= []).push(capability)
      return result
    }, {})
    return Object.entries(groups).sort(([left], [right]) => {
      const leftOrder = roleModuleOrder.indexOf(left)
      const rightOrder = roleModuleOrder.indexOf(right)
      return (leftOrder < 0 ? roleModuleOrder.length : leftOrder) - (rightOrder < 0 ? roleModuleOrder.length : rightOrder)
    })
  }
  const visibleMemberCapabilities = memberFilter === 'configurable'
    ? memberActive.filter((capability) => capability.configurable && capability.assignableToMember && capability.memberConfigurable)
    : memberActive

  useEffect(() => {
    if (activeRoleTab !== 'member' || !memberSaveRef.current || changes.length === 0) {
      setMemberSaveVisible(false)
      return
    }
    const element = memberSaveRef.current
    const observer = new IntersectionObserver(([entry]) => setMemberSaveVisible(entry.isIntersecting), { threshold: 0.85 })
    observer.observe(element)
    return () => observer.disconnect()
  }, [activeRoleTab, changes.length, loading])

  if (!canConfigure || error?.type === 'permission') {
    return <Surface className="content-card list-card page-card"><PageHeading eyebrow="组织管理" title="角色与权限" titleClassName="text-2xl font-semibold" descriptionClassName="text-sm" description="设置本组织 Member 可使用的业务能力。角色固定为 Admin 和 Member；本页只配置 Member 权限，不会改变 Admin 的固定权限。"/>
      <div className="permission-state text-sm" role="status"><span className="permission-state-mark"><Icon name="shield" size={18}/></span><div><h2 className="text-base font-semibold">仅组织 Admin 可配置 Member 能力</h2><p>你无法配置角色权限。只有本组织 Admin 可以调整 Member 能力；需要调整时请联系本组织 Admin。</p><p>Admin 自动拥有全部已上线能力，核心管理权限固定开启。</p></div></div>
      <div className="role-grid role-grid-readonly"><CossCard render={<article aria-labelledby="member-role-title"/>} className="role-card"><h2 id="member-role-title" className="text-base font-semibold">Member</h2><p className="text-sm">Member 可使用 Admin 已授予的组织功能；不能管理成员或配置角色权限。</p></CossCard><CossCard render={<article aria-labelledby="admin-role-title"/>} className="role-card"><h2 id="admin-role-title" className="text-base font-semibold">Admin</h2><p className="text-sm">Admin 可管理组织资料、成员与权限；核心管理能力始终开启。</p></CossCard></div>
    </Surface>
  }

  async function save(event?: FormEvent<HTMLFormElement>) {
    event?.preventDefault()
    if (!changes.length) {
      setError({ type: 'validation', message: '尚未修改任何 Member 能力。' })
      setErrorFocusRequest((previous) => previous + 1)
      return
    }
    if (changeReason.trim().length < 3 || changeReason.length > 500) {
      setError({ type: 'validation', message: changeReason.trim().length < 3 ? '请填写至少 3 个字符的变更原因。' : '变更原因不能超过 500 个字符。' })
      setReasonTouched(true)
      setErrorFocusRequest((previous) => previous + 1)
      return
    }
    setSaving(true)
    setError(null)
    setNotice('')
    try {
      const result = await api<{ config: RoleCapabilityConfig }>(
        `/api/organizations/${organizationId}/role-capabilities/member`,
        { method: 'PATCH', body: JSON.stringify({ changes: changes.map(({ capability, enabled }) => ({ capabilityCode: capability.code, enabled })), reason: changeReason }) },
      )
      applyConfig(result.config)
      setChangeReason('')
      setReasonTouched(false)
      onDirtyChange(false)
      setNotice('权限已保存。Member 将在下一次请求时按新权限访问。')
    } catch (saveError) {
      const code = saveError instanceof Error ? saveError.message : 'request_failed'
      const message = code === 'not_authorized'
        ? '当前账号已无权更改 Member 能力，请联系组织 Admin。'
        : ['capability_not_configurable', 'capability_not_assignable', 'capability_not_found', 'protected_capability'].includes(code)
          ? '此能力当前不可授予 Member，请刷新配置后重试。'
          : '保存失败，权限尚未更新。请检查连接后重试；本次选择和变更原因已保留。'
      setError({ type: 'save', message })
      setErrorFocusRequest((previous) => previous + 1)
    } finally {
      setSaving(false)
    }
  }

  function confirmDiscard() {
    resetDraft()
    onDirtyChange(false)
    setDiscardDialogOpen(false)
    if (pendingNavigation) onConfirmLeave()
  }

  return (
    <Surface className="content-card list-card page-card">
      <PageHeading
        eyebrow="组织管理"
        title="角色与权限"
        titleClassName="text-2xl font-semibold"
        descriptionClassName="text-sm"
        description="配置本组织 Member 可使用的业务能力；Admin 固定拥有全部已上线能力，变更保存后立即生效并记入审计。"
        meta={config ? <span className="text-xs text-muted-foreground tabular-nums">能力目录 v{config.catalogVersion} · 配置 v{config.configVersion}</span> : undefined}
      />
      {notice && <Alert variant="success" className="feedback" role="status"><AlertDescription><span>{notice}</span></AlertDescription></Alert>}
      {setupIncomplete && <Alert variant="info" role="status" className="inline-note"><AlertDescription>完成角色权限检查后，请点击页面底部的确认按钮返回工作台。</AlertDescription></Alert>}
      {error?.type === 'load' && <Alert variant="error" className="inline-note">
        <AlertDescription><strong>暂时无法读取角色权限</strong><p>{error.message}</p></AlertDescription>
        <AlertAction><ActionButton size="compact" variant="ghost" type="button" onClick={() => { setLoading(true); setError(null); void load() }}>重新读取</ActionButton></AlertAction>
      </Alert>}
      {loading ? <LoadingStatus>正在读取角色权限…</LoadingStatus> : config ? <>
        <Tabs value={activeRoleTab} onValueChange={(value) => setActiveRoleTab(value as 'member' | 'admin')} className="roles-tabs">
          <TabsList variant="underline" size="compact" aria-label="角色权限视图" className="roles-tabs-list">
            <TabsTab value="member">
              Member 权限配置 <span className="role-tab-count text-xs tabular-nums">({enabledConfigurableCount}/{memberConfigurable.length})</span>
              {changes.length > 0 && <Badge size="sm" variant="warning">待保存 {changes.length}</Badge>}
            </TabsTab>
            <TabsTab value="admin">
              Admin 固定权限 <span className="role-tab-count text-xs tabular-nums">({adminActive.length})</span>
            </TabsTab>
          </TabsList>
          <TabsPanel value="member" keepMounted className="roles-tab-panel">
            <CossCard render={<article aria-labelledby="member-role-title"/>} className="role-card">
              <CardHeader className="role-card-header">
                <div className="role-card-title-line">
                  <CardTitle render={<h2 id="member-role-title"/>} className="text-base">Member（组织成员）</CardTitle>
                  <Badge variant="secondary">可配置</Badge>
                </div>
                <CardDescription className="text-sm tabular-nums">
                  已授予 {enabledConfigurableCount} / {memberConfigurable.length} 项可配置能力 · 另有 {memberFixedCount} 项基础能力固定启用 · 不能管理成员或修改角色权限。
                  {changes.length > 0 && ` · 待保存 ${changes.length} 项`}
                </CardDescription>
              </CardHeader>
              <CardPanel>
                <div className="capability-filter-bar">
                  <SegmentedControl size="sm" role="group" aria-label="Member 能力筛选">
                    <SegmentedControlItem aria-pressed={memberFilter === 'all'} data-checked={memberFilter === 'all' ? 'true' : undefined} onClick={() => setMemberFilter('all')}>
                      全部能力（{memberActive.length}）
                    </SegmentedControlItem>
                    <SegmentedControlItem aria-pressed={memberFilter === 'configurable'} data-checked={memberFilter === 'configurable' ? 'true' : undefined} onClick={() => setMemberFilter('configurable')}>
                      仅可配置（{memberConfigurable.length}）
                    </SegmentedControlItem>
                  </SegmentedControl>
                  <span className="text-xs text-muted-foreground">仅标注开关的能力可由组织 Admin 调整。</span>
                </div>
                <div className="capability-groups">
                  {groupByModule(visibleMemberCapabilities).map(([module, capabilities]) => <section key={module} className="capability-group" aria-labelledby={`member-group-${module}`}>
                    <h3 id={`member-group-${module}`} className="capability-module-heading text-xs font-medium text-muted-foreground">{moduleLabels[module] ?? module}</h3>
                    <ul className="capability-list">{capabilities.map((capability) => {
                      const configurable = capability.configurable && capability.assignableToMember && capability.memberConfigurable
                      const checked = draftEnabledByCode[capability.code] ?? capability.enabled
                      return <CapabilityRow
                        key={capability.code}
                        capability={capability}
                        checked={checked}
                        dirty={changes.some((change) => change.capability.code === capability.code)}
                        saving={saving}
                        onToggle={configurable ? (enabled) => {
                          const nextDraft = { ...draftEnabledByCode, [capability.code]: enabled }
                          setError(null)
                          setNotice('')
                          setDraftEnabledByCode(nextDraft)
                          onDirtyChange(changeReason.trim().length > 0 || memberConfigurable.some((item) => nextDraft[item.code] !== item.enabled))
                        } : undefined}
                      />
                    })}</ul>
                  </section>)}
                </div>
                {visibleMemberCapabilities.length === 0 && <p className="text-sm text-muted-foreground">当前筛选下暂无可配置能力项。</p>}
              </CardPanel>
            </CossCard>
            <CossCard render={<form ref={memberSaveRef} onSubmit={(event) => void save(event)} noValidate/>} className="capability-save">
              <div className="capability-save-heading">
                <h2 className="text-base font-semibold">保存权限变更</h2>
                <p className="text-sm">{changes.length ? `已修改 ${changes.length} 项` : '尚未修改任何能力。'}</p>
              </div>
              {changes.length > 0 && <ul className="capability-change-list text-sm" aria-label="待保存的权限变化">
                {changes.map(({ capability, enabled }) => <li key={capability.code}>{capability.name}：{enabled ? '未授予 → 已授予' : '已授予 → 未授予'}</li>)}
              </ul>}
              {error && error.type !== 'load' && <div id="role-error-summary" className="role-error-summary" role="group" tabIndex={-1} aria-labelledby="role-error-summary-title">
                <Alert variant="error"><AlertDescription>
                  <h3 id="role-error-summary-title">请检查后重试</h3>
                  <p>{error.message}</p>
                  {reasonError && <a href="#role-change-reason">查看变更原因</a>}
                </AlertDescription></Alert>
              </div>}
              <CossField className="form-field capability-reason-field">
                <CossFieldLabel htmlFor="role-change-reason" className="text-sm">变更原因（必填）</CossFieldLabel>
                <Textarea
                  id="role-change-reason"
                  name="reason"
                  value={changeReason}
                  onChange={(event) => {
                    const nextReason = event.target.value
                    setChangeReason(nextReason)
                    setError(null)
                    setNotice('')
                    onDirtyChange(nextReason.trim().length > 0 || changes.length > 0)
                  }}
                  onBlur={() => setReasonTouched(true)}
                  maxLength={500}
                  minLength={3}
                  aria-invalid={Boolean(reasonError)}
                  aria-describedby={reasonError ? 'role-change-reason-help role-change-reason-error' : 'role-change-reason-help'}
                  placeholder="例如：为运营成员开放成员清单查看权限。"
                  required
                />
                <p id="role-change-reason-help" className="form-description text-xs text-muted-foreground">
                  此原因会与操作者、变更前后值和时间一并记录到组织审计中。填写 3–500 字。
                  <span className="reason-count tabular-nums">{changeReason.trim().length} / 500</span>
                </p>
                {reasonError && <p id="role-change-reason-error" role="alert" className="text-destructive-foreground text-xs">{reasonError}</p>}
              </CossField>
              <div className="capability-save-actions">
                <ActionButton size="compact" type="button" variant="outline" disabled={saving || !hasUnsavedChanges} onClick={() => setDiscardDialogOpen(true)}>放弃更改</ActionButton>
                <ActionButton size="compact" id="role-save-button" variant="default" type="button" loading={saving} disabled={!canSave} onClick={() => void save()}>
                  {saving ? '正在保存…' : '保存权限变更'}
                </ActionButton>
              </div>
            </CossCard>
          </TabsPanel>
          <TabsPanel value="admin" keepMounted className="roles-tab-panel">
            <CossCard render={<article aria-labelledby="admin-role-title"/>} className="role-card">
              <CardHeader className="role-card-header">
                <div className="role-card-title-line">
                  <CardTitle render={<h2 id="admin-role-title"/>} className="text-base">Admin（组织管理员）</CardTitle>
                  <Badge variant="info">固定权限</Badge>
                </div>
                <CardDescription className="text-sm tabular-nums">
                  固定启用全部 {adminActive.length} 项已上线能力（其中 {adminProtectedCount} 项核心管理权限不可关闭）· 每组织须保留 1–3 名活跃 Admin。
                </CardDescription>
              </CardHeader>
              <CardPanel><div className="capability-groups">
                {groupByModule(adminActive).map(([module, capabilities]) => <section key={module} className="capability-group" aria-labelledby={`admin-group-${module}`}>
                  <h3 id={`admin-group-${module}`} className="capability-module-heading text-xs font-medium text-muted-foreground">{moduleLabels[module] ?? module}</h3>
                  <ul className="capability-list">{capabilities.map((capability) => <CapabilityRow key={capability.code} capability={capability} checked={true} role="admin"/>)}</ul>
                </section>)}
              </div></CardPanel>
            </CossCard>
          </TabsPanel>
        </Tabs>
        {setupIncomplete && <div className="form-actions"><ActionButton size="compact" type="button" disabled={saving || changes.length > 0} onClick={() => void onComplete()}>确认默认权限并返回工作台</ActionButton>{changes.length > 0 && <span className="form-description">请先保存或撤销待保存的权限变更。</span>}</div>}
        {planned.length > 0 && <Collapsible open={plannedOpen} onOpenChange={setPlannedOpen} className="planned-capabilities">
          <CossCard>
            <CollapsibleTrigger className="planned-trigger">
              <span>
                <strong className="text-sm">暂未开放的能力（{planned.length}）</strong>
                <small className="text-xs text-muted-foreground">对应业务模块尚未上线，当前对 Admin 与 Member 均未开放，不可授权。</small>
              </span>
              <span className="text-sm">{plannedOpen ? '收起' : '展开查看'}</span>
            </CollapsibleTrigger>
            <CollapsiblePanel className="planned-panel">
              <ul className="capability-list">{groupByModule(planned).flatMap(([, capabilities]) => capabilities.map((capability) => <li className="capability-row" key={capability.code}>
                <div className="capability-copy"><strong className="text-sm font-medium">{capability.name}</strong><p className="text-sm">{capability.description}</p></div>
                <span className="capability-state text-sm">待上线</span>
              </li>))}</ul>
            </CollapsiblePanel>
          </CossCard>
        </Collapsible>}
        {changes.length > 0 && (activeRoleTab === 'admin' || !memberSaveVisible) && <CossCard className="role-sticky-reminder" role="status">
          <p className="text-sm">{activeRoleTab === 'admin' ? `Member 有 ${changes.length} 项权限变更尚未保存` : `待保存 ${changes.length} 项 Member 权限变更`}</p>
          {activeRoleTab === 'admin'
            ? <ActionButton size="compact" type="button" variant="default" onClick={() => { setActiveRoleTab('member'); setReturnToMemberRequest(true) }}>返回 Member 并保存</ActionButton>
            : <ActionButton size="compact" type="button" variant="default" onClick={() => {
              memberSaveRef.current?.scrollIntoView({ behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'center' })
              document.getElementById('role-change-reason')?.focus()
            }}>填写原因并保存</ActionButton>}
          <ActionButton size="compact" type="button" variant="outline" onClick={() => setDiscardDialogOpen(true)}>放弃更改</ActionButton>
        </CossCard>}
        <AlertDialog open={discardDialogOpen || Boolean(pendingNavigation)} onOpenChange={(open) => { if (!open) { setDiscardDialogOpen(false); onCancelLeave() } }}>
          <AlertDialogPopup>
            <AlertDialogHeader><AlertDialogTitle>放弃未保存的更改？</AlertDialogTitle><AlertDialogDescription>当前 Member 能力选择和变更原因尚未保存。</AlertDialogDescription></AlertDialogHeader>
            <AlertDialogFooter>
              <ActionButton size="compact" type="button" variant="outline" onClick={() => { setDiscardDialogOpen(false); onCancelLeave() }}>继续编辑</ActionButton>
              <ActionButton size="compact" type="button" variant="default" onClick={confirmDiscard}>放弃更改</ActionButton>
            </AlertDialogFooter>
          </AlertDialogPopup>
        </AlertDialog>
      </> : !error ? <LoadingStatus>正在读取角色权限…</LoadingStatus> : null}
    </Surface>
  )
}

function CatalogPage({ organizationId, canRead, canEdit, initialTab }: { organizationId: string; canRead: boolean; canEdit: boolean; initialTab: 'products' | 'suppliers' }) {
  const [tab, setTab] = useState<'products' | 'suppliers' | 'import'>(initialTab)
  const [suppliers, setSuppliers] = useState<Supplier[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [saving, setSaving] = useState(false)
  const [supplierForm, setSupplierForm] = useState({ name: '', homepageUrl: '' })
  const [importForm, setImportForm] = useState({ dataDomain: 'products' as 'products' | 'suppliers', fileName: '', content: '' })

  const load = useCallback(async () => {
    setLoading(true); setError('')
    try {
      const supplierResult = await api<{ suppliers: Supplier[] }>(`/api/organizations/${organizationId}/suppliers`)
      setSuppliers(supplierResult.suppliers)
    } catch (loadError) {
      setError(humanError(loadError))
    } finally {
      setLoading(false)
    }
  }, [organizationId])

  useEffect(() => {
    if (!canRead) return
    const timer = window.setTimeout(() => { void load() }, 0)
    return () => window.clearTimeout(timer)
  }, [canRead, load])

  if (!canRead) {
    return <Surface className="content-card list-card"><div className="section-heading"><div><p className="eyebrow">进销存</p><h1>商品主数据</h1></div></div>
      <div className="permission-state" role="status"><span className="permission-state-mark"><Icon name="shield" size={18}/></span><div><h2>无权限查看主数据</h2><p>需要 catalog.view 能力；请联系组织 Admin 开启。</p></div></div>
    </Surface>
  }

  async function createSupplier(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setSaving(true); setError(''); setNotice('')
    try {
      const result = await api<{ bundle: { supplier: Supplier } }>(
        `/api/organizations/${organizationId}/suppliers`,
        { method: 'POST', body: JSON.stringify({ name: supplierForm.name, homepageUrl: supplierForm.homepageUrl }) },
      )
      // API 响应将供应商放在 bundle.supplier 下，成功提示使用与表格相同的编码字段。
      setNotice(`已创建供应商 ${result.bundle.supplier.supplier_code}`)
      setSupplierForm({ name: '', homepageUrl: '' })
      await load()
    } catch (createError) { setError(humanError(createError)) }
    finally { setSaving(false) }
  }

  async function importCsv(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setSaving(true); setError(''); setNotice('')
    try {
      const result = await api<{ result: { successCount: number; failedCount: number; failedRows: Array<{ rowNumber: number; code: string }> } }>(
        `/api/organizations/${organizationId}/catalog/import`,
        { method: 'POST', body: JSON.stringify(importForm) },
      )
      const rowErrors = result.result.failedRows.map(({ rowNumber, code }) => `第 ${rowNumber} 行：${humanError(new Error(code))}`).join('；')
      setNotice(`导入完成：成功 ${result.result.successCount} 行，失败 ${result.result.failedCount} 行${rowErrors ? `。${rowErrors}` : ''}`)
      await load()
    } catch (importError) { setError(humanError(importError)) }
    finally { setSaving(false) }
  }

  return <section className="catalog-page"><h1 className={tab === 'products' ? 'sr-only' : 'mb-4'}>{initialTab === 'suppliers' ? '供应商主数据' : '商品主数据'}</h1>
    {notice && <Alert variant="success" className="feedback"><AlertDescription><span>{notice}</span></AlertDescription><AlertAction><ActionButton variant="ghost" size="icon-xs" type="button" aria-label="关闭提示" onClick={() => setNotice('')}><span aria-hidden="true">×</span></ActionButton></AlertAction></Alert>}
    {error && <Alert variant="error" className="inline-note"><AlertDescription><span>{error}</span></AlertDescription><AlertAction><ActionButton variant="ghost" size="xs" type="button" onClick={() => void load()}>重新读取</ActionButton></AlertAction></Alert>}
    {tab === 'import' && <ActionButton variant="outline" onClick={() => setTab(initialTab)}>返回{initialTab === 'products' ? '商品主数据' : '供应商主数据'}</ActionButton>}
    {loading ? <LoadingStatus>正在读取主数据…</LoadingStatus> : tab === 'products' ? <Suspense fallback={<LoadingStatus>正在加载商品档案…</LoadingStatus>}><ProductMasterDataFeature organizationId={organizationId} canRead={canRead} canEdit={canEdit} onImport={() => setTab('import')}/></Suspense> : tab === 'suppliers' ? <>
      {canEdit && <form className="form-grid" onSubmit={(event) => void createSupplier(event)}>
        <FormField label="供应商名称"><Input required maxLength={200} value={supplierForm.name} onChange={(event) => setSupplierForm({ ...supplierForm, name: event.target.value })}/></FormField>
        <FormField label="1688 门店链接"><Input type="url" maxLength={2048} value={supplierForm.homepageUrl} onChange={(event) => setSupplierForm({ ...supplierForm, homepageUrl: event.target.value })}/></FormField>
        <div className="form-actions"><ActionButton variant="default" type="submit" loading={saving}>{saving ? '保存中…' : '创建供应商'}</ActionButton></div>
      </form>}
      {suppliers.length === 0 ? <EmptyState title="暂无供应商" description="添加供应商后，内部编码和状态会显示在这里。"/> : <div className="table-scroll"><Table><TableHeader><TableRow><TableHead scope="col">内部编码</TableHead><TableHead scope="col">名称</TableHead><TableHead scope="col">状态</TableHead><TableHead scope="col">更新时间</TableHead></TableRow></TableHeader><TableBody>{suppliers.map((supplier) => <TableRow key={supplier.id}><TableCell><code>{supplier.supplier_code}</code></TableCell><TableCell>{supplier.name}</TableCell><TableCell>{supplier.status === 'active' ? '活跃' : '已归档'}</TableCell><TableCell>{new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium' }).format(new Date(supplier.updated_at))}</TableCell></TableRow>)}</TableBody></Table></div>}
    </> : canEdit ? <form className="form-stack" onSubmit={(event) => void importCsv(event)}>
      <FormField label="数据类型"><AppSelect label="数据类型" value={importForm.dataDomain} options={[{ value: 'products', label: '商品' }, { value: 'suppliers', label: '供应商' }]} onChange={(dataDomain) => setImportForm({ ...importForm, dataDomain: dataDomain as 'products' | 'suppliers' })}/></FormField>
      <FormField label="文件名"><Input maxLength={200} value={importForm.fileName} onChange={(event) => setImportForm({ ...importForm, fileName: event.target.value })}/></FormField>
      <FormField label="CSV 内容"><Textarea value={importForm.content} onChange={(event) => setImportForm({ ...importForm, content: event.target.value })} placeholder="name,skuName&#10;示例商品,红色 S" required/></FormField>
      <div className="form-actions"><ActionButton variant="default" type="submit" loading={saving}>{saving ? '导入中…' : '导入 CSV'}</ActionButton></div>
      <p className="form-description">CSV 是辅助入口；重复 `sourceKey` 会跳过，不会重复创建商品或供应商。</p>
    </form> : <p className="muted-copy">当前能力为只读查看，不能导入数据。</p>}
  </section>
}

function PersonalSettings({ profile, settings, busy, onSave }: { profile: Profile | null; settings: UserSettings; busy: boolean; onSave: (displayName: string, preferences: Record<string, unknown>) => Promise<void> }) {
  const [displayName, setDisplayName] = useState(profile?.display_name ?? '')
  const [startPage, setStartPage] = useState(typeof settings.preferences.startPage === 'string' ? settings.preferences.startPage : 'workbench')
  return <Surface className="content-card form-card page-card"><PageHeading eyebrow="个人账户" title="个人设置" description="管理个人资料与界面偏好。"/><form className="form-stack settings-form" onSubmit={(event) => { event.preventDefault(); void onSave(displayName.trim(), { ...settings.preferences, startPage }) }}>
    <FormSection title="个人资料"><div className="form-grid settings-profile-grid">
      <Field compact label="显示名称" name="displayName" value={displayName} onChange={setDisplayName} maxLength={80} required/>
      <Field compact label="登录邮箱" name="email" type="email" value={profile?.email ?? ''} disabled/>
    </div></FormSection>
    <FormSection title="界面偏好"><FormField label="登录后的默认页面"><AppSelect size="compact" label="登录后的默认页面" value={startPage} options={[{ value: 'workbench', label: '工作台' }, { value: 'organization', label: '组织资料' }, { value: 'members', label: '成员' }, { value: 'roles', label: '角色与权限' }]} onChange={setStartPage}/><small className="form-description">下次登录后会直接打开选择的页面。</small></FormField></FormSection>
    <div className="form-actions"><ActionButton size="compact" variant="default" type="submit" loading={busy}>{busy ? '保存中…' : '保存设置'}</ActionButton></div>
  </form></Surface>
}
