/**
 * 文档的权威事实源：Canonical 文档模型（Canonical Document Model，下称 CDM）。
 *
 * 为什么不是 HTML、也不是 OOXML：HTML 好看但回写不稳，OOXML 的
 * 主题—母版—布局继承链与模型「扁平、按语义生成」的方式天生冲突。所以文档的
 * 唯一权威数据是这份 JSON 树，HTML 只是它的默认渲染视图，DOCX/PDF 只是进出
 * 边界时的投影。Agent 读写的、版本比较的、将来做协作合并的，都是这棵树。
 *
 * 覆盖范围随真实文档逐步加宽——段落、标题、列表、基础表格、内联样式
 * （粗体 / 斜体 / 下划线 / 删除线 / 等宽代码 / 超链接 / 上下标 / 颜色 / 高亮 / 字号），
 * 够把一份真实合同走通「模型 → HTML → 模型」和「模型 → DOCX → 模型」两条路。
 * 刻意不做的：页面版式、字体家族、字距行距、图片、脚注批注、修订、公式；这些在
 * 导入/导出时由转换报告明确写清「降级成什么 / 丢了多少」，而不是假装无损。
 *
 * 纯数据 + 纯函数：不碰 DOM、不碰 Buffer，主进程、渲染进程与 node 测试共用。
 */

/** 模型版本。结构有破坏性变化时 +1，`parseDocument` 拒绝未知大版本。 */
export const DOC_MODEL_VERSION = 1

export type DocSourceFormat = 'docx' | 'html' | 'markdown' | 'model'

/** 段落对齐。`left` 是默认值，写进模型时省略。 */
export type DocAlign = 'left' | 'center' | 'right' | 'justify'

export const DOC_ALIGNS: readonly DocAlign[] = ['left', 'center', 'right', 'justify']

/**
 * 段落可见版式。中文 Word 文档几乎都有「首行缩进 2 字 + 1.5 倍行距」，
 * 不记这两项，可见层就比 Word 里紧一截（段首不缩进、行挨行）。
 *
 * 单位刻意选相对量：缩进用「字」、行距用倍数、段距用磅——绝对 twip 换个字号就失准。
 */
export interface DocParagraphFormat {
  /** 首行缩进（字）；负数表示悬挂缩进。对应 `w:ind/@w:firstLineChars` ÷ 100。 */
  firstLineIndent?: number
  /** 左缩进（字）。对应 `w:ind/@w:leftChars` ÷ 100。 */
  leftIndent?: number
  /** 行距倍数（单倍 = 1）。对应 `w:spacing/@w:line` ÷ 240（`lineRule=auto`）。 */
  lineHeight?: number
  /** 段前间距（磅）。对应 `w:spacing/@w:before` ÷ 20。 */
  spaceBefore?: number
  /** 段后间距（磅）。对应 `w:spacing/@w:after` ÷ 20。 */
  spaceAfter?: number
}

/** 版式字段的合法范围：超出就是坏数据或没见过的写法，不往模型里写。 */
export const DOC_FORMAT_LIMITS = {
  firstLineIndent: { min: -20, max: 20 },
  leftIndent: { min: 0, max: 20 },
  lineHeight: { min: 0.5, max: 10 },
  spaceBefore: { min: 0, max: 200 },
  spaceAfter: { min: 0, max: 200 },
} as const

/** 有序列表的编号样式，对应 OOXML 的 `numFmt` 与 HTML 的 `list-style-type`。 */
export type DocListFormat = 'decimal' | 'lowerLetter' | 'upperLetter' | 'lowerRoman' | 'upperRoman' | 'chineseCounting'

export const DOC_LIST_FORMATS: readonly DocListFormat[] = [
  'decimal',
  'lowerLetter',
  'upperLetter',
  'lowerRoman',
  'upperRoman',
  'chineseCounting',
]

/** 高亮底色（OOXML `w:highlight` 的预设名）。 */
export type DocHighlight =
  | 'yellow'
  | 'green'
  | 'cyan'
  | 'magenta'
  | 'blue'
  | 'red'
  | 'darkBlue'
  | 'darkCyan'
  | 'darkGreen'
  | 'darkMagenta'
  | 'darkRed'
  | 'darkYellow'
  | 'lightGray'
  | 'darkGray'
  | 'black'

