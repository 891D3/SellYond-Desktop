/** 应用壳和页面路由共享的正式页面键。 */
export type AppPage = 'workbench' | 'organization' | 'members' | 'roles' | 'catalog' | 'suppliers' | 'channels' | 'procurement-orders' | 'ozon-online-products' | 'ozon-orders' | 'ozon-keywords' | 'business' | 'settings' | 'desktop-settings'

/** 供导航和顶部身份区展示的当前组织最小数据。 */
export type ShellOrganization = { id: string; name: string; role: 'admin' | 'member' }

/** 供个人菜单展示的用户资料最小数据。 */
export type ShellUser = { email: string }

/** 供个人菜单展示的可选显示名称。 */
export type ShellProfile = { display_name: string | null } | null
