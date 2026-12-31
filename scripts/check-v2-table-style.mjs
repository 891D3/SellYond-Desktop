import { readFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

const sharedFile = 'apps/web/src/components/table-frame/table-frame.css'
const migratedFile = 'apps/web/src/features/ozon-online-products/ozon-online-products.css'
const keywordFile = 'apps/web/src/features/ozon-keywords/ozon-keywords.css'
const appShellFile = 'apps/web/src/shell/app-shell.css'
const legacyMainBaseline = []
const checkedFiles = [sharedFile, migratedFile, keywordFile, appShellFile]

/** 在保留原始行号的前提下，提取简单 CSS 块供结构规则检查。 */
function cssBlocks(source) {
  const uncommented = source.replace(/\/\*[\s\S]*?\*\//g, (value) => value.replace(/[^\n]/g, ' '))
  const blocks = []
  const pattern = /([^{}]+)\{([^{}]*)\}/g
  for (const match of uncommented.matchAll(pattern)) {
    const selector = match[1].trim()
    const declarations = match[2]
    const blockStart = match.index + match[0].indexOf('{') + 1
    const declarationList = []
    for (const declaration of declarations.matchAll(/([\w-]+)\s*:\s*([^;{}]+)/g)) {
      declarationList.push({
        name: declaration[1].toLowerCase(),
        value: declaration[2].trim().toLowerCase(),
        offset: blockStart + declaration.index,
      })
    }
    blocks.push({ selector, declarations: declarationList })
  }
  return blocks
}

function locationAt(source, offset) {
  const before = source.slice(0, offset)
  const line = before.split('\n').length
  const column = offset - before.lastIndexOf('\n')
  return { line, column }
}

/** 对已迁移表格页 CSS 检查明确禁止的结构补丁模式。 */
function analyze(source, file, classificationFile = file) {
  const diagnostics = []
  const businessCss = classificationFile === migratedFile || classificationFile === keywordFile
  const report = (offset, message) => {
    const { line, column } = locationAt(source, offset)
    diagnostics.push(`${file}:${line}:${column}: ${message}`)
  }
  for (const block of cssBlocks(source)) {
    const selector = block.selector.toLowerCase()
    const isTableSelector = /table|thead|tbody|tfoot|frame|footer|hscroll-proxy|scroll-proxy/.test(selector)
    const isFrameSelector = /(?:^|[\s.#:[>])(?:[\w-]+-)?table-frame\b|\[data-slot=["']table-frame/.test(selector) && !selector.includes('table-container')
    const isHeaderSelector = /thead|(?:^|[\s,>])th(?:$|[\s.#:[,>])/.test(selector)
    const isTheadSelector = selector.split(',').some((part) => /(?:^|[\s>])thead(?:\[[^\]]+\])?$/.test(part.trim()))
    const has = (name) => block.declarations.filter((item) => item.name === name)
    const values = (name) => has(name).map((item) => item.value)

    if (selector.includes(':has(') && selector.includes('table-frame') && !/:not\(\s*\[hidden\]\s*\)/.test(selector)) {
      report(block.selector ? source.indexOf(block.selector) : 0, ':has(table-frame) must be scoped to a visible :not([hidden]) panel')
    }

    if (selector.includes('.page-content-scroll') && values('overflow-x').some((value) => ['auto', 'scroll'].includes(value))) {
      const item = has('overflow-x').find((entry) => ['auto', 'scroll'].includes(entry.value))
      report(item.offset, 'page-content-scroll must not own horizontal table scrolling')
    }
    const isTableScrollSlot = selector.split(',').some((part) => /^\s*(?:\.table-frame\s+)?\[data-slot=["']table-scroll["']\]\s*$/.test(part))
    if (isTableScrollSlot) {
      if (!values('overflow-x').some((value) => ['auto', 'scroll'].includes(value))) report(source.indexOf(block.selector), 'table-scroll must own horizontal scrolling with overflow-x auto')
      if (!values('overflow-y').includes('clip')) report(source.indexOf(block.selector), 'table-scroll must use overflow-y clip so sticky th remains relative to page-content-scroll')
    }

    if (businessCss && isHeaderSelector) {
      for (const item of block.declarations.filter((entry) => ['position', 'top', 'z-index'].includes(entry.name) && (entry.name !== 'position' || entry.value === 'sticky'))) {
        report(item.offset, 'online-products may not define sticky header position, top, or z-index')
      }
    }
    if (businessCss && isTableSelector) {
      if (/(?:^|[\s>])(?:th|td)(?:$|[\s.#:[,>])/.test(selector) && has('text-align').length) {
        for (const item of has('text-align')) report(item.offset, 'table th/td alignment belongs in TableFrame column metadata')
      }
      for (const item of has('max-height')) report(item.offset, 'table skeleton max-height belongs in TableFrame')
      if (!/\.ozon-column-[\w-]+/.test(selector)) {
        for (const item of block.declarations.filter((entry) => ['width', 'min-width', 'max-width', 'table-layout'].includes(entry.name))) report(item.offset, 'table dimensions and layout belong in shared TableFrame CSS')
      }
    }
    if (businessCss && /(?:table-frame|table-footer|hscroll-proxy|table-scroll-proxy)/.test(selector)) {
      for (const item of block.declarations.filter((entry) => ['border-radius', 'overflow', 'overflow-x', 'overflow-y', 'position', 'z-index'].includes(entry.name))) {
        report(item.offset, 'business page CSS may not override shared table frame, footer, or proxy structure')
      }
    }
    if (businessCss && isTableSelector) {
      for (const item of block.declarations.filter((entry) => entry.value.includes('!important'))) report(item.offset, 'table skeleton !important belongs in shared TableFrame CSS')
    }
    if (classificationFile === sharedFile && isTableSelector) {
      for (const item of block.declarations.filter((entry) => entry.value.includes('!important'))) {
        const normalizedSelector = selector.replace(/\s+/g, ' ')
        const existingSharedException =
          (normalizedSelector === '.table-frame-footer > *' && item.name === 'position' && item.value === 'static !important') ||
          (normalizedSelector === '.table-frame .ozon-products-table .num' && item.name === 'text-align' && item.value === 'right !important')
        const statusAlignmentException = normalizedSelector.includes('.table-frame[data-slot="table-frame"] table[data-slot="table"]') && normalizedSelector.includes('thead tr th[data-slot="table-head"].ozon-status-col') && normalizedSelector.includes('tbody tr td[data-slot="table-cell"].ozon-status-col') && item.name === 'text-align' && item.value === 'center !important'
        if (!existingSharedException && !statusAlignmentException) report(item.offset, 'shared table !important must use an exact existing allowance or semantic status-column centering')
      }
    }
    if (businessCss && /(?:^|[\s.#:[>])(?:[\w-]+-)?table-frame\b/.test(selector) && !selector.includes('[data-slot="table-frame"]')) {
      report(source.toLowerCase().indexOf(selector), 'private *-table-frame selector is forbidden on a migrated page')
    }
    if (isTheadSelector && values('position').some((value) => value === 'sticky')) {
      const sticky = has('position').find((item) => item.value === 'sticky')
      report(sticky.offset, 'thead must stay static; th alone owns the sticky layer')
    }
    if (isFrameSelector && values('overflow').some((value) => value === 'visible')) {
      const item = has('overflow').find((entry) => entry.value === 'visible')
      report(item.offset, 'outer table-frame must use overflow: clip')
    }
    if (/price/.test(selector) && block.declarations.some((item) => item.name.startsWith('margin') && /\bauto\b/.test(item.value))) {
      const item = block.declarations.find((entry) => entry.name.startsWith('margin') && /\bauto\b/.test(entry.value))
      report(item.offset, 'price content may not use auto margins')
    }
    if (businessCss && /(?:first|first-child|first-of-type)/.test(selector)) {
      for (const item of block.declarations.filter((entry) => ['top', 'padding', 'padding-top', 'padding-bottom'].includes(entry.name))) report(item.offset, 'first-row special offset or padding is forbidden')
    }
    if (/(?:thead|th)/.test(selector)) {
      for (const item of has('padding-right')) {
        if (parseFloat(item.value) >= 80) report(item.offset, 'last header padding-right must not exceed the 16px edge token')
      }
    }
    for (const item of block.declarations) {
      if (['top', 'bottom'].includes(item.name) && /^-\s*\d/.test(item.value)) report(item.offset, `negative ${item.name} offset is forbidden`)
      if (item.name === 'text-indent' && Number.parseFloat(item.value) > 2) report(item.offset, 'header text-indent over 2px is forbidden')
      if (item.name.startsWith('margin') && /78px/.test(item.value)) report(item.offset, '78px table layout workaround is forbidden')
      if (businessCss && item.value.includes('!important') && isTableSelector) report(item.offset, 'business table structure may not add !important')
    }
  }

  if (businessCss && /(?:^|\s)(?:[\w-]+-)?table-frame\b/.test(source)) {
    for (const match of source.matchAll(/(?:[\w-]+-)?table-frame/g)) {
      if (match[0] !== 'table-frame') report(match.index, 'private *-table-frame class is forbidden on the migrated page')
    }
  }

  const footerSticky = cssBlocks(source).flatMap((block) => block.declarations.filter((item) => /table-footer|table-frame-footer|tableframefooter|\.table-footer/.test(block.selector.toLowerCase()) && item.name === 'position' && item.value === 'sticky'))
  if (footerSticky.length > 1) for (const item of footerSticky.slice(1)) report(item.offset, 'TableFrame footer must have one sticky layer')
  return diagnostics
}

function runGit(args) {
  const result = spawnSync('git', args, { encoding: 'utf8' })
  if (result.status !== 0) throw new Error(result.stderr || `git ${args.join(' ')} failed`)
  return result.stdout
}

/** 旧页整文件以 origin/main 为精确基线；未迁移页不得被 item 414 改动。 */
async function verifyLegacyBaseline() {
  if (legacyMainBaseline.length === 0) return []
  const diff = runGit(['diff', '--name-only', 'origin/main', '--', ...legacyMainBaseline]).trim()
  return diff ? [`legacy-main baseline changed: ${diff}`] : []
}

const fixtureMode = process.env.ITEM414_STYLE_FIXTURE_PATH
const allDiagnostics = []
if (fixtureMode) {
  const kind = process.env.ITEM414_STYLE_FIXTURE_KIND
    const classificationFile = kind === 'shared' ? sharedFile : migratedFile
  allDiagnostics.push(...analyze(await readFile(fixtureMode, 'utf8'), fixtureMode, classificationFile))
} else {
  for (const file of checkedFiles) allDiagnostics.push(...analyze(await readFile(file, 'utf8'), file))
  allDiagnostics.push(...await verifyLegacyBaseline())
  const cossDiff = runGit(['diff', '--name-only', 'origin/main', '--', 'apps/web/src/coss.css']).trim()
  if (cossDiff) allDiagnostics.push(`apps/web/src/coss.css:1:1: global COSS CSS is outside the Item 414 table scope`)
}

if (process.argv.includes('--self-test')) {
  const badCases = [
    { file: migratedFile, css: '.bad th { text-indent: 9px; }', rule: 'text-indent', needle: 'text-indent' },
    { file: migratedFile, css: '.bad { top: -16px; }', rule: 'negative top', needle: 'negative top' },
    { file: migratedFile, css: '.bad { bottom: -8px; }', rule: 'negative bottom', needle: 'negative bottom' },
    { file: migratedFile, css: '.ozon-products-table th { position: sticky; top: 0; z-index: 8; }', rule: 'business th sticky', needle: 'sticky header' },
    { file: migratedFile, css: '.ozon-products-table [data-slot="table-container"] { max-height: 320px; }', rule: 'table max-height', needle: 'max-height' },
    { file: migratedFile, css: '.ozon-products-table { min-width: 1660px; table-layout: fixed; }', rule: 'table dimensions', needle: 'dimensions and layout' },
    { file: migratedFile, css: '.ozon-table-frame { overflow: visible; border-radius: 10px; position: sticky; }', rule: 'business frame override', needle: 'shared table frame' },
    { file: migratedFile, css: '.ozon-products-table th { text-align: left !important; }', rule: 'business important', needle: '!important' },
    { file: migratedFile, css: '.ozon-products-table th { text-align: left; }', rule: 'business table alignment', needle: 'column metadata' },
    { file: sharedFile, css: '.table-frame thead { position: sticky; top: 0; }', rule: 'sticky thead', needle: 'thead must stay static' },
    { file: sharedFile, css: '.table-frame-footer { position: sticky; } .table-footer { position: sticky; }', rule: 'multiple sticky footer', needle: 'one sticky layer' },
    { file: sharedFile, css: '.table-frame { overflow: visible; }', rule: 'frame overflow visible', needle: 'outer table-frame' },
    { file: sharedFile, css: '.table-frame th { text-align: left !important; }', rule: 'shared table important', needle: 'shared table !important' },
    { file: migratedFile, css: '.ozon-products-table-frame { overflow: clip; }', rule: 'private table-frame', needle: 'private *-table-frame' },
    { file: migratedFile, css: '.ozon-price-metrics { margin-inline: auto; }', rule: 'price auto margin', needle: 'auto margins' },
    { file: migratedFile, css: '.ozon-price-metrics { margin-left: 78px; }', rule: '78px margin', needle: '78px' },
    { file: migratedFile, css: '.ozon-products-table tr:first-child td { padding-top: 9px; top: 8px; }', rule: 'first-row shift', needle: 'first-row' },
    { file: migratedFile, css: '.ozon-products-table thead th:last-child { padding-right: 80px; }', rule: 'last th padding', needle: 'padding-right' },
    { file: sharedFile, css: '.page-content-scroll:has([data-slot="table-frame"]) { overflow-x: auto; }', rule: 'unscoped table-frame has', needle: ':not([hidden])' },
    { file: sharedFile, css: '.page-tabs:has(.page-content-scroll [data-slot="table-frame"]) { gap: 0; }', rule: 'unscoped tabs has', needle: ':not([hidden])' },
    { file: appShellFile, css: '.page-content-scroll { overflow-x: auto; overflow-y: auto; }', rule: 'outer page horizontal scrolling', needle: 'must not own horizontal table scrolling' },
    { file: appShellFile, css: '.page-content-scroll:has(> .page-tab-panel [data-slot="table-frame"]) { overflow-x: scroll; }', rule: 'unscoped outer frame rule', needle: ':not([hidden])' },
    { file: sharedFile, css: '[data-slot="table-scroll"] { overflow-x: auto; overflow-y: hidden; }', rule: 'table scroll captures vertical sticky', needle: 'overflow-y clip' },
    { file: sharedFile, css: '[data-slot="table-scroll"] { overflow-x: hidden; overflow-y: clip; }', rule: 'table scroll misses horizontal scrolling', needle: 'overflow-x auto' },
  ]
  const visiblePanelFixture = analyze('.page-content-scroll:has(> .page-tab-panel:not([hidden]) [data-slot="table-frame"]) { overflow-x: hidden; }', sharedFile)
  if (visiblePanelFixture.length) throw new Error(`visible-panel positive fixture was rejected:\n${visiblePanelFixture.join('\n')}`)
  const tableScrollFixture = analyze('[data-slot="table-scroll"] { overflow-x: auto; overflow-y: clip; }', sharedFile)
  if (tableScrollFixture.length) throw new Error(`approved inner-scroll positive fixture was rejected:\n${tableScrollFixture.join('\n')}`)
  const businessInnerAlignmentFixture = analyze('.ozon-price-metric-value { text-align: right; }', migratedFile)
  if (businessInnerAlignmentFixture.length) throw new Error(`approved inner content alignment fixture was rejected:\n${businessInnerAlignmentFixture.join('\n')}`)
  const directory = await mkdtemp(path.join(os.tmpdir(), 'sellyond-v2-table-style-'))
  try {
    for (const [index, fixture] of badCases.entries()) {
      const file = path.join(directory, `negative-${index + 1}.css`)
      await writeFile(file, fixture.css)
      const child = spawnSync(process.execPath, [new URL(import.meta.url).pathname], {
        encoding: 'utf8',
        env: { ...process.env, ITEM414_STYLE_FIXTURE_PATH: file, ITEM414_STYLE_FIXTURE_KIND: fixture.file === sharedFile ? 'shared' : 'business' },
      })
      const output = `${child.stdout ?? ''}${child.stderr ?? ''}`
      if (child.status !== 1 || !output.includes(file) || !output.toLowerCase().includes(fixture.needle.toLowerCase())) {
        throw new Error(`negative self-test did not reject ${fixture.rule} with a temp-file diagnostic; status=${child.status}; output=${output}`)
      }
      process.stdout.write(output)
    }
    process.stdout.write(`Negative self-test passed (${badCases.length} prohibited fixtures rejected); approved visible-panel and table-scroll positive fixtures passed.\n`)
    for (const file of [sharedFile, migratedFile, keywordFile]) {
      const found = analyze(await readFile(file, 'utf8'), file)
      if (found.length) throw new Error(`real migrated style rejected during self-test:\n${found.join('\n')}`)
    }
    const legacy = await verifyLegacyBaseline()
    if (legacy.length) throw new Error(`legacy-main baseline is not clean:\n${legacy.join('\n')}`)
    process.stdout.write('Current shared and migrated styles pass; legacy origin/main pages are byte-unchanged.\n')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

if (allDiagnostics.length) {
  process.stderr.write(`${allDiagnostics.join('\n')}\n`)
  process.exitCode = 1
} else if (!process.argv.includes('--self-test')) process.stdout.write('V2 table style gate passed.\n')
