/**
 * 文档块 → Word（`.docx`，OOXML）部件。
 *
 * 为什么不用「HTML 改名 .doc」：那种文件在 Word 里能开，但拿到 WPS、Pages、
 * Google Docs 就成了一坨原文，用户会以为是导出坏了。`.docx` 是 zip 里的几个
 * XML，自己拼出来既可控也不引新依赖——`jszip` 已经是主进程的运行时依赖。
 *
 * 三个刻意的取舍：
 *   - **列表走 `numbering.xml` 的 Word 自动编号**：每个列表一份 abstractNum + 一个 num，
 *     编号样式（decimal / lowerLetter / …）与起始值都写进 lvl，Word 里能继续编号。
 *     以前用「文字前缀 + 悬挂缩进」，导出后看不见自动续号，也算不上无损。
 *   - **合并单元格走 `w:gridSpan` / `w:vMerge`**，对齐走 `w:jc`，颜色/高亮/上下标写进 `w:rPr`。
 *   - **图片降级为 alt 文本**。内联图片要读字节进 `word/media/` 并换算 EMU，
 *     而预览里的 `pilot-media:` 地址在主进程之外不可解析；与其导出一张裂图，
 *     不如保留图注，并在文档末尾说明。PDF 那条路是有图的。
 */

import type { DocBlock, DocCell, DocGridRow, DocRun, DocTable } from './doc-export'
import { DOC_FONT_NAME_BAD, DOC_FONT_NAME_MAX, DOC_IMAGE_SIZE } from './doc-model'
import type { DocAlign, DocBorderLine, DocBorderStyle, DocCellBorders, DocListFormat, DocParagraphFormat, DocTableBorders } from './doc-model'

/** 一个 zip 条目：条目名 + 文本内容；图片部件带 `base64`，由调用方按二进制写入。 */
export interface DocxPart {
  name: string
  xml?: string
  base64?: string
}

export interface DocxOptions {
  /** 文档语言，写进 `w:lang`，影响中文断行与拼写检查。 */
  language?: string
  createdAt?: Date
}