export const DOC_HIGHLIGHTS: readonly DocHighlight[] = [
  'yellow',
  'green',
  'cyan',
  'magenta',
  'blue',
  'red',
  'darkBlue',
  'darkCyan',
  'darkGreen',
  'darkMagenta',
  'darkRed',
  'darkYellow',
  'lightGray',
  'darkGray',
  'black',
]

/** 高亮名 → 十六进制底色；HTML 渲染与 DOCX 导出共用这一张表，保证两层一致。 */
export const DOC_HIGHLIGHT_COLORS: Record<DocHighlight, string> = {
  yellow: '#FFFF00',
  green: '#00FF00',
  cyan: '#00FFFF',
  magenta: '#FF00FF',
  blue: '#0000FF',
  red: '#FF0000',
  darkBlue: '#000080',
  darkCyan: '#008080',
  darkGreen: '#008000',
  darkMagenta: '#800080',
  darkRed: '#800000',
  darkYellow: '#808000',
  lightGray: '#C0C0C0',
  darkGray: '#808080',
  black: '#000000',
}

/** 正文默认字号（磅）。OOXML 里 `w:sz w:val="22"` 就是这个值；默认值与 `align` 的 `left` 一样不写进模型。 */
export const DOC_DEFAULT_FONT_SIZE = 11

/** 模型能表达的字号范围（磅）；精度是半磅，对应 OOXML `w:sz` 的单位。 */
export const DOC_SIZE_MIN = 4
export const DOC_SIZE_MAX = 200

/**
 * 一段文字的样式标记。
 *
 * 前六个是语义样式；`color` / `highlight` / `size` 是刻意保留的「看得见」的字符格式——
 * 红字、荧光笔标注、用加粗大字段落当标题在真实文档里承载含义，丢掉就是可见层失真。
 * 字体家族、字距、行距这类排版细节仍然不进入模型（由渲染层统一决定）。
 */
export type DocMark =
  | { type: 'bold' }
  | { type: 'italic' }
  | { type: 'underline' }
  | { type: 'strike' }
  | { type: 'sup' }
  | { type: 'sub' }
  | { type: 'code' }
  | { type: 'color'; value: string }
  | { type: 'highlight'; value: DocHighlight }
  /** 字号（磅，精确到半磅），例如 14 表示 14pt。默认正文大小不写标记。 */
  | { type: 'size'; value: number }
  | { type: 'link'; href: string }

export type DocInline =
  | { type: 'text'; text: string; marks?: DocMark[] }
  | { type: 'break' }

export interface DocListItem {
  /** 稳定节点 id，由导入器或编辑层给；没有也能用（旧数据/手工构造）。 */
  id?: string
  blocks: DocBlockNode[]
}

/** 表格单元格只存行内内容：一行文字，够用且能与 DOCX 单元格一一对应。 */
export interface DocTableCell {
  runs: DocInline[]
  /** 横向合并的列数；不合并（1 列）时省略。对应 OOXML `w:gridSpan`。 */
  colSpan?: number
  /** 纵向合并的行数；不合并（1 行）时省略。对应 OOXML `w:vMerge`。 */
  rowSpan?: number
  /** 单元格底纹（`#RRGGBB`）；无底纹时省略。对应 OOXML `w:tcPr/w:shd/@w:fill`。 */
  shade?: string
  /** 单元格内容的水平对齐；左对齐（默认）时省略。对应格内段落 `w:pPr/w:jc`。 */
  align?: DocAlign
}

export interface DocTableRow {
  /** 表头行；导出 DOCX 时写成 `w:tblHeader`，渲染 HTML 时写 `<th>`。 */
  header?: boolean
  cells: DocTableCell[]
}

export interface DocTableNode {
  id?: string
  type: 'table'
  rows: DocTableRow[]
  /**
   * 各列宽度占比（百分数，按列数顺序，1–100）；缺省时由渲染层按内容均分。
   * 对应 OOXML `w:tblGrid/w:gridCol`，导入时按总宽归一化成百分比，导出时再按
   * 版心宽度换回 twip——两边都按比例，不依赖页面尺寸。
   */
  widths?: number[]
}

