/**
 * Canonical 文档模型 → XLSX（边界适配器，导出方向）。
 *
 * 一个 `sheet` 顶层块写出一张工作表：行/列按模型原样落位，合并写成真正的合并
 * 单元格，字体、字色、字号、底纹、对齐、边框与列宽都写进 Excel 的样式。
 * 模型里的单元格带原值（`value`，电子表格导入时写入）时按**数值/布尔/日期序列值**
 * 写回去并套上 `numberFormat`，带 `formula` 时写回公式与缓存结果——导出的格子
 * 还能排序、求和、重算。没有原值的格子（来自 Word / Markdown 或手改文字）
 * 只能按文字写出，报告里写明。
 *
 * 不是 `sheet` 的顶层块（标题、段落、列表、表格、幻灯片）不丢：收进一张「正文」
 * 工作表，按行顺次写出，报告记降级。
 *
 * 用 ExcelJS 写包（导入方向同一个库，解析口径一致），纯函数，主进程 / 渲染进程 /
 * node 测试共用。
 */

import ExcelJS, {
  type Border as ExcelBorder,
  type Borders,
  type Cell as ExcelCell,
  type Font as ExcelFont,
} from 'exceljs'
import JSZip from 'jszip'
import {
  DOC_HIGHLIGHT_COLORS,
  DOC_ROW_HEIGHT_MAX,
  DOC_SHEET_NAME_BAD,
  DOC_SHEET_NAME_MAX,
  type DocBlockNode,
  type DocBorderLine,
  type DocCellBorder,
  type DocDocument,
  type DocHighlight,
  type DocInline,
  type DocListItem,
  type DocMark,
  type DocSheetNode,
  type DocTableRow,
  type DocTableCell,
} from './doc-model'
import { inlineToRuns } from './doc-export-docx'
import { docImageDisplayPx, parseDocImage } from './doc-image'
import { createReport, recordReport, type ConversionReport } from './doc-report'
import type { DocRun } from './doc-export'

export interface ExportXlsxOptions {
  /** 文档属性里的标题；缺省用模型里的 `title`。 */
  title?: string
}

export interface ExportedXlsx {
  bytes: Uint8Array
  report: ConversionReport
}

interface Tally {
  sheets: number
  rows: number
  cells: number
  merges: number
  richCells: number
  numericCells: number
  formulaCells: number
  mixedFontNumeric: number
  headerRows: number
  links: number
  images: number
  /** 解析不出图片部件的图片（模型校验已挡，这里兜底计数）。 */
  imagesUnreadable: number
  highlights: number
  highlightDropped: number
  widthsSheets: number
  heightSheets: number
  frozenSheets: number
  contentBlocks: number
  slideBlocks: number
  nestedLists: number
}

function emptyTally(): Tally {
  return {
    sheets: 0,
    rows: 0,
    cells: 0,
    merges: 0,
    richCells: 0,
    numericCells: 0,
    formulaCells: 0,
    mixedFontNumeric: 0,
    headerRows: 0,
    links: 0,
    images: 0,
    imagesUnreadable: 0,
    highlights: 0,
    highlightDropped: 0,
    widthsSheets: 0,
    heightSheets: 0,
    frozenSheets: 0,
    contentBlocks: 0,
    slideBlocks: 0,
    nestedLists: 0,
  }
}

/* ------------------------------------------------------------------ */
/* 样式：模型 → ExcelJS                                                 */
/* ------------------------------------------------------------------ */

