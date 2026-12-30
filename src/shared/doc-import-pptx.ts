/**
 * Canonical 文档模型 ← `.pptx`（边界适配器，导入方向）。
 *
 * 一页幻灯片对应模型里的一个 `slide` 顶层块：标题（标题占位符的第一段）放进
 * `title`，正文与表格按阅读顺序放进 `blocks`，演讲者备注放进 `notes`。
 * 版式（坐标、主题配色）不进模型，由转换报告写明「降级成什么」；但占位符从版式 / 母版
 * 继承来的项目符号与字号会在导入时解出来写进模型，否则导出后整份稿子会塔回默认字号。
 *
 * 与 `preview/pptx.ts` 的分工：那边是给渲染层画大纲的近似，只取文字；这边的
 * 产物是权威事实源，所以行内样式（粗体 / 斜体 / 下划线 / 删除线 / 上下标 /
 * 字号 / 颜色）、列表与表格都要读进结构里，且每个块都要能被导出器写回去。
 *
 * 纯数据 + 纯函数（解 zip 用 JSZip，不碰 DOM 与 Buffer），主进程、渲染进程与
 * node 测试共用。
 */

import JSZip from 'jszip'
import {
  DOC_FONT_NAME_BAD,
  DOC_FONT_NAME_MAX,
  DOC_MODEL_VERSION,
  DOC_SIZE_MAX,
  DOC_SIZE_MIN,
  DOC_SLIDE_SIZE,
  type DocSlideSize,
  type DocThemeFonts,
  type DocAnchor,
  type DocBlockNode,
  type DocDocument,
  type DocInline,
  type DocListItem,
  type DocMark,
  type DocSlideNode,
  type DocTableNode,
  type DocTableCell,
  type DocTableRow,
  validateDocument,
  DocModelError,
} from './doc-model'
import { createReport, recordReport, type ConversionReport } from './doc-report'
import {
  decodeXmlText,
  notesParagraphs,
  notesPartOf,
  parseRelationships,
  relsPathOf,
  slideOrder,
  slideLayoutPartOf,
  type Relationship,
} from './pptx-xml'

/** 一份演示文稿最多读这么多页；超出部分记入报告，不静默丢弃。 */
export const PPTX_IMPORT_MAX_SLIDES = 200

/** 单页最多读这么多段（含表格单元格里的段）；防一份异常文件拖垮导入。 */
const MAX_PARAGRAPHS_PER_SLIDE = 400

export interface ImportedPptx {
  document: DocDocument
  report: ConversionReport
}

export interface ImportPptxOptions {
  /** 工作区相对路径或文件名，写进 `provenance.path`。 */
  path?: string
  /** 文档标题；缺省时用文件名。 */
  title?: string
  /** 原始包的锚点（字节数 + sha256），由主进程算好传进来。 */
  anchor?: DocAnchor
}

type ParagraphKind = 'none' | 'bullet' | 'number'

interface ParsedParagraph {
  runs: DocInline[]
  kind: ParagraphKind
  level: number
}

interface SlideCounts {
  paragraphs: number
  lists: number
  tables: number
  notes: number
  pictures: number
  nestedLevels: number
}

interface Ctx {
  seq: number
  counts: SlideCounts
}

function nextId(ctx: Ctx, prefix: string): string {
  ctx.seq += 1
  return `${prefix}${ctx.seq}`
}

/* ------------------------------------------------------------------ */
/* 行内：`<a:r>` 的样式属性 → 模型标记                                   */
/* ------------------------------------------------------------------ */

function attribute(attrs: string, name: string): string | undefined {
  const matched = new RegExp(`\\b${name}="([^"]*)"`).exec(attrs)
  return matched?.[1]
}

function isOn(value: string | undefined): boolean {
  if (value === undefined) return false
  const lower = value.toLowerCase()
  return lower !== '0' && lower !== 'false' && lower !== 'none'
}

