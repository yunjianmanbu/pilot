/**
 * 文档的权威事实源：Canonical 文档模型（Canonical Document Model，下称 CDM）。
 *
 * 为什么不是 HTML、也不是 OOXML：HTML 好看但回写不稳，OOXML 的
 * 主题—母版—布局继承链与模型「扁平、按语义生成」的方式天生冲突。所以文档的
 * 唯一权威数据是这份 JSON 树，HTML 只是它的默认渲染视图，DOCX/PDF 只是进出
 * 边界时的投影。Agent 读写的、版本比较的、将来做协作合并的，都是这棵树。
 *
 * 覆盖范围随真实文档逐步加宽——段落、标题、列表、基础表格、内联样式
 * （粗体 / 斜体 / 下划线 / 删除线 / 等宽代码 / 超链接 / 上下标 / 颜色 / 高亮 / 字号 / 字体名），
 * 够把一份真实合同走通「模型 → HTML → 模型」和「模型 → DOCX → 模型」两条路。
 * 字体家族只记两种：单元格 / 文字上直接指定的字体（`font` mark），以及演示文稿主题里
 * 标题与正文继承到的字体（`themeFonts`）；继承链上的其余样式不存。
 * 刻意不做的：页面版式、字距行距、图片、脚注批注、修订、公式；这些在
 * 导入/导出时由转换报告明确写清「降级成什么 / 丢了多少」，而不是假装无损。
 *
 * 纯数据 + 纯函数：不碰 DOM、不碰 Buffer，主进程、渲染进程与 node 测试共用。
 */

/** 模型版本。结构有破坏性变化时 +1，`parseDocument` 拒绝未知大版本。 */
export const DOC_MODEL_VERSION = 1

export type DocSourceFormat = 'docx' | 'html' | 'markdown' | 'pptx' | 'xlsx' | 'model'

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
  /**
   * 段落底纹（`#RRGGBB`），对应 `w:pPr/w:shd/@w:fill`。Word 里的提示框、引用块底色
   * 就是它；白色底纹与没有底纹一样，不写进模型。
   */
  shade?: string
  /**
   * 段落四条边的边框（`w:pPr/w:pBdr`）；缺省的边 = 没有线，`'none'` 明确不要线。
   * 与单元格边框同一套四边结构（提示框/引用块的框线）。
   */
  borders?: DocParagraphBorders
}

/** 段落边框与单元格边框是同一套四边结构；单独起名只为在类型上说明用途。 */
export type DocParagraphBorders = DocCellBorders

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

/** 边框线型：模型只分这四种可见线型，Word 的复合线型按最接近的一种归档并记入转换报告。 */
export type DocBorderStyle = 'solid' | 'double' | 'dashed' | 'dotted'

export const DOC_BORDER_STYLES: readonly DocBorderStyle[] = ['solid', 'double', 'dashed', 'dotted']

/** 一条边框线：线宽（磅）、线色与线型。 */
export interface DocBorderLine {
  style: DocBorderStyle
  /** 线宽（磅），0.25–6，以 1/8 磅为步进（OOXML `w:sz` 就是 1/8 磅）。 */
  width: number
  /** 线色，`#RRGGBB`。 */
  color: string
}

export const DOC_BORDER_WIDTH = { min: 0.25, max: 6 } as const

/** 表格的六条边；缺省的边 = 没有线。对应 OOXML `w:tblPr/w:tblBorders`。 */
export type DocBorderSide = 'top' | 'left' | 'bottom' | 'right' | 'insideH' | 'insideV'

export const DOC_BORDER_SIDES: readonly DocBorderSide[] = ['top', 'left', 'bottom', 'right', 'insideH', 'insideV']

export type DocTableBorders = Partial<Record<DocBorderSide, DocBorderLine>>

/** 单元格的四条边。 */
export type DocBorderEdge = 'top' | 'left' | 'bottom' | 'right'

export const DOC_BORDER_EDGES: readonly DocBorderEdge[] = ['top', 'left', 'bottom', 'right']