function hexToArgb(color: string | undefined): string | undefined {
  if (!color) return undefined
  const digits = color.replace(/^#/, '')
  if (/^[0-9a-fA-F]{6}$/.test(digits)) return `FF${digits.toUpperCase()}`
  if (/^[0-9a-fA-F]{8}$/.test(digits)) return digits.toUpperCase()
  return undefined
}

function highlightArgb(name: DocHighlight | undefined): string | undefined {
  if (!name) return undefined
  return hexToArgb(DOC_HIGHLIGHT_COLORS[name])
}

function runFont(run: DocRun): Partial<ExcelFont> {
  const font: Partial<ExcelFont> = {}
  if (run.bold) font.bold = true
  if (run.italic) font.italic = true
  if (run.underline) font.underline = true
  if (run.strike) font.strike = true
  if (run.sup) font.vertAlign = 'superscript'
  if (run.sub) font.vertAlign = 'subscript'
  const color = hexToArgb(run.color)
  if (color) font.color = { argb: color }
  if (run.size && Number.isFinite(run.size)) {
    font.size = Math.min(200, Math.max(4, Math.round(run.size * 2) / 2))
  }
  if (run.code) font.name = 'Consolas'
  else if (run.font) font.name = run.font
  return font
}

/** 格子没有可见文字时，把 `cell.marks` 折成一个空 run，只为算出字体。 */
function fontOfMarks(marks: readonly DocMark[] | undefined): Partial<ExcelFont> {
  if (!marks || marks.length === 0) return {}
  const run: DocRun = { text: '' }
  for (const mark of marks) {
    if (mark.type === 'link') continue
    if (mark.type === 'color') run.color = mark.value
    else if (mark.type === 'highlight') run.highlight = mark.value
    else if (mark.type === 'size') run.size = mark.value
    else if (mark.type === 'font') run.font = mark.value
    else run[mark.type] = true
  }
  return runFont(run)
}

const BORDER_STYLE: Record<DocBorderLine['style'], ExcelBorder['style']> = {
  solid: 'thin',
  double: 'double',
  dashed: 'dashed',
  dotted: 'dotted',
}

function excelBorder(edge: DocCellBorder | undefined): Partial<ExcelBorder> | undefined {
  if (!edge || typeof edge !== 'object') return undefined
  let style = BORDER_STYLE[edge.style]
  if (edge.style === 'solid') {
    if (edge.width >= 2.25) style = 'thick'
    else if (edge.width > 1) style = 'medium'
  }
  return { style, color: { argb: hexToArgb(edge.color) ?? 'FF000000' } }
}

/* ------------------------------------------------------------------ */
/* 行内内容 → 单元格值                                                  */
/* ------------------------------------------------------------------ */

function sameFont(a: Partial<ExcelFont>, b: Partial<ExcelFont>): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

function runsText(runs: readonly DocRun[]): string {
  return runs.map((run) => run.text).join('')
}

interface CellBold {
  /** 表头行：没有显式粗体的文字补成粗体。 */
  header: boolean
}

function markHighlights(runs: readonly DocRun[], tally: Tally): string | undefined {
  for (const run of runs) {
    if (run.highlight) {
      tally.highlights += 1
      return highlightArgb(run.highlight as DocHighlight)
    }
  }
  return undefined
}

/** ExcelJS 的 Image 只认 png / jpeg / gif；模型里的 jpg 要写成 jpeg，包的 Content_Types 才是 image/jpeg。 */
const XLSX_IMAGE_EXTENSION: Record<string, string> = {
  png: 'png',
  jpg: 'jpeg',
  gif: 'gif',
  webp: 'webp',
  bmp: 'bmp',
}

/** 同一个工作簿里同一张图（字节相同）只挂一份 media 部件（否则同名图会重复存一份）。 */
const workbookImageIds = new WeakMap<ExcelJS.Workbook, Map<string, number>>()

function imageIdFor(workbook: ExcelJS.Workbook, info: { base64: string; ext: string; mime: string }): number {
  let seen = workbookImageIds.get(workbook)
  if (!seen) {
    seen = new Map()
    workbookImageIds.set(workbook, seen)
  }
  const existing = seen.get(info.base64)
  if (existing !== undefined) return existing
  const id = workbook.addImage({
    extension: (XLSX_IMAGE_EXTENSION[info.ext] ?? info.ext) as ExcelJS.Image['extension'],
    // ExcelJS 把 base64 当完整 data URL 存，压包时再取逗号后的字节
    base64: `data:${info.mime};base64,${info.base64}`,
  })
  seen.set(info.base64, id)
  return id
}

/**
 * 单元格里的图片 → 浮在格子上的图片（`xl/media`）。Excel 的工作表没有行内图片，
 * 只能写成锚在单元格左上角的 oneCellAnchor（移动跟单元格走、不随列宽缩放）；
 * 宽高按模型里的显示尺寸（像素），没写就读原图自身尺寸。
 */
function placeCellImage(
  worksheet: ExcelJS.Worksheet,
  rowNumber: number,
  col: number,
  offset: number,
  run: DocRun,
  tally: Tally,
): void {
  const image = run.image
  const info = parseDocImage(image?.src)
  if (!image || !info) {
    tally.imagesUnreadable += 1
    return
  }
  const imageId = imageIdFor(worksheet.workbook, info)
  const px = docImageDisplayPx(image, info.base64)
  worksheet.addImage(imageId, {
    // 同一格里有多张图时向右错开一格，不叠在一起
    tl: { col: col - 1 + offset, row: rowNumber - 1 },
    ext: { width: px.width, height: px.height },
    editAs: 'oneCell',
  })
  tally.images += 1
}

/** 把模型单元格写进工作表的 (row, col)。返回是否写入了内容。 */
function writeCell(
  worksheet: ExcelJS.Worksheet,
  rowNumber: number,
  col: number,
  cell: DocTableCell,
  tally: Tally,
  options: CellBold,
): void {
  const target = worksheet.getCell(rowNumber, col)
  const rawRuns = inlineToRuns(cell.runs)
  const textRuns = rawRuns.filter((run) => run.image === undefined)
  const imageRuns = rawRuns.filter((run) => run.image !== undefined)

  const text = runsText(textRuns)
  const links = textRuns.filter((run) => typeof run.href === 'string' && run.href !== '')
  const fonts = textRuns.map(runFont)
  // 没有可见文字的格（公式还没算过结果）把字体记在 `cell.marks` 上，数值分支用它当首个字体
  const ownFont = fontOfMarks(cell.marks)
  const headerFont: Partial<ExcelFont> = options.header ? { bold: true } : {}
  let cellFont: Partial<ExcelFont> | undefined
  let value: ExcelJS.CellValue = null
  const numeric = cell.value !== undefined || (typeof cell.formula === 'string' && cell.formula !== '')

  if (numeric) {
    // 有原值：写数值/布尔/日期序列值（带公式时写公式 + 缓存结果），Excel 里可直接计算
    if (typeof cell.formula === 'string' && cell.formula !== '') {
      tally.formulaCells += 1
      value = { formula: cell.formula, ...(cell.value !== undefined ? { result: cell.value } : {}) }
    } else {
      tally.numericCells += 1
      value = cell.value as number | boolean
    }
    if (cell.numberFormat) target.numFmt = cell.numberFormat
    // 数值格不能同时是富文本：字体只能取首段（混合样式时记一笔）
    const first = fonts[0] ?? {}
    cellFont = { ...headerFont, ...ownFont, ...first }
    if (fonts.length > 1 && !fonts.every((font) => sameFont(font, fonts[0]!))) tally.mixedFontNumeric += 1
  } else if (links.length > 0) {
    tally.links += 1
    const href = links[0]?.href ?? ''
    value = { text, hyperlink: href }
    cellFont = { ...headerFont, ...fonts[0] }
    const linkColor = fonts.find((font) => font.color)?.color
    if (linkColor) cellFont.color = linkColor
    if (textRuns.some((run) => run.bold)) cellFont.bold = true
  } else if (text === '') {
    value = null
  } else if (textRuns.length === 0 || fonts.every((font) => sameFont(font, fonts[0]!))) {
    value = text
    const first = fonts[0] ?? {}
    cellFont = { ...headerFont, ...first }
  } else {
    // 一格内多种样式：写富文本，每段带自己的字体
    tally.richCells += 1
    value = {
      richText: textRuns.map((run, index) => ({
        text: run.text,
        font: { ...(options.header ? { bold: true } : {}), ...fonts[index] },
      })),
    }
    if (textRuns.some((run) => run.code)) cellFont = undefined
  }
  target.value = value
  if (cellFont && Object.keys(cellFont).length > 0) target.font = cellFont

  // 高亮：Excel 没有字符级高亮，能落到格子底纹时就落，格子里已有底纹时记降级
  let fillArgb = hexToArgb(cell.shade)
  const highlight = markHighlights(textRuns, tally)
  if (highlight) {
    if (fillArgb) tally.highlightDropped += 1
    else fillArgb = highlight
  }
  if (fillArgb) target.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: fillArgb } }

  const alignment: Partial<ExcelJS.Alignment> = {}
  if (cell.wrap) alignment.wrapText = true
  if (cell.align) alignment.horizontal = cell.align
  if (cell.vAlign) alignment.vertical = cell.vAlign === 'center' ? 'middle' : 'bottom'
  if (Object.keys(alignment).length > 0) target.alignment = alignment

  if (cell.borders) {
    const borders: Partial<Borders> = {}
    const top = excelBorder(cell.borders.top)
    const left = excelBorder(cell.borders.left)
    const bottom = excelBorder(cell.borders.bottom)
    const right = excelBorder(cell.borders.right)
    if (top) borders.top = top
    if (left) borders.left = left
    if (bottom) borders.bottom = bottom
    if (right) borders.right = right
    if (Object.keys(borders).length > 0) target.border = borders
  }

  // 图片放在格子右下角之外：先写完文本与样式，再挂图片
  for (const [index, run] of imageRuns.entries()) {
    placeCellImage(worksheet, rowNumber, col, index, run, tally)
  }
  tally.cells += 1
}

