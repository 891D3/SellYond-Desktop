import { useState } from 'react'
import type React from 'react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardDescription, CardHeader, CardPanel, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import type { PrototypeNotifier } from '../../shared/types'
import './business.css'

const BUSINESS_CONFIG_KEY = ['sellyond', 'prototype', 'business-parameters', 'v1'].join('.')

type CodePrefixes = { product: string; supplier: string }

/** 本地原型只记住可编辑前缀；格式与正式服务当前实现一致，避免伪造可配置能力。 */
function readSavedPrefixes(): CodePrefixes {
  if (typeof window === 'undefined') return { product: 'PD', supplier: 'SP' }
  try {
    const saved = window.localStorage.getItem(BUSINESS_CONFIG_KEY)
    if (!saved) return { product: 'PD', supplier: 'SP' }
    const parsed = JSON.parse(saved) as Partial<CodePrefixes>
    return {
      product: typeof parsed.product === 'string' ? parsed.product : 'PD',
      supplier: typeof parsed.supplier === 'string' ? parsed.supplier : 'SP',
    }
  } catch {
    // 原型存储损坏或浏览器禁用本地存储时，回退到产品默认值，不影响页面打开。
    return { product: 'PD', supplier: 'SP' }
  }
}

/** 示例年月跟随本机日期，仅用于解释编码结构，不代表服务端已预占该序号。 */
function getExampleDateParts() {
  const now = new Date()
  return { year: String(now.getFullYear()), yearMonth: `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}` }
}

function CodeSegment({ label, value, tone }: { label: string; value: string; tone: 'info' | 'success' | 'warning' | 'outline' }) {
  return <span className="prototype-business-segment"><Badge variant={tone}>{label}</Badge><code className="font-mono text-sm">{value}</code></span>
}

function DetailItem({ label, children, description, className = '' }: { label: string; children: React.ReactNode; description: string; className?: string }) {
  return <div className={`prototype-business-detail-item ${className}`}><span className="prototype-business-detail-label text-sm text-muted-foreground">{label}</span><div className="prototype-business-detail-value">{children}</div><small className="prototype-business-detail-description prototype-business-annotation text-xs text-muted-foreground">{description}</small></div>
}