export type DocBlockNode =
  | { id?: string; type: 'paragraph'; runs: DocInline[]; align?: DocAlign; format?: DocParagraphFormat }
  | {
      id?: string
      type: 'heading'
      level: 1 | 2 | 3 | 4 | 5 | 6
      runs: DocInline[]
      align?: DocAlign
      format?: DocParagraphFormat
    }
  | { id?: string; type: 'list'; ordered: boolean; start?: number; format?: DocListFormat; items: DocListItem[] }
  | DocTableNode

/**
 * 原始文件的锚点：导入时记下原始包的字节数与 sha256。
 *
 * 将来做「增量补丁」时，靠它确认磁盘上的原始 OOXML 还是同一份，而不是拿一份
 * 已经被改过的包去套补丁。
 */
export interface DocAnchor {
  format: DocSourceFormat
  bytes: number
  sha256: string
}

export interface DocProvenance {
  /** 这份文档最初从哪种格式而来。 */
  format: DocSourceFormat
  /** 工作区相对路径或文件名，供 UI 显示来源。 */
  path?: string
  anchor?: DocAnchor
}

export interface DocDocument {
  version: number
  /** 文档标题（不含路径），导出 PDF/DOCX 元信息时用。 */
  title?: string
  provenance: DocProvenance
  blocks: DocBlockNode[]
}

/** 构造一份空文档（新文档、或测试里的起点）。 */
export function createDocument(provenance: DocProvenance = { format: 'model' }, title?: string): DocDocument {
  return { version: DOC_MODEL_VERSION, ...(title ? { title } : {}), provenance, blocks: [] }
}

/** 与结构校验相关的错误：消息里带出问题路径，便于定位是哪个节点的什么毛病。 */
export class DocModelError extends Error {
  constructor(
    message: string,
    readonly problems: string[],
  ) {
    super(message)
    this.name = 'DocModelError'
  }
}

/* ------------------------------------------------------------------ */
/* 遍历与统计                                                          */
/* ------------------------------------------------------------------ */

/** 深度优先遍历所有块节点（含列表项内与表格之外的嵌套块）。 */
export function walkBlocks(blocks: readonly DocBlockNode[], visit: (block: DocBlockNode) => void): void {
  for (const block of blocks) {
    visit(block)
    if (block.type === 'list') {
      for (const item of block.items) walkBlocks(item.blocks, visit)
    }
  }
}

export interface DocStats {
  paragraphs: number
  headings: number
  lists: number
  listItems: number
  tables: number
  tableRows: number
  inline: number
  breaks: number
  characters: number
}

/** 遍历文档里所有行内节点（含列表项与表格单元格），报告统计与将来按需检索都用它。 */
export function walkInline(doc: DocDocument, visit: (node: DocInline) => void): void {
  const each = (runs: readonly DocInline[]): void => {
    for (const node of runs) visit(node)
  }
  walkBlocks(doc.blocks, (block) => {
    if (block.type === 'paragraph' || block.type === 'heading') each(block.runs)
    else if (block.type === 'table') {
      for (const row of block.rows) for (const cell of row.cells) each(cell.runs)
    }
  })
}

/** 一份文档的结构摘要：探针、转换报告、以及将来 UI 上的「文档信息」都用它。 */
export function summarizeDocument(doc: DocDocument): DocStats {
  const stats: DocStats = {
    paragraphs: 0,
    headings: 0,
    lists: 0,
    listItems: 0,
    tables: 0,
    tableRows: 0,
    inline: 0,
    breaks: 0,
    characters: 0,
  }
  const countRuns = (runs: readonly DocInline[]): void => {
    for (const node of runs) {
      if (node.type === 'break') {
        stats.breaks += 1
        continue
      }
      stats.inline += 1
      stats.characters += node.text.length
    }
  }
  walkBlocks(doc.blocks, (block) => {
    if (block.type === 'paragraph') {
      stats.paragraphs += 1
      countRuns(block.runs)
    } else if (block.type === 'heading') {
      stats.headings += 1
      countRuns(block.runs)
    } else if (block.type === 'list') {
      stats.lists += 1
      stats.listItems += block.items.length
    } else {
      stats.tables += 1
      stats.tableRows += block.rows.length
      for (const row of block.rows) for (const cell of row.cells) countRuns(cell.runs)
    }
  })
  return stats
}

