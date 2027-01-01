export type PageKey = 'workbench' | 'products' | 'suppliers' | 'channels' | 'import' | 'business' | 'organization' | 'members' | 'roles' | 'profile'
export type ModalKey = 'product' | 'channel' | null
export type PrototypeToastType = 'error' | 'info' | 'success' | 'warning'
export type PrototypeNotifier = (message: string, type?: PrototypeToastType) => void