/** `'none'` 明确压掉表格同侧的线；缺省表示沿用表格边框。对应 `w:tcPr/w:tcBorders`。 */
export type DocCellBorder = DocBorderLine | 'none'

export type DocCellBorders = Partial<Record<DocBorderEdge, DocCellBorder>>

/** 单元格内容的垂直对齐；顶端对齐（默认）时省略。对应 OOXML `w:tcPr/w:vAlign`。 */
export type DocCellVAlign = 'center' | 'bottom'

export const DOC_CELL_VALIGNS: readonly DocCellVAlign[] = ['center', 'bottom']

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
/** 字体名的长度上限，以及不能写进 XML / CSS 的字符。 */
export const DOC_FONT_NAME_MAX = 64
export const DOC_FONT_NAME_BAD = /[;{}<>"'\\\r\n\t]/

/** 行高范围（磅），对应 Excel `row/@ht` 的上限 409。 */
export const DOC_ROW_HEIGHT_MAX = 409

/**
 * 一段文字的样式标记。
 *
 * 前六个是语义样式；`color` / `highlight` / `size` / `font` 是刻意保留的「看得见」的字符格式——
 * 红字、荧光笔标注、用加粗大字段落当标题、表格里单格换字体在真实文档里承载含义，丢掉就是可见层失真。
 * 字距、行距这类排版细节仍然不进入模型（由渲染层统一决定）。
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
  /** 字体名（如 `微软雅黑`）。工作簿里显式指定过字体时才写，不写就沿用程序默认字体。 */
  | { type: 'font'; value: string }
  | { type: 'link'; href: string }

export type DocInline =
  | { type: 'text'; text: string; marks?: DocMark[] }
  | { type: 'break' }
  /**
   * 行内图片。`src` 只收内联的 `data:image/…;base64`：导入时从原包里取出的字节直接内嵌，
   * 模型离开原始文件也能渲染（不看网络、不读磁盘路径）。导出 DOCX 写进 `word/media` 并用
   * `wp:inline` 引用，PPTX / XLSX 落成图片部件（见各自导出器的报告）。
   * `width`/`height` 为显示尺寸（像素，取自 `wp:extent` 的 EMU ÷ 9525），缺省由图片自身尺寸决定。
   */
  | { type: 'image'; src: string; alt?: string; width?: number; height?: number }

/** 模型接受的图片：这几种图都能在 iframe 里安全显示，SVG（可能带脚本）不入模型。 */
export const DOC_IMAGE_DATA_URL = /^data:image\/(png|jpeg|gif|webp|bmp);base64,[A-Za-z0-9+/=]+$/i

/** 单张图片 data URL 的长度上限（约 4.5 MB 原图）；再大就不进模型，记入报告。 */
export const DOC_IMAGE_MAX_CHARS = 6_000_000

/** 图片显示尺寸的范围（像素）。 */
export const DOC_IMAGE_SIZE = { min: 1, max: 10000 } as const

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
  /** 单元格内容的垂直对齐；顶端对齐（默认）时省略。对应 OOXML `w:tcPr/w:vAlign`。 */
  vAlign?: DocCellVAlign
  /** 单元格自己的四条边，压过表格同侧边框；四边都沿用表格边框时省略。对应 `w:tcPr/w:tcBorders`。 */
  borders?: DocCellBorders
  /**
   * 单元格的原始值（数字；日期写成 Excel 1900 日期系统的序列值；布尔）。
   *
   * 只有电子表格导入才写：`runs` 是 Excel 里**看到**的文本（`25.60%`），`value`
   * 才是能排序、能求和的数（`0.256`）。导出 XLSX 时按数值写回并套上
   * `numberFormat`，导出的格子因此还能参与计算。
   */
  value?: number | boolean
  /** Excel 数字格式代码（`0.00%`、`#,##0.00`、`yyyy-mm-dd`）；没有特殊格式时省略。 */
  numberFormat?: string
  /** 公式文本（不含开头的 `=`）。导出时写回公式，Excel 打开即重算。 */
  formula?: string
  /**
   * 格子没有可见文字时（公式还没算出缓存结果），格子自身的字符格式。
   *
   * 有文字的格把样式写在 `runs[].marks` 里；读不到文字的那些格只能把粗体、字号
   * 记在这里，否则导出时格式会跟着文字一起丢（Excel 里合计行的粗体就是这样丢的）。
   */
  marks?: DocMark[]
  /**
   * 单元格内自动换行，对应 Excel 的 `alignment/@wrapText`；没开换行（Excel 的默认）时省略。
   *
   * 导出时必须照搬源稿：给每个格子都打开换行时，合并单元格所在的**行高不再自动适应内容**
   * （真 Excel 把源稿 A1:D1 标题行算成 20.4 磅，导出稿只剩标准 14.4 磅）。
   */
  wrap?: boolean
}