/** 行列表写进工作表，从 `startRow` 开始；合并单元格写完后立刻合并。 */
function writeRows(
  worksheet: ExcelJS.Worksheet,
  startRow: number,
  rows: readonly DocTableRow[],
  tally: Tally,
): number {
  let rowNumber = startRow
  for (const row of rows) {
    const header = row.header === true
    if (header) tally.headerRows += 1
    let col = 1
    for (const cell of row.cells) {
      writeCell(worksheet, rowNumber, col, cell, tally, { header })
      const colSpan = Math.max(1, Math.trunc(cell.colSpan ?? 1))
      const rowSpan = Math.max(1, Math.trunc(cell.rowSpan ?? 1))
      if (colSpan > 1 || rowSpan > 1) {
        // 被盖住的格不写样式也不单独出 <c>（源稿里它们本来就不存在）：真的 Excel 读回时，
        // 被合并盖住的 B1:D1 会跟着锚点格变成粗体 14 号微软雅黑，而源稿里它们是默认字体
        worksheet.mergeCellsWithoutStyle(rowNumber, col, rowNumber + rowSpan - 1, col + colSpan - 1)
        tally.merges += 1
      }
      col += colSpan
    }
    rowNumber += 1
    tally.rows += 1
  }
  return rowNumber
}

