/**
 * Canonical 文档模型 → PPTX（边界适配器，导出方向）。
 *
 * 直接拼 PresentationML（不引新依赖，做法同 `docx.ts`）：一个 `slide` 顶层块写
 * 成一页幻灯片——标题一个文本框、正文块按顺序落成文本框与表格、演讲者备注写进
 * `notesSlide`。模型里没有版式（坐标、母版、主题），所以页面按统一的「标题 +
 * 正文」网格重排，报告写明这一点。
 *
 * 没有 `slide` 块的文档（从 Word / Markdown 来的模型）按一级标题切页，报告记降级。
 * 表格写成真表格（合并区用 `gridSpan` / `rowSpan` / `hMerge` / `vMerge`），
 * 列表写成真项目符号（`buChar` / `buAutoNum`），导出再导入不会多出符号字符。
 *
 * 行内图片在 PPTX 里没有对应概念：按原像素尺寸落成独立的 `<p:pic>` 形状，排在所在
 * 段落的文字之后，字节写进 `ppt/media/`（同一张图只存一份部件）；超链接写进
 * `a:hlinkClick` 与幻灯片自己的关系表。写不出来的（表格单元格里的图片、不是
 * http / mailto 的链接）一律进报告，不悄悄丢。
 */

import {
  DOC_FONT_NAME_BAD,
  DOC_FONT_NAME_MAX,
  DOC_HIGHLIGHT_COLORS,
  type DocBlockNode,
  type DocDocument,
  type DocHighlight,
  type DocInline,
  type DocListItem,
  type DocSlideNode,
  type DocTableCell,
  type DocTableRow,
  type DocThemeFonts,
} from './doc-model'
import { DOC_EMU_PER_PX, docImageDisplayPx, parseDocImage } from './doc-image'
import { inlineToRuns } from './doc-export-docx'
import { createReport, recordReport, type ConversionReport } from './doc-report'
import type { DocRun } from './doc-export'
import { PPTX_SLIDE_GEOMETRY as G } from './doc-slide-geometry'

/** 一个包部件：文本部件给 `xml`，图片等二进制部件给 `base64`（由后端压包）。 */
export interface PptxPart {
  name: string
  xml?: string
  base64?: string
}

export interface ExportedPptx {
  parts: PptxPart[]
  report: ConversionReport
}

export interface ExportPptxOptions {
  /** 文档属性里的标题；缺省用模型里的 `title`。 */
  title?: string
  language?: string
}

/* ------------------------------------------------------------------ */
/* 版式常量（EMU；1 英寸 = 914400，16:9 宽屏）                           */
/* ------------------------------------------------------------------ */

// 版式基准值来自 `doc-slide-geometry.ts`：HTML 预览与导出共用同一组坐标与字号
const SLIDE_CX = G.widthEmu
const SLIDE_CY = G.heightEmu
const MARGIN_X = G.marginXEmu
const TITLE_TOP = G.titleTopEmu
const TITLE_HEIGHT = G.titleHeightEmu
const BODY_TOP = G.bodyTopEmu
const BODY_BOTTOM = G.bodyBottomEmu
const CONTENT_CX = SLIDE_CX - MARGIN_X * 2
const EMU_PER_PT = G.emuPerPt
const DEFAULT_BODY_PT = G.bodyPt
const TITLE_PT = G.titlePt
const TABLE_PT = G.tablePt
const MIN_ROW_HEIGHT = G.minRowHeightEmu

const NS = [
  'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"',
  'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"',
  'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"',
].join(' ')

const XML_DECL = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'

/* ------------------------------------------------------------------ */
/* 计数                                                                */
/* ------------------------------------------------------------------ */

interface Tally {
  slides: number
  titles: number
  paragraphs: number
  listItems: number
  nestedItems: number
  tables: number
  notes: number
  /** 写进幻灯片的图片形状数。 */
  images: number
  /** 写进幻灯片的超链接 run 数。 */
  links: number
  /** 地址不是 http / mailto、只留文字的超链接。 */
  linksDropped: number
  /** 解析不出图片部件的图片（模型校验已挡，这里兜底计数）。 */
  imagesUnreadable: number
  /** 表格单元格里的图片（表格里放不进去）。 */
  cellImages: number
  derivedPages: number
  extraBlocks: number
  sheetBlocks: number
  emptyParagraphDropped: number
}

function emptyTally(): Tally {
  return {
    slides: 0,
    titles: 0,
    paragraphs: 0,
    listItems: 0,
    nestedItems: 0,
    tables: 0,
    notes: 0,
    images: 0,
    links: 0,
    linksDropped: 0,
    imagesUnreadable: 0,
    cellImages: 0,
    derivedPages: 0,
    extraBlocks: 0,
    sheetBlocks: 0,
    emptyParagraphDropped: 0,
  }
}

/* ------------------------------------------------------------------ */
/* XML 小工具                                                          */
/* ------------------------------------------------------------------ */

function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
}

