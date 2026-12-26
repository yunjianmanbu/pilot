/**
 * Canonical 文档模型 → DOCX（边界适配器，导出方向）。
 *
 * 复用 `docx.ts` 那份已经在跑的 OOXML 部件拼装，但可见层保真都走「真结构」：
 * 列表写成 `numbering.xml` 的 Word 自动编号（带 numFmt 与起始值，可在 Word 里
 * 继续编号）、合并单元格写成 `w:gridSpan` / `w:vMerge`、对齐写 `w:jc`、上标下标
 * / 颜色 / 高亮写进 run 的 `w:rPr`。超链接的外观放在 `Hyperlink` 字符样式里，
 * 所以「导出再导入」不会凭空多出一个下划线标记。
 *
 * 映射里真会丢的东西（多行表头只留一行、空表格）一律写进报告；报告里的「无损」
 * 项按模型里实际统计到的数量写，与导入报告同一口径。
 */

import type { DocBlockNode, DocDocument, DocInline, DocTableRow } from './doc-model'
import { createReport, recordReport, type ConversionReport } from './doc-report'
import { docxParts, type DocxOptions, type DocxPart } from './docx'
import type { DocBlock, DocGridRow, DocRun } from './doc-export'
import { walkInline } from './doc-model'

export interface ExportedDocx {
  parts: DocxPart[]
  report: ConversionReport
}

export interface ExportDocxOptions extends DocxOptions {
  /** 文档属性里的标题；缺省用模型里的 `title`。 */
  title?: string
}

function sameRun(a: DocRun, b: DocRun): boolean {
  return (
    Boolean(a.bold) === Boolean(b.bold) &&
    Boolean(a.italic) === Boolean(b.italic) &&
    Boolean(a.code) === Boolean(b.code) &&
    Boolean(a.strike) === Boolean(b.strike) &&
    Boolean(a.underline) === Boolean(b.underline) &&
    Boolean(a.sup) === Boolean(b.sup) &&
    Boolean(a.sub) === Boolean(b.sub) &&
    (a.color ?? '') === (b.color ?? '') &&
    (a.highlight ?? '') === (b.highlight ?? '') &&
    (a.size ?? 0) === (b.size ?? 0) &&
    (a.href ?? '') === (b.href ?? '')
  )
}

/** 行内节点 → Word run。`break` 折成文本里的换行，`docx.ts` 会写成 `<w:br/>`。 */
export function inlineToRuns(nodes: readonly DocInline[]): DocRun[] {
  const out: DocRun[] = []
  const push = (run: DocRun): void => {
    const prev = out[out.length - 1]
    if (prev && sameRun(prev, run)) {
      prev.text += run.text
      return
    }
    out.push(run)
  }
  for (const node of nodes) {
    if (node.type === 'break') {
      push({ text: '\n' })
      continue
    }
    const run: DocRun = { text: node.text }
    for (const mark of node.marks ?? []) {
      if (mark.type === 'link') run.href = mark.href
      else if (mark.type === 'color') run.color = mark.value
      else if (mark.type === 'highlight') run.highlight = mark.value
      else if (mark.type === 'size') run.size = mark.value
      else run[mark.type] = true
    }
    push(run)
  }
  // 段首段尾的换行没有意义，留着只会在 Word 里多出一行空行
  while (out.length > 0) {
    const first = out[0]
    if (!first) break
    first.text = first.text.replace(/^\n+/, '')
    if (first.text) break
    out.shift()
  }
  const last = out[out.length - 1]
  if (last) {
    last.text = last.text.replace(/\n+$/, '')
    if (!last.text) out.pop()
  }
  return out.filter((run) => run.text.length > 0)
}

/** 模型的表格行 → 带表头标记、合并范围的表格行；合并范围原样写出。 */
function tableBlock(rows: readonly DocTableRow[], report: ConversionReport, widths?: readonly number[]): DocBlock | null {
  if (rows.length === 0) return null
  const extraHeader = rows.slice(1).filter((row) => row.header).length
  if (extraHeader > 0) {
    recordReport(report, '多行表头', 'degraded', extraHeader, '只有第一行写成 Word 表头（跨页重复），其余表头行按普通行导出')
  }
  const grid: DocGridRow[] = rows.map((row) => ({
    ...(row.header ? { header: true } : {}),
    cells: row.cells.map((cell) => ({
      runs: inlineToRuns(cell.runs),
      ...(cell.colSpan && cell.colSpan > 1 ? { colSpan: cell.colSpan } : {}),
      ...(cell.rowSpan && cell.rowSpan > 1 ? { rowSpan: cell.rowSpan } : {}),
      ...(cell.shade ? { shade: cell.shade } : {}),
      ...(cell.align ? { align: cell.align } : {}),
    })),
  }))
  return { type: 'grid', rows: grid, ...(widths && widths.length > 0 ? { widths: [...widths] } : {}) }
}