/* ------------------------------------------------------------------ */
/* 表名与列宽                                                          */
/* ------------------------------------------------------------------ */

function uniqueSheetName(raw: string, used: Set<string>, index: number): string {
  let base = raw.replace(DOC_SHEET_NAME_BAD, '_').replace(/^'+|'+$/g, '').trim()
  if (base === '') base = `Sheet${index + 1}`
  base = base.slice(0, DOC_SHEET_NAME_MAX)
  let name = base
  let n = 2
  while (used.has(name.toLowerCase())) {
    const suffix = `_${n}`
    name = `${base.slice(0, DOC_SHEET_NAME_MAX - suffix.length)}${suffix}`
    n += 1
  }
  used.add(name.toLowerCase())
  return name
}

function applyWidths(worksheet: ExcelJS.Worksheet, widths: readonly number[] | undefined, tally: Tally): void {
  if (!widths || widths.length === 0) return
  let used = false
  worksheet.columns = widths.map((width) => {
    const value = typeof width === 'number' && Number.isFinite(width) && width > 0 ? width : 9
    used = true
    return { width: Math.min(255, Math.max(1, Math.round(value * 100) / 100)) }
  })
  if (used) tally.widthsSheets += 1
}

/** 行高：模型里记的自定义行高（磅）按行序写回 `row/@ht`（ExcelJS 会同时写上 `customHeight`）。 */
function applyHeights(worksheet: ExcelJS.Worksheet, heights: readonly number[] | undefined, tally: Tally): void {
  if (!heights || heights.length === 0) return
  let used = false
  heights.forEach((height, index) => {
    if (typeof height !== 'number' || !Number.isFinite(height) || height <= 0) return
    const value = Math.min(DOC_ROW_HEIGHT_MAX, Math.round(height * 100) / 100)
    // 与默认行高相同的不写：写了 `customHeight` 就把这行锁成固定高度，源稿里它还是随字体自动撑开的
    if (Math.abs(value - 15) <= 0.05) return
    worksheet.getRow(index + 1).height = value
    used = true
  })
  if (used) tally.heightSheets += 1
}