export interface DocTableRow {
  /** 表头行；导出 DOCX 时写成 `w:tblHeader`，渲染 HTML 时写 `<th>`。 */
  header?: boolean
  cells: DocTableCell[]
}

/** 单元格格式代码的长度上限（Excel 自己的上限是 255 个字符）。 */
export const DOC_NUMBER_FORMAT_MAX = 255

/** 公式文本的长度上限；再长的公式不进模型，记入报告。 */
export const DOC_FORMULA_MAX = 1024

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
  /**
   * 表格六条边的边框（对应 `w:tblPr/w:tblBorders`，含由 `w:tblStyle` 表格样式解析出来的）。
   * 缺省的边 = 没有线；整个字段缺省 = 「不知道」（旧数据 / 非 Word 来源），渲染层按默认网格画；
   * 写 `borders: {}` 表示这是一张明确无边框的表格。
   */
  borders?: DocTableBorders
}

/**
 * 一页幻灯片。演示文稿的顶层块就是它，一页一个，正文放进 `blocks`。
 *
 * 坐标、母版、主题色这类版式不进模型——那是导出后端渲染时的决定；但「页」的
 * 边界必须留在模型里：否则「第 3 页」无从寻址，导出 PPTX 也无从还原页数。
 */
export interface DocSlideNode {
  id?: string
  type: 'slide'
  /** 页标题（导入时取标题占位符的第一段），可省略。 */
  title?: DocInline[]
  blocks: DocBlockNode[]
  /** 演讲者备注，一段一条；没有备注时省略。 */
  notes?: string[]
}

/** Excel 对表名的约束：最长 31 个字符，不能含 `[ ] \ / : * ?`。 */
export const DOC_SHEET_NAME_MAX = 31
export const DOC_SHEET_NAME_BAD = /[[\]\\/:*?]/

/**
 * 一张工作表。电子表格的顶层块就是它，一张一个。
 *
 * 单元格复用表格的行/格结构（表头、合并、底纹、对齐都能表达）；`widths` 是
 * 列宽相对权重（正数，不是百分比），不写时由渲染与导出侧按等宽处理。
 */