/** 一个 `<a:rPr>`（或 `<a:endParaRPr>`）的属性 → 模型标记。 */
function marksFromRunPr(rPr: string): DocMark[] {
  const marks: DocMark[] = []
  const open = /<a:(?:rPr|endParaRPr)\b([^>]*)/.exec(rPr)?.[1] ?? ''
  if (isOn(attribute(open, 'b'))) marks.push({ type: 'bold' })
  if (isOn(attribute(open, 'i'))) marks.push({ type: 'italic' })
  const underline = attribute(open, 'u')
  if (underline !== undefined && isOn(underline)) marks.push({ type: 'underline' })
  const strike = attribute(open, 'strike')
  if (strike !== undefined && isOn(strike)) marks.push({ type: 'strike' })
  const baseline = Number(attribute(open, 'baseline'))
  if (Number.isFinite(baseline) && baseline > 0) marks.push({ type: 'sup' })
  else if (Number.isFinite(baseline) && baseline < 0) marks.push({ type: 'sub' })
  const size = Number(attribute(open, 'sz'))
  if (Number.isFinite(size) && size > 0) {
    const points = Math.round((size / 100) * 2) / 2
    if (points >= DOC_SIZE_MIN && points <= DOC_SIZE_MAX) marks.push({ type: 'size', value: points })
  }
  const fill = /<a:solidFill>([\s\S]*?)<\/a:solidFill>/.exec(rPr)?.[1] ?? ''
  const hex = /<a:srgbClr\b[^>]*val="([0-9A-Fa-f]{6})"/.exec(fill)?.[1]
  if (hex) marks.push({ type: 'color', value: `#${hex.toUpperCase()}` })
  // 字体名：`<a:latin>`/`<a:ea>` 写了具体字体才进模型；`+mn-lt` 这类主题引用与默认 Calibri 不算
  const face = (/<a:latin\b[^>]*typeface="([^"]*)"/.exec(rPr)?.[1] ?? /<a:ea\b[^>]*typeface="([^"]*)"/.exec(rPr)?.[1] ?? '').trim()
  if (face && !face.startsWith('+') && face.toLowerCase() !== 'calibri' && face.length <= DOC_FONT_NAME_MAX && !DOC_FONT_NAME_BAD.test(face)) {
    marks.push({ type: 'font', value: face })
  }
  return marks
}

function textRun(text: string, marks: DocMark[]): DocInline {
  if (text === '') return { type: 'text', text }
  return marks.length > 0 ? { type: 'text', text, marks } : { type: 'text', text }
}

/**
 * 拆出一段 `<a:p>` 的行内内容。
 *
 * `<a:r>` 带字面文字与 `a:rPr`；`<a:fld>`（日期、页码域）按文字带入，域代码
 * 本身不进模型；`<a:br/>` 变成换行。`inheritedSize` 是本段从版式 / 母版继承的字号，
 * run 自己写了 `sz` 时以自己为准。
 */
function parseParagraphRuns(pRaw: string, inheritedSize?: number): DocInline[] {
  const runs: DocInline[] = []
  const pattern = /<a:(r|fld|br)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/a:\1>)/g
  for (const matched of pRaw.matchAll(pattern)) {
    const kind = matched[1]
    if (kind === 'br') {
      runs.push({ type: 'break' })
      continue
    }
    const body = matched[3] ?? ''
    const textRaw = /<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/.exec(body)?.[1]
    if (textRaw === undefined) continue
    const text = decodeXmlText(textRaw).replace(/\u000b/g, '\n')
    if (text === '') continue
    const rPr = /<a:rPr\b[^>]*(?:\/>|>[\s\S]*?<\/a:rPr>)/.exec(body)?.[0] ?? ''
    const marks = withInheritedSize(marksFromRunPr(rPr), inheritedSize)
    // 一段文字内部可能有硬换行（`\u000b`）：拆成 text + break + text，模型里更规整
    const pieces = text.split('\n')
    for (const [index, piece] of pieces.entries()) {
      if (index > 0) runs.push({ type: 'break' })
      if (piece !== '') runs.push(textRun(piece, marks))
    }
  }
  return trimBreaks(runs)
}

/** 去掉首尾的换行与纯空白 run（空段落在 PPT 里只是占位，不进模型）。 */
function trimBreaks(runs: DocInline[]): DocInline[] {
  const out = [...runs]
  while (out.length > 0) {
    const first = out[0] as DocInline
    if (first.type === 'break' || (first.type === 'text' && first.text.trim() === '')) out.shift()
    else break
  }
  while (out.length > 0) {
    const last = out[out.length - 1] as DocInline
    if (last.type === 'break' || (last.type === 'text' && last.text.trim() === '')) out.pop()
    else break
  }
  return out
}