/** OOXML 只认这几个字符实体；控制字符必须去掉，否则 Word 直接报文件损坏。 */
function xml(text: string): string {
  return text
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

export const FONT_LATIN = 'Segoe UI'
export const FONT_CJK = 'Microsoft YaHei'
const FONT_MONO = 'Consolas'
/** 正文 11pt；`w:sz` 的单位是半磅。 */
const BODY_HALF_POINTS = 22

/** 一份列表的自动编号定义：每个列表各占一个 num，引用自己那份 abstractNum。 */
interface NumberingDef {
  abstractId: number
  numId: number
  ordered: boolean
  format?: DocListFormat
  start: number
}

interface LinkSink {
  rels: { id: string; target: string }[]
  numbering: NumberingDef[]
  nextAbstractId: number
  nextNumId: number
  media: MediaDef[]
  nextDocPrId: number
}

/** 一份内嵌图片：图片部件写进 `word/media/`，正文用 `r:embed` 指向它的关系 id。 */
interface MediaDef {
  id: string
  partName: string
  extension: string
  mime: string
  base64: string
}

/** 模型能带的位图类型；svg/emf 这类 Word 图片部件写不出，就不写。 */
const IMAGE_MIME: Record<string, { mime: string; ext: string }> = {
  png: { mime: 'image/png', ext: 'png' },
  jpeg: { mime: 'image/jpeg', ext: 'jpg' },
  jpg: { mime: 'image/jpeg', ext: 'jpg' },
  gif: { mime: 'image/gif', ext: 'gif' },
  webp: { mime: 'image/webp', ext: 'webp' },
  bmp: { mime: 'image/bmp', ext: 'bmp' },
}

/** 96 dpi 下 1 像素 = 9525 EMU（与导入侧 `pixelSize` 的换算一致）。 */
const EMU_PER_PX = 9525
/** 图片没写尺寸时用的默认显示宽度（像素），比例按 4:3 估。 */
const IMAGE_FALLBACK_PX = { width: 320, height: 240 }

function imageSizePx(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  const px = Math.round(value)
  return px >= DOC_IMAGE_SIZE.min && px <= DOC_IMAGE_SIZE.max ? px : fallback
}

/** 只登记真正的外部地址；`#anchor` 这类站内跳转在 Word 里没有落点。 */
function externalLink(href: string | undefined, sink: LinkSink): string | null {
  if (!href) return null
  if (!/^(https?:|mailto:)/i.test(href)) return null
  const existing = sink.rels.find((rel) => rel.target === href)
  if (existing) return existing.id
  const id = `rIdLink${sink.rels.length + 1}`
  sink.rels.push({ id, target: href })
  return id
}

/** 文本里的换行与制表符要写成 `<w:br/>` / `<w:tab/>`；留在 `<w:t>` 里会被渲染成一个空格。 */
function runBodyXml(text: string): string {
  return text
    .split(/(\n|\t)/)
    .map((chunk) => {
      if (chunk === '\n') return '<w:br/>'
      if (chunk === '\t') return '<w:tab/>'
      return chunk ? `<w:t xml:space="preserve">${xml(chunk)}</w:t>` : ''
    })
    .join('')
}

/** 行内图片 → `<w:drawing><wp:inline>`；同一张图（字节相同）只存一份部件。 */
function imageRunXml(run: DocRun, sink: LinkSink): string {
  const image = run.image
  if (!image) return ''
  const match = /^data:image\/([a-z]+);base64,([A-Za-z0-9+/=]+)$/i.exec(image.src)
  const info = match?.[1] ? IMAGE_MIME[match[1].toLowerCase()] : undefined
  const base64 = match?.[2]
  if (!info || !base64) return ''
  let media = sink.media.find((entry) => entry.base64 === base64)
  if (!media) {
    const index = sink.media.length + 1
    media = {
      id: `rIdImage${index}`,
      partName: `media/image${index}.${info.ext}`,
      extension: info.ext,
      mime: info.mime,
      base64,
    }
    sink.media.push(media)
  }
  const cx = imageSizePx(image.width, IMAGE_FALLBACK_PX.width) * EMU_PER_PX
  const cy = imageSizePx(image.height, IMAGE_FALLBACK_PX.height) * EMU_PER_PX
  const docPrId = (sink.nextDocPrId += 1)
  const name = xml(image.alt ? image.alt.slice(0, 120) : `图片 ${docPrId}`)
  const descr = xml((image.alt ?? '').slice(0, 500))
  return `<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${cx}" cy="${cy}"/><wp:docPr id="${docPrId}" name="${name}" descr="${descr}"/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="${docPrId}" name="${name}" descr="${descr}"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="${media.id}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`
}

function runXml(run: DocRun, sink: LinkSink, mono = false): string {
  if (run.image) return imageRunXml(run, sink)
  const text = run.text
  if (!text) return ''
  // 子元素顺序按 OOXML CT_RPr 排列：rStyle、rFonts、b、i、strike、color、highlight、u、shd、vertAlign
  const props: string[] = []
  const linkId = externalLink(run.href, sink)
  if (linkId) props.push('<w:rStyle w:val="Hyperlink"/>')
  // 正文的字体字号写在 styles.xml 的 docDefaults 里，run 上不再重复写：写死的 `<w:sz>`
  // 会把 Heading 样式自己的字号盖掉（标题缩成正文大小）。只有等宽代码才换字体。
  if (mono || run.code) {
    props.push(
      `<w:rFonts w:ascii="${FONT_MONO}" w:hAnsi="${FONT_MONO}" w:eastAsia="${FONT_MONO}" w:cs="${FONT_MONO}"/>`,
    )
  } else if (run.font && !DOC_FONT_NAME_BAD.test(run.font) && run.font.length <= DOC_FONT_NAME_MAX) {
    // 模型里带了字体名（如 Excel 里的微软雅黑）才写 rFonts；不写就沿用文档默认字体
    const face = xml(run.font)
    props.push(`<w:rFonts w:ascii="${face}" w:hAnsi="${face}" w:eastAsia="${face}" w:cs="${face}"/>`)
  }
  if (run.bold) props.push('<w:b/><w:bCs/>')
  if (run.italic) props.push('<w:i/><w:iCs/>')
  if (run.strike) props.push('<w:strike/>')
  if (run.color && /^#[0-9A-Fa-f]{6}$/.test(run.color)) {
    props.push(`<w:color w:val="${run.color.slice(1).toUpperCase()}"/>`)
  }
  // 只有模型里显式带了字号（比如原文档用 22pt 加粗写标题）才写 w:sz；否则由段落样式决定，
  // 这样既不会把 Heading 缩回正文大小，也不会给普通 run 凭空造出一个字号标记。
  if (typeof run.size === 'number' && Number.isFinite(run.size)) {
    const halfPoints = Math.round(run.size * 2)
    if (halfPoints > 0) props.push(`<w:sz w:val="${halfPoints}"/><w:szCs w:val="${halfPoints}"/>`)
  }
  if (run.highlight && /^[a-zA-Z]+$/.test(run.highlight)) props.push(`<w:highlight w:val="${run.highlight}"/>`)
  if (run.underline) props.push('<w:u w:val="single"/>')
  if (run.code) props.push('<w:shd w:val="clear" w:color="auto" w:fill="F2F4F7"/>')
  if (run.sup) props.push('<w:vertAlign w:val="superscript"/>')
  else if (run.sub) props.push('<w:vertAlign w:val="subscript"/>')

  const rPr = props.length > 0 ? `<w:rPr>${props.join('')}</w:rPr>` : ''
  const body = runBodyXml(text)
  // 超链接的外观（蓝字 + 下划线）放在 `Hyperlink` 字符样式里，而不写进 run 的直接格式：
  // 直接写 `<w:u/>` 会让「导出再导入」凭空多出一个下划线标记，往返就不干净了。
  if (linkId) return `<w:hyperlink r:id="${linkId}"><w:r>${rPr}${body}</w:r></w:hyperlink>`
  return `<w:r>${rPr}${body}</w:r>`
}

function runsXml(runs: DocRun[], sink: LinkSink, mono = false): string {
  return runs.map((run) => runXml(run, sink, mono)).join('')
}

function jcXml(align: DocAlign | undefined): string {
  if (!align || align === 'left') return ''
  return `<w:jc w:val="${align === 'justify' ? 'both' : align}"/>`
}

/**
 * 段落版式 → `<w:spacing>`（行距/段前段后）与 `<w:ind>`（首行/左缩进）。
 *
 * 按 OOXML `CT_PPr` 的序列，spacing 在 ind 之前、二者都在 jc 之前。缩进同时写
 * 字符单位（`firstLineChars`/`leftChars`，Word 优先读）与 twip 值（其他程序读），
 * 两者用同一个字号换算，不依赖它们各自怎么取整。
 *
 * `indent=false` 用在列表项里：那一层的缩进由 `listIndent` 按编号层级写，同一个
 * `w:pPr` 里两个 `w:ind` 不合 OOXML schema；中性值（0 / 单倍行距）也不写，否则
 * 导回模型时会平白多出字段。
 */
function formatXml(format: DocParagraphFormat | undefined, sizePt = BODY_HALF_POINTS / 2, indent = true): string {
  if (!format) return ''
  let out = ''
  // 子元素顺序按 OOXML `w:pPr` 定义：pBdr → shd → spacing → ind，写反了 Word 会报文件损坏
  if (format.borders) {
    const edges = (['top', 'left', 'bottom', 'right'] as const)
      .map((edge) => borderXml(edge, format.borders?.[edge]))
      .filter(Boolean)
      .join('')
    if (edges) out += `<w:pBdr>${edges}</w:pBdr>`
  }
  if (format.shade && /^#[0-9A-Fa-f]{6}$/.test(format.shade)) {
    out += `<w:shd w:val="clear" w:color="auto" w:fill="${format.shade.slice(1).toUpperCase()}"/>`
  }
  const spacing: string[] = []
  if (format.spaceBefore !== undefined && format.spaceBefore !== 0) {
    spacing.push(`w:before="${Math.round(format.spaceBefore * 20)}"`)
  }
  if (format.spaceAfter !== undefined && format.spaceAfter !== 0) {
    spacing.push(`w:after="${Math.round(format.spaceAfter * 20)}"`)
  }
  if (format.lineHeight !== undefined && format.lineHeight !== 1) {
    spacing.push(`w:line="${Math.round(format.lineHeight * 240)}"`, 'w:lineRule="auto"')
  }
  if (spacing.length > 0) out += `<w:spacing ${spacing.join(' ')}/>`
  if (!indent) return out
  const ind: string[] = []
  if (format.leftIndent !== undefined && format.leftIndent !== 0) {
    const chars = Math.round(format.leftIndent * 100)
    ind.push(`w:leftChars="${chars}"`, `w:left="${Math.round(format.leftIndent * sizePt * 20)}"`)
  }
  if (format.firstLineIndent !== undefined && format.firstLineIndent !== 0) {
    const chars = Math.round(Math.abs(format.firstLineIndent) * 100)
    const twips = Math.round(Math.abs(format.firstLineIndent) * sizePt * 20)
    if (format.firstLineIndent < 0) ind.push(`w:hangingChars="${chars}"`, `w:hanging="${twips}"`)
    else ind.push(`w:firstLineChars="${chars}"`, `w:firstLine="${twips}"`)
  }
  if (ind.length > 0) out += `<w:ind ${ind.join(' ')}/>`
  return out
}

function paragraph(
  inner: string,
  options: {
    style?: string
    extra?: string
    align?: DocAlign
    numPr?: { numId: number; ilvl: number }
    format?: DocParagraphFormat
  } = {},
): string {
  const pPr: string[] = []
  if (options.style) pPr.push(`<w:pStyle w:val="${options.style}"/>`)
  if (options.numPr) {
    pPr.push(`<w:numPr><w:ilvl w:val="${options.numPr.ilvl}"/><w:numId w:val="${options.numPr.numId}"/></w:numPr>`)
  }
  if (options.extra) pPr.push(options.extra)
  const fmt = formatXml(options.format)
  if (fmt) pPr.push(fmt)
  const jc = jcXml(options.align)
  if (jc) pPr.push(jc)
  const pPrXml = pPr.length > 0 ? `<w:pPr>${pPr.join('')}</w:pPr>` : ''
  return `<w:p>${pPrXml}${inner}</w:p>`
}

function cellParagraphs(cell: DocCell, sink: LinkSink, align?: DocAlign): string {
  const options = align ? { align } : {}
  if (cell.length === 0) return paragraph('', options)
  return paragraph(runsXml(cell, sink), options)
}

/** 版心宽度（twip）= A4 宽 11906 − 左右页边距各 900；表格列宽的百分比按它换算。 */
const PAGE_TEXT_WIDTH = 11906 - 900 - 900

/** 单元格底纹：#RRGGBB → `w:shd`；不是合法颜色就不写。 */
function shadeXml(shade: string | undefined): string {
  const fill = shade && /^#[0-9A-Fa-f]{6}$/.test(shade) ? shade.slice(1).toUpperCase() : undefined
  return fill ? `<w:shd w:val="clear" w:color="auto" w:fill="${fill}"/>` : ''
}

/** 模型线型 → OOXML `w:val`。 */
const BORDER_VAL: Record<DocBorderStyle, string> = { solid: 'single', double: 'double', dashed: 'dashed', dotted: 'dotted' }

/** 一条边框边 → `w:top` 之类的元素；`'none'` 写显式无线，`undefined` 不写（沿用上级）。 */
function borderXml(tag: string, line: DocBorderLine | 'none' | undefined): string {
  if (line === undefined) return ''
  if (line === 'none') return `<w:${tag} w:val="none" w:sz="0" w:space="0" w:color="auto"/>`
  const sz = Math.max(2, Math.min(48, Math.round(line.width * 8)))
  const color = line.color.replace('#', '').toUpperCase()
  return `<w:${tag} w:val="${BORDER_VAL[line.style]}" w:sz="${sz}" w:space="0" w:color="${color}"/>`
}

/** 表格六边：模型缺省时仍写默认灰框；`borders: {}`（空对象）则写成明确无边框。 */
function tableBordersXml(borders: DocTableBorders | undefined): string {
  if (borders === undefined) {
    return '<w:tblBorders><w:top w:val="single" w:sz="4" w:color="D7DDE4"/><w:left w:val="single" w:sz="4" w:color="D7DDE4"/><w:bottom w:val="single" w:sz="4" w:color="D7DDE4"/><w:right w:val="single" w:sz="4" w:color="D7DDE4"/><w:insideH w:val="single" w:sz="4" w:color="D7DDE4"/><w:insideV w:val="single" w:sz="4" w:color="D7DDE4"/></w:tblBorders>'
  }
  const sides = (['top', 'left', 'bottom', 'right', 'insideH', 'insideV'] as const)
    .map((side) => {
      const line = borders[side]
      return line ? borderXml(side, line) : `<w:${side} w:val="none" w:sz="0" w:space="0" w:color="auto"/>`
    })
    .join('')
  return `<w:tblBorders>${sides}</w:tblBorders>`
}

/** 单元格自己的四条边（`w:tcBorders`）：只写的边才写，未写的沿用表格边框。 */
function cellBordersXml(borders: DocCellBorders | undefined): string {
  if (!borders) return ''
  const edges = (['top', 'left', 'bottom', 'right'] as const)
    .map((edge) => borderXml(edge, borders[edge]))
    .filter(Boolean)
    .join('')
  return edges ? `<w:tcBorders>${edges}</w:tcBorders>` : ''
}

/** 表格行：`cells` 缺的格子当空单元格；合并范围按 gridSpan / vMerge 写出。 */
function tableXml(
  rows: DocGridRow[],
  sink: LinkSink,
  widths?: readonly number[],
  borders?: DocTableBorders,
): string {
  const columns = Math.max(1, ...rows.map((row) => row.cells.reduce((sum, cell) => sum + Math.max(1, cell.colSpan ?? 1), 0)))
  // 列宽占比 → twip；列数对不上或没给就当等宽（2400 twip = 0.25 英寸）
  const usable = widths?.filter((value) => typeof value === 'number' && Number.isFinite(value) && value > 0) ?? []
  const total = usable.reduce((sum, value) => sum + value, 0)
  const cols =
    usable.length === columns && total > 0
      ? usable.map((value) => Math.max(240, Math.round((value / total) * PAGE_TEXT_WIDTH)))
      : Array.from({ length: columns }, () => 2400)
  const widthOf = (start: number, span: number): number => {
    let sum = 0
    for (let col = start; col < Math.min(start + span, cols.length); col += 1) sum += cols[col] ?? 0
    return sum || 2400
  }
  const grid = cols.map((width) => `<w:gridCol w:w="${width}"/>`).join('')
  const fixed = usable.length === columns && total > 0
  // 纵向合并：colStart → 还要持续几行。键是起始列，所以只要从左往右扫列就能对齐。
  let carry = new Map<number, { span: number; left: number; props: string }>()
  const rowXml = (row: DocGridRow): string => {
    const header = Boolean(row.header)
    // 表头默认浅灰底（模型里没显式底纹时）；显式底纹优先
    const headerFill = header ? '<w:shd w:val="clear" w:color="auto" w:fill="F2F4F7"/>' : ''
    const tcs: string[] = []
    const next = new Map<number, { span: number; left: number; props: string }>()
    let col = 0
    let index = 0
    while (col < columns) {
      const carried = carry.get(col)
      if (carried) {
        // 上一行开始的纵向合并延续到本行：Word 要求续格存在且只带空的 `<w:vMerge/>`
        tcs.push(
          `<w:tc><w:tcPr><w:tcW w:w="${widthOf(col, carried.span)}" w:type="dxa"/>${carried.span > 1 ? `<w:gridSpan w:val="${carried.span}"/>` : ''}<w:vMerge/>${carried.props}</w:tcPr>${paragraph('')}</w:tc>`,
        )
        if (carried.left > 1) next.set(col, { ...carried, left: carried.left - 1 })
        col += carried.span
        continue
      }
      const cell = row.cells[index]
      index += 1
      const span = Math.max(1, Math.trunc(cell?.colSpan ?? 1))
      const rowSpan = Math.max(1, Math.trunc(cell?.rowSpan ?? 1))
      // 单元格属性顺序按 OOXML 要求：tcBorders → shd → vAlign。
      // 垂直对齐只按模型写（居中/靠下）；未写时顶端对齐就是 Word 的默认值。
      const vAlign = cell?.vAlign ? `<w:vAlign w:val="${cell.vAlign}"/>` : ''
      const props = `${cellBordersXml(cell?.borders)}${shadeXml(cell?.shade) || headerFill}${vAlign}`
      tcs.push(
        `<w:tc><w:tcPr><w:tcW w:w="${widthOf(col, span)}" w:type="dxa"/>${span > 1 ? `<w:gridSpan w:val="${span}"/>` : ''}${rowSpan > 1 ? '<w:vMerge w:val="restart"/>' : ''}${props}</w:tcPr>${cellParagraphs(cell?.runs ?? [], sink, cell?.align)}</w:tc>`,
      )
      if (rowSpan > 1) next.set(col, { span, left: rowSpan - 1, props })
      col += span
    }
    carry = next
    const trPr = header ? '<w:trPr><w:tblHeader/></w:trPr>' : ''
    return `<w:tr>${trPr}${tcs.join('')}</w:tr>`
  }
  const body = rows.map(rowXml).join('')
  return `<w:tbl><w:tblPr><w:tblStyle w:val="DocTable"/><w:tblW w:w="5000" w:type="pct"/><w:tblLayout w:type="${fixed ? 'fixed' : 'autofit'}"/>${tableBordersXml(borders)}</w:tblPr><w:tblGrid>${grid}</w:tblGrid>${body}</w:tbl>`
}

/** Markdown 路径的表格（没有合并范围也没有表头行标记之外的东西）→ 通用表格行。 */
function tableRows(table: DocTable): DocGridRow[] {
  const rows: DocGridRow[] = []
  if (table.head.length > 0) rows.push({ header: true, cells: table.head.map((cell) => ({ runs: cell })) })
  for (const row of table.rows) rows.push({ cells: row.map((cell) => ({ runs: cell })) })
  return rows
}

/** 列表项的缩进：一级 0，逐级 +0.25 英寸（360 twips）。 */
function listIndent(depth: number): string {
  const left = Math.min(depth, 5) * 360
  return `<w:ind w:left="${left + 360}" w:hanging="360"/>`
}

/** 给一个列表分配自动编号：新 abstractNum + 新 numId，列表之间互不串号。 */
function allocateNumbering(sink: LinkSink, block: Extract<DocBlock, { type: 'list' }>): number {
  const abstractId = sink.nextAbstractId
  sink.nextAbstractId += 1
  const numId = sink.nextNumId
  sink.nextNumId += 1
  sink.numbering.push({
    abstractId,
    numId,
    ordered: block.ordered,
    ...(block.format ? { format: block.format } : {}),
    start: block.ordered && block.start && block.start > 1 ? block.start : 1,
  })
  return numId
}

function listItemXml(
  blocks: DocBlock[],
  marker: string,
  depth: number,
  sink: LinkSink,
  autoNumId?: number,
): string {
  let out = ''
  let first = true
  for (const block of blocks) {
    if (block.type === 'list') {
      out += blocksXml([block], sink, depth + 1)
      continue
    }
    const inner = inlineOf(block, sink)
    // 列表项里的段落对齐/行距也写进 `w:jc` 与 `w:spacing`，否则导回模型时就丢了
    const align = block.type === 'paragraph' || block.type === 'heading' ? jcXml(block.align) : ''
    const fmt =
      block.type === 'paragraph' || block.type === 'heading' ? formatXml(block.format, BODY_HALF_POINTS / 2, false) : ''
    if (autoNumId !== undefined) {
      // 自动编号：项目的第一个段落挂 `w:numPr`，同一项里的续段只缩进不再编号
      const pPr = first
        ? `<w:pPr><w:pStyle w:val="ListParagraph"/><w:numPr><w:ilvl w:val="${depth}"/><w:numId w:val="${autoNumId}"/></w:numPr>${fmt}${align}</w:pPr>`
        : `<w:pPr><w:pStyle w:val="ListParagraph"/>${listIndent(depth)}${fmt}${align}</w:pPr>`
      out += `<w:p>${pPr}${inner}</w:p>`
      first = false
      continue
    }
    // 编号前缀必须包在 `<w:r>` 里：直接写在 `<w:p>` 下的 `<w:t>` 不合 OOXML schema，
    // Word / LibreOffice 会直接忽略，导出的列表就看不到编号。
    const leading = first ? `<w:r><w:t xml:space="preserve">${xml(marker)}</w:t></w:r>` : ''
    const pPr = `<w:pPr><w:pStyle w:val="ListParagraph"/>${listIndent(depth)}${fmt}${align}</w:pPr>`
    out += `<w:p>${pPr}${leading}${inner}</w:p>`
    first = false
  }
  if (!out) {
    out =
      autoNumId !== undefined
        ? `<w:p><w:pPr><w:pStyle w:val="ListParagraph"/><w:numPr><w:ilvl w:val="${depth}"/><w:numId w:val="${autoNumId}"/></w:numPr></w:pPr></w:p>`
        : `<w:p><w:pPr>${listIndent(depth)}</w:pPr><w:r><w:t xml:space="preserve">${xml(marker)}</w:t></w:r></w:p>`
  }
  return out
}

/** 非列表块压成一段行内内容（段落、标题都以行内 run 的形式复用）。 */
function inlineOf(block: DocBlock, sink: LinkSink): string {
  switch (block.type) {
    case 'heading':
    case 'paragraph':
      return runsXml(block.runs, sink)
    case 'code':
      return runsXml([{ text: block.text, code: true }], sink)
    case 'hr':
      return ''
    case 'image':
      return runsXml([{ text: block.alt || '（图片）', italic: true }], sink)
    case 'quote':
      return runsXml(
        block.blocks.flatMap((sub) => (sub.type === 'paragraph' ? sub.runs : [])),
        sink,
      )
    case 'table':
      return runsXml(
        block.table.rows.flat().flatMap((cell) => cell),
        sink,
      )
    case 'grid':
      return runsXml(
        block.rows.flatMap((row) => row.cells.flatMap((cell) => cell.runs)),
        sink,
      )
    case 'list':
      return ''
  }
}

function blocksXml(blocks: DocBlock[], sink: LinkSink, depth = 0): string {
  let out = ''
  for (let index = 0; index < blocks.length; index += 1) {
    const block = blocks[index] as DocBlock
    const next = blocks[index + 1]
    // 两张表格紧挨着在 Word 里会被并成一张，表格是正文最后一块时 Word 也要求补一段；
    // 其余情况不补空段，否则「导出再导入」会多出一个被丢弃的空段落。
    const needSpacer = !next || next.type === 'table' || next.type === 'grid'
    switch (block.type) {
      case 'heading': {
        const level = Math.min(Math.max(block.level, 1), 6)
        out += paragraph(runsXml(block.runs, sink), {
          style: `Heading${level}`,
          ...(block.align ? { align: block.align } : {}),
          ...(block.format ? { format: block.format } : {}),
        })
        break
      }
      case 'paragraph':
        out += paragraph(runsXml(block.runs, sink), {
          ...(block.align ? { align: block.align } : {}),
          ...(block.format ? { format: block.format } : {}),
        })
        break
      case 'list': {
        if (block.autoNumber) {
          const numId = allocateNumbering(sink, block)
          for (const item of block.items) out += listItemXml(item, '', depth, sink, numId)
          break
        }
        let index = 0
        for (const item of block.items) {
          index += 1
          const marker = block.ordered ? `${index}. ` : '• '
          out += listItemXml(item, marker, depth, sink)
        }
        break
      }
      case 'code': {
        const lines = block.text.split('\n')
        for (const line of lines) {
          out += `<w:p><w:pPr><w:pStyle w:val="CodeBlock"/></w:pPr><w:r><w:rPr><w:rFonts w:ascii="${FONT_MONO}" w:hAnsi="${FONT_MONO}" w:eastAsia="${FONT_MONO}" w:cs="${FONT_MONO}"/><w:sz w:val="19"/><w:szCs w:val="19"/></w:rPr><w:t xml:space="preserve">${xml(line) || ' '}</w:t></w:r></w:p>`
        }
        break
      }
      case 'quote':
        for (const sub of block.blocks) {
          if (sub.type === 'paragraph' || sub.type === 'heading') {
            out += paragraph(runsXml(sub.runs, sink), { style: 'Quote' })
            continue
          }
          out += blocksXml([sub], sink, depth)
        }
        break
      case 'table':
        out += tableXml(tableRows(block.table), sink)
        if (needSpacer) out += paragraph('')
        break
      case 'grid':
        out += tableXml(block.rows, sink, block.widths, block.borders)
        if (needSpacer) out += paragraph('')
        break
      case 'hr':
        out += paragraph('', {
          extra:
            '<w:pBdr><w:bottom w:val="single" w:sz="6" w:space="1" w:color="DFE4EA"/></w:pBdr>',
        })
        break
      case 'image':
        out += paragraph(
          runsXml([{ text: block.alt || '（图片）', italic: true }], sink),
          { style: 'Caption' },
        )
        break
    }
  }
  return out
}

const CONTENT_TYPES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>
</Types>`

const ROOT_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>
</Relationships>`

const STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:docDefaults>
<w:rPrDefault><w:rPr><w:rFonts w:ascii="${FONT_LATIN}" w:hAnsi="${FONT_LATIN}" w:eastAsia="${FONT_CJK}" w:cs="${FONT_LATIN}"/><w:sz w:val="${BODY_HALF_POINTS}"/><w:szCs w:val="${BODY_HALF_POINTS}"/></w:rPr></w:rPrDefault>
<w:pPrDefault><w:pPr><w:spacing w:after="120" w:line="312" w:lineRule="auto"/></w:pPr></w:pPrDefault>
</w:docDefaults>
<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>
<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="360" w:after="160"/><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b/><w:sz w:val="42"/><w:szCs w:val="42"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="300" w:after="120"/><w:outlineLvl w:val="1"/></w:pPr><w:rPr><w:b/><w:sz w:val="33"/><w:szCs w:val="33"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="heading 3"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="240" w:after="100"/><w:outlineLvl w:val="2"/></w:pPr><w:rPr><w:b/><w:sz w:val="28"/><w:szCs w:val="28"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading4"><w:name w:val="heading 4"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="200" w:after="80"/><w:outlineLvl w:val="3"/></w:pPr><w:rPr><w:b/><w:sz w:val="25"/><w:szCs w:val="25"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading5"><w:name w:val="heading 5"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="180" w:after="60"/><w:outlineLvl w:val="4"/></w:pPr><w:rPr><w:b/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading6"><w:name w:val="heading 6"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="160" w:after="60"/><w:outlineLvl w:val="5"/></w:pPr><w:rPr><w:b/><w:i/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="ListParagraph"><w:name w:val="List Paragraph"/><w:basedOn w:val="Normal"/><w:pPr><w:spacing w:after="40"/></w:pPr></w:style>
<w:style w:type="paragraph" w:styleId="CodeBlock"><w:name w:val="Code Block"/><w:basedOn w:val="Normal"/><w:pPr><w:shd w:val="clear" w:color="auto" w:fill="F6F8FA"/><w:spacing w:before="0" w:after="0" w:line="264" w:lineRule="auto"/><w:ind w:left="120" w:right="120"/></w:pPr><w:rPr><w:rFonts w:ascii="${FONT_MONO}" w:hAnsi="${FONT_MONO}" w:eastAsia="${FONT_MONO}" w:cs="${FONT_MONO}"/><w:sz w:val="19"/><w:szCs w:val="19"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Quote"><w:name w:val="Quote"/><w:basedOn w:val="Normal"/><w:pPr><w:pBdr><w:left w:val="single" w:sz="18" w:space="8" w:color="CFD6DE"/></w:pBdr><w:ind w:left="240" w:right="120"/><w:spacing w:before="80" w:after="80"/></w:pPr><w:rPr><w:color w:val="4A525C"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Caption"><w:name w:val="Caption"/><w:basedOn w:val="Normal"/><w:pPr><w:spacing w:before="40" w:after="160"/></w:pPr><w:rPr><w:color w:val="6B7480"/><w:sz w:val="19"/><w:szCs w:val="19"/></w:rPr></w:style>
<w:style w:type="table" w:styleId="DocTable"><w:name w:val="Doc Table"/><w:basedOn w:val="TableNormal"/><w:uiPriority w:val="59"/><w:pPr><w:spacing w:before="0" w:after="0"/></w:pPr></w:style>
<w:style w:type="character" w:default="1" w:styleId="DefaultParagraphFont"><w:name w:val="Default Paragraph Font"/><w:uiPriority w:val="1"/><w:semiHidden/><w:unhideWhenUsed/></w:style>
<w:style w:type="character" w:styleId="Hyperlink"><w:name w:val="Hyperlink"/><w:basedOn w:val="DefaultParagraphFont"/><w:uiPriority w:val="99"/><w:unhideWhenUsed/><w:rPr><w:color w:val="1A5FD0"/><w:u w:val="single"/></w:rPr></w:style>
</w:styles>`

function coreXml(title: string, createdAt: Date): string {
  const iso = createdAt.toISOString().replace(/\.\d{3}Z$/, 'Z')
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
<dc:title>${xml(title)}</dc:title>
<dc:creator>Pilot</dc:creator>
<cp:lastModifiedBy>Pilot</cp:lastModifiedBy>
<dcterms:created xsi:type="dcterms:W3CDTF">${iso}</dcterms:created>
<dcterms:modified xsi:type="dcterms:W3CDTF">${iso}</dcterms:modified>
</cp:coreProperties>`
}