export function BusinessSettingsPage({ notify }: { notify: PrototypeNotifier }) {
  const [prefixes, setPrefixes] = useState<CodePrefixes>(readSavedPrefixes)
  const { year, yearMonth } = getExampleDateParts()
  const productPrefixValid = /^[A-Z]{2,8}$/.test(prefixes.product)
  const supplierPrefixValid = /^[A-Z]{2,8}$/.test(prefixes.supplier)
  const productExample = `${prefixes.product}${yearMonth}0001`

  /** 原型只将前缀保存在当前浏览器；正式版本仍需组织级 API、权限和规则版本审计。 */
  const savePrototypeConfig = () => {
    if (!productPrefixValid || !supplierPrefixValid) {
      notify('编码前缀需为 2–8 位大写英文字母。', 'error')
      return
    }
    try {
      window.localStorage.setItem(BUSINESS_CONFIG_KEY, JSON.stringify(prefixes))
      notify('已保存到当前浏览器的原型配置；尚未写入组织正式配置。', 'success')
    } catch {
      notify('浏览器未能保存原型配置，请检查本地存储设置。', 'error')
    }
  }

  return <div className="prototype-business-page">
    <div className="prototype-toolbar">
      <div className="prototype-toolbar-actions ml-auto"><Button type="button" onClick={savePrototypeConfig}>保存配置</Button></div>
    </div>

    <Card>
      <CardHeader>
        <div className="prototype-business-section-heading"><div className="prototype-business-card-heading"><div className="prototype-business-section-title"><CardTitle>主数据编码规则</CardTitle></div></div></div>
        <CardDescription className="prototype-business-annotation">编码用于组织内唯一识别主数据。已分配编码不可编辑、不可复用；变更规则只应用于新建记录。</CardDescription>
      </CardHeader>
      <CardPanel className="prototype-business-code-list">
        <div className="prototype-business-detail-grid">
          <div className="prototype-business-detail-row">
            <DetailItem label="商品编码前缀" description="2–8 位大写字母，变更仅影响新商品"><Input className="prototype-business-prefix-input" id="business-product-prefix" aria-label="商品编码前缀" value={prefixes.product} maxLength={8} aria-invalid={!productPrefixValid} onChange={(event) => setPrefixes((current) => ({ ...current, product: event.target.value.toUpperCase().replace(/[^A-Z]/g, '') }))} /></DetailItem>
            <DetailItem label="商品编码结构" description="按组织和年月递增，序号由服务端分配。"><div className="prototype-business-structure"><CodeSegment label="固定前缀" value={prefixes.product || 'PD'} tone="info" /><span aria-hidden="true">+</span><CodeSegment label="服务端年月" value="YYYYMM" tone="success" /><span aria-hidden="true">+</span><CodeSegment label="月序号" value="4 位数字" tone="warning" /></div></DetailItem>
            <DetailItem label="商品编码示例" description="预览不占用序号。"><code className="font-mono text-sm">{productExample}</code></DetailItem>
          </div>
          <div className="prototype-business-detail-row">
            <DetailItem label="供应商编码前缀" description="2–8 位大写字母，变更仅影响新供应商"><Input className="prototype-business-prefix-input" id="business-supplier-prefix" aria-label="供应商编码前缀" value={prefixes.supplier} maxLength={8} aria-invalid={!supplierPrefixValid} onChange={(event) => setPrefixes((current) => ({ ...current, supplier: event.target.value.toUpperCase().replace(/[^A-Z]/g, '') }))} /></DetailItem>
            <DetailItem label="供应商编码结构" description="按组织和年份递增，新年度从 000001 开始。"><div className="prototype-business-structure"><CodeSegment label="固定前缀" value={prefixes.supplier || 'SP'} tone="info" /><span aria-hidden="true">+</span><CodeSegment label="服务端年份" value="YYYY" tone="success" /><span aria-hidden="true">+</span><CodeSegment label="年度序号" value="6 位数字" tone="warning" /></div></DetailItem>
            <DetailItem label="供应商编码示例" description="序号宽度固定为 6 位。"><code className="font-mono text-sm">{prefixes.supplier}{year}000001</code></DetailItem>
          </div>
        </div>

        <section className="prototype-business-sku-section">
          <div className="prototype-business-section-heading"><div className="prototype-business-section-title"><h3 className="m-0 text-base font-semibold">SKU / 变体</h3></div></div>
          <p className="prototype-business-sku-count-note prototype-business-annotation text-sm text-muted-foreground">按商品独立计数</p>
          <div className="prototype-business-detail-row prototype-business-sku-detail-row">
            <DetailItem label="编码组成" description="所属商品编码变化只影响新建商品。"><div className="prototype-business-structure"><CodeSegment label="所属商品编码" value={productExample} tone="info" /><span aria-hidden="true">+</span><CodeSegment label="分隔符" value="-" tone="outline" /><span aria-hidden="true">+</span><CodeSegment label="商品内序号" value="1、2、3…" tone="success" /></div></DetailItem>
            <DetailItem label="序号规则" description="序号在每个商品内分别计算。"><span className="text-sm">从 1 开始递增，不另行消耗商品编码序列。</span></DetailItem>
            <DetailItem label="编码示例" description="SKU 示例仅说明编码结构。"><div className="prototype-business-sku-examples"><code className="font-mono text-sm">{productExample}-1</code><code className="font-mono text-sm">{productExample}-2</code></div></DetailItem>
          </div>
        </section>
      </CardPanel>
    </Card>

    <Card>
      <CardHeader>
        <div className="prototype-business-card-heading"><CardTitle>后续业务参数</CardTitle><Badge variant="secondary">当前未启用</Badge></div>
        <CardDescription className="prototype-business-annotation">以下设置需要对应的业务单据与流程后再定义，不影响商品和供应商主数据编码。</CardDescription>
      </CardHeader>
      <CardPanel className="prototype-business-future-list">
        <section><div><strong>单据编号规则</strong><Badge variant="outline">业务单据</Badge></div><p className="prototype-business-annotation text-sm text-muted-foreground">用于采购单、收货单、库存调整单等流程记录的编号，方便查找、追踪和审计。它与商品编码、供应商编码分开计数，也不决定 SKU 编码。</p></section>
        <section><div><strong>库存控制</strong><Badge variant="outline">库存业务</Badge></div><p className="prototype-business-annotation text-sm text-muted-foreground">用于库存上下限、预警阈值等库存流程参数。当前原型没有可配置的库存业务流程，因此不显示无效开关。</p></section>
      </CardPanel>
    </Card>

    <aside className="prototype-business-note prototype-business-annotation" aria-label="规则现状说明">
      <strong>关于原页面的“单据编号规则”</strong>
      <p className="text-sm text-muted-foreground">原页面实际上只有一张占位卡片，但卡片标题和内部字段标签都叫“单据编号规则”，所以看起来像出现了两项。那个下拉框没有对应单据类型或编号模板，也没有保存逻辑；本页将它解释为未来业务单据编号配置，并从当前可用设置中移出。</p>
    </aside>
  </div>
}