/** 一段 `<a:p>` → 行内 runs + 项目符号种类 + 层级。 */
function parseParagraph(pRaw: string, inherited?: readonly StyleLevel[]): ParsedParagraph {
  const pPrOpen = /<a:pPr\b([^>]*)/.exec(pRaw)?.[1] ?? ''
  const pPr = /<a:pPr\b[^>]*(?:\/>|>([\s\S]*?)<\/a:pPr>)/.exec(pRaw)?.[1] ?? ''
  const levelRaw = Number(attribute(pPrOpen, 'lvl'))
  const level = Number.isFinite(levelRaw) && levelRaw > 0 ? Math.min(8, Math.floor(levelRaw)) : 0
  let kind: ParagraphKind | undefined
  if (/<a:buNone\b/.test(pPr)) kind = 'none'
  else if (/<a:buAutoNum\b/.test(pPr)) kind = 'number'
  else if (/<a:buChar\b|<a:buBlip\b/.test(pPr)) kind = 'bullet'
  // 段落自己没写项目符号时，按版式 / 母版该层级的定义继承（PowerPoint 就是这么给的）
  const style = inherited?.[level]
  if (kind === undefined) kind = style?.kind ?? 'none'
  return { runs: parseParagraphRuns(pRaw, style?.size), kind, level }
}

/** 一个 `<p:txBody>`（或 `<a:txBody>`）里的所有段落。 */
function parseTxBody(body: string, ctx: Ctx, inherited?: readonly StyleLevel[]): ParsedParagraph[] {
  const out: ParsedParagraph[] = []
  for (const matched of body.matchAll(/<a:p\b[^>]*>([\s\S]*?)<\/a:p>/g)) {
    if (out.length >= MAX_PARAGRAPHS_PER_SLIDE) break
    const raw = matched[0]
    const parsed = parseParagraph(raw, inherited)
    if (parsed.runs.length === 0) continue
    if (parsed.level > 0) ctx.counts.nestedLevels += 1
    out.push(parsed)
  }
  return out
}

/* ------------------------------------------------------------------ */
/* 版式与母版样式：项目符号与字号的继承源                                */
/* ------------------------------------------------------------------ */

/**
 * 一层列表样式的继承结果。`kind` 与 `size` 各自独立：版式没写的字段留 undefined，
 * 交给母版；两边都没写就由调用方按默认值兜底（没有项目符号 / 不写字号）。
 */
interface StyleLevel {
  kind?: ParagraphKind
  size?: number
}

/** 母版 `p:txStyles` 里三类占位符各自的九级样式（索引即 `lvl`）。 */
interface MasterStyles {
  title: StyleLevel[]
  body: StyleLevel[]
  other: StyleLevel[]
}

/** 幻灯片版式里每个占位符自己的 `a:lstStyle`（PowerPoint 的继承顺序：版式 → 母版）。 */
interface LayoutStyles {
  placeholders: Array<{ type?: string; idx?: string; levels: StyleLevel[] }>
}

/** run 自己写了字号就用它；没写则补上版式 / 母版继承来的那一级。 */
function withInheritedSize(marks: DocMark[], inheritedSize: number | undefined): DocMark[] {
  if (inheritedSize === undefined || marks.some((mark) => mark.type === 'size')) return marks
  const sizeMark: DocMark = { type: 'size', value: inheritedSize }
  const colorAt = marks.findIndex((mark) => mark.type === 'color')
  return colorAt === -1 ? [...marks, sizeMark] : [...marks.slice(0, colorAt), sizeMark, ...marks.slice(colorAt)]
}

/** 一个 `<a:lvlNpPr>` → 这一层的项目符号种类与 `defRPr` 字号。 */
function levelStyle(block: string, level: number): StyleLevel {
  const matched = new RegExp(`<a:lvl${level}pPr\\b[^>]*(?:/>|>([\\s\\S]*?)</a:lvl${level}pPr>)`).exec(block)
  const inner = matched?.[1] ?? ''
  let kind: ParagraphKind | undefined
  if (/<a:buNone\b/.test(inner)) kind = 'none'
  else if (/<a:buAutoNum\b/.test(inner)) kind = 'number'
  else if (/<a:buChar\b|<a:buBlip\b/.test(inner)) kind = 'bullet'
  const open = /<a:defRPr\b([^>]*)/.exec(inner)?.[1] ?? ''
  const raw = Number(attribute(open, 'sz'))
  const size = Number.isFinite(raw) && raw > 0 ? Math.round((raw / 100) * 2) / 2 : undefined
  return {
    ...(kind !== undefined ? { kind } : {}),
    ...(size !== undefined && size >= DOC_SIZE_MIN && size <= DOC_SIZE_MAX ? { size } : {}),
  }
}

