/**
 * 文档模型 → HTML 预览页（「模型映射」视图）。
 *
 * 和 `doc-render-html.ts` 的语义片段不同，这里产出的是**按原生导出版式画的整页**：
 * 幻灯片用与 `doc-export-pptx.ts` 同一组坐标与字号（`doc-slide-geometry.ts`）画成
 * 16:9 白色画布，工作表画成带列标、行号、列宽、行高、合并、底纹、边框、数字显示
 * 与表名标签的 Excel 网格，Word 文档用与 `docx.ts` 同一组页面数字（`doc-word-geometry.ts`）
 * 画成 A4 白纸（见 `doc-word-page.ts`）。模型是真相源，导出是同一棵树投向 OOXML——
 * 所以这份 HTML 与按模型导出的原生文件应当长得一样，用户预览里看到的就是导出会得到的东西。
 *
 * 安全：模型里的文字来自用户文档，一律经 `renderRuns` / `escapeHtml` 转义；产物只进
 * `sandbox=""` 的 iframe，不依赖脚本，也不联网。
 */

import { PPTX_SLIDE_GEOMETRY as G } from './doc-slide-geometry'
import {
  DOC_BORDER_EDGES,
  type DocBlockNode,
  type DocCellBorders,
  type DocDocument,
  type DocInline,
  type DocListItem,
  type DocSheetNode,
  type DocSlideNode,
  type DocTableNode,
  type DocTableRow,
  type DocTableCell,
} from './doc-model'
import { escapeHtml, renderRuns, renderTable } from './doc-render-html'
import { renderWordPageHtml } from './doc-word-page'

export interface ModelPreviewOptions {
  /** 写进 `<title>` 的标题，不上屏。 */
  title?: string
}

/** 预览页的形态：三种格式各自自带整份 HTML（样式内联、无脚本），直接进 sandbox iframe。 */
export type ModelPreviewPage = { kind: 'word' | 'slides' | 'workbook'; html: string }

/** 模型 → 预览页：有幻灯片按幻灯片画，有工作表按工作簿画，其余按 Word 文档画。 */
export function renderModelPreviewHtml(
  doc: DocDocument,
  options: ModelPreviewOptions = {},
): ModelPreviewPage {
  if (doc.blocks.some((block) => block.type === 'slide')) {
    return { kind: 'slides', html: renderSlidesHtml(doc, options) }
  }
  if (doc.blocks.some((block) => block.type === 'sheet')) {
    return { kind: 'workbook', html: renderWorkbookHtml(doc, options) }
  }
  return { kind: 'word', html: renderWordPageHtml(doc, options) }
}

/* ------------------------------------------------------------------ */
/* 幻灯片                                                              */
/* ------------------------------------------------------------------ */

interface SlidePage {
  title?: DocInline[]
  blocks: DocBlockNode[]
  notes: string[]
  /** 标题是从一级标题切页切出来的：这种标题导出时补粗体，预览跟着补。 */
  derived?: boolean
}

/** 与 `doc-export-pptx.ts` 的 `planSlides` 同口径：模型里有 `slide` 块就用它，否则按一级标题切页。 */
function slidePages(doc: DocDocument): SlidePage[] {
  const slides = doc.blocks.filter((block): block is DocSlideNode => block.type === 'slide')
  if (slides.length > 0) {
    const pages: SlidePage[] = []
    let pending: DocBlockNode[] = []
    for (const block of doc.blocks) {
      if (block.type !== 'slide') {
        pending.push(block)
        continue
      }
      pages.push({
        ...(block.title ? { title: block.title } : {}),
        blocks: [...pending, ...block.blocks],
        notes: block.notes ?? [],
      })
      pending = []
    }
    if (pending.length > 0) {
      const last = pages[pages.length - 1]
      if (last) last.blocks.push(...pending)
      else pages.push({ blocks: pending, notes: [] })
    }
    return pages
  }
  const pages: SlidePage[] = []
  let current: SlidePage = { blocks: [], notes: [] }
  const push = (): void => {
    if (current.title !== undefined || current.blocks.length > 0) pages.push(current)
    current = { blocks: [], notes: [] }
  }
  for (const block of doc.blocks) {
    if (block.type === 'heading' && block.level === 1) {
      push()
      current.title = block.runs
      current.derived = true
      continue
    }
    current.blocks.push(block)
  }
  push()
  return pages
}

