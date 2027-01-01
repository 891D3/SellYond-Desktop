import { Button } from '@/components/ui/button'
import { DataTable, StatusBadge } from '../../shared/PrototypeShared'

export function MembersPage() {
  return <>
    <div className="prototype-toolbar prototype-toolbar--actions"><div className="prototype-toolbar-actions"><Button type="button">邀请成员</Button></div></div>
    <DataTable headers={['成员', '邮箱', '组织角色', '最近活动', '状态', '操作']} rows={[
      ['林先生', 'fixture+6a14bd93cf086212@example.invalid', 'Admin', '今天 10:24', <StatusBadge>已启用</StatusBadge>, <Button type="button" size="sm" variant="outline">管理</Button>],
      ['陈女士', 'fixture+e9235c365994ec76@example.invalid', 'Member', '昨天 16:02', <StatusBadge>已启用</StatusBadge>, <Button type="button" size="sm" variant="outline">管理</Button>],
      ['王先生', 'fixture+c220eb70f337236b@example.invalid', 'Member', '2026-11-20', <StatusBadge tone="warning">邀请中</StatusBadge>, <Button type="button" size="sm" variant="ghost">重新发送</Button>],
    ]} />
  </>
}