function levelsIn(block: string): StyleLevel[] {
  const levels: StyleLevel[] = []
  for (let level = 1; level <= 9; level += 1) levels.push(levelStyle(block, level))
  return levels
}

function parseMasterStyles(xml: string): MasterStyles {
  const txStyles = /<p:txStyles\b[^>]*>([\s\S]*?)<\/p:txStyles>/.exec(xml)?.[1] ?? ''
  const blockOf = (tag: string): string =>
    new RegExp(`<p:${tag}\\b[^>]*>([\\s\\S]*?)</p:${tag}>`).exec(txStyles)?.[1] ?? ''
  return {
    title: levelsIn(blockOf('titleStyle')),
    body: levelsIn(blockOf('bodyStyle')),
    other: levelsIn(blockOf('otherStyle')),
  }
}

/** 版式里各占位符的 `lstStyle`（`<p:ph>` 的 type / idx 一致时才适用）。 */
function parseLayoutStyles(xml: string): LayoutStyles {
  const placeholders: LayoutStyles['placeholders'] = []
  for (const shape of xml.matchAll(/<p:sp\b[^>]*>([\s\S]*?)<\/p:sp>/g)) {
    const inner = shape[1] ?? ''
    const phAttrs = /<p:ph\b([^>]*)\/?>/.exec(inner)?.[1]
    const lstStyle = /<a:lstStyle>([\s\S]*?)<\/a:lstStyle>/.exec(inner)?.[1]
    if (phAttrs === undefined || lstStyle === undefined) continue
    const type = attribute(phAttrs, 'type')
    const idx = attribute(phAttrs, 'idx')
    placeholders.push({
      ...(type ? { type } : {}),
      ...(idx ? { idx } : {}),
      levels: levelsIn(lstStyle),
    })
  }
  return { placeholders }
}

/** 版式里和这个占位符对得上的那一份 lstStyle；先按 `idx`（更精确），再按 `type`。 */
function layoutLevels(layout: LayoutStyles | undefined, phAttrs: string): StyleLevel[] | undefined {
  if (!layout) return undefined
  const type = attribute(phAttrs, 'type')
  const idx = attribute(phAttrs, 'idx')
  const byIdx = idx === undefined ? undefined : layout.placeholders.find((item) => item.idx === idx)
  if (byIdx) return byIdx.levels
  const byType = type === undefined ? undefined : layout.placeholders.find((item) => item.type === type)
  if (byType) return byType.levels
  return undefined
}

/**
 * 一个形状的段落继承链：版式占位符的 `lstStyle` 优先，没写的层级落到母版 `txStyles`。
 *
 * 只有占位符才继承：普通文本框没有母版样式，段落不写项目符号就是没有，字号也不写。
 * 字号必须在这一步解出来——母版里的 44pt 标题、32/28/24pt 三级正文，光看 slide XML
 * 是看不到的（python-pptx 等工具生成的演示文稿都不写 run 级 `sz`）。
 */
function inheritedLevels(
  phAttrs: string | undefined,
  isTitle: boolean,
  styles: MasterStyles | undefined,
  layout: LayoutStyles | undefined,
): StyleLevel[] | undefined {
  if (!styles || !phAttrs) return undefined
  const type = attribute(phAttrs, 'type')
  // 副标题占位符的字号也来自母版正文样式（默认模板是 32pt），但版式给它写了 buNone，
  // 所以它不会像正文那样带上项目符号
  const isBody = type === undefined || type === 'body' || type === 'obj' || type === 'subTitle'
  const family = isTitle ? styles.title : isBody ? styles.body : styles.other
  const own = layoutLevels(layout, phAttrs)
  const levels: StyleLevel[] = []
  for (let level = 0; level < 9; level += 1) {
    const kind = own?.[level]?.kind ?? family[level]?.kind
    const size = own?.[level]?.size ?? family[level]?.size
    levels.push({
      ...(kind !== undefined ? { kind } : {}),
      ...(size !== undefined ? { size } : {}),
    })
  }
  return levels
}