/** 幻灯片里的标题字号：与导出器一致（二级以上 +4，其余 +2，并设下限）。 */
function slideHeadingPt(level: number, base: number): number {
  return level <= 2 ? Math.max(16, base + 4) : Math.max(14, base + 2)
}

function slideParagraphHtml(
  runs: readonly DocInline[],
  align: string | undefined,
  pt: number,
  bold: boolean,
): string {
  const style = [`font-size:calc(var(--u) * ${pt})`]
  if (align && align !== 'left') style.push(`text-align:${align}`)
  if (bold) style.push('font-weight:600')
  return `<p class="s-p" style="${style.join(';')}">${renderRuns(runs)}</p>`
}

function slideListItemHtml(
  runs: readonly DocInline[],
  align: string | undefined,
  pt: number,
  level: number,
  marker: string,
): string {
  const style = [`font-size:calc(var(--u) * ${pt})`]
  if (level > 0) style.push(`margin-left:calc(var(--u) * ${level * 27})`)
  if (align && align !== 'left') style.push(`text-align:${align}`)
  return (
    `<p class="s-p s-li" style="${style.join(';')}"><span class="s-bu">${escapeHtml(marker)}</span>` +
    `${renderRuns(runs)}</p>`
  )
}

function slideFlow(blocks: readonly DocBlockNode[], base: number, out: string[]): void {
  for (const block of blocks) {
    if (block.type === 'paragraph') {
      out.push(slideParagraphHtml(block.runs, block.align, base, false))
    } else if (block.type === 'heading') {
      out.push(slideParagraphHtml(block.runs, block.align, slideHeadingPt(block.level, base), true))
    } else if (block.type === 'list') {
      slideList(block, base, 0, out)
    } else if (block.type === 'table' || block.type === 'sheet') {
      const node: DocTableNode =
        block.type === 'sheet'
          ? { type: 'table', rows: block.rows, ...(block.widths ? { widths: block.widths } : {}) }
          : block
      const html = renderTable(node)
      if (html) out.push(`<div class="s-table">${html}</div>`)
    }
  }
}

/** 列表：每一项的第一段带项目符号/编号，其余块照常流下去；嵌套列表字号降一档（与导出器一致）。 */
function slideList(
  block: Extract<DocBlockNode, { type: 'list' }>,
  base: number,
  level: number,
  out: string[],
): void {
  const size = level === 0 ? base : Math.max(12, base - 2)
  let number = block.start ?? 1
  for (const item of block.items as readonly DocListItem[]) {
    let first = true
    for (const child of item.blocks) {
      if (first && child.type === 'paragraph') {
        const marker = block.ordered ? `${number}.` : '•'
        out.push(slideListItemHtml(child.runs, child.align, size, level, marker))
        number += 1
        first = false
        continue
      }
      if (child.type === 'list') {
        slideList(child, base, level + 1, out)
        first = false
        continue
      }
      first = false
      slideFlow([child], size, out)
    }
  }
}

const SLIDE_CSS = `
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; }
  body.deck {
    background: #525659;
    padding: 24px 16px 32px;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 24px;
    min-height: 100vh;
    font-family: Calibri, "Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC", sans-serif;
  }
  .slide-wrap { container-type: inline-size; width: 100%; max-width: 1280px; }
  .slide {
    position: relative;
    width: 100%;
    background: #ffffff;
    color: #000000;
    overflow: hidden;
    box-shadow: 0 2px 14px rgba(0, 0, 0, 0.35);
  }
  .s-title { position: absolute; display: flex; align-items: flex-end; overflow: hidden; }
  .s-title .s-p { line-height: 1.15; }
  .s-body {
    position: absolute;
    display: flex;
    flex-direction: column;
    gap: calc(var(--u) * 7.2);
    overflow: hidden;
  }
  .s-p { margin: 0; line-height: 1.2; word-break: break-word; }
  .s-li { display: flex; align-items: flex-start; }
  .s-bu { flex: none; display: inline-block; min-width: calc(var(--u) * 22.5); }
  .s-body img { max-width: 100%; max-height: calc(var(--u) * 320); object-fit: contain; }
  .s-table table { width: 100%; border-collapse: collapse; font-size: calc(var(--u) * ${G.tablePt}); }
  .s-table th { background: #4472C4; color: #ffffff; font-weight: 600; }
  .s-table td, .s-table th { padding: calc(var(--u) * 4) calc(var(--u) * 7.2); vertical-align: middle; }
  .s-notes { margin: 8px 4px 0; font-size: 12px; line-height: 1.5; color: #e3e5e8; }
  .s-notes p { margin: 0 0 2px; }
`