export interface DocSheetNode {
  id?: string
  type: 'sheet'
  name: string
  rows: DocTableRow[]
  widths?: number[]
  /** 行高（磅），按行序与 `rows` 对齐；整张表都是默认行高时不写。 */
  heights?: number[]
  /** 冻结窗格：冻结前 `rows` 行、前 `cols` 列（对应 OOXML `pane` 的 `ySplit` / `xSplit`）。 */
  freeze?: { rows: number; cols: number }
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
  | DocSlideNode
  | DocSheetNode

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

/** 幻灯片画布尺寸，单位磅（1 英寸 = 72 磅）。对应 `p:sldSz`。 */
export interface DocSlideSize {
  width: number
  height: number
}

/** 源稿主题里标题（+mj-lt）与正文（+mn-lt）指向的字体名；只有演示文稿来的文档才有。 */
export interface DocThemeFonts {
  major?: string
  minor?: string
}

/** 画布尺寸的范围（磅）：0.5 英寸到 56 英寸，盖住 PowerPoint 的预设与自定义尺寸。 */
export const DOC_SLIDE_SIZE = { min: 36, max: 4032 } as const

export interface DocDocument {
  version: number
  /** 文档标题（不含路径），导出 PDF/DOCX 元信息时用。 */
  title?: string
  /** 幻灯片画布尺寸；只有演示文稿来的文档才有，导出 PPTX 时沿用源稿比例。 */
  slideSize?: DocSlideSize
  /** 主题字体（标题 / 正文的默认字体）；导出 PPTX 时写回主题的 fontScheme，标题与正文继承到的字体名才和源稿一致。 */
  themeFonts?: DocThemeFonts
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
    } else if (block.type === 'slide') {
      walkBlocks(block.blocks, visit)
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
  slides: number
  sheets: number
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
    else if (block.type === 'table' || block.type === 'sheet') {
      for (const row of block.rows) for (const cell of row.cells) each(cell.runs)
    } else if (block.type === 'slide' && block.title) each(block.title)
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
    slides: 0,
    sheets: 0,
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
      if (node.type === 'text') stats.characters += node.text.length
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
    } else if (block.type === 'slide') {
      stats.slides += 1
      if (block.title) countRuns(block.title)
    } else if (block.type === 'sheet') {
      stats.sheets += 1
      for (const row of block.rows) for (const cell of row.cells) countRuns(cell.runs)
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
    runs.map((node) => (node.type === 'break' ? '\n' : node.type === 'image' ? '' : node.text)).join('')
  const lines: string[] = []
  const emit = (blocks: readonly DocBlockNode[]): void => {
    for (const block of blocks) {
      if (block.type === 'paragraph' || block.type === 'heading') lines.push(inlineText(block.runs))
      else if (block.type === 'table' || block.type === 'sheet') {
        for (const row of block.rows) lines.push(row.cells.map((cell) => inlineText(cell.runs)).join('\t'))
      } else if (block.type === 'slide') {
        if (block.title) lines.push(inlineText(block.title))
        emit(block.blocks)
        for (const note of block.notes ?? []) lines.push(note)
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
    } else if (type === 'font') {
      const font = mark.value
      if (typeof font !== 'string' || font.trim() === '' || font.length > DOC_FONT_NAME_MAX || DOC_FONT_NAME_BAD.test(font)) {
        problems.push(`${where}.value 必须是不超过 ${DOC_FONT_NAME_MAX} 个字符、不含 ; { } < > 引号的字体名`)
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
    // 底纹与边框不是数值，单独校验；其余字段都走数值区间
    if (key === 'shade') {
      if (typeof raw !== 'string' || !/^#[0-9A-F]{6}$/.test(raw)) {
        problems.push(`${at}.format.shade 必须是 #RRGGBB 形式的颜色`)
      }
      continue
    }
    if (key === 'borders') {
      checkCellBorders(raw, `${at}.format.borders`, problems)
      continue
    }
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

function checkBorderLine(value: unknown, at: string, problems: string[]): void {
  if (!isRecord(value)) {
    problems.push(`${at} 必须是对象`)
    return
  }
  if (!DOC_BORDER_STYLES.includes(value.style as DocBorderStyle)) {
    problems.push(`${at}.style 只能是 ${DOC_BORDER_STYLES.join('/')}`)
  }
  const width = value.width
  const widthOk =
    typeof width === 'number' && Number.isFinite(width) && width >= DOC_BORDER_WIDTH.min && width <= DOC_BORDER_WIDTH.max
  if (!widthOk || Math.abs((width as number) * 8 - Math.round((width as number) * 8)) > 1e-6) {
    problems.push(`${at}.width 必须是 ${DOC_BORDER_WIDTH.min}–${DOC_BORDER_WIDTH.max} 磅、以 1/8 磅为步进`)
  }
  if (typeof value.color !== 'string' || !/^#[0-9A-F]{6}$/.test(value.color)) {
    problems.push(`${at}.color 必须是 #RRGGBB 形式的颜色`)
  }
}

function checkTableBorders(value: unknown, at: string, problems: string[]): void {
  if (!isRecord(value)) {
    problems.push(`${at} 必须是对象（没有边框写 {}）`)
    return
  }
  for (const key of Object.keys(value)) {
    if (!DOC_BORDER_SIDES.includes(key as DocBorderSide)) {
      problems.push(`${at}.${key} 不是表格边框的边（只能是 ${DOC_BORDER_SIDES.join('/')}）`)
      continue
    }
    checkBorderLine(value[key], `${at}.${key}`, problems)
  }
}

function checkCellBorders(value: unknown, at: string, problems: string[]): void {
  if (!isRecord(value)) {
    problems.push(`${at} 必须是对象`)
    return
  }
  for (const key of Object.keys(value)) {
    if (!DOC_BORDER_EDGES.includes(key as DocBorderEdge)) {
      problems.push(`${at}.${key} 不是单元格边框的边（只能是 ${DOC_BORDER_EDGES.join('/')}）`)
      continue
    }
    if (value[key] === 'none') continue
    checkBorderLine(value[key], `${at}.${key}`, problems)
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
    if (node.type === 'image') {
      if (typeof node.src !== 'string' || !DOC_IMAGE_DATA_URL.test(node.src)) {
        problems.push(`${where}.src 必须是内联图片（data:image/…;base64）`)
      } else if (node.src.length > DOC_IMAGE_MAX_CHARS) {
        problems.push(`${where}.src 超过单图上限 ${DOC_IMAGE_MAX_CHARS} 字符`)
      }
      if (node.alt !== undefined && (typeof node.alt !== 'string' || node.alt.length > 500)) {
        problems.push(`${where}.alt 必须是不超过 500 字的字符串`)
      }
      for (const key of ['width', 'height'] as const) {
        const size = node[key]
        const ok =
          size === undefined ||
          (typeof size === 'number' && Number.isFinite(size) && size >= DOC_IMAGE_SIZE.min && size <= DOC_IMAGE_SIZE.max)
        if (!ok) problems.push(`${where}.${key} 必须是 ${DOC_IMAGE_SIZE.min}–${DOC_IMAGE_SIZE.max} 之间的像素数`)
      }
      continue
    }
    if (node.type !== 'text') {
      problems.push(`${where}.type 只能是 text、break 或 image，实际是 ${String(node.type)}`)
      continue
    }
    if (typeof node.text !== 'string') problems.push(`${where}.text 必须是字符串`)
    checkMarks(node.marks, where, problems)
  }
}

/**
 * 表格与工作表共用的行/单元格校验；`rows` 不是数组也报，而不是静默当成空。
 *
 * `numeric` 表示这是工作表（sheet）的行：只有工作表单元格才允许带原始值 / 格式代码 /
 * 公式，普通表格里出现就报，免得导出 DOCX 时被悄悄丢掉。
 */
function checkRows(rows: unknown, at: string, problems: string[], numeric = false): void {
  if (!Array.isArray(rows)) {
    problems.push(`${at} 必须是数组`)
    return
  }
  for (const [rowIndex, row] of rows.entries()) {
    if (!isRecord(row) || !Array.isArray(row.cells)) {
      problems.push(`${at}[${rowIndex}] 必须带 cells 数组`)
      continue
    }
    for (const [cellIndex, cell] of row.cells.entries()) {
      const cellAt = `${at}[${rowIndex}].cells[${cellIndex}]`
      if (!isRecord(cell)) {
        problems.push(`${cellAt} 必须是对象`)
        continue
      }
      checkInline(cell.runs, `${cellAt}.runs`, problems)
      checkMarks(cell.marks, cellAt, problems)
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
      if (cell.vAlign !== undefined && !DOC_CELL_VALIGNS.includes(cell.vAlign as DocCellVAlign)) {
        problems.push(`${cellAt}.vAlign 只能是 ${DOC_CELL_VALIGNS.join('/')}（顶端对齐省略）`)
      }
      if (cell.wrap !== undefined && cell.wrap !== false && cell.wrap !== true) {
        problems.push(`${cellAt}.wrap 只能是 true/false（不开自动换行时省略）`)
      }
      if (cell.borders !== undefined) checkCellBorders(cell.borders, `${cellAt}.borders`, problems)
      checkCellValue(cell, cellAt, problems, numeric)
    }
  }
}

/** 工作表单元格的原始值、数字格式与公式。 */
function checkCellValue(cell: Record<string, unknown>, at: string, problems: string[], numeric: boolean): void {
  const hasAny = cell.value !== undefined || cell.numberFormat !== undefined || cell.formula !== undefined
  if (!hasAny) return
  if (!numeric) {
    problems.push(`${at} 只有工作表（sheet）的单元格才带 value / numberFormat / formula`)
    return
  }
  if (cell.value !== undefined) {
    const value = cell.value
    const ok = typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))
    if (!ok) problems.push(`${at}.value 必须是有限数字或布尔值`)
  }
  if (cell.numberFormat !== undefined) {
    const fmt = cell.numberFormat
    if (typeof fmt !== 'string' || fmt.trim() === '' || fmt.length > DOC_NUMBER_FORMAT_MAX) {
      problems.push(`${at}.numberFormat 必须是 1–${DOC_NUMBER_FORMAT_MAX} 个字符的格式代码`)
    }
  }
  if (cell.formula !== undefined) {
    const formula = cell.formula
    if (typeof formula !== 'string' || formula.trim() === '' || formula.length > DOC_FORMULA_MAX) {
      problems.push(`${at}.formula 必须是 1–${DOC_FORMULA_MAX} 个字符的公式文本`)
    } else if (formula.trimStart().startsWith('=')) {
      problems.push(`${at}.formula 不写开头的 =`)
    }
  }
}

function checkBlocks(value: unknown, at: string, problems: string[], topLevel = false): void {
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
        if (block.borders !== undefined) checkTableBorders(block.borders, `${where}.borders`, problems)
        checkRows(block.rows, `${where}.rows`, problems)
        break
      case 'slide': {
        if (!topLevel) problems.push(`${where}.type 不能是 slide（幻灯片只能放文档顶层）`)
        if (block.title !== undefined) checkInline(block.title, `${where}.title`, problems)
        if (!Array.isArray(block.blocks)) {
          problems.push(`${where}.blocks 必须是数组`)
        } else {
          checkBlocks(block.blocks, `${where}.blocks`, problems)
        }
        if (block.notes !== undefined) {
          if (!Array.isArray(block.notes) || block.notes.some((note) => typeof note !== 'string')) {
            problems.push(`${where}.notes 必须是字符串数组`)
          }
        }
        break
      }
      case 'sheet': {
        if (!topLevel) problems.push(`${where}.type 不能是 sheet（工作表只能放文档顶层）`)
        const name = block.name
        if (typeof name !== 'string' || name.trim() === '') {
          problems.push(`${where}.name 必须是非空的表名`)
        } else if (name.length > DOC_SHEET_NAME_MAX) {
          problems.push(`${where}.name 不能超过 ${DOC_SHEET_NAME_MAX} 个字符`)
        } else if (DOC_SHEET_NAME_BAD.test(name)) {
          problems.push(`${where}.name 不能包含 [ ] \\ / : * ? 这些字符`)
        }
        if (block.widths !== undefined) {
          if (!Array.isArray(block.widths) || block.widths.length === 0) {
            problems.push(`${where}.widths 必须是非空数组`)
          } else {
            for (const [col, width] of block.widths.entries()) {
              if (typeof width !== 'number' || !Number.isFinite(width) || width <= 0 || width > 1000) {
                problems.push(`${where}.widths[${col}] 必须是 0 到 1000 之间的正数（列宽权重）`)
              }
            }
          }
        }
        if (block.heights !== undefined) {
          if (!Array.isArray(block.heights) || block.heights.length === 0) {
            problems.push(`${where}.heights 必须是非空数组`)
          } else {
            for (const [row, height] of block.heights.entries()) {
              if (typeof height !== 'number' || !Number.isFinite(height) || height <= 0 || height > DOC_ROW_HEIGHT_MAX) {
                problems.push(`${where}.heights[${row}] 必须是 0 到 ${DOC_ROW_HEIGHT_MAX} 之间的正数（行高磅值）`)
              }
            }
          }
        }
        if (block.freeze !== undefined) {
          const freeze = block.freeze
          const bad = (v: unknown): boolean => typeof v !== 'number' || !Number.isInteger(v) || v < 0
          if (!isRecord(freeze) || bad(freeze.rows) || bad(freeze.cols)) {
            problems.push(`${where}.freeze 必须是 { rows, cols }，两个非负整数（冻结的行数/列数）`)
          } else if ((freeze.rows as number) > 50000 || (freeze.cols as number) > 1000) {
            problems.push(`${where}.freeze 超出范围：rows 最多 50000、cols 最多 1000`)
          } else if (freeze.rows === 0 && freeze.cols === 0) {
            problems.push(`${where}.freeze 的 rows 与 cols 不能同时为 0`)
          }
        }
        checkRows(block.rows, `${where}.rows`, problems, true)
        break
      }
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
  if (value.slideSize !== undefined) {
    const size = value.slideSize
    if (!isRecord(size)) {
      problems.push('slideSize 必须是 { width, height } 对象')
    } else {
      for (const key of ['width', 'height'] as const) {
        const side = size[key]
        if (
          typeof side !== 'number' ||
          !Number.isFinite(side) ||
          side < DOC_SLIDE_SIZE.min ||
          side > DOC_SLIDE_SIZE.max
        ) {
          problems.push(`slideSize.${key} 必须是 ${DOC_SLIDE_SIZE.min}–${DOC_SLIDE_SIZE.max} 磅之间的数`)
        }
      }
    }
  }
  if (value.themeFonts !== undefined) {
    const fonts = value.themeFonts
    if (!isRecord(fonts)) {
      problems.push('themeFonts 必须是 { major, minor } 对象')
    } else {
      for (const key of ['major', 'minor'] as const) {
        const name = fonts[key]
        if (name === undefined) continue
        if (typeof name !== 'string' || name.trim() === '' || name.length > DOC_FONT_NAME_MAX || DOC_FONT_NAME_BAD.test(name)) {
          problems.push(`themeFonts.${key} 必须是不超过 ${DOC_FONT_NAME_MAX} 个字符、不含 ; { } < > 引号的字体名`)
        }
      }
    }
  }
  checkBlocks(value.blocks, 'blocks', problems, true)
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
  const inline = (node: DocInline): Record<string, unknown> => {
    if (node.type === 'break') return { type: 'break' }
    if (node.type === 'image') {
      return {
        type: 'image',
        src: node.src,
        ...(node.alt ? { alt: node.alt } : {}),
        ...(node.width ? { width: node.width } : {}),
        ...(node.height ? { height: node.height } : {}),
      }
    }
    return { type: 'text', text: node.text, ...(node.marks?.length ? { marks: node.marks } : {}) }
  }
  // 版式字段固定顺序，空的字段不写：同一份文档两次序列化得到同一串字节。
  const format = (value: DocParagraphFormat | undefined): Record<string, unknown> => {
    const out: Record<string, unknown> = {}
    if (!value) return out
    for (const key of FORMAT_KEYS) {
      const field = value[key]
      if (typeof field === 'number') out[key] = field
    }
    if (typeof value.shade === 'string' && /^#[0-9A-F]{6}$/.test(value.shade)) out.shade = value.shade
    if (value.borders && Object.keys(value.borders).length > 0) out.borders = cellBorders(value.borders)
    return out
  }
  // 边框按固定的边序与键序写出；没有任何线上的一方写 {}（表示「明确无边框」），
  // 与缺省（旧数据、非 Word 来源，渲染层按默认网格画）区分开。
  const borderLine = (line: DocBorderLine): Record<string, unknown> => ({
    style: line.style,
    width: line.width,
    color: line.color,
  })
  const tableBorders = (value: DocTableBorders): Record<string, unknown> => {
    const out: Record<string, unknown> = {}
    for (const side of DOC_BORDER_SIDES) {
      const line = value[side]
      if (line) out[side] = borderLine(line)
    }
    return out
  }
  const cellBorders = (value: DocCellBorders): Record<string, unknown> => {
    const out: Record<string, unknown> = {}
    for (const edge of DOC_BORDER_EDGES) {
      const line = value[edge]
      if (line === undefined) continue
      out[edge] = line === 'none' ? 'none' : borderLine(line)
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
      case 'table':
        return {
          ...(node.id ? { id: node.id } : {}),
          type: 'table',
          ...(node.widths && node.widths.length > 0 ? { widths: node.widths } : {}),
          ...(node.borders !== undefined ? { borders: tableBorders(node.borders) } : {}),
          rows: node.rows.map((row) => ({
            ...(row.header ? { header: true } : {}),
            cells: row.cells.map((cell) => ({
              runs: cell.runs.map(inline),
              ...(cell.colSpan ? { colSpan: cell.colSpan } : {}),
              ...(cell.rowSpan ? { rowSpan: cell.rowSpan } : {}),
              ...(cell.shade ? { shade: cell.shade } : {}),
              ...(cell.align ? { align: cell.align } : {}),
              ...(cell.vAlign ? { vAlign: cell.vAlign } : {}),
              ...(cell.wrap ? { wrap: true } : {}),
              ...(cell.borders && Object.keys(cell.borders).length > 0 ? { borders: cellBorders(cell.borders) } : {}),
            })),
          })),
        }
      case 'slide':
        return {
          ...(node.id ? { id: node.id } : {}),
          type: 'slide',
          ...(node.title && node.title.length > 0 ? { title: node.title.map(inline) } : {}),
          blocks: node.blocks.map(block),
          ...(node.notes && node.notes.length > 0 ? { notes: node.notes } : {}),
        }
      case 'sheet':
        return {
          ...(node.id ? { id: node.id } : {}),
          type: 'sheet',
          name: node.name,
          ...(node.widths && node.widths.length > 0 ? { widths: node.widths } : {}),
          ...(node.heights && node.heights.length > 0 ? { heights: node.heights } : {}),
          ...(node.freeze ? { freeze: { rows: node.freeze.rows, cols: node.freeze.cols } } : {}),
          rows: node.rows.map((row) => ({
            ...(row.header ? { header: true } : {}),
            cells: row.cells.map((cell) => ({
              runs: cell.runs.map(inline),
              ...(cell.value !== undefined ? { value: cell.value } : {}),
              ...(cell.numberFormat ? { numberFormat: cell.numberFormat } : {}),
              ...(cell.formula ? { formula: cell.formula } : {}),
              ...(cell.marks && cell.marks.length > 0 ? { marks: cell.marks } : {}),
              ...(cell.colSpan ? { colSpan: cell.colSpan } : {}),
              ...(cell.rowSpan ? { rowSpan: cell.rowSpan } : {}),
              ...(cell.shade ? { shade: cell.shade } : {}),
              ...(cell.align ? { align: cell.align } : {}),
              ...(cell.vAlign ? { vAlign: cell.vAlign } : {}),
              ...(cell.wrap ? { wrap: true } : {}),
              ...(cell.borders && Object.keys(cell.borders).length > 0 ? { borders: cellBorders(cell.borders) } : {}),
            })),
          })),
        }
    }
  }
  const out = {
    version: doc.version,
    ...(doc.title ? { title: doc.title } : {}),
    ...(doc.slideSize ? { slideSize: { width: doc.slideSize.width, height: doc.slideSize.height } } : {}),
    ...(doc.themeFonts && (doc.themeFonts.major || doc.themeFonts.minor)
      ? {
          themeFonts: {
            ...(doc.themeFonts.major ? { major: doc.themeFonts.major } : {}),
            ...(doc.themeFonts.minor ? { minor: doc.themeFonts.minor } : {}),
          },
        }
      : {}),
    provenance: doc.provenance,
    blocks: doc.blocks.map(block),
  }
  return `${JSON.stringify(out, null, 2)}\n`
}