/* ------------------------------------------------------------------ */
/* 段落 → 块                                                            */
/* ------------------------------------------------------------------ */

/**
 * 连续的同种「带项目符号的段落」合成一个列表块，其余段落各自成一个段落块。
 * `lvl` 比本层级深的段落嵌进上一项，成为它的子列表（模型本身就是嵌套列表）。
 */
function paragraphsToBlocks(paragraphs: readonly ParsedParagraph[], ctx: Ctx): DocBlockNode[] {
  const out: DocBlockNode[] = []
  let index = 0
  while (index < paragraphs.length) {
    const paragraph = paragraphs[index] as ParsedParagraph
    if (paragraph.kind === 'none') {
      ctx.counts.paragraphs += 1
      out.push({ id: nextId(ctx, 'p'), type: 'paragraph', runs: paragraph.runs })
      index += 1
      continue
    }
    const list = readList(paragraphs, index, ctx, paragraph.level)
    if (list.items.length === 0) {
      // 兑底，不应发生：避免因异常层级停滞不前
      index += 1
      continue
    }
    ctx.counts.lists += 1
    out.push({
      id: nextId(ctx, 'l'),
      type: 'list',
      ordered: paragraph.kind === 'number',
      items: list.items,
    })
    index = list.next
  }
  return out
}

/** 从 `start` 读一层列表（`level` 层），返回项与读到的下一个下标。 */
function readList(
  paragraphs: readonly ParsedParagraph[],
  start: number,
  ctx: Ctx,
  level: number,
): { items: DocListItem[]; next: number } {
  const first = paragraphs[start] as ParsedParagraph
  const ordered = first.kind === 'number'
  const items: DocListItem[] = []
  let index = start
  while (index < paragraphs.length) {
    const paragraph = paragraphs[index] as ParsedParagraph
    if (paragraph.kind === 'none') break
    if ((paragraph.kind === 'number') !== ordered) break
    if (paragraph.level < level) break
    if (paragraph.level > level) {
      const host = items[items.length - 1]
      if (!host) break
      const nested = readList(paragraphs, index, ctx, paragraph.level)
      if (nested.items.length === 0) break
      ctx.counts.lists += 1
      host.blocks.push({
        id: nextId(ctx, 'l'),
        type: 'list',
        ordered: paragraph.kind === 'number',
        items: nested.items,
      })
      index = nested.next
      continue
    }
    ctx.counts.paragraphs += 1
    items.push({ blocks: [{ type: 'paragraph', runs: paragraph.runs }] })
    index += 1
  }
  return { items, next: index }
}

/* ------------------------------------------------------------------ */
/* 表格                                                                */
/* ------------------------------------------------------------------ */

/** 单元格文本：多段之间用硬换行连接，行内样式保留。 */
function cellRuns(body: string): DocInline[] {
  const runs: DocInline[] = []
  for (const matched of body.matchAll(/<a:p\b[^>]*>([\s\S]*?)<\/a:p>/g)) {
    const paragraph = parseParagraphRuns(matched[0])
    if (paragraph.length === 0) continue
    if (runs.length > 0) runs.push({ type: 'break' })
    runs.push(...paragraph)
  }
  return runs
}

