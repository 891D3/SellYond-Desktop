import { Button } from '@/components/ui/button'
import { Card, CardHeader, CardTitle, CardDescription, CardPanel, CardFooter } from '@/components/ui/card'
import { DataTable, StatusBadge } from '../../shared/PrototypeShared'

export function ChannelsView({ onCreate }: { onCreate: () => void }) {
  const channels = [{ name: 'Ozon · 山禾主店', meta: 'realFBS · 俄罗斯 · RUB', mapping: '24 / 28', account: '•••• 6812' }, { name: 'Ozon · 山禾精选店', meta: 'realFBS · 俄罗斯 · RUB', mapping: '11 / 28', account: '•••• 2049' }]
  return <><div className="prototype-toolbar prototype-toolbar--actions"><div className="prototype-toolbar-actions"><Button type="button" onClick={onCreate}>新增店铺</Button></div></div><div className="prototype-cards">{channels.map((channel) => <Card key={channel.name}><CardHeader><div className="prototype-card-heading"><div><CardTitle>{channel.name}</CardTitle><CardDescription>{channel.meta}</CardDescription></div><StatusBadge>已启用</StatusBadge></div></CardHeader><CardPanel className="prototype-card-meta"><span>商品映射 <strong>{channel.mapping}</strong></span><span>最近同步 <strong>待接入</strong></span><span>账户 ID <strong>{channel.account}</strong></span></CardPanel><CardFooter className="justify-end"><Button type="button" variant="outline" size="sm">查看店铺</Button><Button type="button" variant="ghost" size="sm">编辑设置</Button></CardFooter></Card>)}</div><div className="prototype-section-heading mt-8"><div><h2>Listing 映射</h2><p>外部平台商品与内部商品、SKU 的对应关系。</p></div><Button type="button" variant="outline">新增映射</Button></div><DataTable headers={['店铺', '外部 Listing / offer_id', '平台商品', '内部映射', '映射类型', '状态']} rows={[
    ['Ozon · 山禾主店', <code>offer_organizer_gray</code>, '便携折叠收纳箱 · 灰色 35L', <code>PD20260042-S01</code>, '单品', <StatusBadge>已映射</StatusBadge>],
    ['Ozon · 山禾精选店', <code>offer_bundle_2pack</code>, '折叠收纳箱双件套', <code>PD20260042-S01 × 2</code>, '组合装', <StatusBadge>已映射</StatusBadge>],
    ['Ozon · 山禾主店', <code>offer_organizer_beige</code>, '便携折叠收纳箱 · 米色 35L', '尚未关联', '待处理', <StatusBadge tone="warning">需要确认</StatusBadge>],
  ]} /></>
}