function toBlocks(blocks: readonly DocBlockNode[], report: ConversionReport): DocBlock[] {
  const out: DocBlock[] = []
  for (const block of blocks) {
    if (block.type === 'paragraph') {
      out.push({
        type: 'paragraph',
        runs: inlineToRuns(block.runs),
        ...(block.align ? { align: block.align } : {}),
        ...(block.format ? { format: block.format } : {}),
      })
    } else if (block.type === 'heading') {
      out.push({
        type: 'heading',
        level: block.level,
        runs: inlineToRuns(block.runs),
        ...(block.align ? { align: block.align } : {}),
        ...(block.format ? { format: block.format } : {}),
      })
    } else if (block.type === 'list') {
      out.push({
        type: 'list',
        ordered: block.ordered,
        // 一切都走 Word 自动编号：编号样式与起始值都写进 numbering.xml
        autoNumber: true,
        ...(block.ordered && block.start !== undefined && block.start > 1 ? { start: block.start } : {}),
        ...(block.ordered && block.format ? { format: block.format } : {}),
        items: block.items.map((item) => toBlocks(item.blocks, report)),
      })
    } else {
      const table = tableBlock(block.rows, report, block.widths)
      if (table) out.push(table)
      else recordReport(report, '空表格', 'dropped', 1, '没有任何行的表格不导出')
    }
  }
  return out
}

/** 模型 → 完整的 docx 部件列表（调用方负责 zip 打包与写盘）。 */
export function exportDocumentDocx(doc: DocDocument, options: ExportDocxOptions = {}): ExportedDocx {
  const report = createReport({ direction: 'export', sourceFormat: 'model', targetFormat: 'docx' })
  const blocks = toBlocks(doc.blocks, report)
  const parts = docxParts(options.title ?? doc.title ?? '文档', blocks, {
    ...(options.language ? { language: options.language } : {}),
    ...(options.createdAt ? { createdAt: options.createdAt } : {}),
  })

  const tally = {
    headings: 0,
    paragraphs: 0,
    lists: 0,
    listItems: 0,
    tables: 0,
    mergedCells: 0,
    tableWidths: 0,
    shades: 0,
    cellAlign: 0,
    align: 0,
    format: 0,
    bold: 0,
    italic: 0,
    underline: 0,
    strike: 0,
    sup: 0,
    sub: 0,
    code: 0,
    color: 0,
    highlight: 0,
    size: 0,
    links: 0,
  }
  // 列表项里的段落算在「列表项」名下，不重复计成「段落」（与导入报告口径一致）
  const countBlocks = (list: readonly DocBlockNode[], topLevel: boolean): void => {
    for (const block of list) {
      if (block.type === 'paragraph') {
        if (topLevel) tally.paragraphs += 1
        if (block.align && block.align !== 'left') tally.align += 1
        if (block.format) tally.format += 1
      } else if (block.type === 'heading') {
        tally.headings += 1
        if (block.align && block.align !== 'left') tally.align += 1
        if (block.format) tally.format += 1
      } else if (block.type === 'list') {
        tally.lists += 1
        tally.listItems += block.items.length
        for (const item of block.items) countBlocks(item.blocks, false)
      } else {
        tally.tables += 1
        if (block.widths && block.widths.length > 0) tally.tableWidths += 1
        for (const row of block.rows) {
          for (const cell of row.cells) {
            if ((cell.colSpan ?? 1) > 1 || (cell.rowSpan ?? 1) > 1) tally.mergedCells += 1
            if (cell.shade) tally.shades += 1
            if (cell.align && cell.align !== 'left') tally.cellAlign += 1
          }
        }
      }
    }
  }
  countBlocks(doc.blocks, true)
  walkInline(doc, (node) => {
    if (node.type === 'break') return
    for (const mark of node.marks ?? []) {
      if (mark.type === 'link') tally.links += 1
      else tally[mark.type] += 1
    }
  })
  recordReport(report, '标题（Word 内置 Heading 样式，出现在导航窗格）', 'preserved', tally.headings)
  recordReport(report, '段落', 'preserved', tally.paragraphs)
  recordReport(report, '列表编号（Word 自动编号：编号样式与起始值可续号）', 'preserved', tally.lists)
  recordReport(report, '列表项', 'preserved', tally.listItems)
  recordReport(report, '表格（真实 Word 表格 + 表头行 + 合并范围）', 'preserved', tally.tables)
  recordReport(report, '合并单元格', 'preserved', tally.mergedCells)
  recordReport(report, '表格列宽', 'preserved', tally.tableWidths)
  recordReport(report, '单元格底纹', 'preserved', tally.shades)
  recordReport(report, '单元格对齐', 'preserved', tally.cellAlign)
  recordReport(report, '段落对齐', 'preserved', tally.align)
  recordReport(report, '缩进、行距与段间距', 'preserved', tally.format)
  recordReport(report, '粗体', 'preserved', tally.bold)
  recordReport(report, '斜体', 'preserved', tally.italic)
  recordReport(report, '下划线', 'preserved', tally.underline)
  recordReport(report, '删除线', 'preserved', tally.strike)
  recordReport(report, '上标/下标', 'preserved', tally.sup + tally.sub)
  recordReport(report, '等宽代码', 'preserved', tally.code)
  recordReport(report, '文字颜色', 'preserved', tally.color)
  recordReport(report, '文字高亮', 'preserved', tally.highlight)
  recordReport(report, '字号（直接格式，写进 w:sz）', 'preserved', tally.size)
  recordReport(report, '超链接（外部地址）', 'preserved', tally.links)
  return { parts, report }
}