/** 幻灯片模型的整页 HTML：每页一张按画布比例缩放的白色画布。 */
export function renderSlidesHtml(doc: DocDocument, options: ModelPreviewOptions = {}): string {
  const widthPt = doc.slideSize?.width ?? G.widthEmu / G.emuPerPt
  const heightPt = doc.slideSize?.height ?? G.heightEmu / G.emuPerPt
  const pct = (ratio: number): string => `${Math.round(ratio * 100000) / 1000}%`
  const contentWidth = pct((G.widthEmu - G.marginXEmu * 2) / G.widthEmu)
  const marginLeft = pct(G.marginXEmu / G.widthEmu)
  const bodyBottom = pct((G.heightEmu - G.bodyBottomEmu) / G.heightEmu)
  const pages = slidePages(doc)

  const slides = pages.map((page) => {
    const title = page.title
      ? `<div class="s-title" style="left:${marginLeft};top:${pct(G.titleTopEmu / G.heightEmu)};` +
        `width:${contentWidth};height:${pct(G.titleHeightEmu / G.heightEmu)}">` +
        `${slideParagraphHtml(page.title, undefined, G.titlePt, Boolean(page.derived))}</div>`
      : ''
    const flow: string[] = []
    slideFlow(page.blocks, G.bodyPt, flow)
    const body =
      flow.length > 0
        ? `<div class="s-body" style="left:${marginLeft};top:${pct(G.bodyTopEmu / G.heightEmu)};` +
          `width:${contentWidth};bottom:${bodyBottom}">${flow.join('')}</div>`
        : ''
    const notes =
      page.notes.length > 0
        ? `<div class="s-notes">${page.notes.map((line) => `<p>${escapeHtml(line)}</p>`).join('')}</div>`
        : ''
    return (
      `<div class="slide-wrap"><div class="slide" style="--u:calc(100cqw / ${Math.round(widthPt * 100) / 100});` +
      `aspect-ratio:${Math.round(widthPt * 100) / 100} / ${Math.round(heightPt * 100) / 100}">` +
      `${title}${body}</div>${notes}</div>`
    )
  })

  const title = options.title ?? doc.title ?? '幻灯片预览'
  return (
    `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<title>${escapeHtml(title)}</title><style>${SLIDE_CSS}</style></head>` +
    `<body class="deck">${slides.join('')}</body></html>`
  )
}

/* ------------------------------------------------------------------ */
/* 工作表                                                              */
/* ------------------------------------------------------------------ */

/** Excel 列标：0 → A，25 → Z，26 → AA。 */
export function columnLetter(index: number): string {
  let value = index + 1
  let out = ''
  while (value > 0) {
    const rem = (value - 1) % 26
    out = String.fromCharCode(65 + rem) + out
    value = Math.floor((value - 1) / 26)
  }
  return out
}

/** 列宽（Excel 字符宽）→ 像素：7px 一个数字宽、再加 5px 内边距，是 Excel 自己的换算口径。 */
function columnPx(chars: number | undefined): number {
  const value = typeof chars === 'number' && Number.isFinite(chars) && chars > 0 ? chars : 8.43
  return Math.round(value * 7 + 5)
}

/** 行高（磅）→ 像素；Excel 默认行高 15 磅 = 20px。 */
function rowPx(pt: number | undefined): number {
  const value = typeof pt === 'number' && Number.isFinite(pt) && pt > 0 ? pt : 15
  return Math.round((value * 4) / 3)
}

