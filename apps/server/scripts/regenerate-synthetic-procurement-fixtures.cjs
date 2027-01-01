// 仅从工作簿表头、合并范围、样式和行分组结构生成合成采购测试数据，不复用原数据行。
const ExcelJS = require('exceljs')
const fs = require('node:fs/promises')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const SEED = 'sellyond-a62d-synthetic-fixtures-v1'
const FIXTURES = ['1688-ac1-synthetic.xlsx', '1688-idempotency-50-synthetic.xlsx', '1688-duplicate-row-key-synthetic.xlsx']
const GROUP_COLUMNS = new Set([1, 4, 6, 7, 8, 9, 10, 11, 12, 29])

function generatedValue(kind, row, group, groupLines, duplicateMode, fixture) {
  if (kind === 'order') {
    if (fixture.includes('idempotency') && (row === 3 || row === 4)) return 'SYNTH-ORDER-DUPLICATE-PAIR'
    return `SYNTH-ORDER-${String(group).padStart(3, '0')}`
  }
  if (kind === 'supplier') return `Synthetic Supplier ${group}`
  if (kind === 'goods') return fixture.includes('idempotency') && (row === 3 || row === 4) ? 200 : groupLines * 100
  if (kind === 'shipping') return 20
  if (kind === 'adjustment') return group >= 2 && group <= 7 ? 10 : 0
  if (kind === 'paid') return fixture.includes('idempotency') && (row === 3 || row === 4) ? 210 : groupLines * 100 + (group >= 2 && group <= 7 ? 10 : 20)
  if (kind === 'status') {
    const closed = fixture.includes('ac1') ? (group === 1 || group === 10) : fixture.includes('idempotency') ? (group === 11 || group === 12) : false
    return closed ? '交易关闭' : '待发货'
  }
  if (kind === 'date') return new Date(Date.UTC(2027, 0, (group % 28) + 1))
  if (kind === 'product') return `Synthetic Product ${row} 规格型号: Synthetic Spec ${row}`
  if (kind === 'unitPrice') return 100
  if (kind === 'quantity') return 1
  if (kind === 'unit') return '件'
  if (kind === 'offer' || kind === 'sku') {
    const duplicatePair = (fixture.includes('idempotency') || fixture.includes('duplicate-row-key')) && (row === 3 || row === 4)
    const id = duplicatePair ? 900000000003 : 900000000000 + row
    return String(id)
  }
  if (kind === 'identifier') return `SYNTH-ID-${String(row).padStart(4, '0')}`
  if (kind === 'model') return `Synthetic Model ${row}`
  if (kind === 'pieceCount') return fixture.includes('idempotency') && (row === 3 || row === 4) ? 2 : groupLines
  if (kind === 'logistics') return `SYNTH-LOGISTICS-${row}`
  if (kind === 'tracking') return `SYNTH-TRACK-${row}`
  return `SYNTH-FIELD-${row}`
}

async function main() {
  const directory = path.resolve(__dirname, '../../..', 'tests/fixtures/procurement')
  const manifest = []
  for (const file of FIXTURES) {
    const fullPath = path.join(directory, file)
    const workbook = new ExcelJS.Workbook()
    await workbook.xlsx.readFile(fullPath)
    const sheetSummaries = []
    for (const sheet of workbook.worksheets) {
      const header = sheet.getRow(1)
      const headerStyles = Array.from({ length: sheet.columnCount }, (_, i) => header.getCell(i + 1).styleId)
      const groups = []
      let group = 0
      const rowGroup = new Map()
      for (let row = 2; row <= sheet.rowCount; row += 1) {
        const orderCell = sheet.getRow(row).getCell(1)
        const isMaster = !orderCell.isMerged || orderCell.master.address === orderCell.address
        if (isMaster && orderCell.value !== null && orderCell.value !== undefined && orderCell.value !== '') {
          group += 1
          groups.push({ group, start: row, rows: [] })
        }
        const current = groups.at(-1)
        if (!current) throw new Error('missing synthetic order group')
        current.rows.push(row)
        rowGroup.set(row, current)
      }
      const duplicateMode = file.includes('duplicate-row-key')
      for (const current of groups) {
        for (const row of current.rows) {
          const cells = sheet.getRow(row)
          for (let column = 1; column <= sheet.columnCount; column += 1) {
            const cell = cells.getCell(column)
            if (cell.value === null || cell.value === undefined) continue
            if (cell.isMerged && cell.master.address !== cell.address) continue
            if (GROUP_COLUMNS.has(column) && row !== current.start) continue
            const kind = column === 1 ? 'order' : column === 4 ? 'supplier' : column === 6 ? 'goods' : column === 7 ? 'shipping' : column === 8 ? 'adjustment' : column === 9 ? 'paid' : column === 10 ? 'status' : column === 11 || column === 12 ? 'date' : column === 19 ? 'product' : column === 20 ? 'unitPrice' : column === 21 ? 'quantity' : column === 22 ? 'unit' : column === 25 ? 'offer' : column === 26 ? 'sku' : [23, 28].includes(column) ? 'identifier' : column === 24 ? 'model' : column === 29 ? 'pieceCount' : column === 31 ? 'logistics' : column === 32 ? 'tracking' : 'field'
            cell.value = generatedValue(kind, row, current.group, current.rows.length, duplicateMode, file)
          }
        }
      }
      sheetSummaries.push({ name: sheet.name, rows: sheet.rowCount, columns: sheet.columnCount, groupCount: groups.length, groupSizes: groups.map(g => g.rows.length), headerStyles, mergedRanges: [...sheet.model.merges] })
    }
    workbook.creator = 'SellYond deterministic synthetic fixture generator'
    workbook.lastModifiedBy = 'SellYond deterministic synthetic fixture generator'
    workbook.created = new Date('2027-01-01T00:00:00Z')
    workbook.modified = new Date('2027-01-01T00:00:00Z')
    await workbook.xlsx.writeFile(fullPath)
    const normalize = spawnSync('python3', [path.join(__dirname, 'normalize-xlsx-zip.py'), fullPath])
    if (normalize.status !== 0) throw new Error('xlsx zip normalization failed')
    sheetSummaries.forEach(s => { s.groupSizes = s.groupSizes.length })
    manifest.push({ file, seed: SEED, sheets: sheetSummaries })
  }
  await fs.writeFile(path.join(directory, 'synthetic-fixture-generation.json'), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 })
}

main().catch(() => { process.stderr.write('synthetic fixture generation failed\n'); process.exitCode = 1 })
