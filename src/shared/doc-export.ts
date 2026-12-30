/**
 * Markdown 导出的共享模型。
 *
 * 会话报告、`docs/` 下的说明、Agent 写出来的任意 `.md`，在界面上都已经由
 * react-markdown 渲染成了 DOM。导出的第一手数据就取这份 DOM，而不是把原始
 * markdown 再解析一遍：屏幕上看到什么、导出的就是什么，也用不着把 GFM 的表格
 * 对齐、嵌套列表、行内代码这些规则重新实现一遍。
 *
 * 这个文件只做三件纯事，都能在 node 里直接断言，不需要 DOM：
 *   1. 把受限 HTML 折成文档块（`blocksFromHtml`）；
 *   2. 把文档块还原成打印用的完整 HTML，交给 BrowserWindow 出 PDF；
 *   3. 把文档块交给 `docx.ts` 变成 Word 部件。
 */

import { cellBorderCss, cellVAlignCss } from './doc-render-html'
import type { DocAlign, DocCellBorders, DocCellVAlign, DocListFormat, DocParagraphFormat, DocTableBorders } from './doc-model'

/** 导出格式。Word 走真正的 `.docx`（OOXML），不是改了扩展名的 HTML。 */
export type DocExportFormat = 'pdf' | 'docx'

/** 行内图片：`src` 是内联的 `data:image/…;base64,…`，宽高是 96 dpi 像素。 */
export interface DocRunImage {
  src: string
  alt?: string
  width?: number
  height?: number
}

/** 一段同样式的行内文字。`code` 用等宽字体，`href` 表示它是一段链接。 */
export interface DocRun {
  text: string
  /** 行内图片。设了就按图写 `<w:drawing>`，`text` 为空串。 */
  image?: DocRunImage
  bold?: boolean
  italic?: boolean
  underline?: boolean
  code?: boolean
  strike?: boolean
  sup?: boolean
  sub?: boolean
  /** 文字颜色，`#RRGGBB`。 */
  color?: string
  /** 高亮底色，取 OOXML `w:highlight` 的预设名（yellow / green / ...）。 */
  highlight?: string
  /** 字号（磅），写进 `w:sz`（半磅单位）；缺省时由段落样式/文档默认值决定。 */
  size?: number
  /** 字体名（如 `微软雅黑`），显式指定过字体时才写。 */
  font?: string
  href?: string
}

export type DocCell = DocRun[]

/** 带合并范围的单元格：从文档模型来的表格走这条（Markdown 路径仍用纯 `DocCell`）。 */
export interface DocSpanCell {
  runs: DocRun[]
  colSpan?: number
  rowSpan?: number
  /** 单元格底纹（`#RRGGBB`）。 */
  shade?: string
  /** 单元格内容的水平对齐（左对齐时省略）。 */
  align?: DocAlign
  /** 单元格内容的垂直对齐（顶端对齐时省略）。 */
  vAlign?: DocCellVAlign
  /** 单元格自己的四条边，压过表格同侧边框。 */
  borders?: DocCellBorders
}

export interface DocGridRow {
  header?: boolean
  cells: DocSpanCell[]
}

export interface DocTable {
  head: DocCell[]
  rows: DocCell[][]
}

export type DocBlock =
  | { type: 'heading'; level: number; runs: DocRun[]; align?: DocAlign; format?: DocParagraphFormat }
  | { type: 'paragraph'; runs: DocRun[]; align?: DocAlign; format?: DocParagraphFormat }
  /** 每项是块数组，所以 `li` 里的段落与嵌套列表都留得住。`autoNumber` 时走 Word 自动编号。 */
  | {
      type: 'list'
      ordered: boolean
      items: DocBlock[][]
      start?: number
      format?: DocListFormat
      autoNumber?: boolean
    }
  | { type: 'code'; text: string; language?: string }
  | { type: 'quote'; blocks: DocBlock[] }
  | { type: 'table'; table: DocTable }
  /** 带表头标记、合并范围、列宽与底纹的表格行（文档模型的表格走这条）。 */
  | { type: 'grid'; rows: DocGridRow[]; widths?: number[]; borders?: DocTableBorders }
  | { type: 'hr' }
  /** 图片只在 PDF 里落地；Word 里降级成 alt 文本，见 `docx.ts` 的说明。 */
  | { type: 'image'; src: string; alt: string }