function hex6(color: string | undefined): string | undefined {
  if (!color) return undefined
  const digits = color.replace(/^#/, '')
  return /^[0-9a-fA-F]{6}$/.test(digits) ? digits.toUpperCase() : undefined
}

function isWideChar(ch: string): boolean {
  const code = ch.codePointAt(0) ?? 0
  return code >= 0x2e80
}

/** 估算一段文字在给定宽度里会折成几行（CJK 按 1 em、其余按 0.55 em 计）。 */
function countLines(text: string, sizePt: number, widthEmu: number): number {
  const usable = Math.max(sizePt * 2, widthEmu / EMU_PER_PT - 8)
  let lines = 1
  let used = 0
  for (const ch of text) {
    if (ch === '\n') {
      lines += 1
      used = 0
      continue
    }
    const width = isWideChar(ch) ? sizePt : sizePt * 0.55
    if (used + width > usable) {
      lines += 1
      used = width
    } else used += width
  }
  return lines
}

/* ------------------------------------------------------------------ */
/* 图片部件与每页关系                                                   */
/* ------------------------------------------------------------------ */

interface PptxMedia {
  /** 包内部件名（相对 `ppt/`）：`media/image1.png`。 */
  partName: string
  ext: string
  mime: string
  base64: string
}

interface MediaPool {
  entries: PptxMedia[]
  byBase64: Map<string, PptxMedia>
}

function createMediaPool(): MediaPool {
  return { entries: [], byBase64: new Map() }
}

/** 同一张图（base64 相同）只存一份部件；不同页各自的关系可以指向同一个部件。 */
function registerImage(pool: MediaPool, info: { base64: string; ext: string; mime: string }): PptxMedia {
  const existing = pool.byBase64.get(info.base64)
  if (existing) return existing
  const media: PptxMedia = {
    partName: `media/image${pool.entries.length + 1}.${info.ext}`,
    ext: info.ext,
    mime: info.mime,
    base64: info.base64,
  }
  pool.entries.push(media)
  pool.byBase64.set(info.base64, media)
  return media
}

interface SlideRelation {
  id: string
  type: string
  target: string
  /** `External`：超链接指向包外地址。 */
  mode?: 'External'
}

/**
 * 一页幻灯片自己的关系：图片部件与超链接。rId1（版式）与 rId2（备注）留给
 * `exportDocumentPptx` 拼 slide rels 时写，这里从 rId3 往后编号。
 */
interface SlideContext {
  pool: MediaPool
  rels: SlideRelation[]
  nextRelIndex: number
  imageRel: Map<string, string>
  linkRel: Map<string, string>
}

function createSlideContext(pool: MediaPool): SlideContext {
  return { pool, rels: [], nextRelIndex: 3, imageRel: new Map(), linkRel: new Map() }
}

function imageRelId(ctx: SlideContext, media: PptxMedia): string {
  const existing = ctx.imageRel.get(media.partName)
  if (existing) return existing
  const id = `rId${ctx.nextRelIndex}`
  ctx.nextRelIndex += 1
  ctx.rels.push({ id, type: `${REL}/image`, target: `../${media.partName}` })
  ctx.imageRel.set(media.partName, id)
  return id
}

/** 只认 http(s) / mailto 的外部地址；`#anchor`、相对路径在幻灯片里没有落点。 */
const EXTERNAL_LINK = /^(https?:|mailto:)/i

function hyperlinkRelId(ctx: SlideContext, href: string): string | null {
  if (!EXTERNAL_LINK.test(href)) return null
  const existing = ctx.linkRel.get(href)
  if (existing) return existing
  const id = `rId${ctx.nextRelIndex}`
  ctx.nextRelIndex += 1
  ctx.rels.push({ id, type: `${REL}/hyperlink`, target: href, mode: 'External' })
  ctx.linkRel.set(href, id)
  return id
}

/* ------------------------------------------------------------------ */
/* 段落与 run                                                          */
/* ------------------------------------------------------------------ */

interface Para {
  runs: DocRun[]
  /** 项目符号种类；没有时为普通段落。 */
  bullet?: 'char' | 'auto'
  level: number
  align?: string
  /** 这一段的默认字号（磅）。 */
  size: number
  /** 强制粗体（标题、表头）。 */
  bold?: boolean
}

function paraText(runs: readonly DocRun[]): string {
  return runs.map((run) => run.text).join('')
}

function paraSize(para: Para): number {
  let size = para.size
  for (const run of para.runs) {
    if (run.size && run.size > size) size = run.size
  }
  return size
}

function runXml(run: DocRun, size: number, forceBold: boolean, tally: Tally, ctx?: SlideContext): string {
  if (run.text === '') return ''
  const linkId = run.href && ctx ? hyperlinkRelId(ctx, run.href) : null
  if (run.href && !linkId) tally.linksDropped += 1
  if (linkId) tally.links += 1
  const attrs: string[] = ['lang="zh-CN"', 'altLang="en-US"', `sz="${Math.round(size * 100)}"`]
  if (run.bold || forceBold) attrs.push('b="1"')
  if (run.italic) attrs.push('i="1"')
  if (run.underline || linkId) attrs.push('u="sng"')
  if (run.strike) attrs.push('strike="sngStrike"')
  if (run.sup) attrs.push('baseline="30000"')
  if (run.sub) attrs.push('baseline="-25000"')
  const children: string[] = []
  const color = hex6(run.color) ?? hex6(DOC_HIGHLIGHT_COLORS[run.highlight as DocHighlight])
  if (color) children.push(`<a:solidFill><a:srgbClr val="${color}"/></a:solidFill>`)
  // 链接文字没自带颜色时用主题里的超链接色，和 PowerPoint 自己插入的链接长得一样
  else if (linkId) children.push('<a:solidFill><a:schemeClr val="hlink"/></a:solidFill>')
  if (run.code) children.push('<a:latin typeface="Consolas"/>')
  else if (run.font && !DOC_FONT_NAME_BAD.test(run.font) && run.font.length <= DOC_FONT_NAME_MAX) {
    const face = escapeXml(run.font)
    children.push(`<a:latin typeface="${face}"/><a:ea typeface="${face}"/>`)
  }
  // `a:hlinkClick` 按 CT_TextCharacterProperties 的顺序排在字体之后
  if (linkId) children.push(`<a:hlinkClick r:id="${linkId}"/>`)
  const rPr = children.length > 0 ? `<a:rPr ${attrs.join(' ')}>${children.join('')}</a:rPr>` : `<a:rPr ${attrs.join(' ')}/>`
  const pieces = run.text.split(/\r?\n/)
  const body: string[] = []
  for (const [index, piece] of pieces.entries()) {
    if (index > 0) body.push('<a:br/>')
    if (piece !== '') body.push(`<a:t xml:space="preserve">${escapeXml(piece)}</a:t>`)
  }
  if (body.length === 0) return ''
  return `<a:r>${rPr}${body.join('')}</a:r>`
}

const ALIGN: Record<string, string> = { left: 'l', center: 'ctr', right: 'r', justify: 'just' }

function pPrXml(para: Para): string {
  const attrs: string[] = []
  if (para.align && ALIGN[para.align]) attrs.push(`algn="${ALIGN[para.align]}"`)
  if (para.bullet) {
    const indent = 285750 + para.level * 342900
    attrs.push(`marL="${indent}"`, `indent="-285750"`)
    if (para.level > 0) attrs.push(`lvl="${Math.min(8, para.level)}"`)
    const bulletXml =
      para.bullet === 'auto'
        ? '<a:buFont typeface="+mj-lt"/><a:buAutoNum type="arabicPeriod"/>'
        : '<a:buFont typeface="Arial"/><a:buChar char="•"/>'
    return `<a:pPr ${attrs.join(' ')}>${bulletXml}</a:pPr>`
  }
  return attrs.length > 0 ? `<a:pPr ${attrs.join(' ')}/>` : ''
}

function paragraphXml(para: Para, tally: Tally, ctx?: SlideContext): string {
  const size = paraSize(para)
  const runs = para.runs.map((run) => runXml(run, run.size ?? size, para.bold === true, tally, ctx)).join('')
  if (runs === '') {
    tally.emptyParagraphDropped += 1
    return `<a:p>${pPrXml(para)}<a:endParaRPr lang="zh-CN" sz="${Math.round(size * 100)}"/></a:p>`
  }
  return `<a:p>${pPrXml(para)}${runs}</a:p>`
}

/* ------------------------------------------------------------------ */
/* 文本框                                                              */
/* ------------------------------------------------------------------ */

interface TextBox {
  paragraphs: Para[]
  heightEmu: number
}

function estimateTextBoxEmu(paragraphs: readonly Para[], widthEmu: number): number {
  let height = 0
  for (const para of paragraphs) {
    const size = paraSize(para)
    const text = paraText(para.runs)
    const indent = para.bullet ? 285750 + para.level * 342900 : 0
    const lines = Math.max(1, countLines(text, size, Math.max(EMU_PER_PT * 4, widthEmu - indent / EMU_PER_PT)))
    // 一行 1.3 倍行距，段后再留 0.35 行
    height += lines * size * 1.3 * EMU_PER_PT + size * 0.35 * EMU_PER_PT
  }
  return Math.max(Math.round(height), MIN_ROW_HEIGHT)
}

function textBoxXml(
  id: number,
  name: string,
  x: number,
  y: number,
  cx: number,
  cy: number,
  paragraphs: readonly Para[],
  tally: Tally,
  ctx: SlideContext | undefined,
  anchor = 't',
  placeholder?: string,
): string {
  const ph = placeholder ? `<p:ph type="${placeholder}"/>` : ''
  return (
    `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${escapeXml(name)}"/>` +
    `<p:cNvSpPr txBox="1"/><p:nvPr>${ph}</p:nvPr></p:nvSpPr>` +
    `<p:spPr><a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>` +
    `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/></p:spPr>` +
    `<p:txBody><a:bodyPr wrap="square" rtlCol="0" anchor="${anchor}"><a:normAutofit/></a:bodyPr><a:lstStyle/>` +
    paragraphs.map((para) => paragraphXml(para, tally, ctx)).join('') +
    `</p:txBody></p:sp>`
  )
}

/* ------------------------------------------------------------------ */
/* 表格                                                                */
/* ------------------------------------------------------------------ */

interface GridCell {
  cell?: DocTableCell
  /** 本格是合并区的锚点。 */
  anchor: boolean
  colSpan: number
  rowSpan: number
  /** 被同行左侧的 colSpan 盖住。 */
  hMerge: boolean
  /** 被上方某行的 rowSpan 盖住。 */
  vMerge: boolean
}

/** 把模型里「省略被覆盖格」的行还原成完整网格，并标出每格的合并身份。 */
function tableGrid(rows: readonly DocTableRow[]): GridCell[][] {
  const grid: GridCell[][] = []
  /** 每一列上还活着的纵向合并：末尾行号、起始列与横向跨度。 */
  const blocked = new Map<number, { end: number; start: number; span: number }>()
  for (const [rowIndex, row] of rows.entries()) {
    const line: GridCell[] = []
    let col = 0
    const place = (cell: GridCell): void => {
      while (line.length < col) line.push({ anchor: false, colSpan: 1, rowSpan: 1, hMerge: true, vMerge: false })
      line.push(cell)
      col += 1
    }
    /** 扫掉本列上还没结束的纵向合并（横向跨度的第一列带 gridSpan）。 */
    const fillBlocked = (): void => {
      for (;;) {
        const info = blocked.get(col)
        if (!info || info.end <= rowIndex) return
        if (col === info.start) {
          place({ anchor: false, colSpan: info.span, rowSpan: 1, hMerge: false, vMerge: true })
        } else {
          place({ anchor: false, colSpan: 1, rowSpan: 1, hMerge: true, vMerge: true })
        }
      }
    }
    for (const cell of row.cells) {
      fillBlocked()
      const colSpan = Math.max(1, Math.trunc(cell.colSpan ?? 1))
      const rowSpan = Math.max(1, Math.trunc(cell.rowSpan ?? 1))
      if (rowSpan > 1) {
        for (let c = col; c < col + colSpan; c += 1) {
          blocked.set(c, { end: Math.max(blocked.get(c)?.end ?? 0, rowIndex + rowSpan), start: col, span: colSpan })
        }
      }
      place({ cell, anchor: true, colSpan, rowSpan, hMerge: false, vMerge: false })
      for (let c = 1; c < colSpan; c += 1) {
        place({ anchor: false, colSpan: 1, rowSpan, hMerge: true, vMerge: false })
      }
    }
    fillBlocked()
    grid.push(line)
  }
  const columns = Math.max(1, ...grid.map((line) => line.length))
  for (const line of grid) {
    while (line.length < columns) line.push({ anchor: false, colSpan: 1, rowSpan: 1, hMerge: true, vMerge: false })
  }
  return grid
}

function columnWidths(block: { widths?: readonly number[] }, columns: number): number[] {
  const raw = block.widths ?? []
  const weights = Array.from({ length: columns }, (_, index) => {
    const value = raw[index]
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 1
  })
  const total = weights.reduce((sum, value) => sum + value, 0) || columns
  const out = weights.map((weight) => Math.max(1, Math.round((weight / total) * CONTENT_CX)))
  const diff = CONTENT_CX - out.reduce((sum, value) => sum + value, 0)
  out[out.length - 1] = Math.max(1, (out[out.length - 1] ?? CONTENT_CX) + diff)
  return out
}

interface TableFrame {
  xml: string
  heightEmu: number
}

function tableFrameXml(
  id: number,
  name: string,
  block: { rows: readonly DocTableRow[]; widths?: readonly number[] },
  x: number,
  y: number,
  tally: Tally,
  ctx: SlideContext | undefined,
): TableFrame {
  const grid = tableGrid(block.rows)
  const columns = grid[0]?.length ?? 1
  const widths = columnWidths(block, columns)
  const header = block.rows[0]?.header === true || block.rows.every((row) => row.header !== false) ? block.rows[0]?.header === true : false
  const rowXml: string[] = []
  let height = 0
  for (const [rowIndex, line] of grid.entries()) {
    let rowHeight = MIN_ROW_HEIGHT
    for (const [col, slot] of line.entries()) {
      const text = slot.cell ? paraText(inlineToRuns(slot.cell.runs).filter((run) => run.image === undefined)) : ''
      const spanWidth = widths.slice(col, col + Math.max(1, slot.colSpan)).reduce((sum, value) => sum + value, 0)
      const lines = Math.max(1, countLines(text, TABLE_PT, spanWidth))
      const need = Math.round(lines * TABLE_PT * 1.35 * EMU_PER_PT + 121920)
      rowHeight = Math.max(rowHeight, need)
    }
    height += rowHeight
    rowXml.push(`<a:tr h="${rowHeight}">${line.map((slot) => cellXml(slot, rowIndex === 0 && header, tally, ctx)).join('')}</a:tr>`)
  }
  const frames =
    `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="${id}" name="${escapeXml(name)}"/>` +
    `<p:cNvGraphicFramePr><a:graphicFrameLocks noGrp="1"/></p:cNvGraphicFramePr><p:nvPr/></p:nvGraphicFramePr>` +
    `<p:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${CONTENT_CX}" cy="${height}"/></p:xfrm>` +
    `<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl>` +
    `<a:tblPr${header ? ' firstRow="1"' : ''} bandRow="1"><a:tableStyleId>{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}</a:tableStyleId></a:tblPr>` +
    `<a:tblGrid>${widths.map((value) => `<a:gridCol w="${value}"/>`).join('')}</a:tblGrid>` +
    `${rowXml.join('')}</a:tbl></a:graphicData></a:graphic></p:graphicFrame>`
  tally.tables += 1
  return { xml: frames, heightEmu: height }
}

function cellXml(slot: GridCell, header: boolean, tally: Tally, ctx?: SlideContext): string {
  const attrs: string[] = []
  if (slot.colSpan > 1) attrs.push(`gridSpan="${slot.colSpan}"`)
  if (slot.rowSpan > 1) attrs.push(`rowSpan="${slot.rowSpan}"`)
  if (slot.hMerge) attrs.push('hMerge="1"')
  if (slot.vMerge) attrs.push('vMerge="1"')
  const attrText = attrs.length > 0 ? ` ${attrs.join(' ')}` : ''
  const allRuns = slot.anchor && slot.cell ? inlineToRuns(slot.cell.runs) : []
  const runs = allRuns.filter((run) => run.image === undefined)
  // PPTX 的表格单元格里不能放图片：丢了就记账，报告里写明
  tally.cellImages += allRuns.length - runs.length
  const text = paraText(runs)
  const align = slot.anchor ? slot.cell?.align : undefined
  const paragraphs =
    slot.anchor && text !== ''
      ? paragraphXml(
          {
            runs: runs.map((run) => ({ ...run })),
            level: 0,
            size: TABLE_PT,
            ...(header ? { bold: true } : {}),
            ...(align ? { align } : {}),
          },
          tally,
          ctx,
        )
      : '<a:p><a:endParaRPr lang="zh-CN" sz="1400"/></a:p>'
  const anchor = slot.anchor && slot.cell?.vAlign === 'bottom' ? 'b' : 'ctr'
  const fill = slot.anchor ? hex6(slot.cell?.shade) : undefined
  const tcPr = fill
    ? `<a:tcPr anchor="${anchor}"><a:solidFill><a:srgbClr val="${fill}"/></a:solidFill></a:tcPr>`
    : `<a:tcPr anchor="${anchor}"/>`
  return `<a:tc${attrText}><a:txBody><a:bodyPr/><a:lstStyle/>${paragraphs}</a:txBody>${tcPr}</a:tc>`
}

/* ------------------------------------------------------------------ */
/* 文档 → 页计划                                                        */
/* ------------------------------------------------------------------ */

interface SlidePlan {
  title?: DocInline[]
  blocks: DocBlockNode[]
  notes: string[]
  /**
   * 标题是从一级标题切页切出来的（不是原稿幻灯片自己的标题）。
   * 这种标题模型里没有任何字符格式，导出时补成粗体；原稿标题则保留它自己的字重。
   */
  derived?: boolean
}

function sheetAsTable(block: Extract<DocBlockNode, { type: 'sheet' }>): { rows: readonly DocTableRow[]; widths?: readonly number[] } {
  return { rows: block.rows, ...(block.widths ? { widths: block.widths } : {}) }
}

/** 没有 `slide` 块的文档：按一级标题切页（一段文字进不了标题时留在前一页正文）。 */
function deriveSlides(blocks: readonly DocBlockNode[], tally: Tally): SlidePlan[] {
  const pages: SlidePlan[] = []
  let current: SlidePlan = { blocks: [], notes: [] }
  const push = (): void => {
    if (current.title !== undefined || current.blocks.length > 0) pages.push(current)
    current = { blocks: [], notes: [] }
  }
  for (const block of blocks) {
    if (block.type === 'heading' && block.level === 1) {
      push()
      current.title = block.runs
      current.derived = true
      tally.derivedPages += 1
      continue
    }
    if (block.type === 'sheet') {
      // 工作表按一整张表落进当前页；`slideShapes` 会把它当表格写，并记次数
      current.blocks.push(block)
      continue
    }
    current.blocks.push(block)
  }
  push()
  if (pages.length === 0) pages.push({ blocks: [], notes: [] })
  return pages
}

function planSlides(doc: DocDocument, tally: Tally): SlidePlan[] {
  const hasSlides = doc.blocks.some((block) => block.type === 'slide')
  if (!hasSlides) return deriveSlides(doc.blocks, tally)
  const pages: SlidePlan[] = []
  let pending: DocBlockNode[] = []
  for (const block of doc.blocks) {
    if (block.type !== 'slide') {
      pending.push(block)
      continue
    }
    const slide: DocSlideNode = block
    pages.push({
      ...(slide.title ? { title: slide.title } : {}),
      blocks: [...pending, ...slide.blocks],
      notes: slide.notes ? [...slide.notes] : [],
    })
    tally.extraBlocks += pending.length
    pending = []
  }
  if (pending.length > 0) {
    tally.extraBlocks += pending.length
    if (pages.length > 0) pages[pages.length - 1]!.blocks.push(...pending)
    else pages.push({ blocks: pending, notes: [] })
  }
  if (pages.length === 0) pages.push({ blocks: [], notes: [] })
  return pages
}

/* ------------------------------------------------------------------ */
/* 一页幻灯片                                                          */
/* ------------------------------------------------------------------ */

function listParagraphs(
  items: readonly DocListItem[],
  ordered: boolean,
  level: number,
  baseSize: number,
  tally: Tally,
  out: Para[],
): void {
  for (const item of items) {
    let first = true
    for (const block of item.blocks) {
      if (first && block.type === 'paragraph') {
        first = false
        tally.listItems += 1
        if (level > 0) tally.nestedItems += 1
        out.push({
          runs: inlineToRuns(block.runs),
          bullet: ordered ? 'auto' : 'char',
          level,
          ...(block.align ? { align: block.align } : {}),
          size: baseSize,
        })
        continue
      }
      if (block.type === 'list') {
        listParagraphs(block.items, block.ordered, level + 1, Math.max(12, baseSize - 2), tally, out)
        continue
      }
      blocksToParagraphs([block], baseSize, tally, out)
    }
    if (first) {
      tally.listItems += 1
      out.push({ runs: [], bullet: ordered ? 'auto' : 'char', level, size: baseSize })
    }
  }
}

function blocksToParagraphs(blocks: readonly DocBlockNode[], baseSize: number, tally: Tally, out: Para[]): void {
  for (const block of blocks) {
    if (block.type === 'paragraph') {
      tally.paragraphs += 1
      out.push({
        runs: inlineToRuns(block.runs),
        level: 0,
        ...(block.align ? { align: block.align } : {}),
        size: baseSize,
      })
      continue
    }
    if (block.type === 'heading') {
      const size = block.level <= 2 ? Math.max(16, baseSize + 4) : Math.max(14, baseSize + 2)
      tally.paragraphs += 1
      out.push({
        runs: inlineToRuns(block.runs),
        level: 0,
        ...(block.align ? { align: block.align } : {}),
        size,
        bold: true,
      })
      continue
    }
    if (block.type === 'list') {
      listParagraphs(block.items, block.ordered, 0, baseSize, tally, out)
    }
  }
}

/* ------------------------------------------------------------------ */
/* 图片形状                                                            */
/* ------------------------------------------------------------------ */

type ParaSegment = { kind: 'text'; para: Para } | { kind: 'image'; run: DocRun }

/** 一段文字里混着图片时按出现顺序拆开：文本段与图片交替，阅读顺序不变。 */
function splitParaByImages(para: Para): ParaSegment[] {
  const out: ParaSegment[] = []
  let buffer: DocRun[] = []
  const flush = (): void => {
    if (buffer.length === 0) return
    if (paraText(buffer) !== '') out.push({ kind: 'text', para: { ...para, runs: buffer } })
    buffer = []
  }
  for (const run of para.runs) {
    if (run.image !== undefined) {
      flush()
      out.push({ kind: 'image', run })
    } else buffer.push(run)
  }
  flush()
  return out
}

interface PlacedImage {
  xml: string
  bottom: number
}

/**
 * 行内图片 → 独立的 `<p:pic>` 形状：按原像素尺寸（没写就看原图自身尺寸），
 * 宽度不超过内容区、高度不超过剩余版面，等比缩放；对齐跟随所在段落。
 */
function imageShapeXml(
  id: number,
  run: DocRun,
  y: number,
  align: string | undefined,
  tally: Tally,
  ctx: SlideContext,
): PlacedImage | null {
  const image = run.image
  const info = parseDocImage(image?.src)
  if (!image || !info) {
    tally.imagesUnreadable += 1
    return null
  }
  const media = registerImage(ctx.pool, info)
  const rId = imageRelId(ctx, media)
  const display = docImageDisplayPx(image, info.base64)
  let cx = display.width * DOC_EMU_PER_PX
  let cy = display.height * DOC_EMU_PER_PX
  const room = Math.max(BODY_BOTTOM - y, MIN_ROW_HEIGHT * 2)
  const scale = Math.min(1, CONTENT_CX / cx, room / cy)
  cx = Math.max(1, Math.round(cx * scale))
  cy = Math.max(1, Math.round(cy * scale))
  const x =
    align === 'center'
      ? MARGIN_X + Math.round((CONTENT_CX - cx) / 2)
      : align === 'right'
        ? MARGIN_X + CONTENT_CX - cx
        : MARGIN_X
  const rawAlt = image.alt ?? ''
  const name = escapeXml(rawAlt ? rawAlt.slice(0, 120) : `图片 ${id}`)
  const descr = escapeXml(rawAlt.slice(0, 500))
  const xml =
    `<p:pic><p:nvPicPr><p:cNvPr id="${id}" name="${name}" descr="${descr}"/>` +
    `<p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr><p:nvPr/></p:nvPicPr>` +
    `<p:blipFill><a:blip r:embed="${rId}"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>` +
    `<p:spPr><a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>` +
    `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>`
  tally.images += 1
  return { xml, bottom: y + cy }
}

function slideShapes(plan: SlidePlan, tally: Tally, ctx: SlideContext): string {
  const shapes: string[] = []
  let nextId = 2
  let y = BODY_TOP

  /** 图片放在当前 y 游标处（基准 16:9 坐标，画布缩放交给 `scaleGeometry`）。 */
  const placeImage = (run: DocRun, align: string | undefined): void => {
    const placed = imageShapeXml(nextId, run, y, align, tally, ctx)
    if (!placed) return
    shapes.push(placed.xml)
    nextId += 1
    y = placed.bottom + 91440
  }

  if (plan.title) {
    const titleRuns = inlineToRuns(plan.title)
    const textRuns = titleRuns.filter((run) => run.image === undefined)
    const imageRuns = titleRuns.filter((run) => run.image !== undefined)
    if (paraText(textRuns).trim() !== '') {
      tally.titles += 1
      shapes.push(
        textBoxXml(
          nextId,
          'Title',
          MARGIN_X,
          TITLE_TOP,
          CONTENT_CX,
          TITLE_HEIGHT,
          [
            {
              runs: textRuns,
              level: 0,
              size: TITLE_PT,
              // 原稿标题的字重跟着模型走（母版没写粗体的就是常规体）；切页切出来的标题补粗体
              ...(plan.derived ? { bold: true } : {}),
            },
          ],
          tally,
          ctx,
          'b',
          'title',
        ),
      )
      nextId += 1
    }
    // 标题里的图片（Word 的 heading 带图才会有）：排在标题下方，正文让开
    for (const run of imageRuns) placeImage(run, undefined)
  }

  let paragraphs: Para[] = []
  const flushText = (): void => {
    if (paragraphs.length === 0) return
    let group: Para[] = []
    const flushGroup = (): void => {
      if (group.length === 0) return
      const height = Math.max(
        MIN_ROW_HEIGHT,
        Math.min(BODY_BOTTOM - y, Math.max(MIN_ROW_HEIGHT, estimateTextBoxEmu(group, CONTENT_CX))),
      )
      shapes.push(textBoxXml(nextId, `TextBox ${nextId}`, MARGIN_X, y, CONTENT_CX, height, group, tally, ctx))
      nextId += 1
      y += height + 91440
      group = []
    }
    for (const para of paragraphs) {
      if (!para.runs.some((run) => run.image !== undefined)) {
        group.push(para)
        continue
      }
      // 图文混排：文本聚成文本框，图片按出现顺序落成独立形状（PPTX 没有行内图片）
      for (const segment of splitParaByImages(para)) {
        if (segment.kind === 'text') group.push(segment.para)
        else {
          flushGroup()
          placeImage(segment.run, para.align)
        }
      }
    }
    flushGroup()
    paragraphs = []
  }

  for (const block of plan.blocks) {
    if (block.type === 'paragraph' || block.type === 'heading' || block.type === 'list') {
      blocksToParagraphs([block], DEFAULT_BODY_PT, tally, paragraphs)
      continue
    }
    flushText()
    if (block.type === 'table') {
      const frame = tableFrameXml(nextId, `Table ${nextId}`, block, MARGIN_X, y, tally, ctx)
      shapes.push(frame.xml)
      nextId += 1
      y += frame.heightEmu + 91440
      continue
    }
    if (block.type === 'sheet') {
      tally.sheetBlocks += 1
      const frame = tableFrameXml(nextId, `Table ${nextId}`, sheetAsTable(block), MARGIN_X, y, tally, ctx)
      shapes.push(frame.xml)
      nextId += 1
      y += frame.heightEmu + 91440
      continue
    }
    // 嵌套 slide 不合法（模型校验已挡），这里兜底成它的正文
    if (block.type === 'slide') {
      blocksToParagraphs(block.blocks, DEFAULT_BODY_PT, tally, paragraphs)
    }
  }
  flushText()
  tally.slides += 1
  return shapes.join('')
}

/** 模型里的画布尺寸 → EMU；没写时用默认的 16:9 宽屏。 */
function canvasEmu(doc: DocDocument): { cx: number; cy: number } {
  if (!doc.slideSize) return { cx: SLIDE_CX, cy: SLIDE_CY }
  return {
    cx: Math.round(doc.slideSize.width * EMU_PER_PT),
    cy: Math.round(doc.slideSize.height * EMU_PER_PT),
  }
}

/**
 * 版式按 16:9 基准坐标排，再把坐标、尺寸与表格的行高列宽按画布比例缩放。
 * 字号、缩进不变（它们是文字大小，不随画布拉伸）；图片的尺寸用统一比例，
 * 画布非等比（如 4:3）时图片不会被纵向拉伸变形。
 */
function scaleGeometry(xml: string, sx: number, sy: number): string {
  if (sx === 1 && sy === 1) return xml
  const stretch = (chunk: string, extX: number, extY: number): string =>
    chunk
      .replace(
        /<a:off x="(-?\d+)" y="(-?\d+)"\/>/g,
        (_, x: string, y: string) => `<a:off x="${Math.round(Number(x) * sx)}" y="${Math.round(Number(y) * sy)}"/>`,
      )
      .replace(
        /<a:ext cx="(\d+)" cy="(\d+)"\/>/g,
        (_, cx: string, cy: string) => `<a:ext cx="${Math.round(Number(cx) * extX)}" cy="${Math.round(Number(cy) * extY)}"/>`,
      )
      .replace(/<a:gridCol w="(\d+)"\/>/g, (_, w: string) => `<a:gridCol w="${Math.round(Number(w) * sx)}"/>`)
      .replace(/<a:tr h="(\d+)">/g, (_, h: string) => `<a:tr h="${Math.round(Number(h) * sy)}">`)
  const uniform = Math.min(sx, sy)
  return xml
    .split(/(<p:pic\b[\s\S]*?<\/p:pic>)/g)
    .map((chunk) =>
      chunk.startsWith('<p:pic') ? stretch(chunk, uniform, uniform) : stretch(chunk, sx, sy),
    )
    .join('')
}

function slideXml(plan: SlidePlan, tally: Tally, ctx: SlideContext, sx = 1, sy = 1): string {
  return (
    `${XML_DECL}<p:sld ${NS}><p:cSld><p:spTree>` +
    `<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>` +
    `<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>` +
    scaleGeometry(slideShapes(plan, tally, ctx), sx, sy) +
    `</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`
  )
}

/* ------------------------------------------------------------------ */
/* 备注                                                                */
/* ------------------------------------------------------------------ */

function notesXml(notes: readonly string[], tally: Tally): string {
  const paragraphs = notes
    .filter((note) => note.trim() !== '')
    .map((note) => {
      tally.notes += 1
      return paragraphXml({ runs: [{ text: note }], level: 0, size: 12 }, tally)
    })
    .join('')
  const body = paragraphs === '' ? '<a:p><a:endParaRPr lang="zh-CN" sz="1200"/></a:p>' : paragraphs
  return (
    `${XML_DECL}<p:notes ${NS}><p:cSld><p:spTree>` +
    `<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>` +
    `<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>` +
    `<p:sp><p:nvSpPr><p:cNvPr id="2" name="Slide Image Placeholder 1"/>` +
    `<p:cNvSpPr><a:spLocks noGrp="1" noRot="1" noChangeAspect="1"/></p:cNvSpPr>` +
    `<p:nvPr><p:ph type="sldImg"/></p:nvPr></p:nvSpPr>` +
    `<p:spPr><a:xfrm><a:off x="685800" y="1143000"/><a:ext cx="5486400" cy="3086100"/></a:xfrm>` +
    `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/>` +
    `<a:ln w="12700"><a:solidFill><a:prstClr val="black"/></a:solidFill></a:ln></p:spPr></p:sp>` +
    `<p:sp><p:nvSpPr><p:cNvPr id="3" name="Notes Placeholder 2"/>` +
    `<p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr>` +
    `<p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/>${body}</p:txBody></p:sp>` +
    `</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:notes>`
  )
}

/* ------------------------------------------------------------------ */
/* 母版、版式、主题（最小可用的一套）                                    */
/* ------------------------------------------------------------------ */

const EMPTY_GROUP =
  `<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>` +
  `<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>`

const CLR_MAP =
  '<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" ' +
  'accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>'

/** 九级默认段落属性：PowerPoint 期望 txStyles 里九级齐全。 */
function levelsXml(count: number, basePt: number, color: string, latin: string): string {
  const out: string[] = []
  for (let level = 1; level <= count; level += 1) {
    const size = Math.max(1000, basePt * 100 - (level - 1) * 400)
    out.push(
      `<a:lvl${level}pPr marL="${(level - 1) * 342900}" algn="l" defTabSz="914400" rtl="0" eaLnBrk="1" latinLnBrk="0" hangingPunct="1">` +
        `<a:defRPr sz="${size}" kern="1200"><a:solidFill><a:schemeClr val="${color}"/></a:solidFill>` +
        `<a:latin typeface="${latin}"/><a:ea typeface=""/><a:cs typeface=""/></a:defRPr></a:lvl${level}pPr>`,
    )
  }
  return out.join('')
}

function slideMasterXml(): string {
  return (
    `${XML_DECL}<p:sldMaster ${NS}><p:cSld>` +
    `<p:bg><p:bgRef idx="1001"><a:schemeClr val="bg1"/></p:bgRef></p:bg>` +
    `<p:spTree>${EMPTY_GROUP}</p:spTree></p:cSld>${CLR_MAP}` +
    `<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>` +
    `<p:txStyles>` +
    `<p:titleStyle>${levelsXml(9, 44, 'tx1', '+mj-lt')}</p:titleStyle>` +
    `<p:bodyStyle>${levelsXml(9, 28, 'tx1', '+mn-lt')}</p:bodyStyle>` +
    `<p:otherStyle>${levelsXml(9, 18, 'tx1', '+mn-lt')}</p:otherStyle>` +
    `</p:txStyles></p:sldMaster>`
  )
}

function slideLayoutXml(): string {
  return (
    `${XML_DECL}<p:sldLayout ${NS} type="blank" preserve="1"><p:cSld name="Blank">` +
    `<p:spTree>${EMPTY_GROUP}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>`
  )
}

function notesMasterXml(): string {
  return (
    `${XML_DECL}<p:notesMaster ${NS}><p:cSld>` +
    `<p:bg><p:bgRef idx="1001"><a:schemeClr val="bg1"/></p:bgRef></p:bg>` +
    `<p:spTree>${EMPTY_GROUP}</p:spTree></p:cSld>${CLR_MAP}` +
    `<p:notesStyle>${levelsXml(9, 12, 'tx1', '+mn-lt')}</p:notesStyle></p:notesMaster>`
  )
}

function themeXml(fonts?: DocThemeFonts): string {
  // 源稿主题的标题 / 正文字体写回 fontScheme，标题（+mj-lt）与正文（+mn-lt）继承到的字体名就和源稿一致
  const major = fonts?.major ?? 'Calibri Light'
  const minor = fonts?.minor ?? 'Calibri'
  const schemeColor = (tag: string, hex: string): string => `<a:${tag}><a:srgbClr val="${hex}"/></a:${tag}>`
  const solid = '<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>'
  const line = (width: number): string =>
    `<a:ln w="${width}" cap="flat" cmpd="sng" algn="ctr">${solid}<a:prstDash val="solid"/><a:miter lim="800000"/></a:ln>`
  return (
    `${XML_DECL}<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Pilot">` +
    `<a:themeElements><a:clrScheme name="Pilot">` +
    `<a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1>` +
    `<a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1>` +
    schemeColor('dk2', '1F3864') +
    schemeColor('lt2', 'E7E6E6') +
    schemeColor('accent1', '4472C4') +
    schemeColor('accent2', 'ED7D31') +
    schemeColor('accent3', 'A5A5A5') +
    schemeColor('accent4', 'FFC000') +
    schemeColor('accent5', '5B9BD5') +
    schemeColor('accent6', '70AD47') +
    schemeColor('hlink', '0563C1') +
    schemeColor('folHlink', '954F72') +
    `</a:clrScheme>` +
    `<a:fontScheme name="Pilot">` +
    `<a:majorFont><a:latin typeface="${major}"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont>` +
    `<a:minorFont><a:latin typeface="${minor}"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont>` +
    `</a:fontScheme>` +
    `<a:fmtScheme name="Pilot">` +
    `<a:fillStyleLst>${solid}${solid}${solid}</a:fillStyleLst>` +
    `<a:lnStyleLst>${line(6350)}${line(12700)}${line(19050)}</a:lnStyleLst>` +
    `<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>` +
    `<a:bgFillStyleLst>${solid}${solid}${solid}</a:bgFillStyleLst>` +
    `</a:fmtScheme></a:themeElements></a:theme>`
  )
}

/* ------------------------------------------------------------------ */
/* 包部件                                                              */
/* ------------------------------------------------------------------ */

function contentTypesXml(slideCount: number, notesCount: number, media: readonly PptxMedia[]): string {
  const overrides = [
    '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>',
    '<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>',
    '<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>',
    '<Override PartName="/ppt/notesMasters/notesMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesMaster+xml"/>',
    '<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>',
    '<Override PartName="/ppt/presProps.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presProps+xml"/>',
    '<Override PartName="/ppt/viewProps.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.viewProps+xml"/>',
    '<Override PartName="/ppt/tableStyles.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.tableStyles+xml"/>',
    '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>',
    '<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>',
  ]
  for (let index = 1; index <= slideCount; index += 1) {
    overrides.push(
      `<Override PartName="/ppt/slides/slide${index}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`,
    )
  }
  for (let index = 1; index <= notesCount; index += 1) {
    overrides.push(
      `<Override PartName="/ppt/notesSlides/notesSlide${index}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml"/>`,
    )
  }
  // 备注母版必须挂自己的主题部件（与 PowerPoint 自己产出的包一致）：和幻灯片母版共用 theme1.xml 时，
  // PowerPoint 直接报「文件已损坏」拒绝打开（HRESULT 0x80070570），python-pptx 则看不出问题。
  if (notesCount > 0) {
    overrides.push(
      '<Override PartName="/ppt/theme/theme2.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>',
    )
  }
  // 图片扩展名声明（每种扩展名一次），缺了 PowerPoint 会报「文件已损坏」
  const seen = new Set<string>()
  const imageDefaults = media
    .filter((entry) => {
      if (seen.has(entry.ext)) return false
      seen.add(entry.ext)
      return true
    })
    .map((entry) => `<Default Extension="${entry.ext}" ContentType="${entry.mime}"/>`)
    .join('')
  return (
    `${XML_DECL}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    imageDefaults +
    overrides.join('') +
    '</Types>'
  )
}

function relsXml(
  items: ReadonlyArray<{ id: string; type: string; target: string; mode?: string }>,
): string {
  return (
    `${XML_DECL}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    items
      .map(
        (item) =>
          `<Relationship Id="${item.id}" Type="${item.type}" Target="${escapeXml(item.target)}"${item.mode ? ` TargetMode="${item.mode}"` : ''}/>`,
      )
      .join('') +
    '</Relationships>'
  )
}

const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const PKG_REL = 'http://schemas.openxmlformats.org/package/2006/relationships'

/* ------------------------------------------------------------------ */
/* 入口                                                                */
/* ------------------------------------------------------------------ */

/**
 * 模型 → `.pptx` 部件（由后端压包）+ 转换报告。
 */
export function exportDocumentPptx(doc: DocDocument, options: ExportPptxOptions = {}): ExportedPptx {
  const report = createReport({ direction: 'export', sourceFormat: 'model', targetFormat: 'pptx' })
  const tally = emptyTally()
  const plans = planSlides(doc, tally)
  const title = escapeXml(options.title ?? doc.title ?? 'document')

  const parts: PptxPart[] = []
  const slideCount = plans.length
  const notesFlags = plans.map((plan) => plan.notes.some((note) => note.trim() !== ''))

  // 每页先各自生成 XML（同一页的形状 id 在生成时递增），再统一编号部件。
  // 图片部件全部页共一个池（同一张图只存一份），每页自己的关系表在生成时就登记好。
  const canvas = canvasEmu(doc)
  const sx = canvas.cx / SLIDE_CX
  const sy = canvas.cy / SLIDE_CY
  const pool = createMediaPool()
  const slideContexts: SlideContext[] = []
  const slideXmls = plans.map((plan) => {
    const ctx = createSlideContext(pool)
    slideContexts.push(ctx)
    return slideXml(plan, tally, ctx, sx, sy)
  })
  const notesXmls = plans.map((plan) => notesXml(plan.notes, tally))
  let notesCount = 0
  const notesIndex: number[] = notesFlags.map((has) => (has ? ++notesCount : 0))

  // 演示文稿的部件关系：母版 → 幻灯片 → 备注母版 → 属性
  const presRels: Array<{ id: string; type: string; target: string }> = [
    { id: 'rId1', type: `${REL}/slideMaster`, target: 'slideMasters/slideMaster1.xml' },
  ]
  for (let index = 0; index < slideCount; index += 1) {
    presRels.push({ id: `rId${index + 2}`, type: `${REL}/slide`, target: `slides/slide${index + 1}.xml` })
  }
  const notesMasterRelId = `rId${slideCount + 2}`
  presRels.push({ id: notesMasterRelId, type: `${REL}/notesMaster`, target: 'notesMasters/notesMaster1.xml' })
  const presPropsId = `rId${slideCount + 3}`
  const viewPropsId = `rId${slideCount + 4}`
  const tableStylesId = `rId${slideCount + 5}`
  presRels.push(
    { id: presPropsId, type: `${REL}/presProps`, target: 'presProps.xml' },
    { id: viewPropsId, type: `${REL}/viewProps`, target: 'viewProps.xml' },
    { id: tableStylesId, type: `${REL}/tableStyles`, target: 'tableStyles.xml' },
  )

  const sldIds = Array.from({ length: slideCount }, (_, index) => `<p:sldId id="${256 + index}" r:id="rId${index + 2}"/>`).join('')
  const presentation =
    `${XML_DECL}<p:presentation ${NS} saveSubsetFonts="1">` +
    `<p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>` +
    (notesCount > 0 ? `<p:notesMasterIdLst><p:notesMasterId r:id="${notesMasterRelId}"/></p:notesMasterIdLst>` : '') +
    `<p:sldIdLst>${sldIds}</p:sldIdLst>` +
    `<p:sldSz cx="${canvas.cx}" cy="${canvas.cy}"/>` +
    `<p:notesSz cx="${canvas.cy}" cy="${canvas.cx}"/>` +
    `<p:defaultTextStyle>${levelsXml(9, 18, 'tx1', '+mn-lt')}</p:defaultTextStyle>` +
    `</p:presentation>`

  parts.push(
    { name: '[Content_Types].xml', xml: contentTypesXml(slideCount, notesCount, pool.entries) },
    {
      name: '_rels/.rels',
      xml: relsXml([
        { id: 'rId1', type: `${REL}/officeDocument`, target: 'ppt/presentation.xml' },
        { id: 'rId2', type: 'http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties', target: 'docProps/core.xml' },
        { id: 'rId3', type: `${REL}/extended-properties`, target: 'docProps/app.xml' },
      ]),
    },
    {
      name: 'docProps/core.xml',
      xml:
        `${XML_DECL}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" ` +
        'xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" ' +
        'xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">' +
        `<dc:title>${title}</dc:title><dc:creator>Pilot</dc:creator>` +
        `<dcterms:created xsi:type="dcterms:W3CDTF">${new Date().toISOString().replace(/\.\d+Z$/, 'Z')}</dcterms:created>` +
        `<dcterms:modified xsi:type="dcterms:W3CDTF">${new Date().toISOString().replace(/\.\d+Z$/, 'Z')}</dcterms:modified>` +
        '</cp:coreProperties>',
    },
    {
      name: 'docProps/app.xml',
      xml:
        `${XML_DECL}<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" ` +
        'xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">' +
        `<Application>Pilot</Application><Slides>${slideCount}</Slides><Notes>${notesCount}</Notes></Properties>`,
    },
    { name: 'ppt/presentation.xml', xml: presentation },
    { name: 'ppt/_rels/presentation.xml.rels', xml: relsXml(presRels) },
    {
      name: 'ppt/presProps.xml',
      xml: `${XML_DECL}<p:presentationPr ${NS}/>`,
    },
    {
      name: 'ppt/viewProps.xml',
      xml:
        `${XML_DECL}<p:viewPr ${NS}>` +
        '<p:normalViewPr><p:restoredLeft sz="15620"/><p:restoredTop sz="94660"/></p:normalViewPr>' +
        '<p:slideViewPr><p:cSldViewPr><p:cViewPr varScale="1"><p:scale><a:sx n="100" d="100"/><a:sy n="100" d="100"/></p:scale><p:origin x="0" y="0"/></p:cViewPr></p:cSldViewPr></p:slideViewPr>' +
        '<p:gridSpacing cx="76200" cy="76200"/></p:viewPr>',
    },
    {
      name: 'ppt/tableStyles.xml',
      xml: `${XML_DECL}<a:tblStyleLst xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" def="{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}"/>`,
    },
    { name: 'ppt/theme/theme1.xml', xml: themeXml(doc.themeFonts) },
    { name: 'ppt/slideMasters/slideMaster1.xml', xml: slideMasterXml() },
    {
      name: 'ppt/slideMasters/_rels/slideMaster1.xml.rels',
      xml: relsXml([
        { id: 'rId1', type: `${REL}/slideLayout`, target: '../slideLayouts/slideLayout1.xml' },
        { id: 'rId2', type: `${REL}/theme`, target: '../theme/theme1.xml' },
      ]),
    },
    { name: 'ppt/slideLayouts/slideLayout1.xml', xml: slideLayoutXml() },
    {
      name: 'ppt/slideLayouts/_rels/slideLayout1.xml.rels',
      xml: relsXml([{ id: 'rId1', type: `${REL}/slideMaster`, target: '../slideMasters/slideMaster1.xml' }]),
    },
  )

  for (let index = 0; index < slideCount; index += 1) {
    parts.push({ name: `ppt/slides/slide${index + 1}.xml`, xml: slideXmls[index]! })
    const rels: SlideRelation[] = [
      { id: 'rId1', type: `${REL}/slideLayout`, target: '../slideLayouts/slideLayout1.xml' },
    ]
    const noteNumber = notesIndex[index] ?? 0
    if (noteNumber > 0) {
      rels.push({ id: 'rId2', type: `${REL}/notesSlide`, target: `../notesSlides/notesSlide${noteNumber}.xml` })
    }
    rels.push(...(slideContexts[index]?.rels ?? []))
    parts.push({ name: `ppt/slides/_rels/slide${index + 1}.xml.rels`, xml: relsXml(rels) })
  }

  if (notesCount > 0) {
    parts.push(
      { name: 'ppt/notesMasters/notesMaster1.xml', xml: notesMasterXml() },
      {
        name: 'ppt/notesMasters/_rels/notesMaster1.xml.rels',
        xml: relsXml([{ id: 'rId1', type: `${REL}/theme`, target: '../theme/theme2.xml' }]),
      },
      { name: 'ppt/theme/theme2.xml', xml: themeXml(doc.themeFonts) },
    )
    for (let index = 0; index < slideCount; index += 1) {
      const noteNumber = notesIndex[index] ?? 0
      if (noteNumber === 0) continue
      parts.push(
        { name: `ppt/notesSlides/notesSlide${noteNumber}.xml`, xml: notesXmls[index]! },
        {
          name: `ppt/notesSlides/_rels/notesSlide${noteNumber}.xml.rels`,
          xml: relsXml([
            { id: 'rId1', type: `${REL}/notesMaster`, target: '../notesMasters/notesMaster1.xml' },
            { id: 'rId2', type: `${REL}/slide`, target: `../slides/slide${index + 1}.xml` },
          ]),
        },
      )
    }
  }

  // 图片部件：同一张图只存一份（已在关系表里按部件名指向）
  for (const media of pool.entries) {
    parts.push({ name: `ppt/${media.partName}`, base64: media.base64 })
  }

  recordReport(report, '幻灯片', 'preserved', tally.slides)
  recordReport(
    report,
    '画布尺寸',
    doc.slideSize ? 'preserved' : 'degraded',
    1,
    doc.slideSize
      ? `沿用模型的画布尺寸（${doc.slideSize.width} × ${doc.slideSize.height} 磅），版式按同一比例缩放`
      : '模型里没有画布尺寸，按 16:9 宽屏（960 × 540 磅）输出',
  )
  recordReport(report, '页标题', 'preserved', tally.titles)
  recordReport(report, '段落', 'preserved', tally.paragraphs)
  recordReport(report, '列表项（项目符号写成 buChar / buAutoNum）', 'preserved', tally.listItems)
  recordReport(report, '嵌套列表层级', 'preserved', tally.nestedItems)
  recordReport(report, '表格（含合并单元格）', 'preserved', tally.tables)
  recordReport(report, '演讲者备注', 'preserved', tally.notes)
  if (doc.themeFonts) {
    recordReport(
      report,
      '主题字体',
      'preserved',
      1,
      `模型里带上了源稿的主题字体（标题 ${doc.themeFonts.major ?? '未指定'} / 正文 ${doc.themeFonts.minor ?? '未指定'}），写进 theme 的 fontScheme，标题与正文没单独指定字体时继承到同一个字体名`,
    )
  }
  recordReport(
    report,
    '页面版式（标题 + 正文重排）',
    'degraded',
    tally.slides,
    '模型里没有坐标、母版与主题；正文按阅读顺序落到标题下方，超出一页时不会自动分页',
  )
  recordReport(
    report,
    '按标题切分的页',
    'degraded',
    tally.derivedPages,
    '源文档没有幻灯片节点，按一级标题切分成页；其余内容按顺序落到对应页的正文',
  )
  recordReport(
    report,
    '幻灯片之外的内容',
    'degraded',
    tally.extraBlocks,
    '不属于任何一页的顶层块并入了相邻幻灯片的正文',
  )
  recordReport(report, '工作表（写成幻灯片里的表格）', 'degraded', tally.sheetBlocks, '工作表按一张表格放进幻灯片，行列与合并保留')
  recordReport(
    report,
    '行内图片（落成独立图片形状）',
    'degraded',
    tally.images,
    'PPTX 没有行内图片：图片按原像素尺寸落成独立的图片形状，排在它所在段落的文字之后；字节写进 ppt/media，同一张图只存一份',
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
    '表格单元格里的图片',
    'dropped',
    tally.cellImages,
    'PPTX 的表格单元格里不能放图片，单元格内的图片不进入导出，需要重新插入',
  )
  recordReport(
    report,
    '超链接',
    'preserved',
    tally.links,
    '写进 a:hlinkClick 与幻灯片关系表（外部地址 TargetMode=External，链接文字带主题超链接色与下划线）',
  )
  recordReport(
    report,
    '超链接（地址不是 http / mailto）',
    'dropped',
    tally.linksDropped,
    '只写外部地址；站内锚点与相对路径在幻灯片里没有落点，只保留链接文字',
  )
  recordReport(
    report,
    '空段落',
    'dropped',
    tally.emptyParagraphDropped,
    '没有文字的行内段落不写进幻灯片',
  )
  return { parts, report }
}
