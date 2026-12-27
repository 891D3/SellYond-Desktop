import { useRef, useState } from 'react'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Card, CardHeader, CardTitle, CardDescription, CardPanel } from '@/components/ui/card'
import { EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty'
import { Field, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'

export function ImportView() {
  const [fileName, setFileName] = useState('')
  const fileInputRef = useRef<HTMLInputElement>(null)
  return <><div className="prototype-import-grid"><Card><CardPanel className="prototype-dropzone"><EmptyMedia variant="icon"><i className="fi-rr-upload" aria-hidden="true" /></EmptyMedia><EmptyHeader><EmptyTitle>选择 CSV 或 XLSX 文件</EmptyTitle><EmptyDescription>上传后先进行字段匹配与逐行校验，确认后才会写入。</EmptyDescription></EmptyHeader><Field className="items-center"><FieldLabel htmlFor="import-file" className="sr-only">选择导入文件</FieldLabel><Input ref={fileInputRef} id="import-file" type="file" accept=".csv,.xlsx" className="sr-only" onChange={(event) => setFileName(event.target.files?.[0]?.name ?? '')} /><Button type="button" variant="outline" onClick={() => fileInputRef.current?.click()}>{fileName || '选择文件'}</Button></Field>{fileName ? <Alert><AlertTitle>文件已选中</AlertTitle><AlertDescription>{fileName} · 下一步将检查字段并预览变更</AlertDescription></Alert> : null}<Button type="button" disabled={!fileName}>开始校验</Button></CardPanel></Card><Card><CardHeader><CardTitle>导入流程</CardTitle><CardDescription>导入前会逐行显示新增、更新、重复和错误情况。</CardDescription></CardHeader><CardPanel><ol className="grid list-decimal gap-3 pl-5 text-sm text-muted-foreground"><li>选择数据类型并下载对应模板</li><li>匹配内部编码、平台编码和供应商货号</li><li>预览新增、更新、重复和错误行</li><li>确认导入；重复提交按来源键幂等处理</li></ol><Button type="button" variant="outline" className="mt-5">下载商品与 SKU 模板</Button></CardPanel></Card></div></>
}