/* ------------------------------------------------------------------ */
/* 受限 HTML 解析                                                      */
/* ------------------------------------------------------------------ */

export interface HtmlElement {
  tag: string
  attrs: Record<string, string>
  children: HtmlNode[]
}

export type HtmlNode = HtmlElement | string

const VOID_TAGS = new Set(['br', 'hr', 'img', 'input', 'meta', 'link', 'col', 'source', 'wbr'])

/** 找标签的 `>`，跳过属性值引号里的 `>`（`alt="a>b"` 不会截断）。 */
function tagEnd(source: string, from: number): number {
  let quote = ''
  for (let i = from + 1; i < source.length; i += 1) {
    const ch = source[i]
    if (quote) {
      if (ch === quote) quote = ''
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === '>') return i
  }
  return -1
}

function parseAttrs(body: string): Record<string, string> {
  const attrs: Record<string, string> = {}
  const pattern = /([\w:@.-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g
  for (const match of body.matchAll(pattern)) {
    const name = match[1]?.toLowerCase()
    if (!name) continue
    attrs[name] = match[2] ?? match[3] ?? match[4] ?? ''
  }
  return attrs
}

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  copy: '©',
  reg: '®',
  hellip: '…',
  mdash: '—',
  ndash: '–',
  middot: '·',
  times: '×',
}

/** 还原实体。认数字引用与常见命名实体，其余原样保留。 */
export function decodeEntities(text: string): string {
  if (!text.includes('&')) return text
  return text.replace(/&(#[xX]?[0-9a-fA-F]+|[a-zA-Z]+);/g, (whole, name: string) => {
    const key = name.toLowerCase()
    if (key.startsWith('#x')) {
      const code = Number.parseInt(key.slice(2), 16)
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole
    }
    if (key.startsWith('#')) {
      const code = Number.parseInt(key.slice(1), 10)
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole
    }
    return ENTITIES[key] ?? whole
  })
}

/**
 * 把一段 HTML 折成树。
 *
 * 输入是我们自己渲染出来的片段（react-markdown + GFM 的输出形态），不是任意
 * 网页，所以这里只做「标签栈 + 文本段落」这一层：不做 foster parenting，不认
 * 特殊解析规则，未闭合标签在遇到父级闭合或输入结束时自动收口。既能不引解析器
 * 依赖，也不会把外部 HTML 当代码执行——全程只做字符串切分。
 */
export function parseHtml(source: string): HtmlNode[] {
  const root: HtmlElement = { tag: '#root', attrs: {}, children: [] }
  const stack: HtmlElement[] = [root]

  const pushText = (raw: string): void => {
    if (!raw) return
    const top = stack[stack.length - 1]
    if (top) top.children.push(decodeEntities(raw))
  }

  let i = 0
  while (i < source.length) {
    const lt = source.indexOf('<', i)
    if (lt < 0) {
      pushText(source.slice(i))
      break
    }
    if (lt > i) pushText(source.slice(i, lt))

    if (source.startsWith('<!--', lt)) {
      const end = source.indexOf('-->', lt + 4)
      i = end < 0 ? source.length : end + 3
      continue
    }
    if (source.startsWith('<!', lt) || source.startsWith('<?', lt)) {
      const end = source.indexOf('>', lt)
      i = end < 0 ? source.length : end + 1
      continue
    }

    const end = tagEnd(source, lt)
    if (end < 0) {
      // 截断的标签：当普通文本，别把后面的内容一起吞掉
      pushText(source.slice(lt))
      break
    }
    const raw = source.slice(lt + 1, end)
    i = end + 1

    if (raw.startsWith('/')) {
      const name = raw.slice(1).trim().toLowerCase()
      for (let depth = stack.length - 1; depth > 0; depth -= 1) {
        if (stack[depth]?.tag === name) {
          stack.length = depth
          break
        }
      }
      continue
    }

    const selfClosing = raw.trimEnd().endsWith('/')
    const body = selfClosing ? raw.trimEnd().slice(0, -1) : raw
    const match = /^\s*([a-zA-Z][\w:-]*)/.exec(body)
    if (!match) continue
    const name = match[1]
    if (!name) continue
    const tag = name.toLowerCase()
    const element: HtmlElement = {
      tag,
      attrs: parseAttrs(body.slice(body.indexOf(name) + name.length)),
      children: [],
    }
    const parent = stack[stack.length - 1]
    if (!parent) break
    parent.children.push(element)
    if (!selfClosing && !VOID_TAGS.has(tag)) stack.push(element)
  }

  return root.children
}

/** 元素里的纯文本（`<br>` 记作换行），代码块与图片 alt 都用它。 */
export function textOf(nodes: HtmlNode[]): string {
  let out = ''
  for (const node of nodes) {
    if (typeof node === 'string') {
      out += node
      continue
    }
    if (node.tag === 'br') {
      out += '\n'
      continue
    }
    out += textOf(node.children)
  }
  return out
}

/* ------------------------------------------------------------------ */
/* HTML → 文档块                                                       */
/* ------------------------------------------------------------------ */

interface RunStyle {
  bold?: boolean
  italic?: boolean
  code?: boolean
  strike?: boolean
  href?: string
}

const HEADINGS = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6'])

function mergeRuns(runs: DocRun[]): DocRun[] {
  const out: DocRun[] = []
  for (const run of runs) {
    if (!run.text) continue
    const last = out[out.length - 1]
    if (
      last &&
      last.bold === run.bold &&
      last.italic === run.italic &&
      last.code === run.code &&
      last.strike === run.strike &&
      last.href === run.href
    ) {
      last.text += run.text
      continue
    }
    out.push({ ...run })
  }
  return out
}

function inlineRuns(nodes: HtmlNode[], style: RunStyle = {}): DocRun[] {
  const runs: DocRun[] = []
  for (const node of nodes) {
    if (typeof node === 'string') {
      runs.push({ text: node, ...style })
      continue
    }
    const tag = node.tag
    if (tag === 'br') {
      runs.push({ text: '\n', ...style })
      continue
    }
    if (tag === 'img') {
      const alt = node.attrs['alt'] ?? ''
      if (alt) runs.push({ text: alt, ...style })
      continue
    }
    if (tag === 'code' || tag === 'kbd' || tag === 'samp' || tag === 'tt') {
      runs.push({ text: textOf(node.children), ...style, code: true })
      continue
    }
    if (tag === 'strong' || tag === 'b') {
      runs.push(...inlineRuns(node.children, { ...style, bold: true }))
      continue
    }
    if (tag === 'em' || tag === 'i') {
      runs.push(...inlineRuns(node.children, { ...style, italic: true }))
      continue
    }
    if (tag === 'del' || tag === 's' || tag === 'strike') {
      runs.push(...inlineRuns(node.children, { ...style, strike: true }))
      continue
    }
    if (tag === 'a') {
      const href = node.attrs['href'] ?? ''
      runs.push(...inlineRuns(node.children, href ? { ...style, href } : style))
      continue
    }
    runs.push(...inlineRuns(node.children, style))
  }
  return mergeRuns(runs)
}

function isBlank(runs: DocRun[]): boolean {
  return runs.every((run) => run.text.trim() === '')
}

function codeLanguage(pre: HtmlElement): string | undefined {
  const code = pre.children.find(
    (child): child is HtmlElement => typeof child !== 'string' && child.tag === 'code',
  )
  const className = (code?.attrs['class'] ?? pre.attrs['class'] ?? '').trim()
  const match = /language-([\w+#-]+)/.exec(className)
  return match?.[1]
}

function tableOf(element: HtmlElement): DocTable {
  const rows: { head: boolean; cells: DocCell[] }[] = []
  const walk = (nodes: HtmlNode[], head: boolean): void => {
    for (const node of nodes) {
      if (typeof node === 'string') continue
      if (node.tag === 'tr') {
        const cells: DocCell[] = []
        let rowHead = head
        for (const cell of node.children) {
          if (typeof cell === 'string' || (cell.tag !== 'td' && cell.tag !== 'th')) continue
          if (cell.tag === 'th') rowHead = true
          cells.push(inlineRuns(cell.children))
        }
        if (cells.length > 0) rows.push({ head: rowHead, cells })
        continue
      }
      if (node.tag === 'thead') {
        walk(node.children, true)
        continue
      }
      walk(node.children, head)
    }
  }
  walk(element.children, false)

  const first = rows[0]
  if (!first) return { head: [], rows: [] }
  // 第一行是表头（`thead` 或整行 `th`）时单独拆出来；否则 Word 里会少一行数据。
  const rest = rows.slice(1)
  if (first.head) return { head: first.cells, rows: rest.map((row) => row.cells) }
  return { head: [], rows: rows.map((row) => row.cells) }
}

function listItems(element: HtmlElement): DocBlock[][] {
  const items: DocBlock[][] = []
  for (const node of element.children) {
    if (typeof node === 'string' || node.tag !== 'li') continue
    const blocks = collectBlocks(node.children)
    items.push(blocks.length > 0 ? blocks : [{ type: 'paragraph', runs: [] }])
  }
  return items
}

/** 遍历一层节点，产出块级序列。容器标签向内递归。 */
export function collectBlocks(nodes: HtmlNode[]): DocBlock[] {
  const blocks: DocBlock[] = []
  let buffer: DocRun[] = []

  const flush = (): void => {
    if (buffer.length > 0 && !isBlank(buffer)) blocks.push({ type: 'paragraph', runs: buffer })
    buffer = []
  }

  for (const node of nodes) {
    if (typeof node === 'string') {
      const text = node.replace(/\s+/g, ' ')
      if (text.trim()) buffer.push({ text })
      continue
    }

    const tag = node.tag
    if (HEADINGS.has(tag)) {
      flush()
      blocks.push({
        type: 'heading',
        level: Number(tag.slice(1)),
        runs: inlineRuns(node.children),
      })
      continue
    }
    if (tag === 'p') {
      flush()
      // react-markdown 把插图写成 `<p><img></p>`。整段交给 `inlineRuns` 会被
      // 降级成一行 alt 文字，PDF 里就丢了整张图，所以先把图片拆成独立块，
      // 剩下的文字（如果有）仍按段落排。
      const images: HtmlElement[] = []
      const rest: HtmlNode[] = []
      for (const child of node.children) {
        if (typeof child !== 'string' && child.tag === 'img') images.push(child)
        else rest.push(child)
      }
      const runs = inlineRuns(rest)
      if (!isBlank(runs)) blocks.push({ type: 'paragraph', runs })
      for (const image of images) {
        blocks.push({
          type: 'image',
          src: image.attrs['src'] ?? '',
          alt: image.attrs['alt'] ?? '',
        })
      }
      continue
    }
    if (tag === 'ul' || tag === 'ol') {
      flush()
      const items = listItems(node)
      if (items.length > 0) blocks.push({ type: 'list', ordered: tag === 'ol', items })
      continue
    }
    if (tag === 'pre') {
      flush()
      const text = textOf(node.children).replace(/\n+$/, '')
      if (text.trim()) {
        const language = codeLanguage(node)
        blocks.push(language ? { type: 'code', text, language } : { type: 'code', text })
      }
      continue
    }
    if (tag === 'blockquote') {
      flush()
      const inner = collectBlocks(node.children)
      if (inner.length > 0) blocks.push({ type: 'quote', blocks: inner })
      continue
    }
    if (tag === 'table') {
      flush()
      const table = tableOf(node)
      if (table.head.length > 0 || table.rows.length > 0) blocks.push({ type: 'table', table })
      continue
    }
    if (tag === 'hr') {
      flush()
      blocks.push({ type: 'hr' })
      continue
    }
    if (tag === 'img') {
      flush()
      blocks.push({ type: 'image', src: node.attrs['src'] ?? '', alt: node.attrs['alt'] ?? '' })
      continue
    }
    if (tag === 'li') {
      // 游离的 `li`（上游闭合不严）：当一段处理，别丢内容
      flush()
      const runs = inlineRuns(node.children)
      if (!isBlank(runs)) blocks.push({ type: 'paragraph', runs })
      continue
    }
    // div / section / 未知标签：向内看，块级内容自然浮上来
    flush()
    blocks.push(...collectBlocks(node.children))
  }
  flush()
  return blocks
}

/** 渲染后的 HTML → 文档块。渲染层把 DOM 的 innerHTML 喂进来。 */
export function blocksFromHtml(html: string): DocBlock[] {
  return collectBlocks(parseHtml(html))
}

/* ------------------------------------------------------------------ */
/* 文档块 → 打印 HTML（PDF 走这条）                                     */
/* ------------------------------------------------------------------ */

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function runsHtml(runs: DocRun[]): string {
  let out = ''
  for (const run of runs) {
    let piece = escapeHtml(run.text).replace(/\n/g, '<br>').replace(/\t/g, '<span style="white-space:pre">\t</span>')
    if (run.code) piece = `<code>${piece}</code>`
    if (run.bold) piece = `<strong>${piece}</strong>`
    if (run.italic) piece = `<em>${piece}</em>`
    if (run.underline) piece = `<u>${piece}</u>`
    if (run.strike) piece = `<del>${piece}</del>`
    if (run.sup) piece = `<sup>${piece}</sup>`
    if (run.sub) piece = `<sub>${piece}</sub>`
    if (run.highlight && /^[a-zA-Z]+$/.test(run.highlight)) piece = `<mark class="hl-${run.highlight}">${piece}</mark>`
    if (run.color && /^#[0-9A-Fa-f]{6}$/.test(run.color)) piece = `<span style="color:${run.color}">${piece}</span>`
    if (run.href) piece = `<a href="${escapeHtml(run.href)}">${piece}</a>`
    out += piece
  }
  return out
}

function cellHtml(cell: DocCell): string {
  return runsHtml(cell)
}

function blocksHtml(blocks: DocBlock[], depth = 0): string {
  const pad = depth > 0 ? ` style="margin-left:${Math.min(depth, 4) * 18}px"` : ''
  let out = ''
  for (const block of blocks) {
    if (block.type === 'grid') {
      // 列宽（模型里的相对比例）→ colgroup 百分比 + 固定布局；底纹与对齐写到单元格 style
      const widths = block.widths?.filter((value) => typeof value === 'number' && Number.isFinite(value) && value > 0) ?? []
      const widthTotal = widths.reduce((sum, value) => sum + value, 0)
      const colgroup =
        widths.length > 0 && widthTotal > 0
          ? `<colgroup>${widths.map((value) => `<col style="width:${Math.round((value / widthTotal) * 10000) / 100}%">`).join('')}</colgroup>`
          : ''
      // 逐行算出每个单元格的起始列与总列数：跨行合并占住的列不算，才能分清一条边是表格外沿还是内部线
      const starts: number[][] = []
      const blockedEnd = new Map<number, number>()
      let columns = 0
      for (const [rowIndex, row] of block.rows.entries()) {
        let col = 0
        const rowStarts: number[] = []
        for (const cell of row.cells) {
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
        for (const [c, end] of blockedEnd) if (end > rowIndex) columns = Math.max(columns, c + 1)
        starts.push(rowStarts)
      }
      const rows = block.rows
        .map((row, rowIndex) => {
          const tag = row.header ? 'th' : 'td'
          const cells = row.cells
            .map((cell, index) => {
              const span =
                (cell.colSpan && cell.colSpan > 1 ? ` colspan="${cell.colSpan}"` : '') +
                (cell.rowSpan && cell.rowSpan > 1 ? ` rowspan="${cell.rowSpan}"` : '')
              const css: string[] = []
              if (cell.shade && /^#[0-9A-F]{6}$/.test(cell.shade)) css.push(`background-color:${cell.shade}`)
              if (cell.align === 'center' || cell.align === 'right' || cell.align === 'justify') css.push(`text-align:${cell.align}`)
              // 表格边框在模型里明确给出才按模型画（四条边都写，盖住打印样式表里的默认灰框）
              if (block.borders !== undefined) {
                const start = starts[rowIndex]?.[index] ?? index
                const lastCol = start + Math.max(1, Math.trunc(cell.colSpan ?? 1)) >= columns
                css.push(
                  ...cellBorderCss(block.borders, cell.borders, {
                    firstRow: rowIndex === 0,
                    lastRow: rowIndex === block.rows.length - 1,
                    firstCol: start === 0,
                    lastCol,
                  }),
                )
              }
              const vAlign = cellVAlignCss(cell.vAlign)
              if (vAlign) css.push(`vertical-align:${vAlign}`)
              const style = css.length > 0 ? ` style="${css.join(';')}"` : ''
              return `<${tag}${span}${style}>${runsHtml(cell.runs)}</${tag}>`
            })
            .join('')
          return `<tr>${cells}</tr>`
        })
        .join('')
      out += `<table${colgroup ? ' class="fixed"' : ''}>${colgroup}${rows}</table>`
      continue
    }
    switch (block.type) {
      case 'heading': {
        const level = Math.min(Math.max(block.level, 1), 6)
        out += `<h${level}>${runsHtml(block.runs)}</h${level}>`
        break
      }
      case 'paragraph':
        out += `<p>${runsHtml(block.runs)}</p>`
        break
      case 'list': {
        const tag = block.ordered ? 'ol' : 'ul'
        out += `<${tag}${pad}>`
        for (const item of block.items) {
          const inner = item
            .filter((sub) => sub.type !== 'list')
            .map((sub) => blocksHtml([sub], depth))
            .join('')
          const nested = item
            .filter((sub) => sub.type === 'list')
            .map((sub) => blocksHtml([sub], depth + 1))
            .join('')
          out += `<li>${inner}${nested}</li>`
        }
        out += `</${tag}>`
        break
      }
      case 'code':
        out += `<pre><code>${escapeHtml(block.text)}</code></pre>`
        break
      case 'quote':
        out += `<blockquote>${blocksHtml(block.blocks, depth)}</blockquote>`
        break
      case 'table': {
        out += '<table>'
        if (block.table.head.length > 0) {
          out += '<thead><tr>'
          for (const cell of block.table.head) out += `<th>${cellHtml(cell)}</th>`
          out += '</tr></thead>'
        }
        out += '<tbody>'
        for (const row of block.table.rows) {
          out += '<tr>'
          for (const cell of row) out += `<td>${cellHtml(cell)}</td>`
          out += '</tr>'
        }
        out += '</tbody></table>'
        break
      }
      case 'hr':
        out += '<hr>'
        break
      case 'image':
        out += block.src
          ? `<figure><img src="${escapeHtml(block.src)}" alt="${escapeHtml(block.alt)}"><figcaption>${escapeHtml(block.alt)}</figcaption></figure>`
          : `<p>${escapeHtml(block.alt)}</p>`
        break
    }
  }
  return out
}

const PRINT_CSS = `
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; }
  body {
    font-family: "Segoe UI", "Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC", system-ui, sans-serif;
    font-size: 11.5pt;
    line-height: 1.62;
    color: #1b1f24;
    -webkit-print-color-adjust: exact;
    print-color-adjust: exact;
  }
  .doc { padding: 0 2mm; }
  h1, h2, h3, h4, h5, h6 { line-height: 1.3; margin: 1.1em 0 .45em; break-after: avoid; }
  h1 { font-size: 21pt; margin-top: 0; }
  h2 { font-size: 16.5pt; }
  h3 { font-size: 14pt; }
  h4 { font-size: 12.5pt; }
  h5, h6 { font-size: 11.5pt; }
  p { margin: .5em 0; orphans: 2; widows: 2; }
  ul, ol { margin: .45em 0; padding-left: 1.5em; }
  li { margin: .18em 0; }
  code {
    font-family: "Cascadia Mono", Consolas, "DejaVu Sans Mono", monospace;
    font-size: .92em;
    background: #f2f4f7;
    border-radius: 3px;
    padding: .08em .3em;
  }
  pre {
    background: #f6f8fa;
    border: 1px solid #e3e7ec;
    border-radius: 5px;
    padding: 8px 10px;
    overflow: hidden;
    white-space: pre-wrap;
    word-break: break-word;
    break-inside: avoid;
  }
  pre code { background: none; padding: 0; font-size: .88em; line-height: 1.5; }
  blockquote {
    margin: .6em 0;
    padding: .1em 0 .1em 12px;
    border-left: 3px solid #cfd6de;
    color: #4a525c;
  }
  table { border-collapse: collapse; width: 100%; margin: .7em 0; font-size: .95em; }
  table.fixed { table-layout: fixed; }
  th, td { border: 1px solid #d7dde4; padding: 5px 8px; text-align: left; vertical-align: top; }
  th { background: #f2f4f7; font-weight: 600; }
  tr { break-inside: avoid; }
  hr { border: 0; border-top: 1px solid #dfe4ea; margin: 1.1em 0; }
  a { color: #1a5fd0; text-decoration: none; }
  figure { margin: .8em 0; }
  img { max-width: 100%; height: auto; }
  figcaption { font-size: .85em; color: #6b7480; margin-top: .3em; }
  @page { size: A4; margin: 18mm 16mm 18mm 16mm; }
`

/**
 * 文档块 → 可打印的完整 HTML。
 *
 * 版式写死在 `PRINT_CSS` 里，不读应用主题：导出的文件是交给别人看的，
 * 深浅色跟随本机主题只会让文档在别人的阅读器里难看。A4、页边距 18mm、
 * 标题不与正文分页（`break-after: avoid`）、代码块和表格行不跨页断开。
 */
export function printDocumentHtml(title: string, blocks: DocBlock[], language = 'zh-CN'): string {
  return `<!doctype html>
<html lang="${escapeHtml(language)}">
<head>
<meta charset="utf-8">
<title>${escapeHtml(title)}</title>
<style>${PRINT_CSS}</style>
</head>
<body><div class="doc">${blocksHtml(blocks)}</div></body>
</html>`
}

/** 文档里第一段有字的文本，作为 PDF 元信息里的标题兜底。 */
export function firstTextOf(blocks: DocBlock[]): string {
  for (const block of blocks) {
    if (block.type === 'heading' || block.type === 'paragraph') {
      const text = block.runs
        .map((run) => run.text)
        .join('')
        .trim()
      if (text) return text
    }
    if (block.type === 'quote') {
      const text = firstTextOf(block.blocks)
      if (text) return text
    }
    if (block.type === 'list') {
      for (const item of block.items) {
        const text = firstTextOf(item)
        if (text) return text
      }
    }
  }
  return ''
}