/** 冻结窗格：模型里记的冻结行数/列数写回视图，打开时表头与左侧标签不随滚动跑掉。 */
function applyFreeze(worksheet: ExcelJS.Worksheet, freeze: DocSheetNode['freeze'], tally: Tally): void {
  if (!freeze) return
  const rows = Math.max(0, Math.round(freeze.rows))
  const cols = Math.max(0, Math.round(freeze.cols))
  if (rows === 0 && cols === 0) return
  worksheet.views = [{ state: 'frozen', xSplit: cols, ySplit: rows, topLeftCell: `A${rows + 1}` }]
  tally.frozenSheets += 1
}

/* ------------------------------------------------------------------ */
/* 非表格块 → 行                                                        */
/* ------------------------------------------------------------------ */

function withMarks(runs: readonly DocInline[], extra: readonly DocMark[]): DocInline[] {
  return runs.map((node) => {
    if (node.type !== 'text') return node
    const marks = [...(node.marks ?? [])]
    for (const mark of extra) {
      if (!marks.some((existing) => existing.type === mark.type)) marks.push(mark)
    }
    return marks.length > 0 ? { ...node, marks } : node
  })
}

const HEADING_SIZE: Record<number, number> = { 1: 18, 2: 16, 3: 14, 4: 13, 5: 12, 6: 11 }

function textRow(runs: readonly DocInline[]): DocTableRow {
  return { cells: [{ runs: [...runs] }] }
}

function listRows(item: DocListItem, depth: number, prefix: string, tally: Tally, out: DocTableRow[]): void {
  let used = false
  for (const block of item.blocks) {
    if (!used && block.type === 'paragraph') {
      used = true
      out.push(textRow([{ type: 'text', text: prefix }, ...block.runs]))
      continue
    }
    if (block.type === 'list') {
      tally.nestedLists += 1
      const nestedPrefix = `${prefix}    `
      for (const [index, child] of block.items.entries()) {
        listRows(child, depth + 1, `${nestedPrefix}${block.ordered ? `${index + 1}. ` : '• '}`, tally, out)
      }
      continue
    }
    if (!used) {
      used = true
      out.push(textRow([{ type: 'text', text: prefix }, ...blocksInline(block)]))
      continue
    }
    blockRows(block, tally, out, depth + 1)
  }
  if (!used) out.push(textRow([{ type: 'text', text: prefix.trimEnd() }]))
}

/** 表格之外的块没有「行内形态」时的折中：把文字抽出来当一段。 */
function blocksInline(block: DocBlockNode): DocInline[] {
  const out: DocInline[] = []
  const pushText = (runs: readonly DocInline[]): void => {
    if (out.length > 0) out.push({ type: 'break' })
    out.push(...runs)
  }
  if (block.type === 'paragraph' || block.type === 'heading') pushText(block.runs)
  else if (block.type === 'table' || block.type === 'sheet') {
    for (const row of block.rows.slice(0, 1)) {
      for (const [index, cell] of row.cells.entries()) {
        if (index > 0) pushText([{ type: 'text', text: ' ' }])
        pushText(cell.runs)
      }
    }
  } else if (block.type === 'slide') {
    if (block.title) pushText(block.title)
  } else if (block.type === 'list') {
    for (const item of block.items) {
      for (const child of item.blocks) out.push(...blocksInline(child))
    }
  }
  return out
}

function blockRows(block: DocBlockNode, tally: Tally, out: DocTableRow[], depth = 0): void {
  switch (block.type) {
    case 'heading': {
      const size = HEADING_SIZE[block.level] ?? 13
      out.push(textRow(withMarks(block.runs, [{ type: 'bold' }, { type: 'size', value: size }])))
      return
    }
    case 'paragraph':
      out.push(textRow(block.runs))
      return
    case 'list': {
      for (const [index, item] of block.items.entries()) {
        listRows(item, depth, block.ordered ? `${index + 1}. ` : '• ', tally, out)
      }
      return
    }
    case 'table':
    case 'sheet':
      for (const row of block.rows) out.push(row)
      return
    case 'slide': {
      tally.slideBlocks += 1
      const label = `第 ${tally.slideBlocks} 页`
      const titleRuns: DocInline[] = block.title ? [...block.title] : []
      const text = titleRuns.map((node) => (node.type === 'text' ? node.text : '\n')).join('').trim()
      out.push(
        textRow(
          withMarks(
            text === '' ? [{ type: 'text', text: label }] : [{ type: 'text', text: `${label}：` }, ...titleRuns],
            [{ type: 'bold' }, { type: 'size', value: 16 }],
          ),
        ),
      )
      blocksToRows(block.blocks, tally, out)
      for (const note of block.notes ?? []) {
        out.push(textRow(note === '' ? [] : [{ type: 'text', text: `备注：${note}`, marks: [{ type: 'italic' }] }]))
      }
      return
    }
    default:
      return
  }
}

