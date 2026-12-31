import { useEffect, useRef, useState, type ComponentProps, type MouseEvent, type ReactNode } from 'react'
import { Alert, AlertAction, AlertDescription } from '@/components/ui/alert'
import { Avatar, AvatarFallback } from '@/components/ui/avatar'
import { Button } from '@/components/ui/button'
import { Menu, MenuGroup, MenuGroupLabel, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from '@/components/ui/menu'
import { Sidebar, SidebarMenuButton, SidebarProvider } from '@/components/ui/sidebar'
import { Tabs, TabsList, TabsTab } from '@/components/ui/tabs'
import { AppIcon, type AppIconName } from './AppIcon'
import { isDesktopRuntime } from '@/lib/ipc-client'
import type { AppPage, ShellOrganization, ShellProfile, ShellUser } from './types'
import './app-shell.css'

const pageLabels: Record<AppPage, string> = {
  workbench: '工作台', organization: '组织资料', members: '成员设置', roles: '角色与权限',
  catalog: '商品主数据', suppliers: '供应商主数据', channels: '门店主数据', 'procurement-orders': '采购单据', 'ozon-online-products': '在线商品', 'ozon-orders': '订单管理', 'ozon-keywords': '关键词分析', business: '业务参数', settings: '个人设置', 'desktop-settings': '桌面设置',
}
const pageSections: Record<AppPage, string> = {
  workbench: '工作台', catalog: '主数据管理', suppliers: '主数据管理', channels: '主数据管理', 'procurement-orders': '采购管理', 'ozon-online-products': 'OZON', 'ozon-orders': 'OZON', 'ozon-keywords': 'OZON',
  organization: '设置', business: '设置', members: '设置', roles: '设置', settings: '个人账户', 'desktop-settings': '桌面应用',
}

/** 仅把 COSS 按钮的默认变体显式设为正式外壳当前使用的 outline。 */
function ActionButton({ variant = 'outline', ...props }: ComponentProps<typeof Button>) {
  return <Button variant={variant} {...props}/>
}

type AppShellProps = {
  page: AppPage
  openPages: AppPage[]
  organization: ShellOrganization | null
  user: ShellUser
  profile: ShellProfile
  canViewCatalog: boolean
  canViewOrders: boolean
  canViewKeywords: boolean
  canViewProcurement: boolean
  busy: boolean
  notice: string
  deploymentLabel: string
  deploymentSha: string
  developmentBuild: boolean
  onNavigate: (page: AppPage) => void
  onClosePage: (page: AppPage) => void
  onSignOut: () => void
  onDismissNotice: () => void
  platform?: {
    page: 'registrations' | 'invites' | 'registration-settings' | 'order-sync'
    userEmail: string
    onNavigate: (page: 'registrations' | 'invites' | 'registration-settings' | 'order-sync') => void
  }
  children: ReactNode
}

const platformLabels = {
  registrations: ['注册审核', '用户管理'],
  invites: ['邀请码', '用户管理'],
  'registration-settings': ['注册设置', '系统设置'],
  'order-sync': ['订单自动同步', '系统设置'],
} as const

/**
 * 正式应用壳：集中管理原型中的侧栏、面包屑、个人菜单、页签与移动抽屉。
 * 页面路由、组织权限和数据写入仍由 App 负责并通过窄 props 传入。
 */
export function AppShell({
  page, openPages, organization, user, profile, canViewCatalog, canViewOrders, canViewKeywords, canViewProcurement, busy, notice,
  deploymentLabel, deploymentSha, developmentBuild, onNavigate, onClosePage, onSignOut, onDismissNotice, children,
  platform,
}: AppShellProps) {
  const [catalogOpen, setCatalogOpen] = useState(false)
  const [procurementOpen, setProcurementOpen] = useState(page === 'procurement-orders')
  const [ozonOpen, setOzonOpen] = useState(page === 'ozon-online-products' || page === 'ozon-orders' || page === 'ozon-keywords')
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [profileOpen, setProfileOpen] = useState(false)
  const [collapsed, setCollapsed] = useState(false)
  const [isMobileViewport, setIsMobileViewport] = useState(() => window.matchMedia('(max-width: 850px)').matches)
  const [mobileOpen, setMobileOpen] = useState(false)
  const sidebarRef = useRef<HTMLDivElement>(null)
  const mobileMenuButtonRef = useRef<HTMLButtonElement>(null)
  const mobileDrawerOpen = isMobileViewport && mobileOpen
  const canOpenOrganizationSettings = Boolean(organization)
  const desktopRuntime = isDesktopRuntime()
  const desktopDevBuild = __APP_CHANNEL__ === 'dev' || __TAURI_IDENTIFIER__.endsWith('.dev')
  const desktopBuildSha = __APP_COMMIT_SHA__ === 'unknown' ? 'unknown' : __APP_COMMIT_SHA__.slice(0, 7)

  useEffect(() => {
    if (page !== 'procurement-orders') return
    const selectedTab = document.querySelector<HTMLElement>('.page-tabs-list [data-slot="tabs-tab"][aria-selected="true"]')
    selectedTab?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [page])

  /** 切到桌面视口时关闭移动抽屉，避免 aria-hidden 状态残留。 */
  useEffect(() => {
    const mediaQuery = window.matchMedia('(max-width: 850px)')
    const updateViewport = () => {
      setIsMobileViewport(mediaQuery.matches)
      if (!mediaQuery.matches) setMobileOpen(false)
    }
    updateViewport()
    mediaQuery.addEventListener('change', updateViewport)
    return () => mediaQuery.removeEventListener('change', updateViewport)
  }, [])

  /** 阻止移动抽屉打开时背景页面继续滚动。 */
  useEffect(() => {
    document.body.classList.toggle('menu-open', mobileDrawerOpen)
    return () => document.body.classList.remove('menu-open')
  }, [mobileDrawerOpen])

  /** 收起移动抽屉并把焦点送回触发按钮，保持键盘导航顺序。 */
  function closeMobileDrawer(returnFocus = true) {
    setMobileOpen(false)
    if (returnFocus) requestAnimationFrame(() => mobileMenuButtonRef.current?.focus())
  }

  /** 打开抽屉后把焦点限制在菜单内，并支持 Escape 关闭。 */
  useEffect(() => {
    if (!mobileDrawerOpen) return
    const sidebar = sidebarRef.current
    if (!sidebar) return
    const focusableSelector = 'a[href], button:not([disabled]), [tabindex]:not([tabindex="-1"])'
    const getFocusableElements = () => Array.from(sidebar.querySelectorAll<HTMLElement>(focusableSelector))
      .filter((element) => !element.closest('[hidden]') && element.getClientRects().length > 0)
    const focusFrame = requestAnimationFrame(() => getFocusableElements()[0]?.focus())
    const handleDrawerKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        closeMobileDrawer()
        return
      }
      if (event.key !== 'Tab') return
      const focusable = getFocusableElements()
      if (!focusable.length) {
        event.preventDefault()
        return
      }
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      if (event.shiftKey && (document.activeElement === first || !sidebar.contains(document.activeElement))) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && (document.activeElement === last || !sidebar.contains(document.activeElement))) {
        event.preventDefault()
        first.focus()
      }
    }
    document.addEventListener('keydown', handleDrawerKeyDown, true)
    return () => {
      cancelAnimationFrame(focusFrame)
      document.removeEventListener('keydown', handleDrawerKeyDown, true)
    }
  }, [mobileDrawerOpen])

  /** 渲染带图标的页面入口；路由状态及权限判断由调用方提供。 */
  function link(target: AppPage, icon: AppIconName, sub = false) {
    return <SidebarMenuButton size="default" render={<a href={`#${target}`} aria-current={page === target ? 'page' : undefined}/>} className={`nav-link${sub ? ' nav-link-sub' : ''}`} isActive={page === target} tooltip={pageLabels[target]} aria-label={pageLabels[target]} onClick={(event) => {
      event.preventDefault()
      setProfileOpen(false)
      setMobileOpen(false)
      onNavigate(target)
    }}><AppIcon name={icon}/><span>{pageLabels[target]}</span></SidebarMenuButton>
  }

  /** 跳转到主内容区但保留 hash 路由与当前未保存表单。 */
  function skipToMain(event: MouseEvent<HTMLAnchorElement>) {
    event.preventDefault()
    const main = document.getElementById('main')
    main?.focus()
    main?.scrollIntoView({ block: 'start' })
  }

  return <SidebarProvider className="app-sidebar-context" open={!collapsed} onOpenChange={(open) => setCollapsed(!open)}>
    <a className="skip-link sr-only focus:not-sr-only" href="#main" onClick={skipToMain}>跳转到主内容</a>
    <div className={`app${collapsed ? ' sidebar-collapsed' : ''}${isMobileViewport ? ' mobile-viewport' : ''}${mobileDrawerOpen ? ' mobile-open' : ''}`} id={platform ? 'platform-app-shell' : 'app-shell'} data-build-channel={__APP_CHANNEL__}>
      <ActionButton className="sidebar-toggle" variant="ghost" size="icon-sm" type="button" aria-label={collapsed ? '展开侧边栏' : '收起侧边栏'} title={collapsed ? '展开侧边栏' : '收起侧边栏'} aria-expanded={!collapsed} aria-controls="sidebar" onClick={() => setCollapsed(!collapsed)}><AppIcon name="sidebar" size={16}/></ActionButton>
      <Sidebar
        ref={sidebarRef}
        className="sidebar"
        data-testid="app-sidebar"
        style={isMobileViewport ? { position: 'fixed', zIndex: 30, left: 0, top: 0, width: 'min(292px, 84vw)', height: '100dvh', transform: mobileDrawerOpen ? 'none' : 'translateX(calc(-100% - 20px))', visibility: mobileDrawerOpen ? 'visible' : 'hidden', pointerEvents: mobileDrawerOpen ? 'auto' : 'none' } : undefined}
        collapsible="none"
        id="sidebar"
        aria-label="主导航"
        role={isMobileViewport ? 'dialog' : undefined}
        aria-modal={mobileDrawerOpen ? true : undefined}
        aria-hidden={isMobileViewport && !mobileOpen ? true : undefined}
        inert={isMobileViewport && !mobileOpen}
      >
        {/* 使用可见字标文本和副标题提供品牌链接名称，地球图标保持装饰语义。 */}
        <a className="brand" href={platform ? '#system/registrations' : '#workbench'} aria-label={platform ? 'SellYond 平台管理' : 'SellYond 跨境业务系统，返回工作台'} onClick={(event) => { event.preventDefault(); platform ? platform.onNavigate('registrations') : onNavigate('workbench') }}><img className="brand-mark" src={`${import.meta.env.BASE_URL}sellyond-globe-arrow.png`} alt="" aria-hidden="true" width="44" height="44"/><span className="brand-lockup"><span className="brand-wordmark" role="img" aria-label="SellYond" style={{ maskImage: `url("${import.meta.env.BASE_URL}sellyond-wordmark-transparent.png")` }}/><span className="brand-caption">{platform ? '平台管理' : '跨境业务系统'}</span></span>{!platform && <span className="sr-only">，返回工作台</span>}</a>
        <nav className="nav" aria-label="主菜单">
          {platform ? <>
            <div className="nav-group"><p className="platform-nav-heading">用户管理</p>
              {([['registrations', '注册审核', 'people'], ['invites', '邀请码', 'key']] as const).map(([target, label, icon]) => <SidebarMenuButton key={target} size="default" render={<a href={`#system/${target}`} aria-current={platform.page === target ? 'page' : undefined}/>} className="nav-link" isActive={platform.page === target} aria-label={label} onClick={(event) => { event.preventDefault(); platform.onNavigate(target); setMobileOpen(false) }}><AppIcon name={icon}/><span>{label}</span></SidebarMenuButton>)}
            </div>
            <div className="nav-group"><p className="platform-nav-heading">系统设置</p>
              {([['registration-settings', '注册设置', 'settings'], ['order-sync', '订单自动同步', 'clock']] as const).map(([target, label, icon]) => <SidebarMenuButton key={target} size="default" render={<a href={`#system/${target}`} aria-current={platform.page === target ? 'page' : undefined}/>} className="nav-link" isActive={platform.page === target} aria-label={label} onClick={(event) => { event.preventDefault(); platform.onNavigate(target); setMobileOpen(false) }}><AppIcon name={icon}/><span>{label}</span></SidebarMenuButton>)}
            </div>
          </> : <>
          {link('workbench', 'grid')}
          {canViewCatalog && <div className="nav-group">
            <SidebarMenuButton size="default" className="nav-link nav-group-toggle" type="button" aria-label="主数据管理" title="主数据管理" aria-expanded={catalogOpen} aria-controls="catalog-submenu" onClick={() => setCatalogOpen(!catalogOpen)}><AppIcon name="database"/><span>主数据管理</span><AppIcon name="chevron" className={`nav-chevron${catalogOpen ? '' : ' nav-chevron-collapsed'}`}/></SidebarMenuButton>
            <div className="nav-submenu" id="catalog-submenu" hidden={!catalogOpen}>{link('catalog', 'package', true)}{link('suppliers', 'building', true)}{!desktopRuntime && link('channels', 'store', true)}</div>
          </div>}
          {canViewProcurement && <div className="nav-group">
            <SidebarMenuButton size="default" className="nav-link nav-group-toggle" type="button" aria-label="采购管理" title="采购管理" aria-expanded={procurementOpen} aria-controls="procurement-submenu" onClick={() => setProcurementOpen(!procurementOpen)}><AppIcon name="cart"/><span>采购管理</span><AppIcon name="chevron" className={`nav-chevron${procurementOpen ? '' : ' nav-chevron-collapsed'}`}/></SidebarMenuButton>
            {/* 后续批次的关联、收货和成本页面继续挂在采购管理组内，页面路由保持各自稳定。 */}
            <div className="nav-submenu" id="procurement-submenu" hidden={!procurementOpen}>{link('procurement-orders', 'document', true)}</div>
          </div>}
          {organization && <div className="nav-group">
            <SidebarMenuButton size="default" className="nav-link nav-group-toggle" type="button" aria-label="OZON" title="OZON" aria-expanded={ozonOpen} aria-controls="ozon-submenu" onClick={() => setOzonOpen(!ozonOpen)}><AppIcon name="globe"/><span>OZON</span><AppIcon name="chevron" className={`nav-chevron${ozonOpen ? '' : ' nav-chevron-collapsed'}`}/></SidebarMenuButton>
            <div className="nav-submenu" id="ozon-submenu" hidden={!ozonOpen}>{link('ozon-online-products', 'bag', true)}{canViewOrders && link('ozon-orders', 'clipboard', true)}{canViewKeywords && link('ozon-keywords', 'chart', true)}</div>
          </div>}
          {desktopRuntime && <div className="nav-group">
            {link('desktop-settings', 'settings')}
          </div>}
          {canOpenOrganizationSettings && !desktopRuntime && <div className="nav-group">
            <SidebarMenuButton size="default" className="nav-link nav-group-toggle" type="button" aria-label="设置" title="设置" aria-expanded={settingsOpen} aria-controls="settings-submenu" onClick={() => setSettingsOpen(!settingsOpen)}><AppIcon name="sliders"/><span>设置</span><AppIcon name="chevron" className={`nav-chevron${settingsOpen ? '' : ' nav-chevron-collapsed'}`}/></SidebarMenuButton>
            <div className="nav-submenu" id="settings-submenu" hidden={!settingsOpen}>
              {link('business', 'chart', true)}{link('organization', 'landmark', true)}{link('members', 'people', true)}{link('roles', 'shield', true)}{link('desktop-settings', 'settings', true)}
            </div>
          </div>}
          </>}
        </nav>
        <div className="sidebar-footer">
          {!desktopRuntime && <div className="sidebar-version text-[0.6875rem] text-muted-foreground" data-deployment-sha={deploymentSha || 'unknown'} title={`部署提交：${deploymentSha || (developmentBuild ? 'local' : 'unknown')}`}><span className="sidebar-version-full">v0.1　{deploymentLabel}</span><span className="sidebar-version-short">{deploymentLabel === 'local' ? '' : deploymentLabel}</span></div>}
          <div className="sidebar-bottom">{platform ? <div className="sidebar-organization"><Avatar aria-hidden="true"><AvatarFallback>系</AvatarFallback></Avatar><span><strong>平台控制台</strong><small>系统级配置</small></span></div> : desktopRuntime ? <div className="sidebar-organization" data-testid="sidebar-organization"><span>{desktopDevBuild ? <button className="sidebar-build-copy" type="button" data-testid="desktop-build-copy" title={`完整提交：${__APP_COMMIT_SHA__}`} onClick={() => void navigator.clipboard?.writeText(__APP_COMMIT_SHA__)}>SellYond Dev · v{__APP_VERSION__} ({desktopBuildSha})</button> : <strong>SellYond Desktop</strong>}</span></div> : organization && <div className="sidebar-organization" data-testid="sidebar-organization"><Avatar aria-hidden="true"><AvatarFallback>{organization.name.slice(0, 1)}</AvatarFallback></Avatar><span><strong>{organization.name}</strong><small>{organization.role === 'admin' ? '组织管理员' : '组织成员'}</small></span></div>}</div>
        </div>
      </Sidebar>
      <ActionButton variant="ghost" className="backdrop" type="button" aria-label="关闭导航菜单" onClick={() => closeMobileDrawer()}/>
      <div className="main-column">
        <header className="topbar"><div className="topbar-left"><ActionButton ref={mobileMenuButtonRef} variant="outline" size="icon-lg" className="mobile-menu" type="button" aria-label={mobileDrawerOpen ? '关闭导航菜单' : '打开导航菜单'} aria-expanded={mobileDrawerOpen} aria-controls="sidebar" onClick={() => mobileDrawerOpen ? closeMobileDrawer() : setMobileOpen(true)}><AppIcon name="menu"/></ActionButton><span className="mobile-current-page font-medium" data-testid="mobile-current-page">{platform ? platformLabels[platform.page][0] : pageLabels[page]}</span><div className="crumb" data-testid="breadcrumb"><span title={platform ? '平台控制台' : organization?.name ?? '组织空间'}>{platform ? '平台控制台' : organization?.name ?? '组织空间'}</span><span className="crumb-sep">/</span><span>{platform ? platformLabels[platform.page][1] : pageSections[page]}</span><span className="crumb-sep">/</span><strong>{platform ? platformLabels[platform.page][0] : pageLabels[page]}</strong></div></div>
          <div className="top-actions">{!desktopRuntime && <Menu open={profileOpen} onOpenChange={setProfileOpen}>
            <MenuTrigger render={<ActionButton className="user-button" variant="ghost" data-testid="profile-menu-trigger"/> }>
              <Avatar aria-hidden="true"><AvatarFallback>{(profile?.display_name ?? user.email).slice(0, 1)}</AvatarFallback></Avatar>
              <span className="user-meta"><span className="user-name" title={platform ? platform.userEmail : profile?.display_name || user.email}>{platform ? platform.userEmail : profile?.display_name || user.email}</span><span className="user-role">{platform ? '系统管理员' : desktopRuntime ? '桌面应用' : organization?.role === 'admin' ? '组织管理员' : '个人账户'}</span></span>
              <span className="user-meta-sr">{platform ? platform.userEmail : profile?.display_name || user.email} {platform ? '系统管理员' : desktopRuntime ? '桌面应用' : organization?.role === 'admin' ? '组织管理员' : '个人账户'}</span>
              <span className="sr-only">{profileOpen ? '，关闭个人菜单' : '，打开个人菜单'}</span>
              <AppIcon name="chevron" className="user-chevron"/>
            </MenuTrigger>
            <MenuPopup align="end" aria-label="个人菜单">
              <MenuGroup><MenuGroupLabel>{profile?.display_name || user.email}<br/>{user.email}</MenuGroupLabel></MenuGroup>
              <MenuSeparator/>
              <MenuGroup>
                {!platform && !desktopRuntime && <MenuItem onClick={() => { setProfileOpen(false); onNavigate('settings') }}><AppIcon name="person"/><span>个人设置</span></MenuItem>}
                {!desktopRuntime && <MenuItem disabled={busy} onClick={onSignOut}><AppIcon name="logout"/><span>退出登录</span></MenuItem>}
              </MenuGroup>
            </MenuPopup>
          </Menu>}</div>
        </header>
        <main className="page" id="main" tabIndex={-1}>
          <Tabs value={page} onValueChange={(value) => { if (value in pageLabels) onNavigate(value as AppPage) }} className="page-tabs">
            {!platform && <TabsList variant="underline" size="compact" className="page-tabs-list" aria-label="已打开的功能页面">
              {openPages.map((tabPage) => <span className={`page-tab-item${openPages.length > 1 && tabPage !== 'workbench' ? ' is-closable' : ''}`} key={tabPage}>
                <TabsTab value={tabPage} title={pageLabels[tabPage]}>{pageLabels[tabPage]}</TabsTab>
                {tabPage !== 'workbench' && <ActionButton variant="ghost" size="icon-xs" className="page-tab-close" type="button" aria-label={`关闭${pageLabels[tabPage]}页签`} onClick={() => onClosePage(tabPage)}><span aria-hidden="true">×</span></ActionButton>}
              </span>)}
            </TabsList>}
            <div className="page-content-scroll" id="main-scroll" data-testid="main-content-scroll" data-slot="page-content-scroll">
              {notice && <Alert variant="success" className="feedback"><AlertDescription><span>{notice}</span></AlertDescription><AlertAction><ActionButton variant="ghost" size="icon-xs" type="button" aria-label="关闭提示" onClick={onDismissNotice}><span aria-hidden="true">×</span></ActionButton></AlertAction></Alert>}
              {children}
            </div>
          </Tabs>
        </main>
      </div>
    </div>
  </SidebarProvider>
}