function parseTableXml(frame: string, ctx: Ctx): DocTableNode | null {
  const table = /<a:tbl\b[^>]*>([\s\S]*?)<\/a:tbl>/.exec(frame)?.[0]
  if (!table) return null
  const tblPr = /<a:tblPr\b([^>]*)/.exec(table)?.[1] ?? ''
  const firstRowHeader = isOn(attribute(tblPr, 'firstRow'))
  const rows: DocTableRow[] = []
  for (const rowMatch of table.matchAll(/<a:tr\b[^>]*>([\s\S]*?)<\/a:tr>/g)) {
    const cells: DocTableCell[] = []
    for (const cellMatch of rowMatch[1]!.matchAll(/<a:tc\b([^>]*)>([\s\S]*?)<\/a:tc>/g)) {
      const attrs = cellMatch[1] ?? ''
      // 被合并覆盖的格子（hMerge / vMerge）不单独成格，合并信息留在锚点格上
      if (isOn(attribute(attrs, 'hMerge')) || isOn(attribute(attrs, 'vMerge'))) continue
      const txBody = /<a:txBody>([\s\S]*?)<\/a:txBody>/.exec(cellMatch[2] ?? '')?.[1] ?? ''
      const runs = trimBreaks(cellRuns(txBody))
      const colSpan = Number(attribute(attrs, 'gridSpan'))
      const rowSpan = Number(attribute(attrs, 'rowSpan'))
      cells.push({
        runs,
        ...(Number.isInteger(colSpan) && colSpan >= 2 ? { colSpan } : {}),
        ...(Number.isInteger(rowSpan) && rowSpan >= 2 ? { rowSpan } : {}),
      })
    }
    if (cells.length === 0) continue
    rows.push({
      ...(firstRowHeader && rows.length === 0 ? { header: true } : {}),
      cells,
    })
  }
  if (rows.length === 0) return null
  ctx.counts.tables += 1
  ctx.counts.paragraphs += rows.length
  return { id: nextId(ctx, 't'), type: 'table', rows }
}

/* ------------------------------------------------------------------ */
/* 一页                                                                */
/* ------------------------------------------------------------------ */

/** 页脚、日期、页码这类占位符不进入模型（它们不是正文）。 */
const SKIP_PLACEHOLDERS = new Set(['dt', 'ftr', 'sldNum', 'hdr'])

interface ParsedSlide {
  slide: DocSlideNode
  pictures: number
}

function parseSlide(
  xml: string,
  ctx: Ctx,
  notes: readonly string[],
  styles?: MasterStyles,
  layout?: LayoutStyles,
): ParsedSlide {
  const pictures = [...xml.matchAll(/<p:pic\b/g)].length
  let title: DocInline[] | undefined
  const bodyParagraphs: ParsedParagraph[] = []
  const blocks: DocBlockNode[] = []
  const tables: DocTableNode[] = []

  for (const shape of xml.matchAll(/<p:sp\b[^>]*>([\s\S]*?)<\/p:sp>/g)) {
    const inner = shape[1] ?? ''
    const phAttrs = /<p:ph\b([^>]*)\/?>/.exec(inner)?.[1]
    const phType = phAttrs ? attribute(phAttrs, 'type') : undefined
    if (phType && SKIP_PLACEHOLDERS.has(phType)) continue
    const txBody = /<p:txBody>([\s\S]*?)<\/p:txBody>/.exec(inner)?.[1]
    if (!txBody) continue
    // 标题占位符优先；没有占位符时退回按形状名认（我们的导出器与不少工具都叫它 Title）
    const shapeName = attribute(/<p:cNvPr\b([^>]*)\/?>/.exec(inner)?.[1] ?? '', 'name')
    const isTitle = phType === 'title' || phType === 'ctrTitle' || /^(title|标题)$/i.test(shapeName ?? '')
    const paragraphs = parseTxBody(txBody, ctx, inheritedLevels(phAttrs, isTitle, styles, layout))
    if (paragraphs.length === 0) continue
    if (isTitle && title === undefined) {
      const [first, ...rest] = paragraphs
      title = first!.runs
      bodyParagraphs.push(...rest)
    } else {
      bodyParagraphs.push(...paragraphs)
    }
  }
  blocks.push(...paragraphsToBlocks(bodyParagraphs, ctx))

  for (const frame of xml.matchAll(/<p:graphicFrame\b[^>]*>([\s\S]*?)<\/p:graphicFrame>/g)) {
    const table = parseTableXml(frame[0], ctx)
    if (table) tables.push(table)
  }
  blocks.push(...tables)

  const slide: DocSlideNode = {
    id: nextId(ctx, 'sl'),
    type: 'slide',
    ...(title && title.length > 0 ? { title } : {}),
    blocks,
    ...(notes.length > 0 ? { notes: [...notes] } : {}),
  }
  ctx.counts.notes += notes.length
  return { slide, pictures }
}

/* ------------------------------------------------------------------ */
/* 入口                                                                */
/* ------------------------------------------------------------------ */