function blocksToRows(blocks: readonly DocBlockNode[], tally: Tally, out: DocTableRow[]): void {
  for (const block of blocks) {
    tally.contentBlocks += 1
    blockRows(block, tally, out)
  }
}

/* ------------------------------------------------------------------ */
/* 入口                                                                */
/* ------------------------------------------------------------------ */

/**
 * 模型 → `.xlsx` 字节 + 报告。
 *
 * 表格之外的顶层块（标题、段落、幻灯片……）收进一张「正文」工作表；如果整篇
 * 一个 `sheet` 都没有，这份工作簿就是正文本身（也不记降级）。
 */
export async function exportDocumentXlsx(
  doc: DocDocument,
  options: ExportXlsxOptions = {},
): Promise<ExportedXlsx> {
  const report = createReport({ direction: 'export', sourceFormat: 'model', targetFormat: 'xlsx' })
  const tally = emptyTally()
  const workbook = new ExcelJS.Workbook()
  workbook.creator = 'Pilot'
  workbook.title = options.title ?? doc.title ?? 'document'
  workbook.created = new Date()

  const used = new Set<string>()
  const pending: DocBlockNode[] = []
  let pendingRows: DocTableRow[] = []
  let sheetIndex = 0

  const flushPending = (): void => {
    if (pending.length === 0) return
    const worksheet = workbook.addWorksheet(uniqueSheetName(doc.title ?? '正文', used, sheetIndex))
    sheetIndex += 1
    pendingRows = []
    blocksToRows(pending, tally, pendingRows)
    writeRows(worksheet, 1, pendingRows, tally)
    pending.length = 0
    pendingRows = []
  }

  const sheetBlocks = doc.blocks.filter((block): block is DocSheetNode => block.type === 'sheet')
  for (const block of doc.blocks) {
    if (block.type !== 'sheet') {
      pending.push(block)
      continue
    }
    flushPending()
    const worksheet = workbook.addWorksheet(uniqueSheetName(block.name, used, sheetIndex))
    sheetIndex += 1
    applyWidths(worksheet, block.widths, tally)
    applyHeights(worksheet, block.heights, tally)
    applyFreeze(worksheet, block.freeze, tally)
    writeRows(worksheet, 1, block.rows, tally)
    tally.sheets += 1
  }
  flushPending()
  if (workbook.worksheets.length === 0) workbook.addWorksheet(uniqueSheetName(doc.title ?? '正文', used, sheetIndex))

  if (sheetBlocks.length === 0 && tally.contentBlocks > 0) {
    recordReport(
      report,
      '正文行',
      'preserved',
      tally.contentBlocks,
      '没有工作表节点，正文按行写进一张工作表；格式只保留行内样式与底纹',
    )
  } else if (tally.contentBlocks > 0) {
    recordReport(
      report,
      '表格之外的块',
      'degraded',
      tally.contentBlocks,
      '标题、段落、列表、代码与幻灯片按行写进一张「正文」工作表，版式不保留',
    )
  }
  recordReport(report, '工作表', 'preserved', tally.sheets || workbook.worksheets.length)
  recordReport(report, '行', 'preserved', tally.rows)
  recordReport(report, '单元格', 'preserved', tally.cells)
  recordReport(report, '合并单元格', 'preserved', tally.merges)
  recordReport(report, '表头行（文字补成粗体）', 'preserved', tally.headerRows)
  recordReport(report, '单元格内混合样式（富文本）', 'preserved', tally.richCells)
  recordReport(report, '超链接', 'preserved', tally.links)
  recordReport(report, '列宽', 'preserved', tally.widthsSheets)
  recordReport(report, '行高（单元格标高过的行）', 'preserved', tally.heightSheets)
  recordReport(
    report,
    '冻结窗格',
    'preserved',
    tally.frozenSheets,
    '冻结的行列数按模型写回，Excel / WPS 打开都能看到固定的表头',
  )
  recordReport(report, '文字高亮（落成底纹）', 'preserved', tally.highlights - tally.highlightDropped)
  recordReport(
    report,
    '文字高亮（格子已有底纹）',
    'dropped',
    tally.highlightDropped,
    'Excel 一个格子只能有一层底纹，已有的底纹保留，高亮丢掉了',
  )
  recordReport(report, '数值与日期', 'preserved', tally.numericCells, '按原值写回并套上数字格式代码（日期为 Excel 序列值），可在 Excel 里直接排序求和')
  recordReport(
    report,
    '公式',
    'preserved',
    tally.formulaCells,
    '公式文本与缓存结果一起写回，Excel 打开时重算',
  )
  recordReport(
    report,
    '数值格的混合字体',
    'degraded',
    tally.mixedFontNumeric,
    '一格内多种字体时数值只能保留首段的字体，数字本身与格式不受影响',
  )
  recordReport(
    report,
    '文字单元格',
    'preserved',
    tally.cells - tally.numericCells - tally.formulaCells,
    '模型里本来就是文字（表头、标签等），按文字写出',
  )
  recordReport(
    report,
    '单元格内图片（浮在单元格上的图片）',
    'preserved',
    tally.images,
    '按模型里的显示尺寸写进 xl/media，锚在所在单元格的左上角（Excel 的工作表没有行内图片，只能是随单元格移动的浮动图片）',
  )
  recordReport(
    report,
    '图片（不是内联位图，写不出图片部件）',
    'dropped',
    tally.imagesUnreadable,
    '模型里的图片只认 data:image/…;base64 的位图，解析不出的图片不进入导出',
  )
  recordReport(
    report,
    '列表层级',
    'degraded',
    tally.nestedLists,
    '嵌套列表用缩进前缀展平成行，项目符号是文字而不是 Excel 的列表样式',
  )

  const buffer = await workbook.xlsx.writeBuffer()
  const raw = buffer instanceof Uint8Array ? new Uint8Array(buffer) : new Uint8Array(buffer as ArrayBuffer)
  return { bytes: await fixSheetXml(raw), report }
}

