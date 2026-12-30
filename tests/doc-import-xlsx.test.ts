import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import { describe, expect, it } from 'vitest'
import { exportDocumentXlsx } from '../src/shared/doc-export-xlsx'
import { importXlsxBytes } from '../src/shared/doc-import-xlsx'
import { DOC_MODEL_VERSION, type DocBlockNode, type DocDocument, type DocSheetNode } from '../src/shared/doc-model'

/** 用 ExcelJS 自己拼一份工作簿（不是走我们的导出器），导入器要能读懂真包。 */
async function sampleBook(): Promise<Uint8Array> {
  const book = new ExcelJS.Workbook()
  book.title = '季度数据'
  const sheet = book.addWorksheet('销售')
  sheet.getColumn(1).width = 20
  sheet.getColumn(2).width = 12
  sheet.getColumn(3).width = 10
  sheet.getCell('A1').value = '区域'
  sheet.getCell('B1').value = '金额'
  sheet.getCell('C1').value = '占比'
  sheet.getCell('A1').font = { bold: true, color: { argb: 'FF1F4E79' } }
  // 表头行是自定义行高（不是工作簿默认行高）：行高也要进模型、回写
  sheet.getRow(1).height = 24
  sheet.getCell('A2').value = '华东'
  // 单元格自己指定了字体名与字号（不是工作簿默认的 Calibri）：两者都要进模型、回写
  sheet.getCell('A2').font = { name: '微软雅黑', size: 12 }
  // 只有 A2 开了自动换行（B2 及以后没开）：换行开关要进模型、也只给开过的格子写回
  sheet.getCell('A2').alignment = { wrapText: true }
  sheet.getCell('B2').value = 1234.5
  sheet.getCell('C2').value = 0.25
  sheet.getCell('C2').numFmt = '0.00%'
  sheet.getCell('B3').value = { formula: 'SUM(B2:B2)', result: 1234.5 }
  sheet.mergeCells('A4:B4')
  sheet.getCell('A4').value = '合计'

  const hidden = book.addWorksheet('备注')
  hidden.state = 'hidden'
  hidden.getCell('A1').value = '供参考'

  const out = await book.xlsx.writeBuffer()
  return new Uint8Array(out as ArrayBuffer)
}

function sheetsOf(blocks: readonly DocBlockNode[]): DocSheetNode[] {
  return blocks.filter((block): block is DocSheetNode => block.type === 'sheet')
}

function textOf(inline: Array<{ type: string; text?: string }>): string {
  return inline.map((node) => (node.type === 'text' ? (node.text ?? '') : '')).join('')
}

function entryOf(
  report: { entries: Array<{ feature: string; fidelity: string; count: number }> },
  feature: string,
): { feature: string; fidelity: string; count: number } | undefined {
  return report.entries.find((entry) => entry.feature === feature)
}

