import { Button } from '@/components/ui/button'
import { Card, CardHeader, CardTitle, CardDescription, CardPanel, CardFooter } from '@/components/ui/card'

export function RolesPage() {
  return <>
    <div className="prototype-toolbar prototype-toolbar--actions"><div className="prototype-toolbar-actions"><Button type="button" variant="outline">查看能力目录</Button></div></div>
    <div className="prototype-settings-grid">{['Admin', 'Member'].map((role) => <Card key={role}>
      <CardHeader><CardTitle>{role}</CardTitle><CardDescription>{role === 'Admin' ? '组织管理角色 · 保持 1–3 名活跃管理员' : '组织成员角色 · 可配置业务能力'}</CardDescription></CardHeader>
      <CardPanel><div className="prototype-card-meta"><span>活跃成员 <strong>{role === 'Admin' ? '1 人' : '4 人'}</strong></span><span>已启用能力 <strong>{role === 'Admin' ? '全部管理能力' : '7 项'}</strong></span></div></CardPanel>
      <CardFooter className="justify-end"><Button type="button" variant="outline" size="sm">查看权限</Button></CardFooter>
    </Card>)}</div>
  </>
}
