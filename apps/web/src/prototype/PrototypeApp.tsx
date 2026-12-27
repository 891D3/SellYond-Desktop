import { useEffect, useState } from 'react'
import { Avatar, AvatarFallback } from '@/components/ui/avatar'
import { Button } from '@/components/ui/button'
import { Menu, MenuGroup, MenuGroupLabel, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from '@/components/ui/menu'
import { Tabs, TabsList, TabsPanel, TabsTab } from '@/components/ui/tabs'
import { toastManager } from '@/components/ui/toast'
import { ChannelsView } from './features/channel-master-data'
import { ImportView } from './features/data-import'
import { ProductDetailDialog, ProductDialog, ProductsView } from './features/product-master-data'
import type { ProductListEntry } from './features/product-master-data'
import { BusinessSettingsPage } from './features/business'
import { MembersPage } from './features/members'
import { OrganizationSettingsPage } from './features/organization'
import { ProfileSettingsPage } from './features/profile'
import { RolesPage } from './features/roles'
import { SuppliersView } from './features/supplier-master-data'
import { WorkbenchView } from './features/workbench'
import { PrototypeDialog } from './shared/PrototypeDialogs'
import type { ModalKey, PageKey, PrototypeNotifier } from './shared/types'

const pageTitles: Record<PageKey, string> = {
  workbench: '工作台', products: '商品主数据', suppliers: '供应商主数据', channels: '店铺主数据', import: '表格导入',
  business: '业务参数', organization: '组织资料', members: '成员设置', roles: '角色与权限', profile: '个人设置',
}

type SidebarGroup = { title: string; icon: string; standalone: boolean; links: Array<{ page: PageKey; label: string }> }

// 侧栏结构以原型为准（ADR 0026）：工作台为独立入口，其余分组默认收起。
const sidebarGroups: SidebarGroup[] = [
  { title: '工作台', icon: 'fi-rr-apps', standalone: true, links: [{ page: 'workbench', label: '工作台' }] },
  { title: '主数据管理', icon: 'fi-rr-boxes', standalone: false, links: [{ page: 'products', label: '商品主数据' }, { page: 'suppliers', label: '供应商主数据' }, { page: 'channels', label: '店铺主数据' }, { page: 'import', label: '表格导入' }] },
  { title: '设置', icon: 'fi-rr-settings', standalone: false, links: [{ page: 'business', label: '业务参数' }, { page: 'organization', label: '组织资料' }, { page: 'members', label: '成员设置' }, { page: 'roles', label: '角色与权限' }] },
]

// 深链：地址栏 hash 与页面键一一对应；#settings 是 ADR 0005 保留的个人设置旧地址。
const pageKeys = Object.keys(pageTitles) as PageKey[]
const legacyHashAliases: Record<string, PageKey> = { settings: 'profile' }

/** 从地址栏 hash 解析页面键；无法识别时返回 null，由调用方决定回退页面。 */
function readPageFromHash(): PageKey | null {
  if (typeof window === 'undefined') return null
  const raw = decodeURIComponent(window.location.hash.replace(/^#\/?/, '')).trim()
  if (!raw) return null
  if (raw in legacyHashAliases) return legacyHashAliases[raw]
  return pageKeys.includes(raw as PageKey) ? raw as PageKey : null
}

/** 返回页面所在的可展开分组；工作台和个人设置不属于任何分组。 */
function findNavGroup(pageKey: PageKey) {
  return sidebarGroups.find((group) => !group.standalone && group.links.some((link) => link.page === pageKey))
}

/** 面包屑中间段直接取侧栏分组名，保证与菜单用语一致。 */
function getCrumbSection(pageKey: PageKey) {
  if (pageKey === 'workbench') return '工作台'
  if (pageKey === 'profile') return '个人'
  return findNavGroup(pageKey)?.title ?? ''
}

export default function PrototypeApp() {
  const [page, setPage] = useState<PageKey>(() => readPageFromHash() ?? 'workbench')
  const [openPages, setOpenPages] = useState<PageKey[]>(() => {
    const initial = readPageFromHash()
    return initial && initial !== 'workbench' ? ['workbench', initial] : ['workbench']
  })
  const [collapsed, setCollapsed] = useState(false)
  // 分组默认收起；通过深链进入时只展开当前页面所在的分组，便于看到当前项。
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>(() => {
    const activeGroup = findNavGroup(readPageFromHash() ?? 'workbench')?.title
    return Object.fromEntries(sidebarGroups.filter((group) => !group.standalone).map((group) => [group.title, group.title !== activeGroup]))
  })
  const [modal, setModal] = useState<ModalKey>(null)
  const [selectedProduct, setSelectedProduct] = useState<ProductListEntry | null>(null)
  const [editingProduct, setEditingProduct] = useState<ProductListEntry | null>(null)
  const [createdProductRows, setCreatedProductRows] = useState<ProductListEntry[]>([])
  const [editedProductRows, setEditedProductRows] = useState<Record<string, ProductListEntry>>({})
  const notify: PrototypeNotifier = (message, type = 'info') => {
    const title = type === 'error' ? '需要补充' : type === 'success' ? '已完成' : type === 'warning' ? '请注意' : '提示'
    toastManager.add({ title, description: message, type, timeout: 2800, priority: type === 'error' ? 'high' : 'low' })
  }
  // 打开页签：已打开则只切换；所在分组若处于收起状态则同时展开。
  const openPage = (next: PageKey) => {
    setOpenPages((current) => current.includes(next) ? current : [...current, next])
    setPage(next)
    const group = findNavGroup(next)
    if (group) setCollapsedGroups((current) => current[group.title] ? { ...current, [group.title]: false } : current)
  }
  const closePage = (closing: PageKey) => {
    if (closing === 'workbench') return
    const closingIndex = openPages.indexOf(closing)
    const remaining = openPages.filter((item) => item !== closing)
    if (page === closing) setPage(remaining[Math.max(0, closingIndex - 1)] ?? remaining[0] ?? 'workbench')
    setOpenPages(remaining)
  }
  // 当前页签变化时同步地址栏：无效地址、空地址或旧别名用替换，其余切换写入历史以支持浏览器后退。
  useEffect(() => {
    const target = `#${page}`
    if (window.location.hash === target) return
    const current = readPageFromHash()
    if (current === null || current === page) window.history.replaceState(null, '', target)
    else window.history.pushState(null, '', target)
  }, [page])
  // 浏览器前进/后退或手动修改 hash 时打开对应页签；无法识别的地址与首次加载一致，回退到工作台。
  useEffect(() => {
    const handleHashChange = () => {
      const next = readPageFromHash()
      // 无效地址：若当前已在工作台，页面状态不变不会触发地址同步，因此在这里直接把地址纠正为 #workbench。
      if (!next) window.history.replaceState(null, '', '#workbench')
      openPage(next ?? 'workbench')
    }
    window.addEventListener('hashchange', handleHashChange)
    window.addEventListener('popstate', handleHashChange)
    return () => {
      window.removeEventListener('hashchange', handleHashChange)
      window.removeEventListener('popstate', handleHashChange)
    }
  }, [])
  const editProduct = (product: ProductListEntry) => {
    setSelectedProduct(null)
    setEditingProduct(product)
    setModal('product')
  }
  const saveProductRow = (row: ProductListEntry, editing: boolean) => {
    if (!editing) {
      setCreatedProductRows((current) => [row, ...current])
      return
    }
    if (createdProductRows.some((item) => item.code === row.code)) {
      setCreatedProductRows((current) => current.map((item) => item.code === row.code ? row : item))
      return
    }
    setEditedProductRows((current) => ({ ...current, [row.code]: row }))
  }
  const renderPage = (pageKey: PageKey) => {
    if (pageKey === 'products') return <ProductsView onCreate={() => { setEditingProduct(null); setModal('product') }} onDetail={setSelectedProduct} notify={notify} createdRows={createdProductRows} editedRows={editedProductRows} />
    if (pageKey === 'suppliers') return <SuppliersView active={page === 'suppliers'} notify={notify} />
    if (pageKey === 'channels') return <ChannelsView onCreate={() => setModal('channel')} />
    if (pageKey === 'import') return <ImportView />
    if (pageKey === 'business') return <BusinessSettingsPage notify={notify} />
    if (pageKey === 'organization') return <OrganizationSettingsPage />
    if (pageKey === 'members') return <MembersPage />
    if (pageKey === 'roles') return <RolesPage />
    if (pageKey === 'profile') return <ProfileSettingsPage />
    return <WorkbenchView onOpenPage={openPage} />
  }
  return <div className={`prototype-shell ${collapsed ? 'prototype-collapsed' : ''}`} data-collapsed={collapsed}>
    <aside className="prototype-sidebar" aria-label="SellYond 主导航">
      <Button className="prototype-sidebar-toggle" type="button" variant="outline" size="icon-sm" aria-label={collapsed ? '展开导航' : '收起导航'} onClick={() => setCollapsed((value) => !value)}>
        <i className="fi-rr-sidebar" aria-hidden="true" />
      </Button>
      <div className="prototype-brand">
        <img className="prototype-brand-mark" src="/sellyond-globe-arrow.png" alt="" />
        <div className="prototype-brand-word"><img src="/sellyond-wordmark-transparent.png" alt="SellYond" /><small>跨境业务系统</small></div>
      </div>
      {/* 工作台作为无子菜单的一级入口单独呈现；其余菜单按分组标题和二级链接呈现。 */}
      <nav className="prototype-nav" aria-label="页面导航">
        {sidebarGroups.map((group, groupIndex) => {
          if (group.standalone) {
            return <a href={`#${group.links[0].page}`} key={group.title} className="prototype-nav-primary" aria-current={page === group.links[0].page ? 'page' : undefined} onClick={(event) => { event.preventDefault(); openPage(group.links[0].page) }}>
              <i className={group.icon} aria-hidden="true" /><span>{group.title}</span>
            </a>
          }
          const submenuId = `prototype-nav-group-${groupIndex}`
          const isGroupCollapsed = Boolean(collapsedGroups[group.title])
          return <div className="prototype-nav-group" key={group.title}>
            <Button className="prototype-nav-heading" type="button" variant="ghost" size="sm" aria-expanded={!isGroupCollapsed} aria-controls={submenuId} onClick={() => setCollapsedGroups((current) => ({ ...current, [group.title]: !current[group.title] }))}>
              <i className={group.icon} aria-hidden="true" /><span>{group.title}</span><i className={`prototype-nav-caret fi-rr-angle-down ${isGroupCollapsed ? 'is-collapsed' : ''}`} aria-hidden="true" />
            </Button>
            <div className={`prototype-nav-links ${isGroupCollapsed ? 'is-collapsed' : ''}`} id={submenuId}>
              {group.links.map((link) => <a href={`#${link.page}`} key={link.page} className="prototype-nav-link" aria-label={link.label} aria-current={page === link.page ? 'page' : undefined} onClick={(event) => { event.preventDefault(); openPage(link.page) }}><span className="prototype-nav-link-label">{link.label}</span><span className="prototype-nav-link-initial" aria-hidden="true">{link.label.slice(0, 1)}</span></a>)}
            </div>
          </div>
        })}
      </nav>
      {/* 侧栏底部只保留版本号与 Flaticon 署名；删去“系统版本”和分隔点以减少重复说明。 */}
      <div className="prototype-sidebar-footer">
        <div className="prototype-sidebar-meta">
          <div className="prototype-version">v0.1</div>
          <a href="https://www.flaticon.com/uicons" target="_blank" rel="noreferrer" className="text-xs text-muted-foreground underline underline-offset-2">Uicons by Flaticon</a>
        </div>
        <div className="prototype-user"><span className="prototype-avatar">林</span><span className="prototype-sidebar-footer-copy">山禾贸易 · 组织管理员</span></div>
      </div>
    </aside>
    <div className="prototype-content">
      <header className="prototype-topbar">
        <div className="prototype-crumbs"><span>山禾贸易</span><span aria-hidden="true">/</span><span>{getCrumbSection(page)}</span><span aria-hidden="true">/</span><strong>{pageTitles[page]}</strong></div>
        {/* 个人菜单只放当前用户自己的入口（ADR 0005）；组织级配置不进入此菜单。 */}
        <Menu>
          <MenuTrigger render={<Button type="button" variant="ghost" />} aria-label="林先生的个人菜单">
            <Avatar><AvatarFallback>林</AvatarFallback></Avatar>
            <span className="prototype-user-copy"><span>林先生</span><small className="text-muted-foreground">组织管理员</small></span>
          </MenuTrigger>
          <MenuPopup align="end">
            <MenuGroup><MenuGroupLabel>lin@example.com</MenuGroupLabel></MenuGroup>
            <MenuItem onClick={() => openPage('profile')}>个人设置</MenuItem>
            <MenuSeparator />
            <MenuItem onClick={() => notify('原型不执行退出登录；正式版本会清除当前会话并返回登录页。')}>退出登录</MenuItem>
          </MenuPopup>
        </Menu>
      </header>
      <main className="prototype-main">
        <Tabs value={page} onValueChange={(value) => setPage(value as PageKey)} className="prototype-page-tabs">
          <TabsList variant="underline" className="w-full justify-start border-b border-border data-[orientation=horizontal]:pt-[10px]" aria-label="已打开的功能页面">
            {openPages.map((tabPage) => <span className="prototype-page-tab" key={tabPage}><TabsTab value={tabPage} title={pageTitles[tabPage]}>{pageTitles[tabPage]}</TabsTab>{tabPage !== 'workbench' ? <Button className="prototype-page-tab-close" type="button" variant="ghost" size="icon-xs" aria-label={`关闭${pageTitles[tabPage]}页签`} onClick={() => closePage(tabPage)}>×</Button> : null}</span>)}
          </TabsList>
          {openPages.map((panelPage) => <TabsPanel key={panelPage} value={panelPage} keepMounted className="prototype-page-panel">{renderPage(panelPage)}</TabsPanel>)}
        </Tabs>
      </main>
    </div>
    <ProductDialog open={modal === 'product'} editingProduct={editingProduct} onOpenChange={(open) => setModal(open ? 'product' : null)} notify={notify} onSaved={saveProductRow} />
    {modal === 'channel' ? <PrototypeDialog open onOpenChange={(open) => { if (!open) setModal(null) }} notify={notify} /> : null}
    <ProductDetailDialog product={selectedProduct} onClose={() => setSelectedProduct(null)} onEdit={editProduct} />
  </div>
}
