import { Button } from '@/components/ui/button'
import { Card, CardHeader, CardTitle, CardDescription, CardPanel } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from '@/components/ui/select'
import { FormField } from '../../../shared/PrototypeShared'

export function SettingsCards({ organization }: { organization: boolean }) {
  const sections = organization ? ['组织基本资料', '组织偏好'] : ['商品编码规则', '库存控制', '单据编号规则']

  return <>
    <div className="prototype-toolbar prototype-toolbar--actions"><div className="prototype-toolbar-actions"><Button type="button">保存变更</Button></div></div>
    <div className="prototype-settings-grid">{sections.map((section, index) => <Card key={section}>
      <CardHeader><CardTitle>{section}</CardTitle><CardDescription>{organization ? '组织级配置' : index === 0 ? '用于组织内商品与 SKU 编码' : '变更会记录操作人和版本'}</CardDescription></CardHeader>
      <CardPanel className="prototype-field-row">{index === 0 ? <>
        <FormField label={organization ? '组织名称' : '商品编码前缀'} id={`setting-${index}`}><Input id={`setting-${index}`} defaultValue={organization ? '山禾贸易' : 'PD'} /></FormField>
        <FormField label={organization ? '网站' : 'SKU 编码前缀'} id={`setting-extra-${index}`}><Input id={`setting-extra-${index}`} defaultValue={organization ? 'https://example.test' : 'SKU'} /></FormField>
      </> : <>
        <FormField label={section} id={`setting-choice-${index}`}><Select items={Object.fromEntries(['待配置', '启用', '停用'].map((value) => [value, value]))} defaultValue="待配置"><SelectTrigger id={`setting-choice-${index}`}><SelectValue placeholder="请选择" /></SelectTrigger><SelectPopup>{['待配置', '启用', '停用'].map((value) => <SelectItem key={value} value={value}>{value}</SelectItem>)}</SelectPopup></Select></FormField>
        <p className="prototype-inline-note">设置变更后会保留历史记录；未确认的策略会标为待配置。</p>
      </>}</CardPanel>
    </Card>)}</div>
  </>
}