const APP_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>Pilot</Application></Properties>`

const NUM_FMT: Record<DocListFormat, string> = {
  decimal: 'decimal',
  lowerLetter: 'lowerLetter',
  upperLetter: 'upperLetter',
  lowerRoman: 'lowerRoman',
  upperRoman: 'upperRoman',
  chineseCounting: 'chineseCounting',
}

/** 自动编号部件：每个列表一份 abstractNum（九级都定义，级别决定缩进），各自一个 num。 */
function numberingXml(defs: readonly NumberingDef[]): string {
  const abstracts = defs
    .map((def) => {
      const levels = Array.from({ length: 9 }, (_, ilvl) => {
        const fmt = def.ordered ? NUM_FMT[def.format ?? 'decimal'] : 'bullet'
        const text = def.ordered ? `%${ilvl + 1}.` : '•'
        return `<w:lvl w:ilvl="${ilvl}"><w:start w:val="${def.start}"/><w:numFmt w:val="${fmt}"/><w:lvlText w:val="${text}"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="${720 + ilvl * 360}" w:hanging="360"/></w:pPr></w:lvl>`
      }).join('')
      return `<w:abstractNum w:abstractNumId="${def.abstractId}"><w:nsid w:val="${(0x1a2b3c00 + def.abstractId).toString(16).toUpperCase()}"/><w:multiLevelType w:val="hybridMultilevel"/>${levels}</w:abstractNum>`
    })
    .join('')
  const nums = defs
    .map((def) => `<w:num w:numId="${def.numId}"><w:abstractNumId w:val="${def.abstractId}"/></w:num>`)
    .join('')
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">${abstracts}${nums}</w:numbering>`
}