describe('XLSX → 文档模型', () => {
  it('每张工作表一个 sheet 块：表名、行、合并（colSpan）、列宽、样式与显示文本都进模型', async () => {
    const imported = await importXlsxBytes(await sampleBook(), { path: '报表.xlsx', title: '季度数据' })
    expect(imported.document.provenance?.format).toBe('xlsx')
    const sheets = sheetsOf(imported.document.blocks)
    expect(sheets.map((sheet) => sheet.name)).toEqual(['销售', '备注'])

    const sales = sheets[0]!
    expect(sales.rows[0]?.header).toBe(true)
    expect(sales.rows[0]?.cells.map((cell) => textOf(cell.runs))).toEqual(['区域', '金额', '占比'])
    expect(sales.rows[1]?.cells.map((cell) => textOf(cell.runs))).toEqual(['华东', '1234.5', '25.00%'])
    // 合并区写成锚点格的 colSpan，被覆盖的格子不进模型
    const merged = sales.rows[3]?.cells
    expect(merged?.map((cell) => textOf(cell.runs))).toEqual(['合计'])
    expect(merged?.[0]?.colSpan).toBe(2)
    expect(sales.widths?.length).toBeGreaterThanOrEqual(3)
    // 原值与格式代码进模型：看得到的是 25.00%，能算的是 0.25
    expect(sales.rows[1]?.cells[1]?.value).toBe(1234.5)
    expect(sales.rows[1]?.cells[2]?.value).toBe(0.25)
    expect(sales.rows[1]?.cells[2]?.numberFormat).toBe('0.00%')
    // 公式与缓存结果都进模型
    expect(sales.rows[2]?.cells[1]?.formula).toBe('SUM(B2:B2)')
    // 行高来回都还在（首行 24 磅，其余保持默认行高）
    expect(sales.heights?.[0]).toBe(24)
    expect(sales.heights?.[1]).not.toBe(24)
    expect(sales.rows[2]?.cells[1]?.value).toBe(1234.5)
    // 表头粗体与字色按模型标记保留
    const headRun = sales.rows[0]?.cells[0]?.runs[0]
    expect(headRun?.type === 'text' ? headRun.marks?.map((mark) => mark.type) : []).toContain('bold')
    expect(headRun?.type === 'text' ? headRun.marks : undefined).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: 'color', value: '#1F4E79' })]),
    )
    // 字体名与字号：显式指定过的字体进模型标记，不是变回默认字体
    const fontRun = sales.rows[1]?.cells[0]?.runs[0]
    expect(fontRun?.type === 'text' ? fontRun.marks : undefined).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'font', value: '微软雅黑' }),
        expect.objectContaining({ type: 'size', value: 12 }),
      ]),
    )
    // 自动换行只跟着开过的那个格子走：没开的格子不写 wrap（否那么真 Excel 不给合并行自动撑高）
    expect(sales.rows[1]?.cells[0]?.wrap).toBe(true)
    expect(sales.rows[1]?.cells[1]?.wrap).toBeUndefined()
  })

  it('转换报告写明无损项、数字格式与公式的保留、隐藏工作表', async () => {
    const imported = await importXlsxBytes(await sampleBook())
    expect(entryOf(imported.report, '工作表')).toMatchObject({ fidelity: 'preserved', count: 2 })
    expect(entryOf(imported.report, '合并单元格')).toMatchObject({ fidelity: 'preserved', count: 1 })
    expect(entryOf(imported.report, '数字格式')).toMatchObject({ fidelity: 'preserved', count: 1 })
    expect(entryOf(imported.report, '行高')).toMatchObject({ fidelity: 'preserved', count: 1 })
    expect(entryOf(imported.report, '公式')).toMatchObject({ fidelity: 'preserved', count: 1 })
    expect(entryOf(imported.report, '缺少缓存结果的公式')).toBeUndefined()
    expect(entryOf(imported.report, '隐藏的工作表')).toMatchObject({ fidelity: 'degraded', count: 1 })
    expect(imported.report.direction).toBe('import')
  })

  it('不是工作簿时报错而不是给出空模型', async () => {
    await expect(importXlsxBytes(new Uint8Array([1, 2, 3]))).rejects.toThrow()
  })
})

