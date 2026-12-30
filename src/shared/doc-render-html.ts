/**
 * Canonical 文档模型 → HTML（默认渲染视图）。
 *
 * 这里只做一件事：把模型投影成语义化的 HTML 片段（h1–h6 / p / ul / ol / li /
 * table / strong / em / u / s / code / a）。所有文字一律转义，链接只放行
 * http(s)、mailto 与页内锚点——模型里的文字可能来自用户上传的文档，不能让它
 * 变成可执行内容。样式不写在这里：页面级版式由 `renderDocumentPage` 的固定
 * 样式表决定，界面上的主题配色由外层 CSS 变量决定（模型里没有字体字号）。
 */

import {
  DOC_BORDER_EDGES,
  DOC_BORDER_STYLES,
  DOC_BORDER_WIDTH,
  DOC_FONT_NAME_BAD,
  DOC_FONT_NAME_MAX,
  DOC_FORMAT_LIMITS,
  DOC_HIGHLIGHT_COLORS,
  DOC_IMAGE_DATA_URL,
  DOC_SIZE_MAX,
  DOC_SIZE_MIN,
  type DocAlign,
  type DocBlockNode,
  type DocBorderEdge,
  type DocBorderLine,
  type DocCellBorders,
  type DocDocument,
  type DocInline,
  type DocListFormat,
  type DocMark,
  type DocParagraphFormat,
  type DocTableBorders,
  type DocTableNode,
} from './doc-model'

/** 有序列表编号样式 → CSS `list-style-type`；渲染层与导出的 `numbering.xml` 一一对应。 */
const LIST_STYLE_TYPE: Record<DocListFormat, string> = {
  decimal: 'decimal',
  lowerLetter: 'lower-alpha',
  upperLetter: 'upper-alpha',
  lowerRoman: 'lower-roman',
  upperRoman: 'upper-roman',
  chineseCounting: 'simp-chinese-informal',
}

/** 对齐只接受模型里校验过的四个值，其余一律忽略。 */
function alignStyle(align: DocAlign | undefined): string {
  if (!align || align === 'left') return ''
  return ` style="text-align:${align}"`
}

/**
 * 段落对齐 + 段落版式 → 内联 `style`（对齐、行距倍数、段前后、首行与左缩进）。
 *
 * 缩进的单位是「字」，在 HTML 里用 `em` 表达（正文 1em 就是一个汉字宽）；模型里
 * 的值范围由 `DOC_FORMAT_LIMITS` 限定，渲染前再过一遍，脏数据直接不写。
 */