/** 把整份文档的可见文字拼成纯文本（段落之间换行，单元格之间制表符）。 */
export function documentText(doc: DocDocument): string {
  const inlineText = (runs: readonly DocInline[]): string =>
    runs.map((node) => (node.type === 'break' ? '\n' : node.text)).join('')
  const lines: string[] = []
  const emit = (blocks: readonly DocBlockNode[]): void => {
    for (const block of blocks) {
      if (block.type === 'paragraph' || block.type === 'heading') lines.push(inlineText(block.runs))
      else if (block.type === 'table') {
        for (const row of block.rows) lines.push(row.cells.map((cell) => inlineText(cell.runs)).join('\t'))
      } else {
        for (const item of block.items) emit(item.blocks)
      }
    }
  }
  emit(doc.blocks)
  return lines.join('\n')
}

/* ------------------------------------------------------------------ */
/* 校验与序列化                                                        */
/* ------------------------------------------------------------------ */

const MAX_HEADING_LEVEL = 6

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function checkMarks(value: unknown, at: string, problems: string[]): void {
  if (value === undefined) return
  if (!Array.isArray(value)) {
    problems.push(`${at}.marks 必须是数组`)
    return
  }
  for (const [index, mark] of value.entries()) {
    const where = `${at}.marks[${index}]`
    if (!isRecord(mark)) {
      problems.push(`${where} 必须是对象`)
      continue
    }
    const type = mark.type
    if (type === 'link') {
      if (typeof mark.href !== 'string' || !mark.href) problems.push(`${where}.href 缺失`)
    } else if (type === 'color') {
      if (typeof mark.value !== 'string' || !/^#[0-9A-F]{6}$/.test(mark.value)) {
        problems.push(`${where}.value 必须是 #RRGGBB 形式的颜色`)
      }
    } else if (type === 'highlight') {
      if (!DOC_HIGHLIGHTS.includes(mark.value as DocHighlight)) {
        problems.push(`${where}.value 不是支持的高亮色：${String(mark.value)}`)
      }
    } else if (type === 'size') {
      const size = mark.value
      const inRange = typeof size === 'number' && Number.isFinite(size) && size >= DOC_SIZE_MIN && size <= DOC_SIZE_MAX
      if (!inRange || !Number.isInteger((size as number) * 2)) {
        problems.push(`${where}.value 必须是 ${DOC_SIZE_MIN}–${DOC_SIZE_MAX} 磅、半磅为单位的字号，实际是 ${String(size)}`)
      }
    } else if (!['bold', 'italic', 'underline', 'strike', 'sup', 'sub', 'code'].includes(String(type))) {
      problems.push(`${where}.type 未知：${String(type)}`)
    }
  }
}

function checkAlign(value: unknown, at: string, problems: string[]): void {
  if (value === undefined) return
  if (!DOC_ALIGNS.includes(value as DocAlign)) problems.push(`${at}.align 只能是 ${DOC_ALIGNS.join('/')}`)
}

const FORMAT_KEYS = ['firstLineIndent', 'leftIndent', 'lineHeight', 'spaceBefore', 'spaceAfter'] as const

function checkFormat(value: unknown, at: string, problems: string[]): void {
  if (value === undefined) return
  if (!isRecord(value)) {
    problems.push(`${at}.format 必须是对象`)
    return
  }
  for (const [key, raw] of Object.entries(value)) {
    if (!FORMAT_KEYS.includes(key as (typeof FORMAT_KEYS)[number])) {
      problems.push(`${at}.format.${key} 不是支持的段落版式字段`)
      continue
    }
    const limits = DOC_FORMAT_LIMITS[key as keyof typeof DOC_FORMAT_LIMITS]
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < limits.min || raw > limits.max) {
      problems.push(`${at}.format.${key} 必须在 ${limits.min}–${limits.max} 之间，实际是 ${String(raw)}`)
    }
  }
}

function checkInline(value: unknown, at: string, problems: string[]): void {
  if (!Array.isArray(value)) {
    problems.push(`${at} 必须是数组`)
    return
  }
  for (const [index, node] of value.entries()) {
    const where = `${at}[${index}]`
    if (!isRecord(node)) {
      problems.push(`${where} 必须是对象`)
      continue
    }
    if (node.type === 'break') continue
    if (node.type !== 'text') {
      problems.push(`${where}.type 只能是 text 或 break，实际是 ${String(node.type)}`)
      continue
    }
    if (typeof node.text !== 'string') problems.push(`${where}.text 必须是字符串`)
    checkMarks(node.marks, where, problems)
  }
}

