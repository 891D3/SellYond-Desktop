import { Button } from '@/components/ui/button'
import { Dialog, DialogClose, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from '@/components/ui/select'
import type { PrototypeNotifier } from './types'
import { FormField } from './PrototypeShared'

/** 店铺主数据仍使用轻量演示弹层；供应商资料由供应商主数据页自己的表单管理。 */
export function PrototypeDialog({ open, onOpenChange, notify }: { open: boolean; onOpenChange: (open: boolean) => void; notify: PrototypeNotifier }) {
  const options = ['Ozon', 'Amazon', 'TikTok Shop']
  return <Dialog open={open} onOpenChange={onOpenChange}><DialogPopup className="prototype-dialog"><DialogHeader><DialogTitle>新增店铺</DialogTitle><DialogDescription>维护渠道店铺信息，凭证由安全设置管理。</DialogDescription></DialogHeader><form className="prototype-modal-form" onSubmit={(event) => { event.preventDefault(); notify('原型预览：资料已完成演示保存'); onOpenChange(false) }}><DialogPanel><div className="prototype-field-row"><FormField label="店铺名称" id="simple-name"><Input id="simple-name" required placeholder="如：Ozon 山禾主店" /></FormField><FormField label="平台" id="simple-platform"><Select items={Object.fromEntries(options.map((value) => [value, value]))} defaultValue="Ozon"><SelectTrigger id="simple-platform"><SelectValue /></SelectTrigger><SelectPopup>{options.map((item) => <SelectItem key={item} value={item}>{item}</SelectItem>)}</SelectPopup></Select></FormField><FormField label="市场 / 币种" id="simple-detail"><Input id="simple-detail" placeholder="俄罗斯 / RUB" /></FormField></div></DialogPanel><DialogFooter><DialogClose render={<Button type="button" variant="outline">取消</Button>} /><Button type="submit">保存</Button></DialogFooter></form></DialogPopup></Dialog>
}