function blockStyle(align: DocAlign | undefined, format: DocParagraphFormat | undefined): string {
  const css: string[] = []
  if (align && align !== 'left') css.push(`text-align:${align}`)
  if (format) {
    const num = (key: keyof typeof DOC_FORMAT_LIMITS): number | undefined => {
      const value = format[key]
      if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
      const limits = DOC_FORMAT_LIMITS[key]
      return value < limits.min || value > limits.max ? undefined : value
    }
    const lineHeight = num('lineHeight')
    if (lineHeight !== undefined && lineHeight !== 1) css.push(`line-height:${lineHeight}`)
    const before = num('spaceBefore')
    if (before !== undefined && before !== 0) css.push(`margin-top:${before}pt`)
    const after = num('spaceAfter')
    if (after !== undefined && after !== 0) css.push(`margin-bottom:${after}pt`)
    const firstLine = num('firstLineIndent')
    if (firstLine !== undefined && firstLine !== 0) css.push(`text-indent:${firstLine}em`)
    const left = num('leftIndent')
    if (left !== undefined && left !== 0) css.push(`margin-left:${left}em`)
    // 段落底纹（提示框、引用块底色）与段落边框：与单元格边框同一套 CSS 写法
    if (format.shade && /^#[0-9A-F]{6}$/.test(format.shade)) css.push(`background-color:${format.shade}`)
    if (format.borders) {
      for (const edge of DOC_BORDER_EDGES) {
        const line = format.borders[edge]
        if (line === undefined || line === 'none') continue
        const value = borderCss(line)
        if (value) css.push(`border-${edge}:${value}`)
      }
    }
  }
  return css.length > 0 ? ` style="${css.join(';')}"` : ''
}

/** 链接放行白名单：外链、邮件、页内锚点。相对路径在文档窗口里没有解析根，不放行。 */
const SAFE_HREF = /^(https?:|mailto:|#)/i

/** 合法且可放进 `href` 的地址；其余返回 undefined（文字照常显示，只是不可点）。 */
export function safeHref(href: string | undefined): string | undefined {
  const value = String(href ?? '').trim()
  if (!value || /[\u0000-\u0020\u007f]/.test(value)) return undefined
  return SAFE_HREF.test(value) ? value : undefined
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function hasMark(marks: readonly DocMark[] | undefined, type: DocMark['type']): boolean {
  return Boolean(marks?.some((mark) => mark.type === type))
}

function renderInline(node: DocInline): string {
  if (node.type === 'break') return '<br>'
  if (node.type === 'image') {
    // 只放行内联的位图 data URL（模型校验过的同一道关卡）；不符合的退化成一个占位文字
    if (!DOC_IMAGE_DATA_URL.test(node.src)) return '<span class="image-missing">[图片]</span>'
    const alt = escapeHtml(node.alt ?? '')
    // 宽高写成属性，页面样式里的 `img { max-width: 100% }` 会自动缩到正文宽度内
    const width = node.width && Number.isFinite(node.width) ? ` width="${Math.round(node.width)}"` : ''
    const height = node.height && Number.isFinite(node.height) ? ` height="${Math.round(node.height)}"` : ''
    return `<img src="${node.src}" alt="${alt}"${width}${height}>`
  }
  // 制表符在普通段落里会被折成一个空格，用 pre 的 span 包起来才能保留宽度
  let html = escapeHtml(node.text).replace(/\t/g, '<span class="tab">\t</span>')
  const marks = node.marks ?? []
  if (hasMark(marks, 'code')) html = `<code>${html}</code>`
  if (hasMark(marks, 'strike')) html = `<s>${html}</s>`
  if (hasMark(marks, 'underline')) html = `<u>${html}</u>`
  if (hasMark(marks, 'italic')) html = `<em>${html}</em>`
  if (hasMark(marks, 'bold')) html = `<strong>${html}</strong>`
  if (hasMark(marks, 'sup')) html = `<sup>${html}</sup>`
  if (hasMark(marks, 'sub')) html = `<sub>${html}</sub>`
  const highlight = marks.find((mark): mark is Extract<DocMark, { type: 'highlight' }> => mark.type === 'highlight')
  if (highlight) html = `<mark style="background-color:${DOC_HIGHLIGHT_COLORS[highlight.value]}">${html}</mark>`
  const color = marks.find((mark): mark is Extract<DocMark, { type: 'color' }> => mark.type === 'color')
  if (color && /^#[0-9A-F]{6}$/.test(color.value)) html = `<span style="color:${color.value}">${html}</span>`
  // 字号写成 pt：与 Word 的磅值一一对应，标题、小字注释不会在视图里被拉平到正文字号
  const size = marks.find((mark): mark is Extract<DocMark, { type: 'size' }> => mark.type === 'size')
  if (size && size.value >= DOC_SIZE_MIN && size.value <= DOC_SIZE_MAX) {
    html = `<span style="font-size:${size.value}pt">${html}</span>`
  }
  // 字体名只放行模型校验过的形态（不含引号、分号、尖括号），直接写进 style 不会造出第二个声明
  const font = marks.find((mark): mark is Extract<DocMark, { type: 'font' }> => mark.type === 'font')
  if (font && !DOC_FONT_NAME_BAD.test(font.value) && font.value.length <= DOC_FONT_NAME_MAX) {
    html = `<span style="font-family:${escapeHtml(font.value)}">${html}</span>`
  }
  const link = marks.find((mark): mark is Extract<DocMark, { type: 'link' }> => mark.type === 'link')
  const href = link ? safeHref(link.href) : undefined
  if (href) html = `<a href="${escapeHtml(href)}" rel="noopener noreferrer" target="_blank">${html}</a>`
  return html
}

export function renderRuns(nodes: readonly DocInline[]): string {
  return nodes.map(renderInline).join('')
}

function renderListItems(items: Extract<DocBlockNode, { type: 'list' }>['items']): string {
  return items
    .map((item) => {
      const single = item.blocks.length === 1 ? item.blocks[0] : undefined
      // 单个段落的列表项也要带上对齐与段落版式（行距、段前后、缩进），否则会偷偷退回默认排版
      if (single && single.type === 'paragraph') {
        return `<li${blockStyle(single.align, single.format)}>${renderRuns(single.runs)}</li>`
      }
      if (item.blocks.length === 0) return '<li></li>'
      return `<li>${renderBlocks(item.blocks)}</li>`
    })
    .join('')
}

/** 单元格在表格里的位置：决定它的四条边用表格的外侧边还是内部线。 */
export interface DocCellPosition {
  firstRow: boolean
  lastRow: boolean
  firstCol: boolean
  lastCol: boolean
}

/** 一条模型边框 → CSS 简写（`1.5pt solid #000000`）；脏数据返回 undefined。 */
function borderCss(line: DocBorderLine): string | undefined {
  if (!DOC_BORDER_STYLES.includes(line.style)) return undefined
  const width = line.width
  if (typeof width !== 'number' || !Number.isFinite(width) || width < DOC_BORDER_WIDTH.min || width > DOC_BORDER_WIDTH.max) {
    return undefined
  }
  if (typeof line.color !== 'string' || !/^#[0-9A-F]{6}$/.test(line.color)) return undefined
  return `${width}pt ${line.style} ${line.color}`
}

/**
 * 一个单元格四条边实际画什么线，返回可直接拼进 `style` 的 CSS 声明（四条边都写）。
 *
 * 表格边框按位置映射：外侧边用 `top/bottom/left/right`，内部边用 `insideH/insideV`；
 * 单元格自己的边框逐边压上去，`'none'` 明确压掉。四条边都要写（包括 `none`），
 * 才能盖住渲染层样式表里的默认灰框：三线表不会变成满格，无边框表也不会多出灰线。
 */
export function cellBorderCss(borders: DocTableBorders, cell: DocCellBorders | undefined, at: DocCellPosition): string[] {
  const out: string[] = []
  const apply = (edge: DocBorderEdge, line: DocBorderLine | undefined): void => {
    const override = cell?.[edge]
    if (override === 'none') {
      out.push(`border-${edge}:none`)
      return
    }
    const css = override ? borderCss(override) : line ? borderCss(line) : undefined
    out.push(`border-${edge}:${css ?? 'none'}`)
  }
  apply('top', at.firstRow ? borders.top : borders.insideH)
  apply('bottom', at.lastRow ? borders.bottom : borders.insideH)
  apply('left', at.firstCol ? borders.left : borders.insideV)
  apply('right', at.lastCol ? borders.right : borders.insideV)
  return out
}

/** 单元格垂直对齐 → CSS（顶端对齐是默认值，不写）。 */
export function cellVAlignCss(vAlign: 'center' | 'bottom' | undefined): string | undefined {
  return vAlign === 'center' ? 'middle' : vAlign === 'bottom' ? 'bottom' : undefined
}

export function renderTable(table: DocTableNode): string {
  if (table.rows.length === 0) return ''
  const leading = table.rows.findIndex((row) => !row.header)
  const headerRows = leading < 0 ? table.rows : table.rows.slice(0, leading)
  const bodyRows = leading < 0 ? [] : table.rows.slice(leading)
  // 列宽按占比归一成百分比（模型里只是相对比例，不一定是 100）；有列宽就固定表格布局，
  // 否则浏览器会按内容重新分配，Word 里窄的那列会被拉宽。
  const widths = table.widths?.filter((value) => typeof value === 'number' && Number.isFinite(value) && value > 0) ?? []
  const widthTotal = widths.reduce((sum, value) => sum + value, 0)
  const colgroup =
    widths.length > 0 && widthTotal > 0
      ? `<colgroup>${widths.map((value) => `<col style="width:${Math.round((value / widthTotal) * 10000) / 100}%">`).join('')}</colgroup>`
      : ''
  // 逐行算出每个单元格的起始列与总列数：跨行合并占住的列不算，才能分清一条边是表格外沿还是内部线
  const starts: number[][] = []
  const blockedEnd = new Map<number, number>()
  let columns = 0
  for (const [rowIndex, entry] of table.rows.entries()) {
    let col = 0
    const rowStarts: number[] = []
    for (const cell of entry.cells) {
      while ((blockedEnd.get(col) ?? 0) > rowIndex) col += 1
      rowStarts.push(col)
      const span = Math.max(1, Math.trunc(cell.colSpan ?? 1))
      const rowSpan = Math.max(1, Math.trunc(cell.rowSpan ?? 1))
      if (rowSpan > 1) {
        for (let c = col; c < col + span; c += 1) blockedEnd.set(c, Math.max(blockedEnd.get(c) ?? 0, rowIndex + rowSpan))
      }
      col += span
      columns = Math.max(columns, col)
    }
    // 行尾可能还有上面跨行占住的列，列数要把它们算进来
    for (const [c, end] of blockedEnd) if (end > rowIndex) columns = Math.max(columns, c + 1)
    starts.push(rowStarts)
  }
  const rowsHtml: { header: string[]; body: string[] } = { header: [], body: [] }
  const row = (rowIndex: number, tag: 'th' | 'td'): string =>
    `<tr>${(table.rows[rowIndex]?.cells ?? [])
      .map((cell, index) => {
        const span =
          (cell.colSpan && cell.colSpan > 1 ? ` colspan="${cell.colSpan}"` : '') +
          (cell.rowSpan && cell.rowSpan > 1 ? ` rowspan="${cell.rowSpan}"` : '')
        // 底纹只放行 #RRGGBB，脏数据不往 style 里拼；对齐只认中/右/两端（left 是默认值）
        const css: string[] = []
        if (cell.shade && /^#[0-9A-F]{6}$/.test(cell.shade)) css.push(`background-color:${cell.shade}`)
        if (cell.align === 'center' || cell.align === 'right' || cell.align === 'justify') css.push(`text-align:${cell.align}`)
        // 表格边框在模型里是明确的（哪怕为空对象）才按模型画；缺省（旧数据/非 Word 来源）沿用样式表的默认灰框
        if (table.borders !== undefined) {
          const start = starts[rowIndex]?.[index] ?? index
          const lastCol = start + Math.max(1, Math.trunc(cell.colSpan ?? 1)) >= columns
          css.push(
            ...cellBorderCss(table.borders, cell.borders, {
              firstRow: rowIndex === 0,
              lastRow: rowIndex === table.rows.length - 1,
              firstCol: start === 0,
              lastCol,
            }),
          )
        }
        const vAlign = cellVAlignCss(cell.vAlign)
        if (vAlign) css.push(`vertical-align:${vAlign}`)
        const style = css.length > 0 ? ` style="${css.join(';')}"` : ''
        return `<${tag}${span}${style}>${renderRuns(cell.runs)}</${tag}>`
      })
      .join('')}</tr>`
  for (const [index, entry] of table.rows.entries()) {
    if (entry.header && (leading < 0 || index < leading)) rowsHtml.header.push(row(index, 'th'))
    else rowsHtml.body.push(row(index, 'td'))
  }
  const head = rowsHtml.header.length > 0 ? `<thead>${rowsHtml.header.join('')}</thead>` : ''
  const body = rowsHtml.body.length > 0 ? `<tbody>${rowsHtml.body.join('')}</tbody>` : ''
  const open = colgroup ? '<table class="fixed">' : '<table>'
  return `${open}${colgroup}${head}${body}</table>`
}

/** 块级节点 → HTML 片段（不含 `<html>`/`<body>`，可安全嵌进 iframe 的 `srcdoc`）。 */
/** 工作表的列宽权重（正数）→ 表格列的百分比，与 `DocTableNode.widths` 同一口径。 */
function sheetWidths(widths: readonly number[]): number[] {
  const total = widths.reduce((sum, width) => sum + (width > 0 ? width : 0), 0)
  if (total <= 0) return []
  return widths.map((width) => Math.round(((width > 0 ? width : 0) / total) * 10000) / 100)
}

export function renderBlocks(blocks: readonly DocBlockNode[]): string {
  const out: string[] = []
  for (const block of blocks) {
    if (block.type === 'paragraph') out.push(`<p${blockStyle(block.align, block.format)}>${renderRuns(block.runs)}</p>`)
    else if (block.type === 'heading') {
      const level = Math.min(Math.max(block.level, 1), 6)
      out.push(`<h${level}${blockStyle(block.align, block.format)}>${renderRuns(block.runs)}</h${level}>`)
    } else if (block.type === 'list') {
      const tag = block.ordered ? 'ol' : 'ul'
      const start = block.ordered && block.start && block.start > 1 ? ` start="${block.start}"` : ''
      const style = block.ordered && block.format && block.format !== 'decimal' ? ` style="list-style-type:${LIST_STYLE_TYPE[block.format]}"` : ''
      out.push(`<${tag}${start}${style}>${renderListItems(block.items)}</${tag}>`)
    } else if (block.type === 'slide') {
      const title =
        block.title && block.title.length > 0
          ? `<h2 class="slide-title">${renderRuns(block.title)}</h2>`
          : ''
      const notes = block.notes?.length
        ? `<aside class="slide-notes">${block.notes.map((note) => `<p>${escapeHtml(note)}</p>`).join('')}</aside>`
        : ''
      out.push(`<section class="doc-slide">${title}${renderBlocks(block.blocks)}${notes}</section>`)
    } else if (block.type === 'sheet') {
      const widths = block.widths ? sheetWidths(block.widths) : []
      out.push(
        `<section class="doc-sheet"><h2 class="sheet-name">${escapeHtml(block.name)}</h2>${renderTable({
          type: 'table',
          rows: block.rows,
          ...(widths.length > 0 ? { widths } : {}),
        })}</section>`,
      )
    } else {
      out.push(renderTable(block))
    }
  }
  return out.join('\n')
}

/** 模型的默认 HTML 视图。 */
export function renderDocumentHtml(doc: DocDocument): string {
  return renderBlocks(doc.blocks)
}

export interface RenderHtmlOptions {
  lang?: string
  /** 前景/背景色，只接受 `#rgb`/`#rrggbb` 与 `rgb()/rgba()`，其余忽略。 */
  theme?: { fg?: string; bg?: string }
}

function safeColor(value: string | undefined): string | undefined {
  const text = String(value ?? '').trim()
  if (/^#[0-9a-f]{3,8}$/i.test(text)) return text
  if (/^rgba?\([\d\s.,%]+\)$/i.test(text)) return text
  return undefined
}

/**
 * 一整页 HTML（带固定版式样式），用于 iframe 预览与打印成 PDF。
 *
 * 不含任何脚本、外链资源与 `@import`：文档内容按不可信内容对待，版式只用系统
 * 字体。颜色从外层传入而不是读 DOM，这样同一份模型在任何宿主里都渲染一致。
 */
export function renderDocumentPage(doc: DocDocument, options: RenderHtmlOptions = {}): string {
  const fg = safeColor(options.theme?.fg) ?? '#1f2328'
  const bg = safeColor(options.theme?.bg) ?? '#ffffff'
  const lang = escapeHtml(options.lang ?? 'zh-CN')
  const title = escapeHtml(doc.title ?? '文档')
  return [
    '<!doctype html>',
    `<html lang="${lang}"><head><meta charset="utf-8"><title>${title}</title>`,
    `<style>
      :root { color-scheme: light; }
      html, body { margin: 0; padding: 0; background: transparent; }
      body {
        color: ${fg};
        background: ${bg};
        font: 15px/1.65 -apple-system, "Segoe UI", "Microsoft YaHei", "PingFang SC", sans-serif;
        padding: 28px 34px 60px;
        max-width: 860px;
        margin: 0 auto;
        overflow-wrap: break-word;
      }
      h1, h2, h3, h4, h5, h6 { line-height: 1.3; margin: 1.2em 0 0.5em; }
      h1 { font-size: 1.7em; } h2 { font-size: 1.42em; } h3 { font-size: 1.2em; }
      p { margin: 0.65em 0; }
      ul, ol { margin: 0.65em 0; padding-left: 1.6em; }
      li > ul, li > ol { margin: 0.2em 0; }
      table { border-collapse: collapse; margin: 1em 0; max-width: 100%; }
      table.fixed { table-layout: fixed; width: 100%; }
      th, td { border: 1px solid rgba(128,128,128,0.35); padding: 6px 10px; vertical-align: top; text-align: left; }
      thead th { background: rgba(128,128,128,0.08); }
      code { font-family: Consolas, "SFMono-Regular", Menlo, monospace; font-size: 0.92em; background: rgba(128,128,128,0.14); padding: 0.1em 0.35em; border-radius: 4px; }
      a { color: #2563eb; }
      u { text-decoration: underline; }
      sup, sub { font-size: 0.75em; line-height: 0; }
      sup { vertical-align: super; }
      sub { vertical-align: sub; }
      mark { padding: 0 0.15em; border-radius: 2px; color: inherit; }
      .tab { white-space: pre; tab-size: 4; }
    </style>`,
    '</head><body>',
    renderDocumentHtml(doc),
    '</body></html>',
  ].join('')
}