/**
 * 压完包再改一趟 XML，修 ExcelJS 写出的两处不合 Excel 口径的东西：
 *
 * - 每行硬写 `x14ac:dyDescent="0.25"`：真的 Microsoft Excel 会据此把没设行高的行
 *   重算成 15 或 12 磅（同一份源稿显示 14.4 磅），导出后行高变了。
 * - `oneCellAnchor` 上带 `editAs="oneCell"`：这个属性只属于 `twoCellAnchor`，
 *   schema 里 oneCellAnchor 没有它；ExcelJS 的写法哪怕传 `editAs: 'oneCell'` 也总会写，
 *   严格的读包器（openpyxl 就是）直接拒收整张图。去掉它，语义不变（oneCellAnchor 默认就是随单元格移动）。
 */
async function fixSheetXml(bytes: Uint8Array): Promise<Uint8Array> {
  const source = await JSZip.loadAsync(bytes)
  const out = new JSZip()
  for (const entry of Object.values(source.files)) {
    if (entry.dir) continue
    if (/^xl\/worksheets\/sheet\d+\.xml$/.test(entry.name)) {
      const xml = (await entry.async('string')).split(' x14ac:dyDescent="0.25"').join('')
      out.file(entry.name, xml)
    } else if (/^xl\/drawings\/drawing\d+\.xml$/.test(entry.name)) {
      const xml = (await entry.async('string'))
        .replace(/<xdr:oneCellAnchor editAs="[^"]*">/g, '<xdr:oneCellAnchor>')
      out.file(entry.name, xml)
    } else {
      out.file(entry.name, await entry.async('uint8array'))
    }
  }
  return out.generateAsync({ type: 'uint8array', compression: 'DEFLATE' })
}