describe('模型 → XLSX 往返', () => {
  it('导出再导入回来，表名、单元格文本、合并与列宽都还在', async () => {
    const imported = await importXlsxBytes(await sampleBook(), { path: '报表.xlsx' })
    const exported = await exportDocumentXlsx(imported.document, { title: '季度数据' })
    expect(exported.report.direction).toBe('export')
    expect(entryOf(exported.report, '数值与日期')).toMatchObject({ fidelity: 'preserved', count: 2 })
    expect(entryOf(exported.report, '公式')).toMatchObject({ fidelity: 'preserved', count: 1 })
    expect(entryOf(exported.report, '行高（单元格标高过的行）')).toMatchObject({ fidelity: 'preserved', count: 1 })

    const again = await importXlsxBytes(exported.bytes)
    const sheets = sheetsOf(again.document.blocks)
    expect(sheets.map((sheet) => sheet.name)).toEqual(['销售', '备注'])
    const sales = sheets[0]!
    expect(sales.rows[0]?.cells.map((cell) => textOf(cell.runs))).toEqual(['区域', '金额', '占比'])
    expect(sales.rows[1]?.cells.map((cell) => textOf(cell.runs))).toEqual(['华东', '1234.5', '25.00%'])
    const merged = sales.rows[3]?.cells
    expect(merged?.[0]?.colSpan).toBe(2)
    // 数值、格式代码与公式走后写的包也还在，不是退化成一堆静态文本
    expect(sales.rows[1]?.cells[1]?.value).toBe(1234.5)
    expect(sales.rows[1]?.cells[2]?.value).toBe(0.25)
    expect(sales.rows[1]?.cells[2]?.numberFormat).toBe('0.00%')
    expect(sales.rows[2]?.cells[1]?.formula).toBe('SUM(B2:B2)')
  })

  it('导出的文件里数据格是真正的数值与公式（ExcelJS 直接读包校验）', async () => {
    const imported = await importXlsxBytes(await sampleBook(), { path: '报表.xlsx' })
    const exported = await exportDocumentXlsx(imported.document)
    const book = new ExcelJS.Workbook()
    await book.xlsx.load(exported.bytes.buffer.slice(
      exported.bytes.byteOffset,
      exported.bytes.byteOffset + exported.bytes.byteLength,
    ) as ArrayBuffer)
    const sheet = book.getWorksheet('销售')!
    const amount = sheet.getCell('B2').value
    expect(typeof amount).toBe('number')
    expect(amount).toBe(1234.5)
    expect(sheet.getCell('C2').numFmt).toBe('0.00%')
    expect(sheet.getCell('C2').value).toBe(0.25)
    // 字体名按模型写回真正的 xlsx 字体定义，不是只存在模型里
    expect(sheet.getCell('A2').font?.name).toBe('微软雅黑')
    expect(sheet.getCell('A2').font?.size).toBe(12)
    expect(sheet.getRow(1).height).toBe(24)
    // 被合并盖住的 B4 不跟着锚点格套样式、也不单独出 <c>（源稿里它本来就不存在）
    const zip = await JSZip.loadAsync(exported.bytes)
    const sheetXml = await zip.file('xl/worksheets/sheet1.xml')!.async('string')
    expect(sheetXml).toContain('<mergeCell ref="A4:B4"/>')
    expect(sheetXml).not.toMatch(/<c r="B4"[^>]*\bs=/)
    // ExcelJS 给每行硬写的 dyDescent 不去掉的话，真 Excel 会把没设行高的行重算成 15 / 12 磅
    expect(sheetXml).not.toContain('x14ac:dyDescent="0.25"')
    // 换行只给开了的那一格写（源稿里 A2），不是所有格子都套 wrapText
    const stylesXml = await zip.file('xl/styles.xml')!.async('string')
    expect((stylesXml.match(/wrapText="1"/g) ?? []).length).toBe(1)
    const total = sheet.getCell('B3').value
    expect(total).toMatchObject({ formula: 'SUM(B2:B2)', result: 1234.5 })
  })

  it('单元格里的图片写进 xl/media，锚在所在格格子，报告记 preserved 而不是 dropped', async () => {
    const png =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
    const src = `data:image/png;base64,${png}`
    const doc: DocDocument = {
      version: DOC_MODEL_VERSION,
      title: '带图报表',
      provenance: { format: 'model' },
      blocks: [
        {
          id: 's1',
          type: 'sheet',
          name: '销售',
          rows: [
            {
              cells: [
                { runs: [{ type: 'text', text: '区域' }] },
                { runs: [{ type: 'text', text: '趋势' }] },
              ],
            },
            {
              cells: [
                { runs: [{ type: 'text', text: '华东' }] },
                {
                  runs: [
                    { type: 'image', src, alt: '趋势示意', width: 120, height: 80 },
                  ],
                },
              ],
            },
          ],
        },
      ],
    }
    const exported = await exportDocumentXlsx(doc)
    expect(entryOf(exported.report, '单元格内图片（浮在单元格上的图片）')).toMatchObject({
      fidelity: 'preserved',
      count: 1,
    })

    // 包的层次：xl/media 有图片字节、[Content_Types] 有 png 的声明、工作表有 drawing 引用
    const zip = await JSZip.loadAsync(exported.bytes)
    const media = Object.keys(zip.files).filter((name) => name.startsWith('xl/media/') && !zip.files[name]!.dir)
    expect(media).toHaveLength(1)
    expect(await zip.file(media[0]!)!.async('base64')).toBe(png)
    const contentTypes = await zip.file('[Content_Types].xml')!.async('string')
    expect(contentTypes).toContain('<Default Extension="png" ContentType="image/png"/>')
    expect(contentTypes).toContain('drawing')

    // 真的 ExcelJS 读得回来：一张图，锤在 B2 这格
    const book = new ExcelJS.Workbook()
    await book.xlsx.load(exported.bytes.buffer.slice(
      exported.bytes.byteOffset,
      exported.bytes.byteOffset + exported.bytes.byteLength,
    ) as ArrayBuffer)
    const sheet = book.getWorksheet('销售')!
    const images = sheet.getImages()
    expect(images).toHaveLength(1)
    const range = images[0]!.range as { tl?: { nativeCol?: number; nativeRow?: number } }
    expect(range.tl?.nativeCol).toBe(1)
    expect(range.tl?.nativeRow).toBe(1)
    // 文字格不受图片影响
    expect(sheet.getCell('B1').value).toBe('趋势')

    // oneCellAnchor 不带 editAs（它只属于 twoCellAnchor，严格读包器会拒收整张图）
    const drawingXml = await zip.file('xl/drawings/drawing1.xml')!.async('string')
    expect(drawingXml).toContain('<xdr:oneCellAnchor>')
    expect(drawingXml).not.toContain('editAs=')

    // jpg 写成 xl/media/*.jpeg 与 ContentType image/jpeg（Content_Types 拼的是 image/<扩展名>）
    const jpeg = await exportDocumentXlsx({
      ...doc,
      blocks: [
        {
          id: 's1',
          type: 'sheet',
          name: '销售',
          rows: [
            {
              cells: [
                { runs: [{ type: 'image', src: 'data:image/jpeg;base64,/9j/4AAQSkZJRg==' }] },
              ],
            },
          ],
        },
      ],
    })
    const jpegZip = await JSZip.loadAsync(jpeg.bytes)
    expect(Object.keys(jpegZip.files)).toContain('xl/media/image1.jpeg')
    expect(await jpegZip.file('[Content_Types].xml')!.async('string')).toContain(
      '<Default Extension="jpeg" ContentType="image/jpeg"/>',
    )

    // 同一张图在两个格子里只存一份 media 部件，两个格各指一次
    const twice: DocDocument = {
      ...doc,
      blocks: [
        {
          id: 's1',
          type: 'sheet',
          name: '销售',
          rows: [
            { cells: [{ runs: [{ type: 'image', src }] }, { runs: [{ type: 'image', src }] }] },
          ],
        },
      ],
    }
    const two = await exportDocumentXlsx(twice)
    const twoZip = await JSZip.loadAsync(two.bytes)
    expect(Object.keys(twoZip.files).filter((name) => name.startsWith('xl/media/') && !twoZip.files[name]!.dir)).toHaveLength(1)
    expect(entryOf(two.report, '单元格内图片（浮在单元格上的图片）')).toMatchObject({ count: 2 })
  })
})