/** 从 `p:sldSz` 读画布尺寸（EMU → 磅）；读不到或超出模型允许范围时返回 undefined。 */
function readSlideSize(presentation: string): DocSlideSize | undefined {
  const attrs = /<p:sldSz\b([^>]*)\/?>/.exec(presentation)?.[1] ?? ''
  const cx = Number(attribute(attrs, 'cx'))
  const cy = Number(attribute(attrs, 'cy'))
  if (!Number.isFinite(cx) || !Number.isFinite(cy) || cx <= 0 || cy <= 0) return undefined
  const width = Math.round((cx / 12700) * 100) / 100
  const height = Math.round((cy / 12700) * 100) / 100
  if (width < DOC_SLIDE_SIZE.min || width > DOC_SLIDE_SIZE.max) return undefined
  if (height < DOC_SLIDE_SIZE.min || height > DOC_SLIDE_SIZE.max) return undefined
  return { width, height }
}

/**
 * 源稿主题里的标题 / 正文字体名。它们是标题与正文继承到的字体（`+mj-lt` / `+mn-lt` 指过去），
 * 不在任何一段 rPr 里，只能从 theme 的 fontScheme 读；空值、主题引用与非法名字都不要。
 */
function readThemeFonts(xml: string): DocThemeFonts | undefined {
  const pick = (tag: 'majorFont' | 'minorFont'): string | undefined => {
    const block = new RegExp(`<a:${tag}\\b[^>]*>([\\s\\S]*?)</a:${tag}>`).exec(xml)?.[1]
    if (!block) return undefined
    const face = /<a:latin\b[^>]*\btypeface="([^"]*)"/.exec(block)?.[1]?.trim()
    if (!face || face.startsWith('+') || face.length > DOC_FONT_NAME_MAX || DOC_FONT_NAME_BAD.test(face)) return undefined
    return face
  }
  const major = pick('majorFont')
  const minor = pick('minorFont')
  if (!major && !minor) return undefined
  return { ...(major ? { major } : {}), ...(minor ? { minor } : {}) }
}

/** 一次导入的簿记：页数、被截断的页数、图片数。 */
interface DeckCounts extends SlideCounts {
  slides: number
  truncatedSlides: number
}

/**
 * 解析一份 `.pptx` 的字节成模型 + 转换报告。
 *
 * 不是有效的演示文稿（缺 `ppt/presentation.xml`，或一页都读不出）时抛错，
 * 错误消息写清缺了哪个部件——调用方会把它原样显示在界面上。
 */
