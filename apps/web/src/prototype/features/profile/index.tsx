import { Card, CardDescription, CardHeader, CardPanel, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { FormField } from '../../shared/PrototypeShared'

// 个人设置只承载当前用户自己的资料与偏好；组织资料与组织级偏好在“设置 → 组织资料”维护（ADR 0005）。
export function ProfileSettingsPage() {
  return <Card>
    <CardHeader>
      <CardTitle>个人资料</CardTitle>
      <CardDescription>仅修改你自己的账号资料；组织资料请在“设置 → 组织资料”中维护。</CardDescription>
    </CardHeader>
    <CardPanel className="prototype-settings-grid">
      <FormField label="姓名" id="profile-name"><Input id="profile-name" defaultValue="林先生" /></FormField>
      <FormField label="登录邮箱" id="profile-email" hint="邮箱用于登录；修改邮箱的验证流程后续提供。"><Input id="profile-email" defaultValue="lin@example.com" readOnly /></FormField>
    </CardPanel>
  </Card>
}
