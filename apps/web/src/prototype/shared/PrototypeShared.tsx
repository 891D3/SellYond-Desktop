import type React from 'react'
import { Badge } from '@/components/ui/badge'
import { Field, FieldDescription, FieldLabel } from '@/components/ui/field'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'

/** 根据字段名给表单标签配对应图标和语义色；图标只作识别辅助，字段文字仍是主信息。 */
function getFormFieldVisual(label: React.ReactNode) {
  const readText = (value: React.ReactNode): string => {
    if (typeof value === 'string' || typeof value === 'number') return String(value)
    if (Array.isArray(value)) return value.map(readText).join('')
    if (value && typeof value === 'object' && 'props' in value) return readText((value as { props?: { children?: React.ReactNode } }).props?.children)
    return ''
  }
  const text = readText(label)
  if (/供应商|来源平台/.test(text)) return { icon: 'fi-rr-building', tone: 'violet' }
  if (/链接|网址|网站/.test(text)) return { icon: 'fi-rr-link-alt', tone: 'blue' }
  if (/单价|运费|税|价格|金额|币种/.test(text)) return { icon: 'fi-rr-coins', tone: 'amber' }
  if (/送货|交期|日期|时间/.test(text)) return { icon: 'fi-rr-calendar', tone: 'emerald' }
  if (/长|宽|高|尺寸|重量/.test(text)) return { icon: 'fi-rr-ruler-combined', tone: 'blue' }
  if (/成员|用户|姓名|邮箱/.test(text)) return { icon: 'fi-rr-users', tone: 'violet' }
  if (/店铺|平台|市场/.test(text)) return { icon: 'fi-rr-shop', tone: 'emerald' }
  if (/规格|属性|SKU/.test(text)) return { icon: 'fi-rr-boxes', tone: 'violet' }
  if (/商品|品牌|类目/.test(text)) return { icon: 'fi-rr-box-open', tone: 'blue' }
  if (/组织|前缀/.test(text)) return { icon: 'fi-rr-building', tone: 'blue' }
  return { icon: 'fi-rr-document', tone: 'blue' }
}

export function FormField({ label, id, hint, children }: { label: React.ReactNode; id: string; hint?: string; children: React.ReactNode }) {
  const visual = getFormFieldVisual(label)
  return <Field className="prototype-field"><FieldLabel className="prototype-field-label" htmlFor={id}><i className={`prototype-field-label-icon ${visual.icon}`} data-tone={visual.tone} aria-hidden="true" />{label}</FieldLabel>{children}{hint ? <FieldDescription>{hint}</FieldDescription> : null}</Field>
}

export function StatusBadge({ children, tone = 'success' }: { children: React.ReactNode; tone?: 'success' | 'warning' | 'outline' }) {
  return <Badge variant={tone === 'warning' ? 'warning' : tone === 'outline' ? 'outline' : 'success'}>{children}</Badge>
}

// 统一用 COSS Table 渲染数据表；className 只用于个别表格的列宽和响应式布局。
export function DataTable({ headers, rows, className = '' }: { headers: string[]; rows: React.ReactNode[][]; className?: string }) {
  return <div className="prototype-table-frame"><Table className={className}><TableHeader><TableRow>{headers.map((header) => <TableHead key={header}>{header}</TableHead>)}</TableRow></TableHeader><TableBody>{rows.map((row, rowIndex) => <TableRow key={rowIndex}>{row.map((cell, cellIndex) => <TableCell key={cellIndex}>{cell}</TableCell>)}</TableRow>)}</TableBody></Table></div>
}