export async function importPptxBytes(bytes: Uint8Array, options: ImportPptxOptions = {}): Promise<ImportedPptx> {
  const zip = await JSZip.loadAsync(bytes)
  const read = async (name: string): Promise<string | undefined> => {
    const file = zip.file(name)
    return file ? file.async('string') : undefined
  }
  const presentation = await read('ppt/presentation.xml')
  if (!presentation) throw new Error('不是有效的 .pptx：包里没有 ppt/presentation.xml')
  const presentationRels = parseRelationships((await read('ppt/_rels/presentation.xml.rels')) ?? '')
  const order = slideOrder(presentation, presentationRels)
  if (order.length === 0) throw new Error('这份 .pptx 里没有任何幻灯片（ppt/presentation.xml 的 sldIdLst 为空）')

  const counts: DeckCounts = {
    slides: 0,
    truncatedSlides: 0,
    paragraphs: 0,
    lists: 0,
    tables: 0,
    notes: 0,
    pictures: 0,
    nestedLevels: 0,
  }
  const ctx: Ctx = { seq: 0, counts }

  // 母版 txStyles 与版式 lstStyle 是项目符号、字号的继承源：占位符里的段落常常自己不写
  const masterFiles = zip.file(/^ppt\/slideMasters\/slideMaster\d+\.xml$/)
  const masterXml = masterFiles.length > 0 ? await masterFiles[0]!.async('string') : undefined
  const styles = masterXml ? parseMasterStyles(masterXml) : undefined
  const slideSize = readSlideSize(presentation)
  // 主题可能有多个（母版 theme1、备注母版 theme2）：取名字排序最前的那份，即母版用的那份
  const themeFiles = zip.file(/^ppt\/theme\/theme\d+\.xml$/).sort((a, b) => a.name.localeCompare(b.name))
  const themeXml = themeFiles.length > 0 ? await themeFiles[0]!.async('string') : undefined
  const themeFonts = themeXml ? readThemeFonts(themeXml) : undefined
  const layoutCache = new Map<string, LayoutStyles | undefined>()
  const layoutOf = async (part: string, rels: Map<string, Relationship>): Promise<LayoutStyles | undefined> => {
    const layoutPart = slideLayoutPartOf(part, rels)
    if (!layoutPart) return undefined
    if (layoutCache.has(layoutPart)) return layoutCache.get(layoutPart)
    const layoutXml = await read(layoutPart)
    const parsed = layoutXml ? parseLayoutStyles(layoutXml) : undefined
    layoutCache.set(layoutPart, parsed)
    return parsed
  }

  const slides: DocSlideNode[] = []
  const readable = order.slice(0, PPTX_IMPORT_MAX_SLIDES)
  counts.truncatedSlides = Math.max(0, order.length - readable.length)
  for (const part of readable) {
    const xml = await read(part)
    if (!xml) {
      counts.truncatedSlides += 1
      continue
    }
    const rels: Map<string, Relationship> = parseRelationships((await read(relsPathOf(part))) ?? '')
    const notesPart = notesPartOf(part, rels)
    const notes = notesPart ? notesParagraphs((await read(notesPart)) ?? '') : []
    const parsed = parseSlide(xml, ctx, notes, styles, await layoutOf(part, rels))
    slides.push(parsed.slide)
    counts.slides += 1
    counts.pictures += parsed.pictures
  }
  if (slides.length === 0) throw new Error('这份 .pptx 里的幻灯片都读不出内容')

  const document: DocDocument = {
    version: DOC_MODEL_VERSION,
    ...(options.title ? { title: options.title } : {}),
    ...(slideSize ? { slideSize } : {}),
    ...(themeFonts ? { themeFonts } : {}),
    provenance: {
      format: 'pptx',
      ...(options.path ? { path: options.path } : {}),
      ...(options.anchor ? { anchor: options.anchor } : {}),
    },
    blocks: slides,
  }
  const problems = validateDocument(document)
  if (problems.length > 0) {
    throw new DocModelError(
      `PowerPoint 导入的模型校验失败（${problems.length} 项）：${problems.slice(0, 3).join('；')}`,
      problems,
    )
  }

  const report = createReport({ direction: 'import', sourceFormat: 'pptx', targetFormat: 'model' })
  if (options.anchor) report.source = options.anchor
  recordReport(report, '幻灯片', 'preserved', counts.slides)
  recordReport(report, '段落', 'preserved', counts.paragraphs)
  recordReport(report, '列表', 'preserved', counts.lists)
  recordReport(report, '表格', 'preserved', counts.tables)
  recordReport(report, '演讲者备注', 'preserved', counts.notes)
  recordReport(
    report,
    '列表层级',
    'preserved',
    counts.nestedLevels,
    '多级项目符号按嵌套列表保留（上一项的子列表），导出回 PPTX 仍是带缩进的项目符号',
  )
  if (slideSize) {
    recordReport(
      report,
      '画布尺寸',
      'preserved',
      1,
      `${slideSize.width} × ${slideSize.height} 磅（沿用源稿比例），导出的 PPTX 用同一尺寸`,
    )
  } else {
    recordReport(report, '画布尺寸', 'degraded', 1, '源稿没写 p:sldSz 或超出允许范围，导出时按 16:9 宽屏（960 × 540 磅）')
  }
  if (themeFonts) {
    recordReport(
      report,
      '主题字体',
      'preserved',
      1,
      `标题字体 ${themeFonts.major ?? '未指定'}、正文字体 ${themeFonts.minor ?? '未指定'} 写进模型，导出 PPTX 时写回主题的 fontScheme，标题与正文继承到的字体名和源稿一致`,
    )
  }
  recordReport(
    report,
    '母版与主题样式',
    'degraded',
    1,
    '项目符号与字号按版式 / 母版继承后写进模型；页面坐标、版式几何与主题配色不进入模型，导出时用默认版式重排',
  )
  recordReport(report, '图片', 'dropped', counts.pictures, '图片不进入文档模型，导出后需要重新插入')
  recordReport(
    report,
    '超出上限的幻灯片',
    'dropped',
    counts.truncatedSlides,
    `一份演示文稿只导入前 ${PPTX_IMPORT_MAX_SLIDES} 页`,
  )
  return { document, report }
}