/** 合并区在模型里只存锚点格（被覆盖的格省略），列数按占位推出来。 */
function sheetColumnCount(rows: readonly DocTableRow[]): number {
  const occupied: boolean[][] = []
  let cols = 1
  rows.forEach((row, r) => {
    const line = occupied[r] ?? (occupied[r] = [])
    let col = 0
    for (const cell of row.cells) {
      while (line[col]) col += 1
      const colSpan = Math.max(1, Math.round(cell.colSpan ?? 1))
      const rowSpan = Math.max(1, Math.round(cell.rowSpan ?? 1))
      for (let dr = 0; dr < rowSpan; dr += 1) {
        const target = occupied[r + dr] ?? (occupied[r + dr] = [])
        for (let dc = 0; dc < colSpan; dc += 1) target[col + dc] = true
      }
      col += colSpan
    }
    ;(occupied[r] ?? []).forEach((occupiedCol, index) => {
      if (occupiedCol) cols = Math.max(cols, index + 1)
    })
  })
  return cols
}

function sheetCellCss(cell: DocTableCell, header: boolean): string {
  const css: string[] = []
  if (typeof cell.shade === 'string' && /^#[0-9a-f]{6}$/i.test(cell.shade)) {
    css.push(`background:${cell.shade}`)
  }
  if (cell.align === 'center' || cell.align === 'right' || cell.align === 'justify') {
    css.push(`text-align:${cell.align}`)
  } else if (!cell.align) {
    // Excel 的默认对齐看值的类型：数字靠右、布尔居中、文字靠左
    if (typeof cell.value === 'number') css.push('text-align:right')
    else if (typeof cell.value === 'boolean') css.push('text-align:center')
  }
  if (cell.vAlign === 'center') css.push('vertical-align:middle')
  else if (cell.vAlign === 'bottom') css.push('vertical-align:bottom')
  if (cell.wrap) css.push('white-space:pre-wrap')
  if (header) css.push('font-weight:600')
  const borders: DocCellBorders | undefined = cell.borders
  if (borders) {
    for (const edge of DOC_BORDER_EDGES) {
      const line = borders[edge]
      if (!line) continue
      if (line === 'none') {
        css.push(`border-${edge}:none`)
        continue
      }
      if (typeof line.color !== 'string' || !/^#[0-9a-f]{6}$/i.test(line.color)) continue
      const width = Number.isFinite(line.width) ? Math.max(1, Math.round((line.width * 4) / 3)) : 1
      css.push(`border-${edge}:${width}px ${line.style} ${line.color}`)
    }
  }
  return css.join(';')
}

/** 格子里显示的文本：优先用导入时算好的可见文字；没有时退回数值本身（Excel 打开会显示的值）。 */
function sheetCellText(cell: DocTableCell): string {
  const runs = cell.runs ?? []
  const hasText = runs.some((node) => node.type !== 'text' || node.text.trim() !== '')
  if (hasText) return renderRuns(runs)
  if (typeof cell.value === 'number' && Number.isFinite(cell.value)) return escapeHtml(String(cell.value))
  if (typeof cell.value === 'boolean') return cell.value ? 'TRUE' : 'FALSE'
  return ''
}

function sheetSection(sheet: DocSheetNode, activeTab: number, tabs: readonly string[]): string {
  const rows = sheet.rows
  const cols = sheetColumnCount(rows)
  const columns = Array.from({ length: cols }, (_, index) => columnPx(sheet.widths?.[index]))
  const freezeRows = (sheet.freeze?.rows ?? 0) > 0
  const freezeCols = (sheet.freeze?.cols ?? 0) > 0
  const classes = ['sheet', freezeRows ? 'freeze-rows' : '', freezeCols ? 'freeze-cols' : '']
    .filter(Boolean)
    .join(' ')
  const colgroup =
    `<colgroup><col style="width:40px">${columns.map((px) => `<col style="width:${px}px">`).join('')}</colgroup>`
  const head =
    `<thead><tr class="col-row"><th class="gutter corner"></th>` +
    `${columns.map((_, index) => `<th class="colname">${columnLetter(index)}</th>`).join('')}</tr></thead>`
  const body = rows
    .map((row, rowIndex) => {
      const height = rowPx(sheet.heights?.[rowIndex])
      const cells = row.cells
        .map((cell) => {
          const colSpan = Math.max(1, Math.round(cell.colSpan ?? 1))
          const rowSpan = Math.max(1, Math.round(cell.rowSpan ?? 1))
          const spans =
            (colSpan > 1 ? ` colspan="${colSpan}"` : '') + (rowSpan > 1 ? ` rowspan="${rowSpan}"` : '')
          const style = sheetCellCss(cell, row.header === true)
          return `<td${spans}${style ? ` style="${style}"` : ''}>${sheetCellText(cell)}</td>`
        })
        .join('')
      return `<tr style="height:${height}px"><th class="gutter rowno">${rowIndex + 1}</th>${cells}</tr>`
    })
    .join('')
  const tabsHtml =
    tabs.length > 1
      ? `<div class="sheet-tabs">${tabs
          .map(
            (name, index) =>
              `<span class="sheet-tab${index === activeTab ? ' on' : ''}">${escapeHtml(name)}</span>`,
          )
          .join('')}</div>`
      : ''
  const empty =
    rows.length === 0 ? '<p class="sheet-empty">这张工作表没有内容。</p>' : ''
  return (
    `<section class="sheet-section"><div class="sheet-box">${empty}` +
    `<table class="${classes}">${colgroup}${head}<tbody>${body}</tbody></table></div>${tabsHtml}</section>`
  )
}

const WORKBOOK_CSS = `
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; }
  body.wb {
    padding: 18px;
    background: #f3f3f3;
    color: #1f1f1f;
    font-family: Calibri, "Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC", sans-serif;
    font-size: 11pt;
  }
  .sheet-section { margin: 0 0 22px; }
  .sheet-box {
    background: #ffffff;
    border: 1px solid #d6d6d6;
    overflow: auto;
    max-height: 78vh;
  }
  table.sheet { border-collapse: separate; border-spacing: 0; table-layout: fixed; }
  table.sheet th, table.sheet td { font-size: 11pt; font-weight: 400; line-height: 1.25; }
  table.sheet thead th {
    background: #f3f3f3;
    color: #666666;
    font-size: 11px;
    text-align: center;
    height: 20px;
    border-right: 1px solid #d6d6d6;
    border-bottom: 1px solid #d6d6d6;
    font-weight: 400;
  }
  table.sheet th.gutter {
    position: sticky;
    left: 0;
    z-index: 1;
    background: #f3f3f3;
    color: #666666;
    font-size: 11px;
    text-align: center;
    font-weight: 400;
    border-right: 1px solid #d6d6d6;
    border-bottom: 1px solid #d6d6d6;
  }
  table.sheet td {
    padding: 0 3px;
    vertical-align: bottom;
    white-space: nowrap;
    border-right: 1px solid #d6d6d6;
    border-bottom: 1px solid #d6d6d6;
    overflow: hidden;
  }
  table.sheet tbody th.rowno { z-index: 1; }
  table.sheet.freeze-rows thead th { position: sticky; top: 0; z-index: 2; }
  table.sheet.freeze-rows.freeze-cols thead th.gutter { z-index: 3; }
  .sheet-tabs {
    display: flex;
    gap: 4px;
    padding: 4px 6px;
    background: #f3f3f3;
    border: 1px solid #d6d6d6;
    border-top: 0;
    font-size: 12px;
  }
  .sheet-tab { padding: 2px 10px; border: 1px solid transparent; border-radius: 3px 3px 0 0; color: #555555; }
  .sheet-tab.on { background: #ffffff; border-color: #d6d6d6; color: #1f1f1f; font-weight: 600; }
  .sheet-empty { margin: 0; padding: 14px; color: #777777; font-size: 12px; }
`

/** 工作簿模型的整页 HTML：逐张工作表画成 Excel 网格，底部带表名标签。 */
export function renderWorkbookHtml(doc: DocDocument, options: ModelPreviewOptions = {}): string {
  const sheets = doc.blocks.filter((block): block is DocSheetNode => block.type === 'sheet')
  const names = sheets.map((sheet, index) => sheet.name || `Sheet${index + 1}`)
  const sections = sheets
    .map((sheet, index) => sheetSection(sheet, index, names))
    .join('')
  const title = options.title ?? doc.title ?? '工作簿预览'
  return (
    `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<title>${escapeHtml(title)}</title><style>${WORKBOOK_CSS}</style></head>` +
    `<body class="wb">${sections}</body></html>`
  )
}