function checkBlocks(value: unknown, at: string, problems: string[]): void {
  if (!Array.isArray(value)) {
    problems.push(`${at} 必须是数组`)
    return
  }
  for (const [index, block] of value.entries()) {
    const where = `${at}[${index}]`
    if (!isRecord(block)) {
      problems.push(`${where} 必须是对象`)
      continue
    }
    switch (block.type) {
      case 'paragraph':
        checkInline(block.runs, `${where}.runs`, problems)
        checkAlign(block.align, where, problems)
        checkFormat(block.format, where, problems)
        break
      case 'heading': {
        const level = block.level
        if (typeof level !== 'number' || !Number.isInteger(level) || level < 1 || level > MAX_HEADING_LEVEL) {
          problems.push(`${where}.level 必须是 1–${MAX_HEADING_LEVEL} 的整数`)
        }
        checkInline(block.runs, `${where}.runs`, problems)
        checkAlign(block.align, where, problems)
        checkFormat(block.format, where, problems)
        break
      }
      case 'list':
        if (typeof block.ordered !== 'boolean') problems.push(`${where}.ordered 必须是布尔值`)
        if (block.start !== undefined && (typeof block.start !== 'number' || block.start < 1)) {
          problems.push(`${where}.start 必须是不小于 1 的数字`)
        }
        if (block.format !== undefined && !DOC_LIST_FORMATS.includes(block.format as DocListFormat)) {
          problems.push(`${where}.format 只能是 ${DOC_LIST_FORMATS.join('/')}`)
        }
        if (!Array.isArray(block.items)) {
          problems.push(`${where}.items 必须是数组`)
          break
        }
        for (const [itemIndex, item] of block.items.entries()) {
          if (!isRecord(item)) {
            problems.push(`${where}.items[${itemIndex}] 必须是对象`)
            continue
          }
          checkBlocks(item.blocks, `${where}.items[${itemIndex}].blocks`, problems)
        }
        break
      case 'table':
        if (!Array.isArray(block.rows)) {
          problems.push(`${where}.rows 必须是数组`)
          break
        }
        if (block.widths !== undefined) {
          if (!Array.isArray(block.widths) || block.widths.length === 0) {
            problems.push(`${where}.widths 必须是非空数组`)
          } else {
            for (const [col, width] of block.widths.entries()) {
              if (typeof width !== 'number' || !Number.isFinite(width) || width <= 0 || width > 100) {
                problems.push(`${where}.widths[${col}] 必须是 0 到 100 之间的数（列宽百分比）`)
              }
            }
          }
        }
        for (const [rowIndex, row] of block.rows.entries()) {
          if (!isRecord(row) || !Array.isArray(row.cells)) {
            problems.push(`${where}.rows[${rowIndex}] 必须带 cells 数组`)
            continue
          }
          for (const [cellIndex, cell] of row.cells.entries()) {
            const cellAt = `${where}.rows[${rowIndex}].cells[${cellIndex}]`
            if (!isRecord(cell)) {
              problems.push(`${cellAt} 必须是对象`)
              continue
            }
            checkInline(cell.runs, `${cellAt}.runs`, problems)
            for (const key of ['colSpan', 'rowSpan'] as const) {
              const span = cell[key]
              if (span === undefined) continue
              if (typeof span !== 'number' || !Number.isInteger(span) || span < 2) {
                problems.push(`${cellAt}.${key} 必须是不小于 2 的整数（不合并时省略）`)
              }
            }
            if (cell.shade !== undefined && (typeof cell.shade !== 'string' || !/^#[0-9A-F]{6}$/.test(cell.shade))) {
              problems.push(`${cellAt}.shade 必须是 #RRGGBB 形式的颜色`)
            }
            if (cell.align !== undefined && !DOC_ALIGNS.includes(cell.align as DocAlign)) {
              problems.push(`${cellAt}.align 只能是 ${DOC_ALIGNS.join('/')}`)
            }
          }
        }
        break
      default:
        problems.push(`${where}.type 未知：${String(block.type)}`)
    }
  }
}

/** 列出模型的问题；空数组表示这份数据可以安全当作 CDM 使用。 */
export function validateDocument(value: unknown): string[] {
  const problems: string[] = []
  if (!isRecord(value)) return ['文档必须是一个对象']
  if (value.version !== DOC_MODEL_VERSION) {
    problems.push(`version 必须是 ${DOC_MODEL_VERSION}，实际是 ${String(value.version)}`)
  }
  if (!isRecord(value.provenance) || typeof value.provenance.format !== 'string') {
    problems.push('provenance.format 缺失')
  }
  checkBlocks(value.blocks, 'blocks', problems)
  return problems
}

/**
 * 读回一份序列化后的文档。
 *
 * 落盘再读回的东西必须过一遍校验：手改坏一个字段就让后续渲染/导出崩溃，比
 * 直接报错更难查。`problems` 会写进错误消息，调用方原样展示即可。
 */
export function parseDocument(text: string): DocDocument {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch (error) {
    throw new DocModelError(`文档模型不是合法 JSON：${(error as Error).message}`, [])
  }
  const problems = validateDocument(value)
  if (problems.length > 0) {
    throw new DocModelError(`文档模型校验失败（${problems.length} 项）：${problems.slice(0, 3).join('；')}`, problems)
  }
  return value as DocDocument
}

/**
 * 序列化。键顺序固定（对象字面量的构造顺序），便于版本比较与人工审阅；不写
 * 时间戳之类会漂移的字段，同一份模型两次序列化得到同一串字节。
 */
export function stringifyDocument(doc: DocDocument): string {
  const inline = (node: DocInline): Record<string, unknown> =>
    node.type === 'break' ? { type: 'break' } : { type: 'text', text: node.text, ...(node.marks?.length ? { marks: node.marks } : {}) }
  // 版式字段固定顺序，空的字段不写：同一份文档两次序列化得到同一串字节。
  const format = (value: DocParagraphFormat | undefined): Record<string, number> => {
    const out: Record<string, number> = {}
    if (!value) return out
    for (const key of FORMAT_KEYS) {
      const field = value[key]
      if (typeof field === 'number') out[key] = field
    }
    return out
  }
  const block = (node: DocBlockNode): Record<string, unknown> => {
    switch (node.type) {
      case 'paragraph':
        return {
          ...(node.id ? { id: node.id } : {}),
          type: 'paragraph',
          runs: node.runs.map(inline),
          ...(node.align ? { align: node.align } : {}),
          ...(node.format && Object.keys(format(node.format)).length > 0 ? { format: format(node.format) } : {}),
        }
      case 'heading':
        return {
          ...(node.id ? { id: node.id } : {}),
          type: 'heading',
          level: node.level,
          runs: node.runs.map(inline),
          ...(node.align ? { align: node.align } : {}),
          ...(node.format && Object.keys(format(node.format)).length > 0 ? { format: format(node.format) } : {}),
        }
      case 'list':
        return {
          ...(node.id ? { id: node.id } : {}),
          type: 'list',
          ordered: node.ordered,
          ...(node.start !== undefined ? { start: node.start } : {}),
          ...(node.format ? { format: node.format } : {}),
          items: node.items.map((item) => ({
            ...(item.id ? { id: item.id } : {}),
            blocks: item.blocks.map(block),
          })),
        }
      default:
        return {
          ...(node.id ? { id: node.id } : {}),
          type: 'table',
          ...(node.widths && node.widths.length > 0 ? { widths: node.widths } : {}),
          rows: node.rows.map((row) => ({
            ...(row.header ? { header: true } : {}),
            cells: row.cells.map((cell) => ({
              runs: cell.runs.map(inline),
              ...(cell.colSpan ? { colSpan: cell.colSpan } : {}),
              ...(cell.rowSpan ? { rowSpan: cell.rowSpan } : {}),
              ...(cell.shade ? { shade: cell.shade } : {}),
              ...(cell.align ? { align: cell.align } : {}),
            })),
          })),
        }
    }
  }
  const out = {
    version: doc.version,
    ...(doc.title ? { title: doc.title } : {}),
    provenance: doc.provenance,
    blocks: doc.blocks.map(block),
  }
  return `${JSON.stringify(out, null, 2)}\n`
}
