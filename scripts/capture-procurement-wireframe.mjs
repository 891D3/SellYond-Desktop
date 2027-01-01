import { chromium } from '@playwright/test'
import { mkdir, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const source = process.argv[2]
if (!source) throw new Error('usage: node scripts/capture-procurement-wireframe.mjs <approved-wireframe.html>')
const output = resolve(process.cwd(), 'test-results/private-procurement-batch3-screenshots')
const viewports = [{width:1920,height:1080},{width:1440,height:900},{width:1280,height:900},{width:375,height:812}]
const views = [['list','采购列表'],['drawer','关联抽屉'],['pool','待关联 SKU 池'],['create','快捷建档'],['memory','映射记忆管理']]

await mkdir(output,{recursive:true})
const browser = await chromium.launch({headless:true})
try {
  const page = await browser.newPage()
  for (const viewport of viewports) {
    await page.setViewportSize(viewport)
    await page.goto(pathToFileURL(source).href)
    for (const [scenario,label] of views) {
      await page.evaluate((name) => {
        const button = [...document.querySelectorAll('.wireframe-btn')].find((item) => item.getAttribute('onclick')?.includes(`'${name}'`))
        if (!(button instanceof HTMLButtonElement)) throw new Error(`wireframe view missing: ${name}`)
        window.setScenario(name,button)
      },scenario)
      await page.screenshot({path:resolve(output,`wireframe-${scenario}-${viewport.width}x${viewport.height}.png`),animations:'disabled'})
    }
  }
  const sections = viewports.flatMap((viewport) => views.map(([scenario,label]) => `<section><h2>${label} · ${viewport.width}×${viewport.height}</h2><div class="pair"><figure><figcaption>已确认原型</figcaption><img src="wireframe-${scenario}-${viewport.width}x${viewport.height}.png" alt="${label} 原型 ${viewport.width}×${viewport.height}"></figure><figure><figcaption>SellYond 预览</figcaption><img src="${scenario}-${viewport.width}x${viewport.height}.png" alt="${label} 实际预览 ${viewport.width}×${viewport.height}"></figure></div></section>`)).join('')
  await writeFile(resolve(output,'comparison-board.html'),`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>采购 Batch 3 视觉对照</title><style>body{font:14px sans-serif;margin:24px;color:#262626}section{margin:0 0 36px}h2{font-size:16px}.pair{display:grid;grid-template-columns:1fr 1fr;gap:12px}figure{margin:0;border:1px solid #ddd;padding:8px;border-radius:8px}figcaption{font-weight:600;margin-bottom:8px}img{display:block;width:100%;height:auto;border:1px solid #eee}@media(max-width:700px){.pair{grid-template-columns:1fr}}</style><h1>采购 Phase 1 Batch 3 视觉对照</h1><p>左侧为只读原型，右侧为同视口预览截图。页面数据均来自唯一合成 E2E 账号。</p>${sections}</html>`)
} finally {
  await browser.close()
}