function contentTypesXml(hasNumbering: boolean, media: readonly MediaDef[]): string {
  const extra = hasNumbering
    ? '<Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>'
    : ''
  const seen = new Set<string>()
  const images = media
    .filter((entry) => {
      if (seen.has(entry.extension)) return false
      seen.add(entry.extension)
      return true
    })
    .map((entry) => `<Default Extension="${entry.extension}" ContentType="${entry.mime}"/>`)
    .join('')
  return CONTENT_TYPES.replace('</Types>', `${images}${extra}</Types>`)
}

/** 生成 `.docx` 的全部文本部件，顺序无关；打包交给调用方。 */
export function docxParts(title: string, blocks: DocBlock[], options: DocxOptions = {}): DocxPart[] {
  const sink: LinkSink = { rels: [], numbering: [], nextAbstractId: 0, nextNumId: 1, media: [], nextDocPrId: 0 }
  const language = options.language ?? 'zh-CN'
  const body = blocksXml(blocks, sink)
  const numbering = sink.numbering.length > 0 ? numberingXml(sink.numbering) : null

  const document = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">
<w:body>${body}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1020" w:right="900" w:bottom="1020" w:left="900" w:header="720" w:footer="720" w:gutter="0"/><w:lang w:val="${xml(language)}" w:eastAsia="${xml(language)}"/></w:sectPr></w:body>
</w:document>`

  const rels = [
    '<Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>',
    ...(numbering !== null
      ? [
          '<Relationship Id="rIdNumbering" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/>',
        ]
      : []),
    ...sink.media.map(
      (entry) =>
        `<Relationship Id="${entry.id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="${entry.partName}"/>`,
    ),
    ...sink.rels.map(
      (rel) =>
        `<Relationship Id="${rel.id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="${xml(rel.target)}" TargetMode="External"/>`,
    ),
  ].join('')

  const documentRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels}</Relationships>`

  return [
    { name: '[Content_Types].xml', xml: contentTypesXml(numbering !== null, sink.media) },
    { name: '_rels/.rels', xml: ROOT_RELS },
    { name: 'word/document.xml', xml: document },
    { name: 'word/styles.xml', xml: STYLES },
    ...(numbering !== null ? [{ name: 'word/numbering.xml', xml: numbering }] : []),
    { name: 'word/_rels/document.xml.rels', xml: documentRels },
    ...sink.media.map((entry) => ({ name: `word/${entry.partName}`, base64: entry.base64 })),
    { name: 'docProps/core.xml', xml: coreXml(title, options.createdAt ?? new Date()) },
    { name: 'docProps/app.xml', xml: APP_XML },
  ]
}
