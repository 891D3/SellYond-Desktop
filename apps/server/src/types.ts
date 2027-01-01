/**
 * 领域层只依赖这些应用自有类型，不暴露数据库行结构或外部身份供应商类型。
 */
export type AuthUser = {
  id: string
  email: string
  displayName: string
  isSystemManager?: boolean
}

export type Profile = {
  user_id: string
  email: string
  display_name: string
}

export type UserSettings = {
  user_id: string
  preferences: Record<string, unknown>
}

export type OrganizationRole = 'admin' | 'member'
export type OrganizationStatus = 'active' | 'suspended'
export type MembershipStatus = 'active' | 'inactive'

export type CapabilityModule =
  | 'organization'
  | 'member'
  | 'audit'
  | 'catalog'
  | 'purchase'
  | 'inventory'
  | 'sales'
  | 'finance'
  | 'integration'

export type CapabilityRiskLevel = 'low' | 'medium' | 'high' | 'critical'
export type CapabilityStatus = 'active' | 'planned' | 'retired'

export type CapabilityDefinition = {
  code: string
  module: CapabilityModule
  name: string
  description: string
  riskLevel: CapabilityRiskLevel
  defaultMemberEnabled: boolean
  assignableToMember: boolean
  memberConfigurable: boolean
  protectedForAdmin: boolean
  status: CapabilityStatus
}

export type RoleCapability = CapabilityDefinition & {
  enabled: boolean
  configurable: boolean
}

export type RoleCapabilityGroup = {
  role: OrganizationRole
  capabilities: RoleCapability[]
}

export type RoleCapabilityConfig = {
  catalogVersion: number
  configVersion: number
  roles: RoleCapabilityGroup[]
}

export type EffectiveCapabilities = {
  role: OrganizationRole
  catalogVersion: number
  configVersion: number
  capabilities: string[]
}

export type Membership = {
  id: string
  organization_id: string
  user_id: string
  role: OrganizationRole
  status: MembershipStatus
  joined_at: string
}

export type Organization = {
  id: string
  name: string
  website: string | null
  description: string | null
  status: OrganizationStatus
  created_by: string
}

export type OrganizationWithRole = Organization & {
  role: OrganizationRole
  membershipId: string
  capabilities: string[]
}

export type ActivityEvent = {
  id: string
  action: string
  subject_type: string
  created_at: string
}

export type Product = {
  id: string
  organization_id: string
  product_code: string
  source_key: string | null
  name: string
  name_zh: string | null
  name_ru: string | null
  brand: string | null
  category_id: string | null
  description: string | null
  length_mm: string | null
  width_mm: string | null
  height_mm: string | null
  net_weight_g: string | null
  dimension_unit: string
  weight_unit: string
  spec_source: string | null
  measured_at: string | null
  status: 'active' | 'archived'
  last_actor_id: string | null
  last_actor_type: 'user' | 'system' | 'integration'
  created_at: string
  updated_at: string
}

export type Sku = {
  id: string
  organization_id: string
  product_id: string
  sku_code: string
  source_key: string | null
  variant_attributes: Record<string, unknown>
  barcode: string | null
  unit_code: string
  status: 'active' | 'archived'
  last_actor_id: string | null
  last_actor_type: 'user' | 'system' | 'integration'
  created_at: string
  updated_at: string
}

export type Supplier = {
  id: string
  organization_id: string
  supplier_code: string
  source_key: string | null
  name: string
  source_platform: string | null
  source_url: string | null
  invoice_tax_rate_percent: string | null
  lead_time_min_days: number | null
  lead_time_max_days: number | null
  status: 'active' | 'archived'
  last_actor_id: string | null
  last_actor_type: 'user' | 'system' | 'integration'
  created_at: string
  updated_at: string
}

export type SupplierOffer = {
  id: string
  organization_id: string
  supplier_sku_id: string
  product_url: string | null
  unit_price: string
  currency: string
  price_tax_mode: string
  tax_rate_percent: string | null
  moq: string
  lead_time_min_days: number | null
  lead_time_max_days: number | null
  logistics_charge: string | null
  packaging_charge: string | null
  invoice_type_code: string | null
  invoice_surcharge_percent: string | null
  status: 'active' | 'archived'
  last_actor_id: string | null
  last_actor_type: 'user' | 'system' | 'integration'
  created_at: string
  updated_at: string
}

export type ProductBundle = {
  product: Product
  skus: Sku[]
}

export type SupplierBundle = {
  supplier: Supplier
  offers: SupplierOffer[]
}

export type SupplierListQuery = {
  query: string
  status: 'all' | 'active' | 'archived'
  page: number
  pageSize: number
}

export type SupplierListItem = Supplier & {
  linked_products: string[]
  linked_product_count: number
  linked_sku_count: number
  last_actor_name: string | null
}

export type SupplierListResult = {
  suppliers: SupplierListItem[]
  pagination: {
    page: number
    pageSize: number
    total: number
    skuTotal: number
  }
}

export type SupplierProfileInput = {
  name: string
  sourcePlatform: string | null
  sourceUrl: string | null
  invoiceTaxRate: string | null
  leadTimeMinDays: number | null
  leadTimeMaxDays: number | null
  status: 'active' | 'archived'
}

export type OAuthGrantSummary = {
  clientId: string
  clientName: string
  scopes: string[]
  grantedAt: string
}

/** 采购单据关联内部 SKU 弹窗与检索共用的候选 SKU 结构。 */
export type ProcurementSkuCandidate = {
  skuId: string
  productId: string
  skuCode: string
  productCode: string
  productName: string
  variantAttributes: Record<string, unknown>
  barcode: string | null
  primaryImageUrl: string | null
  productSkuCount: number
  profileIncomplete: boolean
  score: number
  reason: string
  method: string
  matchedSpecTokens: string[]
  matchedTitleTokens: string[]
}
