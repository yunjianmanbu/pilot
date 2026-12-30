/**
 * DOCX → Canonical 文档模型（边界适配器，导入方向）。
 *
 * 为什么自己读 `word/document.xml` 而不是用 mammoth 的 HTML 中转：mammoth 输出
 * 的是 HTML，合并单元格、修订、域、批注这些信息在 HTML 里已经没了，转换报告
 * 就无从谈起；而「模型 → HTML」那条路我们要自己渲染，中转一次没有收益。这里
 * 只读结构性标签（p / pPr / r / rPr / hyperlink / numPr / tbl / tr / tc），
 * 其余一律记进转换报告，所以放同一套纯函数给主进程与测试共用。
 *
 * 不做的事（写进报告，不假装无损）：页面版式、字体字号颜色、图片、公式、
 * 脚注尾注、批注、修订标记、页眉页脚、目录域。列表识别依赖 numbering.xml 的
 * numFmt：`bullet` 是无序，其余按有序。
 */

import {
  createDocument,
  DOC_BORDER_EDGES,
  DOC_BORDER_SIDES,
  DOC_BORDER_WIDTH,
  DOC_HIGHLIGHTS,
  DOC_DEFAULT_FONT_SIZE,
  DOC_FORMAT_LIMITS,
  DOC_FONT_NAME_BAD,
  DOC_FONT_NAME_MAX,
  DOC_IMAGE_DATA_URL,
  DOC_IMAGE_MAX_CHARS,
  DOC_IMAGE_SIZE,
  DOC_MODEL_VERSION,
  DOC_SIZE_MAX,
  DOC_SIZE_MIN,
  walkInline,
  type DocAlign,
  type DocBlockNode,
  type DocBorderLine,
  type DocBorderSide,
  type DocBorderStyle,
  type DocCellBorders,
  type DocCellVAlign,
  type DocDocument,
  type DocHighlight,
  type DocInline,
  type DocListFormat,
  type DocListItem,
  type DocMark,
  type DocParagraphFormat,
  type DocTableCell,
  type DocTableBorders,
  type DocTableNode,
  type DocTableRow,
} from './doc-model'
import { createReport, recordReport, type ConversionReport } from './doc-report'
import { FONT_CJK, FONT_LATIN } from './docx'

/** 导入器读得到的 OOXML 部件（都是文本）。缺的部件当空处理。 */
export interface DocxParts {
  document: string
  rels?: string
  numbering?: string
  /** `word/styles.xml`：读文档默认字符属性（docDefaults）、段落/字符样式的字符格式、表格样式。 */
  styles?: string
  /** `word/theme/theme1.xml`：读配色方案，把「主题色」（`w:themeColor`）解析成绝对颜色。 */
  theme?: string
  /** 包里其余部件名，用来报告「正文没引用但包里有的东西」（页眉页脚、媒体）。 */
  extraParts?: string[]
  /**
   * `word/media/*` 的图片字节，键是包内路径（如 `word/media/image1.png`），值是内联 data URL。
   * 有它才能把正文引用的图嵌进模型；不给就按「图片没带入」记进报告。
   */
  media?: Record<string, string>
}

/** 图片扩展名 → MIME；与 `DOC_IMAGE_DATA_URL` 收的类型一致，svg/emf/wmf 这类不内嵌。 */
const DOC_IMAGE_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
}

/** 所有内嵌图片合计的字符上限；再大就不往模型里塞，免得一份文档把渲染层内存吃光。 */
export const DOC_MEDIA_TOTAL_MAX_CHARS = 24_000_000

/**
 * 从包里的部件名挑出 `word/media/*` 位图，用调用方提供的 `readBase64` 读成
 * `data:image/…;base64,…`。主进程与渲染层各自持有 zip 句柄，这里只做筛选与编码；
 * 单图超上限或合计超预算的直接跳过，导入侧会记进报告，写明哪张没带入。
 */
export async function collectDocxMedia(
  names: readonly string[],
  readBase64: (name: string) => Promise<string | undefined>,
): Promise<Record<string, string>> {
  const media: Record<string, string> = {}
  let total = 0
  for (const name of names) {
    const match = /^word\/media\/[^/]+\.([a-z0-9]+)$/i.exec(name)
    const mime = match?.[1] ? DOC_IMAGE_MIME[match[1].toLowerCase()] : undefined
    if (!mime) continue
    const base64 = await readBase64(name)
    if (!base64) continue
    const url = `data:${mime};base64,${base64}`
    if (url.length > DOC_IMAGE_MAX_CHARS || total + url.length > DOC_MEDIA_TOTAL_MAX_CHARS) continue
    total += url.length
    media[name] = url
  }
  return media
}

export interface ImportedDocx {
  document: DocDocument
  report: ConversionReport
}

/* ------------------------------------------------------------------ */
/* 极简 XML 树                                                         */
/* ------------------------------------------------------------------ */

interface XmlEl {
  /** 原始名（带前缀），例如 `w:p`。 */
  name: string
  /** 去前缀的名字，例如 `p`。OOXML 前缀在不同生成器里会变，按本地名匹配。 */
  local: string
  attrs: Record<string, string>
  children: XmlChild[]
}

type XmlChild = XmlEl | string

const NAMED_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }

function decodeXml(value: string): string {
  if (!value.includes('&')) return value
  return value.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (whole, body: string) => {
    if (body.startsWith('#')) {
      const hex = body[1] === 'x' || body[1] === 'X'
      const code = Number.parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? whole
  })
}

function localName(name: string): string {
  const colon = name.indexOf(':')
  return colon < 0 ? name : name.slice(colon + 1)
}

function parseAttrs(body: string): Record<string, string> {
  const attrs: Record<string, string> = {}
  const pattern = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g
  for (const match of body.matchAll(pattern)) {
    const name = match[1]
    if (!name) continue
    attrs[name] = decodeXml(match[2] ?? match[3] ?? '')
  }
  return attrs
}

/** 找到标签的 `>`，跳过引号里的 `>`（属性值里出现 `>` 不算结束）。 */
function tagEnd(source: string, from: number): number {
  let quote = ''
  for (let i = from + 1; i < source.length; i += 1) {
    const ch = source[i]
    if (quote) {
      if (ch === quote) quote = ''
      continue
    }
    if (ch === '"' || ch === "'") quote = ch
    else if (ch === '>') return i
  }
  return -1
}

/**
 * 把 XML 文本读成元素树。只处理 OOXML 里会出现的构造：元素、自闭合、属性、
 * 文本实体、注释、CDATA、处理指令。名字不匹配的结束标签直接忽略，坏文件最坏
 * 是少几个节点，不会抛异常——预览/导入不该因为一个畸形标签整份失败。
 */
function parseXml(source: string): XmlEl {
  const root: XmlEl = { name: '#root', local: '#root', attrs: {}, children: [] }
  const stack: XmlEl[] = [root]
  const pushText = (raw: string): void => {
    if (!raw) return
    const text = decodeXml(raw)
    if (text.trim() === '' && text.includes('\n')) return
    stack[stack.length - 1]?.children.push(text)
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
    if (source.startsWith('<![CDATA[', lt)) {
      const end = source.indexOf(']]>', lt + 9)
      stack[stack.length - 1]?.children.push(source.slice(lt + 9, end < 0 ? source.length : end))
      i = end < 0 ? source.length : end + 3
      continue
    }
    if (source.startsWith('<?', lt)) {
      const end = source.indexOf('?>', lt + 2)
      i = end < 0 ? source.length : end + 2
      continue
    }
    if (source.startsWith('<!', lt)) {
      const end = source.indexOf('>', lt + 2)
      i = end < 0 ? source.length : end + 1
      continue
    }
    const end = tagEnd(source, lt)
    if (end < 0) break
    const body = source.slice(lt + 1, end)
    i = end + 1
    if (body.startsWith('/')) {
      const name = body.slice(1).trim()
      for (let k = stack.length - 1; k > 0; k -= 1) {
        if (stack[k]?.name === name) {
          stack.length = k
          break
        }
      }
      continue
    }
    const selfClosing = body.endsWith('/')
    const inner = selfClosing ? body.slice(0, -1) : body
    const spaceAt = inner.search(/\s/)
    const name = spaceAt < 0 ? inner : inner.slice(0, spaceAt)
    const el: XmlEl = {
      name,
      local: localName(name),
      attrs: spaceAt < 0 ? {} : parseAttrs(inner.slice(spaceAt)),
      children: [],
    }
    stack[stack.length - 1]?.children.push(el)
    if (!selfClosing) stack.push(el)
  }
  return root
}

function elementChildren(el: XmlEl | undefined): XmlEl[] {
  if (!el) return []
  return el.children.filter((child): child is XmlEl => typeof child !== 'string')
}

function child(el: XmlEl | undefined, local: string): XmlEl | undefined {
  return elementChildren(el).find((entry) => entry.local === local)
}

function attr(el: XmlEl | undefined, local: string): string | undefined {
  if (!el) return undefined
  for (const [name, value] of Object.entries(el.attrs)) {
    if (localName(name) === local) return value
  }
  return undefined
}

/** 开关型属性：元素存在且 `w:val` 不是 `0` / `false` / `none` 才算开。 */
function isOn(el: XmlEl | undefined): boolean {
  if (!el) return false
  const value = attr(el, 'val')
  return value === undefined || !['0', 'false', 'off', 'none'].includes(value.toLowerCase())
}

function textContent(el: XmlEl | undefined): string {
  if (!el) return ''
  let out = ''
  for (const node of el.children) out += typeof node === 'string' ? node : textContent(node)
  return out
}

/* ------------------------------------------------------------------ */
/* 导入器状态                                                          */
/* ------------------------------------------------------------------ */

interface Importer {
  report: ConversionReport
  /** rId → 目标（超链接是外部地址，书签是 `#anchor`）。 */
  rels: Map<string, string>
  /** numId → 各级编号定义（numFmt 与起始值）。 */
  numbering: Map<string, Map<number, NumberingLevel>>
  /** `${numId}:${ilvl}` → 已发出多少个编号。 */
  counters: Map<string, number>
  /** 未识别的元素名 → 次数。 */
  unknown: Map<string, number>
  /** 模型里没有的段落样式名 → 次数。 */
  styles: Map<string, number>
  /** 段落样式自己声明的编号（`List Bullet` / `List Number` 这类：编号在样式里，不在段落上）。 */
  styleNum: Map<string, { numId: string; ilvl?: number }>
  /** 段落样式的 `basedOn` 链：子样式没编号时沿着它往上找。 */
  styleBase: Map<string, string>
  /** `word/styles.xml` docDefaults 里的字号（磅）；未声明或就是 11pt 时为 undefined。 */
  docSize?: number
  /** `word/theme/theme1.xml` 的配色方案（缺部件时为空表）。 */
  theme: ThemeColors
  /** 段落样式与字符样式里声明的字符格式（`styleId` → 格式，沿 basedOn 链取用）。 */
  styleFormats: Map<string, StyleFormatInfo>
  /** 从段落样式里继承了字符格式的段落数（记进报告）。 */
  styleInherited: number
  /** `styles.xml` 里的表格样式（边框可为 `w:tblStyle` 表格提供默认线框）。 */
  tableStyles: Map<string, TableStyleInfo>
  /** 包内路径 → 图片的 data URL（来自 `DocxParts.media`，默认空）。 */
  media: Record<string, string>
  seq: { value: number }
}

/** `w:tblStylePr` 的条件格式里能进模型的部分。 */
interface TableConditionStyle {
  bold?: boolean
  italic?: boolean
  color?: string
  /** 单元格填充（`#RRGGBB`，来自 `w:tcPr/w:shd/@w:fill`）。 */
  shading?: string
  /** 单元格四边的覆盖（`w:tcPr/w:tcBorders` 里的 top/left/bottom/right）。 */
  borders?: DocCellBorders
}

/** 支持的条件类型；其余（斜角单元格等）模型不收，如实记降级。 */
const TABLE_CONDITION_TYPES = new Set([
  'wholeTable',
  'firstRow',
  'lastRow',
  'firstCol',
  'lastCol',
  'band1Vert',
  'band2Vert',
  'band1Horz',
  'band2Horz',
])

/** styles.xml 里一个表格样式的可读部分：边框（已沿 basedOn 链合并）与条件格式。 */
interface TableStyleInfo {
  borders?: DocTableBorders
  /** 条件类型（`firstRow`/`firstCol`/`band1Horz`…）→ 要盖到单元格上的格式（已沿 basedOn 链合并）。 */
  conditions?: Record<string, TableConditionStyle>
  /** 样式里的平行分带行数（`w:tblStyleRowBandSize`，缺省 1）。 */
  rowBandSize?: number
  /** 样式的垂直分带列数（`w:tblStyleColBandSize`，缺省 1）。 */
  colBandSize?: number
  /** 样式的条件格式里有读不进模型的成分（段落间距、字体、未支持的条件类型）。 */
  conditionalDropped?: boolean
}

function nextId(imp: Importer, prefix: string): string {
  imp.seq.value += 1
  return `${prefix}${imp.seq.value}`
}

/* ------------------------------------------------------------------ */
/* 关系表与编号定义                                                    */
/* ------------------------------------------------------------------ */

/** 取 XML 的文档元素（`#root` 下面那一个），解析器返回的是虚拟根。 */
function topElement(root: XmlEl, local: string): XmlEl {
  return elementChildren(root).find((el) => el.local === local) ?? root
}

function readRels(xml: string | undefined): Map<string, string> {
  const map = new Map<string, string>()
  if (!xml) return map
  for (const el of elementChildren(topElement(parseXml(xml), 'Relationships'))) {
    if (el.local !== 'Relationship') continue
    const id = el.attrs.Id ?? el.attrs.id
    const target = el.attrs.Target ?? el.attrs.target
    if (id && target) map.set(id, target)
  }
  return map
}

interface NumberingLevel {
  /** `numFmt`，例如 decimal / bullet / lowerLetter。 */
  format: string
  /** 该级的起始编号（`w:start`，经 `w:startOverride` 覆盖后的值）。 */
  start: number
}

/**
 * 读 numbering.xml：numId → 每一级的编号样式与起始值。
 *
 * 起始值要读：导出侧把「列表从 3 开始」写成了 `w:start=3`，不读回来往返就都会从 1 重数。
 */
function readNumbering(xml: string | undefined): Map<string, Map<number, NumberingLevel>> {
  const nums = new Map<string, Map<number, NumberingLevel>>()
  if (!xml) return nums
  const root = topElement(parseXml(xml), 'numbering')
  const abstracts = new Map<string, Map<number, NumberingLevel>>()
  for (const abstract of elementChildren(root)) {
    if (abstract.local !== 'abstractNum') continue
    const id = attr(abstract, 'abstractNumId')
    if (!id) continue
    const byLevel = new Map<number, NumberingLevel>()
    for (const lvl of elementChildren(abstract)) {
      if (lvl.local !== 'lvl') continue
      const ilvl = Number(attr(lvl, 'ilvl') ?? '0')
      if (!Number.isFinite(ilvl)) continue
      const format = attr(child(lvl, 'numFmt'), 'val') ?? 'decimal'
      const startRaw = Number(attr(child(lvl, 'start'), 'val') ?? '1')
      byLevel.set(ilvl, { format, start: Number.isFinite(startRaw) ? startRaw : 1 })
    }
    abstracts.set(id, byLevel)
  }
  for (const num of elementChildren(root)) {
    if (num.local !== 'num') continue
    const numId = attr(num, 'numId')
    const abstractId = attr(child(num, 'abstractNumId'), 'val')
    if (!numId || !abstractId) continue
    const byLevel = new Map<number, NumberingLevel>()
    for (const [ilvl, level] of abstracts.get(abstractId) ?? []) byLevel.set(ilvl, { ...level })
    // `w:lvlOverride` 里的 startOverride 只改起始值（重新起号）；整级覆盖（内嵌 w:lvl）很罕见，不展开
    for (const override of elementChildren(num)) {
      if (override.local !== 'lvlOverride') continue
      const ilvl = Number(attr(override, 'ilvl') ?? '0')
      const startRaw = attr(child(override, 'startOverride'), 'val')
      if (!Number.isFinite(ilvl) || startRaw === undefined) continue
      const start = Number(startRaw)
      if (!Number.isFinite(start)) continue
      const base = byLevel.get(ilvl) ?? { format: 'decimal', start: 1 }
      byLevel.set(ilvl, { ...base, start })
    }
    nums.set(numId, byLevel)
  }
  return nums
}

/* ------------------------------------------------------------------ */
/* 行内内容                                                            */
/* ------------------------------------------------------------------ */

const MARK_ORDER = ['bold', 'italic', 'underline', 'strike', 'sup', 'sub', 'code', 'color', 'highlight', 'size', 'font', 'link'] as const

/** 标记去重并固定顺序，保证同一段文字在不同导入器下序列化成同一串字节。 */
function canonicalMarks(marks: readonly DocMark[]): DocMark[] | undefined {
  if (marks.length === 0) return undefined
  const out: DocMark[] = []
  for (const type of MARK_ORDER) {
    for (const mark of marks) {
      if (mark.type === type && !out.some((entry) => entry.type === type)) out.push(mark)
    }
  }
  return out.length > 0 ? out : undefined
}

function sameMarks(a: DocMark[] | undefined, b: DocMark[] | undefined): boolean {
  const left = a ?? []
  const right = b ?? []
  if (left.length !== right.length) return false
  return left.every((mark, index) => {
    const other = right[index]
    if (!other || other.type !== mark.type) return false
    if (mark.type === 'link') return other.type === 'link' && other.href === mark.href
    if (mark.type === 'color') return other.type === 'color' && other.value === mark.value
    if (mark.type === 'highlight') return other.type === 'highlight' && other.value === mark.value
    if (mark.type === 'size') return other.type === 'size' && other.value === mark.value
    if (mark.type === 'font') return other.type === 'font' && other.value === mark.value
    return true
  })
}

/** 合并相邻同样式的文本节点；丢掉空文本。图片与换行原样保留。 */
function normalizeInline(runs: readonly DocInline[]): DocInline[] {
  const out: DocInline[] = []
  for (const node of runs) {
    if (node.type === 'break' || node.type === 'image') {
      out.push(node)
      continue
    }
    if (!node.text) continue
    const marks = canonicalMarks(node.marks ?? [])
    const prev = out[out.length - 1]
    if (prev && prev.type === 'text' && sameMarks(prev.marks, marks)) {
      out[out.length - 1] = { type: 'text', text: prev.text + node.text, ...(marks ? { marks } : {}) }
      continue
    }
    out.push({ type: 'text', text: node.text, ...(marks ? { marks } : {}) })
  }
  return out
}

function hasVisibleText(runs: readonly DocInline[]): boolean {
  // 只有图片的段落也是一段内容，不能当空段丢掉
  return runs.some((node) => node.type === 'image' || (node.type === 'text' && node.text.trim() !== ''))
}

/** 在子树里找第一个指定本地名的元素（`a:blip`、`v:imagedata` 这类隔了几层命名空间的元素）。 */
function findDescendant(el: XmlEl, local: string): XmlEl | undefined {
  for (const node of elementChildren(el)) {
    if (node.local === local) return node
    const deep = findDescendant(node, local)
    if (deep) return deep
  }
  return undefined
}

/** `wp:extent` 的 EMU ÷ 9525 → 显示像素（Word 与 Web 都是 96 dpi）；超出范围就不写。 */
function pixelSize(el: XmlEl, key: 'cx' | 'cy'): number | undefined {
  const raw = attr(findDescendant(el, 'extent'), key)
  if (!raw) return undefined
  const value = Math.round(Number(raw) / 9525)
  return Number.isFinite(value) && value >= DOC_IMAGE_SIZE.min && value <= DOC_IMAGE_SIZE.max ? value : undefined
}

/** `w:drawing` / `w:pict` / `w:object` 里的内嵌位图 → 模型的图片节点；拿不到就给出一句报告用的说明。 */
function drawingImage(el: XmlEl, imp: Importer): { image: Extract<DocInline, { type: 'image' }> } | { dropped: string } {
  const shapeReason = '形状、图表、文本框与链接图片不进模型；原图仍在原始 OOXML 包里'
  // 内嵌图片走 `a:blip/@r:embed`，旧式 VML 图片走 `v:imagedata/@r:id`
  const id = attr(findDescendant(el, 'blip'), 'embed') ?? attr(findDescendant(el, 'imagedata'), 'id')
  if (!id) return { dropped: shapeReason }
  const target = imp.rels.get(id)
  if (!target) return { dropped: shapeReason }
  // 关系表里的目标是相对 `word/` 的路径（`media/image1.png`），归一化成包内路径再取字节
  const part = target.startsWith('/') ? target.slice(1) : `word/${target.replace(/^\.\//, '')}`
  const src = imp.media[part]
  if (!src) return { dropped: '图片字节没读出来（关系表里找不到对应媒体），原图仍在原始 OOXML 包里' }
  if (!DOC_IMAGE_DATA_URL.test(src)) return { dropped: '模型只内嵌 png/jpeg/gif/webp/bmp 位图（SVG 与 EMF 等不内嵌）' }
  if (src.length > DOC_IMAGE_MAX_CHARS) return { dropped: '图片超过单图大小上限（约 4.5 MB），未带进模型' }
  const docPr = findDescendant(el, 'docPr')
  const alt = (attr(docPr, 'descr') ?? '').trim() || undefined
  const width = pixelSize(el, 'cx')
  const height = pixelSize(el, 'cy')
  return {
    image: {
      type: 'image',
      src,
      ...(alt ? { alt: alt.slice(0, 500) } : {}),
      ...(width ? { width } : {}),
      ...(height ? { height } : {}),
    },
  }
}

/* ------------------------------------------------------------------ */
/* 主题配色与样式里的字符格式                                          */
/* ------------------------------------------------------------------ */

/** `word/theme/theme1.xml` 的配色表：`dk1`/`lt1`/`dk2`/`lt2`/`accent1`…`hlink`/`folHlink` → `#RRGGBB`。 */
type ThemeColors = Record<string, string>

/** `w:color/@w:themeColor` 的槽名 → `<a:clrScheme>` 里的子元素名。 */
const THEME_COLOR_SLOTS: Record<string, string> = {
  dark1: 'dk1',
  light1: 'lt1',
  dark2: 'dk2',
  light2: 'lt2',
  text1: 'dk1',
  background1: 'lt1',
  text2: 'dk2',
  background2: 'lt2',
  hyperlink: 'hlink',
  followedhyperlink: 'folHlink',
  accent1: 'accent1',
  accent2: 'accent2',
  accent3: 'accent3',
  accent4: 'accent4',
  accent5: 'accent5',
  accent6: 'accent6',
}

/** 读主题配色方案；缺部件或解析不出来时返回空表（主题色就解析不了，按降级记）。 */
function readThemeColors(themeXml: string | undefined): ThemeColors {
  const out: ThemeColors = {}
  if (!themeXml) return out
  let root: XmlEl
  try {
    root = parseXml(themeXml)
  } catch {
    return out
  }
  const scheme = findDescendant(root, 'clrScheme')
  if (!scheme) return out
  for (const slot of elementChildren(scheme)) {
    // `srgbClr` 是十六进制；`sysClr`（Windows 系统色）带 `lastClr` 缓存值，Word 也按它显示
    const hex = (attr(child(slot, 'srgbClr'), 'val') ?? attr(child(slot, 'sysClr'), 'lastClr') ?? '').trim()
    if (/^[0-9a-f]{6}$/i.test(hex)) out[slot.local] = `#${hex.toUpperCase()}`
  }
  return out
}

/**
 * 按 Word 的口径调明度（在 HSL 的 L 上操作，色相与饱和度不动）：
 * `themeShade` 是压暗（L × v/255），`themeTint` 是往白里提亮（L + (1−L) × v/255）。
 * 例：Office 主题 accent1 `4F81BD` 配 `themeShade="BF"` → `#376092`（Word 缓存的是 `365F91`，四舍五入差 1）。
 */
function shiftLuminance(hex: string, value: number, mode: 'shade' | 'tint'): string {
  const channel = (offset: number): number => Number.parseInt(hex.slice(offset, offset + 2), 16) / 255
  const r = channel(1)
  const g = channel(3)
  const b = channel(5)
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const light = (max + min) / 2
  const delta = max - min
  const saturation = delta === 0 ? 0 : delta / (1 - Math.abs(2 * light - 1))
  let hue = 0
  if (delta !== 0) {
    if (max === r) hue = ((g - b) / delta) % 6
    else if (max === g) hue = (b - r) / delta + 2
    else hue = (r - g) / delta + 4
    hue *= 60
    if (hue < 0) hue += 360
  }
  const next = mode === 'shade' ? light * value : light + (1 - light) * value
  const chroma = (1 - Math.abs(2 * next - 1)) * saturation
  const second = chroma * (1 - Math.abs(((hue / 60) % 2) - 1))
  const base = next - chroma / 2
  const segments: [number, number, number][] = [
    [chroma, second, 0],
    [second, chroma, 0],
    [0, chroma, second],
    [0, second, chroma],
    [second, 0, chroma],
    [chroma, 0, second],
  ]
  const rgb = segments[Math.floor(hue / 60) % 6] ?? [0, 0, 0]
  return `#${rgb
    .map((part) => Math.round((part + base) * 255)
      .toString(16)
      .padStart(2, '0'))
    .join('')
    .toUpperCase()}`
}

/** 把 `w:color` 的主题色（+ `themeShade`/`themeTint`）算成绝对颜色；主题里没有这个槽时返回 undefined。 */
function resolveThemeColor(colorEl: XmlEl, theme: ThemeColors): string | undefined {
  const name = (attr(colorEl, 'themeColor') ?? '').toLowerCase()
  const base = THEME_COLOR_SLOTS[name] ? theme[THEME_COLOR_SLOTS[name] ?? ''] : undefined
  if (!base) return undefined
  const shade = (attr(colorEl, 'themeShade') ?? '').toLowerCase()
  if (/^[0-9a-f]{2}$/.test(shade)) return shiftLuminance(base, Number.parseInt(shade, 16) / 255, 'shade')
  const tint = (attr(colorEl, 'themeTint') ?? '').toLowerCase()
  if (/^[0-9a-f]{2}$/.test(tint)) return shiftLuminance(base, Number.parseInt(tint, 16) / 255, 'tint')
  return base
}

/**
 * 一层字符格式（来自 run 的直接格式，或来自样式表里的 `w:rPr`）。
 * 字段「有值」表示这一层明确写了它：`false` 是显式的关（`<w:b w:val="0"/>`），
 * 应用时要把下层（父样式 / 段落样式 / 字符样式）继承来的同名标记撤掉。
 */
interface RunFormat {
  bold?: boolean
  italic?: boolean
  underline?: boolean
  strike?: boolean
  sup?: boolean
  sub?: boolean
  color?: string
  /** `'none'` 是显式的不高亮，用来撤掉下层继承来的高亮。 */
  highlight?: DocHighlight | 'none'
  size?: number
  font?: string
}

/** 把一层字符格式盖到 marks 上：写的字段覆盖同名旧标记，显式的关直接撤掉。 */
function applyRunFormat(marks: DocMark[], format: RunFormat): void {
  const toggle = (type: 'bold' | 'italic' | 'underline' | 'strike' | 'sup' | 'sub', value: boolean | undefined): void => {
    if (value === undefined) return
    if (value) setMark(marks, { type })
    else dropMark(marks, type)
  }
  toggle('bold', format.bold)
  toggle('italic', format.italic)
  toggle('underline', format.underline)
  toggle('strike', format.strike)
  toggle('sup', format.sup)
  toggle('sub', format.sub)
  if (format.color !== undefined) setMark(marks, { type: 'color', value: format.color })
  if (format.highlight === 'none') dropMark(marks, 'highlight')
  else if (format.highlight !== undefined) setMark(marks, { type: 'highlight', value: format.highlight })
  if (format.size !== undefined) setMark(marks, { type: 'size', value: format.size })
  if (format.font !== undefined) setMark(marks, { type: 'font', value: format.font })
}

/** 换掉同类型的旧标记（后来的更具体，以它为准）。 */
function setMark(marks: DocMark[], mark: DocMark): void {
  const index = marks.findIndex((entry) => entry.type === mark.type)
  if (index >= 0) marks.splice(index, 1)
  marks.push(mark)
}

function dropMark(marks: DocMark[], type: DocMark['type']): void {
  const index = marks.findIndex((entry) => entry.type === type)
  if (index >= 0) marks.splice(index, 1)
}

/**
 * 从一个 `w:rPr` 读出能进模型的字符格式。
 * 传 `report` 时把读不了的项记进转换报告（run 的直接格式）；样式表里读时不传（同一段格式会在很多段上出现，不该逐段报）。
 */
function readRunFormat(rPr: XmlEl | undefined, theme: ThemeColors, report?: ConversionReport): RunFormat {
  const out: RunFormat = {}
  if (!rPr) return out
  const bold = child(rPr, 'b')
  if (bold) out.bold = isOn(bold)
  const italic = child(rPr, 'i')
  if (italic) out.italic = isOn(italic)
  const underline = child(rPr, 'u')
  if (underline) out.underline = isOn(underline)
  const strike = child(rPr, 'strike')
  const doubleStrike = child(rPr, 'dstrike')
  if (strike || doubleStrike) out.strike = isOn(strike) || isOn(doubleStrike)
  // Word 会给普通文字也写 `<w:vertAlign w:val="baseline"/>`，只有上下标才是标记
  const valign = child(rPr, 'vertAlign')
  if (valign) {
    const value = (attr(valign, 'val') ?? '').toLowerCase()
    out.sup = value === 'superscript'
    out.sub = value === 'subscript'
  }
  // 文字颜色：`w:val` 是六位十六进制就是绝对颜色；只有 `themeColor` 的按 theme1.xml 算成绝对颜色
  const colorEl = child(rPr, 'color')
  if (colorEl) {
    const colorVal = attr(colorEl, 'val')
    const themeColor = attr(colorEl, 'themeColor')
    if (colorVal && /^[0-9a-f]{6}$/i.test(colorVal)) {
      out.color = `#${colorVal.toUpperCase()}`
      if (themeColor && report) {
        recordReport(report, '主题色文字', 'preserved', 1, '主题色按文档里的缓存色值落成绝对颜色')
      }
    } else if (themeColor) {
      const resolved = resolveThemeColor(colorEl, theme)
      if (resolved) {
        out.color = resolved
        if (report) recordReport(report, '主题色文字', 'preserved', 1, '主题色按 word/theme/theme1.xml 的配色方案算成绝对颜色')
      } else if (report) {
        recordReport(report, '主题色文字', 'degraded', 1, '颜色跟随 Word 主题，包里没有主题配色时模型只存绝对颜色')
      }
    }
  }
  const highlightVal = attr(child(rPr, 'highlight'), 'val')
  if (highlightVal) {
    if ((DOC_HIGHLIGHTS as readonly string[]).includes(highlightVal)) out.highlight = highlightVal as DocHighlight
    else if (highlightVal === 'none') out.highlight = 'none'
    else if (report) recordReport(report, '文字高亮', 'degraded', 1, `高亮「${highlightVal}」不在模型预设的 15 种颜色里`)
  }
  // 字号：`w:sz` 的单位是半磅；正文默认 11pt 是「默认值」，与 align 的 left 一样不写进模型
  const szRaw = attr(child(rPr, 'sz'), 'val')
  if (szRaw !== undefined) {
    const halfPoints = Number(szRaw)
    if (!Number.isFinite(halfPoints) || halfPoints <= 0) {
      if (report) recordReport(report, '字号', 'degraded', 1, `字号「${szRaw}」无法识别，按正文大小保留`)
    } else if (halfPoints !== DOC_DEFAULT_FONT_SIZE * 2) {
      const size = halfPoints / 2
      if (size >= DOC_SIZE_MIN && size <= DOC_SIZE_MAX && Number.isInteger(size * 2)) out.size = size
      else if (report) recordReport(report, '字号', 'degraded', 1, `字号 ${size}pt 超出模型范围（${DOC_SIZE_MIN}–${DOC_SIZE_MAX} 磅），按正文大小保留`)
    }
  }
  // 字体名：run 自己写了具体字体名才进模型；只写 `w:asciiTheme` 这类主题字体引用、
  // 或就是 Pilot 导出的默认字体时不写标记（渲染层与文档默认字体一致）。
  const fontsEl = child(rPr, 'rFonts')
  if (fontsEl) {
    const face = ['eastAsia', 'ascii', 'hAnsi', 'cs']
      .map((key) => attr(fontsEl, key))
      .find((value): value is string => Boolean(value))
    if (face && face !== FONT_CJK && face !== FONT_LATIN) {
      if (face.length <= DOC_FONT_NAME_MAX && !DOC_FONT_NAME_BAD.test(face)) out.font = face
      else if (report) recordReport(report, '字体名称', 'degraded', 1, `字体名「${face}」无法写入模型（不超过 ${DOC_FONT_NAME_MAX} 字符、不含 ; { } < > 引号）`)
    }
  }
  return out
}

/** 样式表里一个段落/字符样式的字符格式（`basedOn` 链在取用时才合并）。 */
interface StyleFormatInfo {
  base?: string
  format: RunFormat
}

/** 读 `word/styles.xml` 里段落样式与字符样式的 `w:rPr`（颜色、粗细、字号等；字体家族不进模型）。 */
function readStyleFormats(stylesXml: string | undefined, theme: ThemeColors): Map<string, StyleFormatInfo> {
  const out = new Map<string, StyleFormatInfo>()
  if (!stylesXml) return out
  let root: XmlEl
  try {
    root = parseXml(stylesXml)
  } catch {
    return out
  }
  const stylesEl = elementChildren(root)[0]
  if (!stylesEl) return out
  for (const style of elementChildren(stylesEl)) {
    if (style.local !== 'style') continue
    const type = (attr(style, 'type') ?? 'paragraph').toLowerCase()
    if (type !== 'paragraph' && type !== 'character') continue
    const id = attr(style, 'styleId')
    if (!id) continue
    const base = attr(child(style, 'basedOn'), 'val')
    const format = readRunFormat(child(style, 'rPr'), theme)
    // 样式级的字体家族进渲染层（`h1`…`h6` 与正文各用统一字体），只有 run 的直接字体才进模型
    delete format.font
    if (!base && Object.keys(format).length === 0) continue
    out.set(id, { ...(base ? { base } : {}), format })
  }
  return out
}

/** 沿 `basedOn` 链合并样式的字符格式（父样式先、子样式盖上去）；样式表里没有这个样式时返回 undefined。 */
function styleFormatOf(imp: Importer, styleId: string): RunFormat | undefined {
  const chain: string[] = []
  let current: string | undefined = styleId
  for (let depth = 0; current && depth < 8; depth += 1) {
    chain.unshift(current)
    current = imp.styleFormats.get(current)?.base
  }
  if (!imp.styleFormats.has(styleId)) return undefined
  const merged: RunFormat = {}
  for (const id of chain) {
    const info = imp.styleFormats.get(id)
    if (info) Object.assign(merged, info.format)
  }
  return merged
}

/**
 * 段落样式里声明的字符格式 → 交给 `collectInline` 当基准标记（run 自己的直接格式再盖上去）。
 *
 * 标题只取颜色：标题的粗细、字号、斜体由渲染层按层级统一决定（`h1`…`h6`），
 * 但 Word 内置标题样式自带的主题色（默认是蓝的）是文档语义的一部分，不取的话标题在视图里会变黑。
 * 其余样式（引用、题注、用户自定义样式）整套字符格式都继承。
 */
function paragraphStyleMarks(imp: Importer, styleId: string | undefined, isHeading: boolean): DocMark[] {
  if (!styleId) return []
  const format = styleFormatOf(imp, styleId)
  if (!format) return []
  const marks: DocMark[] = []
  applyRunFormat(marks, isHeading ? { color: format.color, highlight: format.highlight } : format)
  if (marks.length > 0) imp.styleInherited += 1
  return marks
}

function collectRun(el: XmlEl, base: DocMark[], out: DocInline[], imp: Importer, inheritSize?: number): void {
  const rPr = child(el, 'rPr')
  const marks: DocMark[] = [...base]
  // 字符样式（`w:rStyle`，Word 的「强调」「强烈引用」这类）的字符格式先盖一层，run 自己的直接格式再盖上去。
  // 超链接的 Hyperlink 字符样式不带进来：链接外观由模型里的 link 标记表达，渲染层统一出样式。
  const rStyle = attr(child(rPr, 'rStyle'), 'val')
  if (rStyle && !/^hyperlink$/i.test(rStyle)) {
    const charStyle = styleFormatOf(imp, rStyle)
    if (charStyle) applyRunFormat(marks, charStyle)
  }
  applyRunFormat(marks, readRunFormat(rPr, imp.theme, imp.report))
  // 字号是「看得见的字符格式」：run 自己写了 `w:sz` 就按它；没写时由段落样式给的（已在 base 里）
  // 或 `styles.xml` 的 docDefaults 给的（`inheritSize`）补上——Word 正文多数靠它定大小，
  // 不继承就只能按视图自己的 15px 排版，和 Word 里看到的大小对不上。
  if (!child(rPr, 'sz') && inheritSize !== undefined && !marks.some((mark) => mark.type === 'size')) {
    setMark(marks, { type: 'size', value: inheritSize })
  }
  if (rPr) {
    // 行内代码：字符样式名带 code，或是等宽字体 + 底纹（我们自己导出的代码就是长这样）
    const monoFont = attr(child(rPr, 'rFonts'), 'ascii') ?? ''
    const isMono = /^(consolas|courier new|menlo|monaco|sfmono-regular|dejavu sans mono)$/i.test(monoFont)
    const code = Boolean((rStyle && /code/i.test(rStyle)) || (isMono && child(rPr, 'shd')))
    if (code) {
      setMark(marks, { type: 'code' })
      // 等宽字体已经是「代码」标记的一部分，不再另背一个字体名
      dropMark(marks, 'font')
    }
    // 非代码 run 上的底纹是字符底纹，模型没有这一项；代码 run 的底纹是代码块标记本身
    if (child(rPr, 'shd') && !code) {
      recordReport(imp.report, '字符底纹', 'degraded', 1, '模型只保留高亮与文字颜色，不保留字符底纹')
    }
    // `w:rFonts` 只带 `w:hint`（中英文提示）时并没有指定字体，不算降级；
    // 具体字体名由 `readRunFormat` 写进 `font` 标记，写不进模型的在那边报降级。
  }
  for (const node of elementChildren(el)) {
    switch (node.local) {
      case 'rPr':
        break
      case 't': {
        const text = textContent(node)
        if (text) out.push({ type: 'text', text, ...(marks.length > 0 ? { marks: [...marks] } : {}) })
        break
      }
      case 'tab':
        out.push({ type: 'text', text: '\t', ...(marks.length > 0 ? { marks: [...marks] } : {}) })
        break
      case 'br':
      case 'cr': {
        const type = attr(node, 'type')
        if (type === 'page') recordReport(imp.report, '分页符', 'dropped', 1, '模型不含页面版式，导出时按内容自然分页')
        else out.push({ type: 'break' })
        break
      }
      case 'noBreakHyphen':
        out.push({ type: 'text', text: '-', ...(marks.length > 0 ? { marks: [...marks] } : {}) })
        break
      case 'softHyphen':
      case 'lastRenderedPageBreak':
        break
      case 'drawing':
      case 'pict':
      case 'object': {
        const pic = drawingImage(node, imp)
        if ('image' in pic) out.push(pic.image)
        else recordReport(imp.report, '图片/图形/嵌入对象', 'dropped', 1, pic.dropped)
        break
      }
      case 'footnoteReference':
        recordReport(imp.report, '脚注', 'dropped', 1, '脚注正文留在原始包里，模型不含脚注')
        break
      case 'endnoteReference':
        recordReport(imp.report, '尾注', 'dropped', 1, '尾注正文留在原始包里，模型不含尾注')
        break
      case 'commentReference':
        recordReport(imp.report, '批注', 'dropped', 1, '批注留在原始包里，模型不含批注')
        break
      case 'fldChar':
        if (attr(node, 'fldCharType') === 'begin') {
          recordReport(imp.report, '域（页码/日期/目录等）', 'degraded', 1, '保留域显示出来的文字，丢掉域指令')
        }
        break
      case 'instrText':
      case 'delText':
        break
      case 'sym':
        recordReport(imp.report, '符号字符（w:sym）', 'dropped', 1)
        break
      default:
        imp.unknown.set(node.local, (imp.unknown.get(node.local) ?? 0) + 1)
    }
  }
}

function collectInline(el: XmlEl, base: DocMark[], out: DocInline[], imp: Importer, inheritSize?: number): void {
  for (const node of elementChildren(el)) {
    switch (node.local) {
      case 'r':
        collectRun(node, base, out, imp, inheritSize)
        break
      case 'hyperlink': {
        const id = attr(node, 'id')
        const target = id ? imp.rels.get(id) : undefined
        const anchor = attr(node, 'anchor')
        if (target && /^(https?:|mailto:)/i.test(target)) {
          collectInline(node, [...base, { type: 'link', href: target }], out, imp, inheritSize)
        } else {
          if (anchor || target) {
            recordReport(imp.report, '文档内跳转（书签链接）', 'degraded', 1, '文字保留，跳转目标不写入模型')
          }
          collectInline(node, base, out, imp, inheritSize)
        }
        break
      }
      case 'ins':
      case 'moveTo':
        recordReport(imp.report, '修订插入内容', 'degraded', 1, '按最终文字保留，修订痕迹本身不进模型')
        collectInline(node, base, out, imp, inheritSize)
        break
      case 'del':
      case 'moveFrom':
        recordReport(imp.report, '修订删除内容', 'dropped', 1, '被删除的文字不带入，原文仍在原始包里')
        break
      case 'smartTag':
      case 'customXml':
      case 'bdo':
      case 'dir':
        collectInline(node, base, out, imp, inheritSize)
        break
      case 'sdt': {
        const content = child(node, 'sdtContent')
        if (content) collectInline(content, base, out, imp, inheritSize)
        break
      }
      case 'fldSimple': {
        recordReport(imp.report, '域（页码/日期/目录等）', 'degraded', 1, '保留域显示出来的文字，丢掉域指令')
        collectInline(node, base, out, imp, inheritSize)
        break
      }
      case 'oMath':
      case 'oMathPara':
        recordReport(imp.report, '公式', 'dropped', 1, '公式原文仍在原始包里，模型不含公式')
        break
      case 'pPr':
      case 'rPr':
      case 'bookmarkStart':
      case 'bookmarkEnd':
      case 'proofErr':
      case 'permStart':
      case 'permEnd':
      case 'commentRangeStart':
      case 'commentRangeEnd':
      case 'sdtPr':
      case 'sdtEndPr':
      case 'moveFromRangeStart':
      case 'moveFromRangeEnd':
      case 'moveToRangeStart':
      case 'moveToRangeEnd':
        break
      default:
        imp.unknown.set(node.local, (imp.unknown.get(node.local) ?? 0) + 1)
    }
  }
}

/* ------------------------------------------------------------------ */
/* 段落、表格                                                          */
/* ------------------------------------------------------------------ */

interface ListInfo {
  numId: string
  depth: number
  ordered: boolean
  format?: DocListFormat
  start: number
}

/** OOXML `numFmt` → 模型里的编号样式；`bullet` 走无序，不在这张表里。 */
const LIST_FORMAT_OF: Record<string, DocListFormat> = {
  decimal: 'decimal',
  lowerLetter: 'lowerLetter',
  upperLetter: 'upperLetter',
  lowerRoman: 'lowerRoman',
  upperRoman: 'upperRoman',
  chineseCounting: 'chineseCounting',
}

/** OOXML `w:jc` → 模型对齐。`left` 是默认值，返回 undefined 让调用方省略。 */
const JC_ALIGN: Record<string, DocAlign> = {
  left: 'left',
  start: 'left',
  center: 'center',
  right: 'right',
  end: 'right',
  both: 'justify',
}

function alignOf(pPr: XmlEl | undefined, imp: Importer): DocAlign | undefined {
  const jc = child(pPr, 'jc')
  if (!jc) return undefined
  const val = attr(jc, 'val') ?? ''
  if (val === '') return undefined
  const align = JC_ALIGN[val]
  if (align) return align === 'left' ? undefined : align
  recordReport(imp.report, '段落对齐（分散对齐等）', 'degraded', 1, `「${val}」不在左/中/右/两端四种里，按默认左对齐保留`)
  return undefined
}

/** 一条缩进属性 → 字数：优先用 `*Chars`（百分之一字），否则用 twip 按字号折算成字。 */
function indentChars(el: XmlEl, charsAttr: string, twipAttr: string, sizePt: number): number | undefined {
  const chars = attr(el, charsAttr)
  if (chars !== undefined && chars !== '') {
    const value = Number(chars)
    if (Number.isFinite(value)) return value / 100
    return undefined
  }
  const twips = attr(el, twipAttr)
  if (twips !== undefined && twips !== '') {
    const value = Number(twips)
    if (Number.isFinite(value) && sizePt > 0) return value / (sizePt * 20)
  }
  return undefined
}

/** 版式里的中性值（写进去和没写一样）：默认排版下这些数就不该进模型，否则往返会多出字段。 */
const FORMAT_NEUTRAL: Record<keyof typeof DOC_FORMAT_LIMITS, number> = {
  firstLineIndent: 0,
  leftIndent: 0,
  lineHeight: 1,
  spaceBefore: 0,
  spaceAfter: 0,
}

/**
 * `w:pPr` 里的 `w:spacing` / `w:ind` → 模型的段落版式（行距倍数、段前后、首行与左缩进）。
 *
 * 列表项的缩进由编号层级决定（导出时 `listIndent` 自己写），Word 也会把层级缩进写进
 * `pPr`；这部分不读进模型，否则同一次缩进会被记两遍，导出时还会写出两个 `w:ind`。
 */
function formatOf(
  pPr: XmlEl | undefined,
  imp: Importer,
  sizePt: number,
  listItem: boolean,
): DocParagraphFormat | undefined {
  if (!pPr) return undefined
  const out: DocParagraphFormat = {}
  const put = (key: keyof typeof DOC_FORMAT_LIMITS, value: number | undefined): void => {
    if (value === undefined || !Number.isFinite(value)) return
    const rounded = Math.round(value * 100) / 100
    const limits = DOC_FORMAT_LIMITS[key]
    if (rounded < limits.min || rounded > limits.max) {
      recordReport(imp.report, '段落版式（行距/缩进）', 'degraded', 1, `${key}=${rounded} 超出模型的 ${limits.min}–${limits.max}，按默认排版`)
      return
    }
    if (rounded === FORMAT_NEUTRAL[key]) return
    out[key] = rounded
  }
  const spacing = child(pPr, 'spacing')
  if (spacing) {
    const before = attr(spacing, 'before')
    if (before !== undefined) put('spaceBefore', Number(before) / 20)
    const after = attr(spacing, 'after')
    if (after !== undefined) put('spaceAfter', Number(after) / 20)
    const line = attr(spacing, 'line')
    if (line !== undefined && line !== '') {
      const rule = (attr(spacing, 'lineRule') ?? 'auto').toLowerCase()
      if (rule === 'auto') put('lineHeight', Number(line) / 240)
      else {
        // 固定值/最小值行距在 HTML 里只能近似，不假贾无损
        recordReport(imp.report, '固定行距（exact/atLeast）', 'degraded', 1, `行距规则「${rule}」不能按倍数表示，按单倍行距保留`)
      }
    }
  }
  if (!listItem) {
    const ind = child(pPr, 'ind')
    if (ind) {
      put('leftIndent', indentChars(ind, 'leftChars', 'left', sizePt))
      const firstLine = indentChars(ind, 'firstLineChars', 'firstLine', sizePt)
      const hanging = indentChars(ind, 'hangingChars', 'hanging', sizePt)
      if (firstLine !== undefined) put('firstLineIndent', firstLine)
      else if (hanging !== undefined) put('firstLineIndent', -hanging)
    }
  }
  // 段落底纹（提示框/引用块底色）：白色与没有底纹看起来一样，不写进模型
  const shd = child(pPr, 'shd')
  if (shd) {
    const fill = (attr(shd, 'fill') ?? '').trim()
    if (/^[0-9A-Fa-f]{6}$/.test(fill) && fill.toUpperCase() !== 'FFFFFF') out.shade = `#${fill.toUpperCase()}`
  }
  // 段落边框（提示框/引用块框线）：只读上/左/下/右四条边，段间线（between）与竖线（bar）如实记降级
  const pBdr = child(pPr, 'pBdr')
  if (pBdr) {
    const borders: DocCellBorders = {}
    for (const edge of ['top', 'left', 'bottom', 'right'] as const) {
      const node = child(pBdr, edge)
      if (!node) continue
      const line = parseBorderLine(node, imp)
      if (line !== 'none') borders[edge] = line
    }
    if (Object.keys(borders).length > 0) out.borders = borders
    if (child(pBdr, 'between') || child(pBdr, 'bar')) {
      recordReport(imp.report, '段落边框（段间线/竖线）', 'degraded', 1, '只保留上/左/下/右四条边框')
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function headingLevelOf(pPr: XmlEl | undefined, imp?: Importer): number | undefined {
  if (!pPr) return undefined
  const style = attr(child(pPr, 'pStyle'), 'val') ?? ''
  if (style) {
    const numbered = /^heading\s*([1-6])$/i.exec(style) ?? /^标题\s*([1-6])$/.exec(style)
    if (numbered?.[1]) return Number(numbered[1])
    if (/^title$/i.test(style)) return 1
    if (/^subtitle$/i.test(style)) return 2
    // 不传 `imp` 时是纯查询（只用来决定要不要继承默认字号），不记样式报表
    if (imp && !/^normal$/i.test(style)) imp.styles.set(style, (imp.styles.get(style) ?? 0) + 1)
  }
  const outline = attr(child(pPr, 'outlineLvl'), 'val')
  if (outline !== undefined && /^[0-9]$/.test(outline)) {
    const level = Number(outline) + 1
    if (level >= 1 && level <= 6) return level
  }
  return undefined
}

function listInfoOf(pPr: XmlEl | undefined, imp: Importer): ListInfo | undefined {
  if (!pPr) return undefined
  let numId: string | undefined
  let rawIlvl: string | undefined
  const numPr = child(pPr, 'numPr')
  if (numPr) {
    numId = attr(child(numPr, 'numId'), 'val')
    rawIlvl = attr(child(numPr, 'ilvl'), 'val')
  }
  if (!numId || numId === '0') {
    // 段落自己没写编号：沿段落样式的 basedOn 链找。python-docx、部分导出器把编号写在
    // 「List Bullet / List Number」这类样式里，不读 styles.xml 的话项目符号直接变成普通段落。
    let style = attr(child(pPr, 'pStyle'), 'val')
    for (let hop = 0; style && hop < 8; hop += 1) {
      const own = imp.styleNum.get(style)
      if (own) {
        numId = own.numId
        rawIlvl = rawIlvl ?? (own.ilvl !== undefined ? String(own.ilvl) : undefined)
        break
      }
      style = imp.styleBase.get(style)
    }
  }
  if (!numId || numId === '0') return undefined
  const rawDepth = Number(rawIlvl ?? '0')
  const depth = Number.isFinite(rawDepth) ? Math.max(0, Math.min(Math.trunc(rawDepth), 8)) : 0
  const levels = imp.numbering.get(numId)
  const level = levels?.get(depth) ?? levels?.get(0)
  const numFmt = level?.format ?? 'decimal'
  const ordered = numFmt !== 'bullet'
  const format = LIST_FORMAT_OF[numFmt]
  if (ordered && !format) {
    recordReport(imp.report, '列表编号样式', 'degraded', 1, `「${numFmt}」不在模型的六种编号样式里，按阿拉伯数字保留`)
  }
  const key = `${numId}:${depth}`
  const next = (imp.counters.get(key) ?? 0) + 1
  imp.counters.set(key, next)
  return {
    numId,
    depth,
    ordered,
    ...(ordered && format && format !== 'decimal' ? { format } : {}),
    // numbering.xml 的起始值 + 同一 num 已发出的编号数：被段落打断后接着数的列表也接得上号
    start: (level?.start ?? 1) + next - 1,
  }
}

interface AnalyzedCell {
  runs: DocInline[]
  colSpan?: number
  vMerge?: 'restart' | 'continue'
  shade?: string
  align?: DocAlign
  vAlign?: DocCellVAlign
  borders?: DocCellBorders
}

function analyzeCell(tc: XmlEl, imp: Importer, header: boolean): AnalyzedCell {
  const tcPr = child(tc, 'tcPr')
  let colSpan: number | undefined
  let vMerge: 'restart' | 'continue' | undefined
  let shade: string | undefined
  let align: DocAlign | undefined
  let vAlign: DocCellVAlign | undefined
  let borders: DocCellBorders | undefined
  if (tcPr) {
    const span = Number(attr(child(tcPr, 'gridSpan'), 'val') ?? '1')
    if (Number.isFinite(span) && span > 1) colSpan = Math.trunc(span)
    const merge = child(tcPr, 'vMerge')
    if (merge) vMerge = attr(merge, 'val') === 'restart' ? 'restart' : 'continue'
    // 底纹进模型（`shade`）；表头默认的浅灰 F2F4F7 由「表头」标记推得出来，不单独存，
    // 否则我们自己导出的文件再导进来会平白多出一份模型差异。
    const shd = child(tcPr, 'shd')
    const fill = (attr(shd, 'fill') ?? '').trim()
    const headerShade = header && fill.toUpperCase() === 'F2F4F7'
    if (/^[0-9A-Fa-f]{6}$/.test(fill) && !headerShade) shade = `#${fill.toUpperCase()}`
    // 单元格自己的四条边（`w:tcBorders`）压过表格同侧的边框：逐边进模型，导出与渲染都按边覆盖；
    // 没写的边沿用表格边框，写了 none/nil 的边记为 'none'（明确压掉）。
    const tcBorders = child(tcPr, 'tcBorders')
    if (tcBorders) {
      const cellBorders: DocCellBorders = {}
      for (const edge of DOC_BORDER_EDGES) {
        const node = child(tcBorders, edge)
        if (!node) continue
        cellBorders[edge] = parseBorderLine(node, imp)
      }
      if (Object.keys(cellBorders).length > 0) borders = cellBorders
    }
    // 垂直对齐：居中/靠下才进模型（顶端对齐是 Word 的默认值，省略）
    const rawVAlign = (attr(child(tcPr, 'vAlign'), 'val') ?? '').toLowerCase()
    if (rawVAlign === 'center' || rawVAlign === 'bottom') vAlign = rawVAlign
  }
  const runs: DocInline[] = []
  let paragraphs = 0
  const nested: DocTableNode[] = []
  const walk = (el: XmlEl): void => {
    for (const node of elementChildren(el)) {
      if (node.local === 'p') {
        const paraRuns: DocInline[] = []
        // 单元格里的段也可能带段落样式（题注、引用等），同样继承样式里的字符格式
        const cellStyle = paragraphStyleMarks(imp, attr(child(child(node, 'pPr'), 'pStyle'), 'val'), false)
        collectInline(node, cellStyle, paraRuns, imp, imp.docSize)
        const normalized = normalizeInline(paraRuns)
        if (hasVisibleText(normalized)) {
          // 首段对齐进模型（中/右/两端）；多段时以第一段为准，其余段对齐丢失
          if (align === undefined) {
            const mapped = JC_ALIGN[attr(child(child(node, 'pPr'), 'jc'), 'val') ?? '']
            if (mapped && mapped !== 'left') align = mapped
          }
          if (paragraphs > 0) runs.push({ type: 'break' })
          runs.push(...normalized)
          paragraphs += 1
        }
      } else if (node.local === 'tbl') {
        nested.push(analyzeTable(node, imp))
      } else if (node.local === 'sdt') {
        const content = child(node, 'sdtContent')
        if (content) walk(content)
      }
    }
  }
  walk(tc)
  if (paragraphs > 1) {
    recordReport(imp.report, '多段落单元格', 'degraded', 1, '单元格内多个段落合并为一段，段间用换行分隔')
  }
  for (const table of nested) {
    recordReport(imp.report, '嵌套表格', 'degraded', 1, '内层表格的文字并入外层单元格，行列结构不再保留')
    for (const row of table.rows) {
      for (const cell of row.cells) {
        if (cell.runs.length === 0) continue
        if (runs.length > 0) runs.push({ type: 'break' })
        runs.push(...cell.runs)
      }
    }
  }
  return {
    runs,
    ...(colSpan ? { colSpan } : {}),
    ...(vMerge ? { vMerge } : {}),
    ...(shade ? { shade } : {}),
    ...(align ? { align } : {}),
    ...(vAlign ? { vAlign } : {}),
    ...(borders ? { borders } : {}),
  }
}

/**
 * OOXML 边框线型 → 模型的四种线型。
 * 复合线型（粗细双线、波浪、浮雕等）按最接近的一种归档，同时在转换报告里记降级。
 */
const BORDER_STYLE_OF: Record<string, DocBorderStyle> = {
  single: 'solid',
  thick: 'solid',
  double: 'double',
  dotted: 'dotted',
  dashed: 'dashed',
  dashsmallgap: 'dashed',
  dotdash: 'dashed',
  dotdotdash: 'dotted',
}

/** 读一条边框边：线型/线宽（`w:sz`，1/8 磅）/线色（`auto` 当黑色）；none/nil 返回 `'none'`。 */
function parseBorderLine(node: XmlEl, imp: Importer): DocBorderLine | 'none' {
  const val = (attr(node, 'val') ?? '').toLowerCase()
  if (val === 'none' || val === 'nil' || val === '') return 'none'
  const style = BORDER_STYLE_OF[val]
  if (!style) recordReport(imp.report, '表格边框线型', 'degraded', 1, `「${val}」按实线保留`)
  const rawWidth = Number(attr(node, 'sz') ?? '0')
  const widthRaw = Number.isFinite(rawWidth) && rawWidth > 0 ? rawWidth / 8 : 0.5
  // 模型线宽是 0.25–6 磅、1/8 磅步进；超范围夹到边界
  const width = Math.min(DOC_BORDER_WIDTH.max, Math.max(DOC_BORDER_WIDTH.min, Math.round(widthRaw * 8) / 8))
  const rawColor = (attr(node, 'color') ?? '').trim()
  const color = /^[0-9A-Fa-f]{6}$/.test(rawColor) ? `#${rawColor.toUpperCase()}` : '#000000'
  return { style: style ?? 'solid', width, color }
}

/**
 * 表格边框：先看直接格式 `w:tblPr/w:tblBorders`，再按 `w:tblStyle` 查 `styles.xml` 的表格样式，
 * 逐边合并（直接格式优先）。`undefined` 表示「不知道」（样式找不到、也没直接格式），
 * 这时渲染层按默认网格画并在报告里记降级；`{}` 表示明确无边框（Word 的普通表格）。
 */
function readTableBorders(tblPr: XmlEl | undefined, imp: Importer): { borders?: DocTableBorders; degraded?: boolean } {
  const explicitEl = child(tblPr, 'tblBorders')
  const styleId = attr(child(tblPr, 'tblStyle'), 'val')
  const style = styleId ? imp.tableStyles.get(styleId) : undefined
  if (style?.conditionalDropped) {
    recordReport(
      imp.report,
      '表格样式（条件格式里的段落版式）',
      'degraded',
      1,
      `表格样式「${styleId}」的条件格式里，段落间距、字体等不进模型；加粗、颜色、底纹与单元格边框已按 w:tblLook 应用到单元格`,
    )
  }
  let merged: DocTableBorders | undefined = style?.borders ? { ...style.borders } : undefined
  if (explicitEl) {
    if (!merged) merged = {}
    for (const side of DOC_BORDER_SIDES) {
      const node = child(explicitEl, side)
      if (!node) continue
      const line = parseBorderLine(node, imp)
      if (line === 'none') delete merged[side]
      else merged[side] = line
    }
    return { borders: merged }
  }
  if (merged) return { borders: merged }
  // 没有直接格式、也没有样式：Word 的默认表格样式（Normal Table）本来就没边框
  if (!styleId) return { borders: {} }
  return { degraded: true }
}

/** styles.xml 里的表格样式：边框与条件格式沿 basedOn 链往上合并。 */
function readTableStyles(stylesXml: string | undefined, theme: ThemeColors): Map<string, TableStyleInfo> {
  const out = new Map<string, TableStyleInfo>()
  if (!stylesXml) return out
  let root: XmlEl
  try {
    root = parseXml(stylesXml)
  } catch {
    return out
  }
  const stylesEl = elementChildren(root)[0]
  if (!stylesEl) return out
  const raw = new Map<string, Partial<TableStyleInfo> & { base?: string }>()
  for (const style of elementChildren(stylesEl)) {
    if (style.local !== 'style') continue
    if ((attr(style, 'type') ?? '') !== 'table') continue
    const id = attr(style, 'styleId')
    if (!id) continue
    const base = attr(child(style, 'basedOn'), 'val')
    raw.set(id, { ...(base ? { base } : {}) })
    const own: Partial<TableStyleInfo> & { base?: string } = raw.get(id)!
    // 平行分带的行/列数（Word 默认 1）
    const rowBand = Number(attr(child(child(style, 'tblPr'), 'tblStyleRowBandSize'), 'val') ?? '')
    const colBand = Number(attr(child(child(style, 'tblPr'), 'tblStyleColBandSize'), 'val') ?? '')
    if (Number.isFinite(rowBand) && rowBand >= 1) own.rowBandSize = Math.min(10, Math.floor(rowBand))
    if (Number.isFinite(colBand) && colBand >= 1) own.colBandSize = Math.min(10, Math.floor(colBand))
    // 条件格式（首行加粗/底纹/边框等）
    for (const node of elementChildren(style)) {
      if (node.local !== 'tblStylePr') continue
      const type = attr(node, 'type')
      if (!type) continue
      if (!TABLE_CONDITION_TYPES.has(type)) {
        own.conditionalDropped = true
        continue
      }
      const condition = readTableCondition(node, theme)
      if (condition.dropped) own.conditionalDropped = true
      if (condition.style) own.conditions = { ...(own.conditions ?? {}), [type]: condition.style }
    }
    const bordersEl = child(child(style, 'tblPr'), 'tblBorders')
    if (!bordersEl) continue
    const borders: DocTableBorders = {}
    for (const side of DOC_BORDER_SIDES) {
      const node = child(bordersEl, side)
      if (!node) continue
      // 样式表解析阶段不报降级（还没拿到 imp），未知线型按实线归档，真遇到时导正文会再记
      const line = readBorderLineForStyle(node)
      if (line) borders[side] = line
    }
    if (Object.keys(borders).length > 0) own.borders = borders
  }
  // basedOn 链最多走 8 层，防止环；子样式覆盖父样式（边框按边、条件格式按类型、条件里再按字段）
  for (const id of raw.keys()) {
    let borders: DocTableBorders | undefined
    let conditions: Record<string, TableConditionStyle> | undefined
    let rowBandSize: number | undefined
    let colBandSize: number | undefined
    let conditionalDropped = false
    let cur: string | undefined = id
    for (let depth = 0; cur && depth < 8; depth += 1) {
      const info: (Partial<TableStyleInfo> & { base?: string }) | undefined = raw.get(cur)
      if (!info) break
      if (info.borders) borders = borders ? { ...info.borders, ...borders } : info.borders
      if (info.conditions) {
        const merged: Record<string, TableConditionStyle> = { ...(conditions ?? {}) }
        for (const [type, style] of Object.entries(info.conditions)) {
          const parent = conditions?.[type]
          merged[type] = parent
            ? {
              ...parent,
              ...style,
              ...(parent.borders || style.borders ? { borders: { ...(parent.borders ?? {}), ...(style.borders ?? {}) } } : {}),
            }
            : style
        }
        conditions = merged
      }
      if (info.rowBandSize !== undefined) rowBandSize = rowBandSize ?? info.rowBandSize
      if (info.colBandSize !== undefined) colBandSize = colBandSize ?? info.colBandSize
      if (info.conditionalDropped) conditionalDropped = true
      cur = info.base
    }
    out.set(id, {
      ...(borders ? { borders } : {}),
      ...(conditions ? { conditions } : {}),
      ...(rowBandSize !== undefined ? { rowBandSize } : {}),
      ...(colBandSize !== undefined ? { colBandSize } : {}),
      ...(conditionalDropped ? { conditionalDropped: true } : {}),
    })
  }
  return out
}

/**
 * 读一个 `w:tblStylePr`（首行/首列/隔行等的条件格式）：
 * 字符格式取加粗/斜体/颜色（字体不进模型）、单元格取底纹填充与四边边框；段落间距不计，标成 `dropped`。
 */
function readTableCondition(node: XmlEl, theme: ThemeColors): { style?: TableConditionStyle; dropped?: boolean } {
  const out: TableConditionStyle = {}
  let dropped = false
  const pPr = child(node, 'pPr')
  if (pPr && elementChildren(pPr).length > 0) dropped = true
  const rPr = child(node, 'rPr')
  if (rPr) {
    const format = readRunFormat(rPr, theme)
    if (format.bold !== undefined) out.bold = format.bold
    if (format.italic !== undefined) out.italic = format.italic
    if (format.color !== undefined) out.color = format.color
    // 其余字符格式（字体、下划线、字号…）不进模型的表格条件格式
    if (['underline', 'strike', 'sup', 'sub', 'highlight', 'size'].some((key) => format[key as keyof RunFormat] !== undefined)) dropped = true
    const fonts = child(rPr, 'rFonts')
    if (fonts && ['ascii', 'hAnsi', 'eastAsia', 'cs'].some((key) => Boolean(attr(fonts, key)))) dropped = true
  }
  const tcPr = child(node, 'tcPr')
  const fill = (attr(child(tcPr, 'shd'), 'fill') ?? '').trim()
  if (/^[0-9a-f]{6}$/i.test(fill)) out.shading = `#${fill.toUpperCase()}`
  else if (fill && fill.toLowerCase() !== 'auto') dropped = true
  const tcBorders = child(tcPr, 'tcBorders')
  if (tcBorders) {
    const borders: DocCellBorders = {}
    for (const edge of DOC_BORDER_EDGES) {
      const line = child(tcBorders, edge)
      if (!line) continue
      const value = (attr(line, 'val') ?? '').toLowerCase()
      if (value === 'nil' || value === 'none' || value === '') borders[edge] = 'none'
      else {
        const parsed = readBorderLineForStyle(line)
        if (parsed) borders[edge] = parsed
      }
    }
    if (Object.keys(borders).length > 0) out.borders = borders
  }
  const tblPr = child(node, 'tblPr')
  if (tblPr && elementChildren(tblPr).length > 0) dropped = true
  return {
    ...(Object.keys(out).length > 0 ? { style: out } : {}),
    ...(dropped ? { dropped: true } : {}),
  }
}

/** `w:tblLook`：Word 的「表格样式选项」勾选（首行/末行/首列/末列/隔行底纹）。 */
interface TableLook {
  firstRow: boolean
  lastRow: boolean
  firstColumn: boolean
  lastColumn: boolean
  noHBand: boolean
  noVBand: boolean
}

function readTableLook(tblPr: XmlEl | undefined): TableLook {
  const el = child(tblPr, 'tblLook')
  // 新写法把选项写成属性（firstRow="1"），老写法塞进 `w:val` 的位掩码
  const legacy = Number.parseInt(attr(el, 'val') ?? '', 16)
  const flag = (name: string, bit: number): boolean => {
    if (!el) return false
    const raw = attr(el, name)
    if (raw !== undefined) return raw === '1' || raw.toLowerCase() === 'true'
    return Number.isFinite(legacy) ? (legacy & bit) !== 0 : false
  }
  return {
    firstRow: flag('firstRow', 0x0020),
    lastRow: flag('lastRow', 0x0040),
    firstColumn: flag('firstColumn', 0x0080),
    lastColumn: flag('lastColumn', 0x0100),
    noHBand: flag('noHBand', 0x0200),
    noVBand: flag('noVBand', 0x0400),
  }
}

/** 把一条条件格式盖到一个单元格上；返回是否真的改了东西。 */
function applyConditionToCell(cell: DocTableCell, condition: TableConditionStyle): boolean {
  let changed = false
  if (condition.bold || condition.italic || condition.color) {
    cell.runs = cell.runs.map((node): DocInline => {
      if (node.type !== 'text') return node
      const marks = [...(node.marks ?? [])]
      if (condition.bold) setMark(marks, { type: 'bold' })
      if (condition.italic) setMark(marks, { type: 'italic' })
      if (condition.color) setMark(marks, { type: 'color', value: condition.color })
      return { type: 'text', text: node.text, ...(marks.length > 0 ? { marks: orderMarks(marks) } : {}) }
    })
    changed = true
  }
  // 单元格自己的直接底纹与边框优先，条件格式只补空缺的边
  if (condition.shading && !cell.shade) {
    cell.shade = condition.shading
    changed = true
  }
  if (condition.borders) {
    const merged: DocCellBorders = { ...(cell.borders ?? {}) }
    for (const edge of DOC_BORDER_EDGES) {
      const line = condition.borders[edge]
      if (line !== undefined && merged[edge] === undefined) merged[edge] = line
    }
    cell.borders = merged
    changed = true
  }
  return changed
}

/** 标记按模型约定的顺序排（与 `MARK_ORDER`/`canonicalMarks` 一致），往返才是同一个模型。 */
function orderMarks(marks: readonly DocMark[]): DocMark[] {
  return [...marks].sort((a, b) => MARK_ORDER.indexOf(a.type) - MARK_ORDER.indexOf(b.type))
}

/**
 * 把表格样式的条件格式按 `w:tblLook` 的选择盖到单元格上，返回改动的单元格数。
 * 应用顺序照 ECMA-376：整表 → 纵向分带 → 横向分带 → 首列/末列 → 首行/末行，后盖的赢。
 */
function applyTableConditions(rows: DocTableRow[], style: TableStyleInfo | undefined, look: TableLook): number {
  const conditions = style?.conditions
  if (!conditions || rows.length === 0) return 0
  const rowBandSize = style?.rowBandSize ?? 1
  const colBandSize = style?.colBandSize ?? 1
  const rowCount = rows.length
  const columnCount = Math.max(0, ...rows.map((row) => row.cells.reduce((sum, cell) => sum + (cell.colSpan ?? 1), 0)))
  if (columnCount === 0) return 0
  // 首行/首列被条件格式占用后，分带从它们后面开始（Word 的「表格样式选项」就是这么排的）
  const rowStart = look.firstRow ? 1 : 0
  const rowEnd = rowCount - (look.lastRow ? 1 : 0)
  const colStart = look.firstColumn ? 1 : 0
  const colEnd = columnCount - (look.lastColumn ? 1 : 0)
  let changed = 0
  for (const [rowIndex, row] of rows.entries()) {
    let column = 0
    for (const cell of row.cells) {
      const index = column
      const span = cell.colSpan ?? 1
      column += span
      const types: string[] = ['wholeTable']
      if (!look.noVBand && index >= colStart && index < colEnd) {
        const band = Math.floor((index - colStart) / colBandSize)
        types.push(band % 2 === 0 ? 'band1Vert' : 'band2Vert')
      }
      if (!look.noHBand && rowIndex >= rowStart && rowIndex < rowEnd) {
        const band = Math.floor((rowIndex - rowStart) / rowBandSize)
        types.push(band % 2 === 0 ? 'band1Horz' : 'band2Horz')
      }
      if (look.firstColumn && index === 0) types.push('firstCol')
      if (look.lastColumn && index + span >= columnCount) types.push('lastCol')
      if (look.firstRow && rowIndex === 0) types.push('firstRow')
      if (look.lastRow && rowIndex === rowCount - 1) types.push('lastRow')
      let touched = false
      for (const type of types) {
        const condition = conditions[type]
        if (condition && applyConditionToCell(cell, condition)) touched = true
      }
      if (touched) changed += 1
    }
  }
  return changed
}

/** 样式表里的边框边（没有 imp，不记降级）：none/nil 返回 undefined（由样式表描述无边框）。 */
function readBorderLineForStyle(node: XmlEl): DocBorderLine | undefined {
  const val = (attr(node, 'val') ?? '').toLowerCase()
  if (val === 'none' || val === 'nil' || val === '') return undefined
  const rawWidth = Number(attr(node, 'sz') ?? '0')
  const widthRaw = Number.isFinite(rawWidth) && rawWidth > 0 ? rawWidth / 8 : 0.5
  const width = Math.min(DOC_BORDER_WIDTH.max, Math.max(DOC_BORDER_WIDTH.min, Math.round(widthRaw * 8) / 8))
  const rawColor = (attr(node, 'color') ?? '').trim()
  const color = /^[0-9A-Fa-f]{6}$/.test(rawColor) ? `#${rawColor.toUpperCase()}` : '#000000'
  return { style: BORDER_STYLE_OF[val] ?? 'solid', width, color }
}

/**
 * 表格列宽：`w:tblGrid/w:gridCol/@w:w`（twip）→ 百分比（一位小数，总和恰好 100）。
 * `widths` 有值时写进模型；`degraded` 表示表网格存在但用不了（列数对不上/宽度非法），
 * 两者都没值时表示没有表网格或本来等宽——都属于「按均分渲染」，不报降级。
 */
function gridWidths(tbl: XmlEl, columns: number): { widths?: number[]; degraded?: boolean } {
  const grid = child(tbl, 'tblGrid')
  if (!grid) return {}
  const raw = elementChildren(grid)
    .filter((node) => node.local === 'gridCol')
    .map((node) => Number(attr(node, 'w') ?? '0'))
  const total = raw.reduce((sum, value) => sum + value, 0)
  if (raw.length !== columns || raw.some((value) => !Number.isFinite(value) || value <= 0) || total <= 0) {
    return { degraded: true }
  }
  const percents = raw.map((value) => Math.round((value / total) * 1000) / 10)
  // 四舍五入会让总和偏离 100：把差额补给最大的一列，保证再导出/再导入时数值稳定
  let largest = 0
  for (let col = 1; col < percents.length; col += 1) if ((percents[col] ?? 0) > (percents[largest] ?? 0)) largest = col
  const drift = 100 - percents.reduce((sum, value) => sum + value, 0)
  percents[largest] = Math.round(((percents[largest] ?? 0) + drift) * 10) / 10
  // 等宽不写：渲染层本来就按列均分，写进去只会让往返多出一份等价字段
  if (Math.max(...percents) - Math.min(...percents) <= 0.1) return {}
  return { widths: percents }
}

function analyzeTable(tbl: XmlEl, imp: Importer): DocTableNode {
  const rows: DocTableRow[] = []
  // 进行中的纵向合并：起始列 → 起始单元格。下一行的续格（`w:vMerge` 无 restart）只给它的
  // rowSpan 加一，续格本身不进模型——模型里一格就是一条带 rowSpan 的单元格。
  let open = new Map<number, DocTableCell>()
  const addRow = (tr: XmlEl): void => {
    const header = isOn(child(child(tr, 'trPr'), 'tblHeader'))
    const cells: DocTableCell[] = []
    const next = new Map<number, DocTableCell>()
    let col = 0
    const visit = (el: XmlEl): void => {
      for (const node of elementChildren(el)) {
        if (node.local === 'tc') {
          const raw = analyzeCell(node, imp, header)
          if (raw.vMerge === 'continue') {
            const target = open.get(col)
            if (target) {
              target.rowSpan = (target.rowSpan ?? 1) + 1
              next.set(col, target)
            } else {
              recordReport(imp.report, '纵向合并（缺少起始格）', 'degraded', 1, '续行找不到合并起始格，按普通空单元格保留')
              cells.push({ runs: raw.runs })
            }
          } else {
            const cell: DocTableCell = {
              runs: raw.runs,
              ...(raw.colSpan ? { colSpan: raw.colSpan } : {}),
              ...(raw.shade ? { shade: raw.shade } : {}),
              ...(raw.align ? { align: raw.align } : {}),
              ...(raw.vAlign ? { vAlign: raw.vAlign } : {}),
              ...(raw.borders ? { borders: raw.borders } : {}),
            }
            if (raw.vMerge === 'restart') next.set(col, cell)
            cells.push(cell)
          }
          col += raw.colSpan ?? 1
        } else if (node.local === 'sdt') {
          const content = child(node, 'sdtContent')
          if (content) visit(content)
        }
      }
    }
    visit(tr)
    open = next
    rows.push({ ...(header ? { header: true } : {}), cells })
  }
  const walk = (el: XmlEl): void => {
    for (const node of elementChildren(el)) {
      if (node.local === 'tr') addRow(node)
      else if (node.local === 'sdt') {
        const content = child(node, 'sdtContent')
        if (content) walk(content)
      }
    }
  }
  walk(tbl)
  const tblPr = child(tbl, 'tblPr')
  // 表格边框进模型（逐边线型/线宽/线色）；样式找不到又没直接格式时由渲染层按默认网格画，记降级
  const borderInfo = readTableBorders(tblPr, imp)
  if (borderInfo.degraded) {
    recordReport(imp.report, '表格边框', 'degraded', 1, '按 w:tblStyle 的表格样式未在 styles.xml 里找到，边框改由渲染层按默认网格画')
  }
  // 表格样式里的条件格式（首行加粗/底纹、首列加粗、隔行底纹等）按 w:tblLook 的选择盖到单元格上
  const styleId = attr(child(tblPr, 'tblStyle'), 'val')
  const tableStyle = styleId ? imp.tableStyles.get(styleId) : undefined
  const conditioned = applyTableConditions(rows, tableStyle, readTableLook(tblPr))
  if (conditioned > 0) {
    recordReport(
      imp.report,
      '表格样式条件格式（首行/首列加粗、底纹、单元格边框）',
      'preserved',
      conditioned,
      '按 w:tblLook 的选择应用到对应单元格，单元格自己的直接格式优先',
    )
  }
  // 表格级底纹（整张表的底色）没有模型字段；单元格级底纹已进模型
  if (child(tblPr, 'shd')) {
    recordReport(imp.report, '表格底纹', 'degraded', 1, '整张表的底色不进模型，只保留单元格级底纹')
  }
  // 列宽：按最宽的一行数出列数（横向合并按 colSpan 计），只取列数一致的 tblGrid
  const columns = Math.max(0, ...rows.map((row) => row.cells.reduce((sum, cell) => sum + (cell.colSpan ?? 1), 0)))
  const widths = columns > 0 ? gridWidths(tbl, columns) : {}
  if (widths.widths) recordReport(imp.report, '表格列宽', 'preserved', 1, '按表网格换算成百分比列宽')
  else if (widths.degraded) {
    recordReport(imp.report, '表格列宽', 'degraded', 1, '表网格列数与实际列数不一致，改由渲染层按内容均分')
  }
  return {
    id: nextId(imp, 't'),
    type: 'table',
    rows,
    ...(widths.widths ? { widths: widths.widths } : {}),
    ...(borderInfo.borders !== undefined ? { borders: borderInfo.borders } : {}),
  }
}

/* ------------------------------------------------------------------ */
/* 正文装配                                                            */
/* ------------------------------------------------------------------ */

type Entry =
  | { kind: 'block'; node: DocBlockNode }
  | { kind: 'item'; list: ListInfo; runs: DocInline[]; align?: DocAlign; format?: DocParagraphFormat }
  /** 空段落：先记下来，整篇扫完再折算成相邻段落的段前/段后间距（见 foldBlankLines）。 */
  | { kind: 'blank'; sizePt: number; lineHeight?: number }

function collectEntries(container: XmlEl, imp: Importer, out: Entry[]): void {
  const children = elementChildren(container)
  for (const [index, node] of children.entries()) {
    switch (node.local) {
      case 'p': {
        const pPr = child(node, 'pPr')
        if (pPr) {
          // 缩进、行距、底纹与边框都已进模型（formatOf），剩下的跨页控制/制表位没有模型字段，如实记降级
          const decoration = ['keepNext', 'keepLines', 'pageBreakBefore', 'framePr', 'tabs']
          if (decoration.some((name) => child(pPr, name))) {
            recordReport(imp.report, '段落装饰（跨页控制/制表位）', 'degraded', 1, '只保留文字、对齐、缩进、行距、底纹与边框')
          }
        }
        const runs: DocInline[] = []
        // 标题的字号由渲染层按层级统一决定，不继承文档默认字号（否则 H1 会被压成正文大小）；
        // 正文、列表、表格单元格继承 docDefaults 的字号，Word 里看到多大、视图里就多大。
        const isHeading = headingLevelOf(pPr) !== undefined
        const styleMarks = paragraphStyleMarks(imp, attr(child(pPr, 'pStyle'), 'val'), isHeading)
        collectInline(node, styleMarks, runs, imp, isHeading ? undefined : imp.docSize)
        const normalized = normalizeInline(runs)
        const align = alignOf(pPr, imp)
        const list = listInfoOf(pPr, imp)
        const format = formatOf(
          pPr,
          imp,
          // 字符→twip 的折算要按段落的字号；标题的字号不继续模型，用正文字号近似
          isHeading ? DOC_DEFAULT_FONT_SIZE : imp.docSize ?? DOC_DEFAULT_FONT_SIZE,
          Boolean(list),
        )
        if (list) {
          out.push({ kind: 'item', list, runs: normalized, ...(align ? { align } : {}), ...(format ? { format } : {}) })
          break
        }
        if (!hasVisibleText(normalized)) {
          // 紧跟在表格后面、且下一块也是表格或已到正文末尾：这是 OOXML 的结构垫片（相邻表格要隔开、
          // 正文不能以表格结尾），不是内容；紧跟表格但后面还有正文的空段落是真留白，照样记降级。
          // 本项目导出的文件也靠这条判定做到往返不漂。
          const previous = out[out.length - 1]
          // 跳过节属性/书签这些不占正文位置的兄弟节点再看「下一块是什么」
          const next = children
            .slice(index + 1)
            .find((sibling) => !['sectPr', 'bookmarkStart', 'bookmarkEnd', 'proofErr'].includes(sibling.local))
          const afterTable = previous?.kind === 'block' && previous.node.type === 'table'
          const spacer = afterTable && (next === undefined || next.local === 'tbl')
          if (!spacer) {
            // 真空段：记下垂一行的高度，整篇扫完再折算成相邻段落的段间距
            const spacing = child(pPr, 'spacing')
            const line = attr(spacing, 'line')
            const rule = (attr(spacing, 'lineRule') ?? 'auto').toLowerCase()
            const ratio = line ? Number(line) / 240 : NaN
            const lineHeight = rule === 'auto' && Number.isFinite(ratio) && ratio >= 0.5 && ratio <= 10 ? ratio : undefined
            out.push({
              kind: 'blank',
              sizePt: isHeading ? DOC_DEFAULT_FONT_SIZE : imp.docSize ?? DOC_DEFAULT_FONT_SIZE,
              ...(lineHeight !== undefined ? { lineHeight } : {}),
            })
          }
          break
        }
        const heading = headingLevelOf(pPr, imp)
        if (heading !== undefined) {
          out.push({
            kind: 'block',
            node: {
              id: nextId(imp, 'h'),
              type: 'heading',
              level: Math.min(heading, 6) as 1 | 2 | 3 | 4 | 5 | 6,
              runs: normalized,
              ...(align ? { align } : {}),
              ...(format ? { format } : {}),
            },
          })
        } else {
          out.push({
            kind: 'block',
            node: {
              id: nextId(imp, 'p'),
              type: 'paragraph',
              runs: normalized,
              ...(align ? { align } : {}),
              ...(format ? { format } : {}),
            },
          })
        }
        break
      }
      case 'tbl':
        out.push({ kind: 'block', node: analyzeTable(node, imp) })
        break
      case 'sdt': {
        const content = child(node, 'sdtContent')
        recordReport(imp.report, '内容控件（目录/文本框等）', 'degraded', 1, '只保留控件里的段落文字')
        if (content) collectEntries(content, imp, out)
        break
      }
      case 'sectPr':
      case 'bookmarkStart':
      case 'bookmarkEnd':
        break
      default:
        imp.unknown.set(node.local, (imp.unknown.get(node.local) ?? 0) + 1)
    }
  }
}

/**
 * 空段落 → 段间距：Word 里一个空段落就是一段空白行，直接丢掉可看见的空白就少一行。
 * 折算成相邻段落的行高（字号 × 1.3 × 行距倍数）加到前一段的段后（或后一段的段前），
 * 不往模型里塞无意义的空节点；前后都没有可承接的段落时才如实记「空段落」未带入。
 */
function foldBlankLines(entries: readonly Entry[], imp: Importer): Entry[] {
  if (!entries.some((entry) => entry.kind === 'blank')) return [...entries]
  const out: Entry[] = []
  let index = 0
  while (index < entries.length) {
    const entry = entries[index]
    if (!entry || entry.kind !== 'blank') {
      if (entry) out.push(entry)
      index += 1
      continue
    }
    let count = 0
    let points = 0
    while (index < entries.length) {
      const blank = entries[index]
      if (!blank || blank.kind !== 'blank') break
      count += 1
      points += Math.round(blank.sizePt * 1.3 * (blank.lineHeight ?? 1) * 100) / 100
      index += 1
    }
    const prev = out[out.length - 1]
    const next = entries.slice(index).find((item) => item.kind !== 'blank')
    const cap = DOC_FORMAT_LIMITS.spaceAfter.max
    const merge = (format: DocParagraphFormat | undefined, key: 'spaceAfter' | 'spaceBefore'): DocParagraphFormat => ({
      ...(format ?? {}),
      [key]: Math.min(cap, Math.round(((format?.[key] ?? 0) + points) * 100) / 100),
    })
    let placed = false
    if (prev?.kind === 'item') {
      prev.format = merge(prev.format, 'spaceAfter')
      placed = true
    } else if (prev?.kind === 'block' && (prev.node.type === 'paragraph' || prev.node.type === 'heading')) {
      prev.node.format = merge(prev.node.format, 'spaceAfter')
      placed = true
    } else if (next?.kind === 'item') {
      next.format = merge(next.format, 'spaceBefore')
      placed = true
    } else if (next?.kind === 'block' && (next.node.type === 'paragraph' || next.node.type === 'heading')) {
      next.node.format = merge(next.node.format, 'spaceBefore')
      placed = true
    }
    if (placed) {
      recordReport(imp.report, '空段落（折算为段间距）', 'preserved', count, '空段落按一行高度并入相邻段落的段前/段后间距')
    } else {
      recordReport(imp.report, '空段落', 'dropped', count, '空段落只表示段间距，前后没有可承接的段落，不写入模型')
    }
  }
  return out
}

interface ListFrame {
  numId: string
  depth: number
  node: Extract<DocBlockNode, { type: 'list' }>
}

/** 把扁平条目组装成嵌套列表：同 numId 同层级续项，更深一层挂到上一项里。 */
function assembleBlocks(entries: readonly Entry[], imp: Importer): DocBlockNode[] {
  const out: DocBlockNode[] = []
  const stack: ListFrame[] = []
  for (const entry of entries) {
    if (entry.kind === 'blank') continue
    if (entry.kind === 'block') {
      stack.length = 0
      out.push(entry.node)
      continue
    }
    while (stack.length > 0) {
      const top = stack[stack.length - 1]
      if (!top) break
      if (top.depth > entry.list.depth || (top.depth === entry.list.depth && top.numId !== entry.list.numId)) stack.pop()
      else break
    }
    const top = stack[stack.length - 1]
    const item: DocListItem = {
      id: nextId(imp, 'li'),
      blocks: [
        {
          id: nextId(imp, 'p'),
          type: 'paragraph',
          runs: entry.runs,
          ...(entry.align ? { align: entry.align } : {}),
          ...(entry.format ? { format: entry.format } : {}),
        },
      ],
    }
    if (top && top.depth === entry.list.depth && top.numId === entry.list.numId) {
      top.node.items.push(item)
      continue
    }
    const node: Extract<DocBlockNode, { type: 'list' }> = {
      id: nextId(imp, 'l'),
      type: 'list',
      ordered: entry.list.ordered,
      ...(entry.list.ordered && entry.list.start > 1 ? { start: entry.list.start } : {}),
      ...(entry.list.ordered && entry.list.format ? { format: entry.list.format } : {}),
      items: [item],
    }
    if (top && entry.list.depth > top.depth) {
      const parent = top.node.items[top.node.items.length - 1]
      if (parent) parent.blocks.push(node)
      else out.push(node)
    } else {
      out.push(node)
    }
    stack.push({ numId: entry.list.numId, depth: entry.list.depth, node })
  }
  return out
}

/* ------------------------------------------------------------------ */
/* 入口                                                                */
/* ------------------------------------------------------------------ */

/**
 * 解析一份 DOCX 的正文部件，产出模型 + 转换报告。
 *
 * `extraParts` 是包里除正文外的部件名（可选）：用来报告「正文没引用但包里
 * 确实有的页眉页脚与媒体文件」，这些内容不进入模型，用户需要知道。
 */
/**
 * 读 `styles.xml` 里的文档默认字符属性（docDefaults）。Word 的正文常常靠它定字号，
 * run 上并不写 `w:sz`；不读它，预览的字号就和 Word 对不上。
 *
 * 只读字号与字体名这两项：段落样式自己的继承链（标题字号、缩进、主题色）不进模型，
 * 那是渲染层按语义统一决定的部分。
 */
function readDocDefaults(stylesXml: string | undefined): { size?: number; font?: string } {
  if (!stylesXml) return {}
  let root: XmlEl
  try {
    root = parseXml(stylesXml)
  } catch {
    return {}
  }
  // parseXml 的返回值是 `#root` 包装层，真正的 `<w:styles>` 是它的第一个元素子节点
  const stylesEl = elementChildren(root)[0]
  const rPr = child(child(child(stylesEl, 'docDefaults'), 'rPrDefault'), 'rPr')
  if (!rPr) return {}
  const out: { size?: number; font?: string } = {}
  const halfPoints = Number(attr(child(rPr, 'sz'), 'val') ?? '')
  if (Number.isFinite(halfPoints) && halfPoints > 0) {
    const size = halfPoints / 2
    // 与 run 上同一个口径：正文 11pt 是默认值，不写进模型
    if (size !== DOC_DEFAULT_FONT_SIZE && size >= DOC_SIZE_MIN && size <= DOC_SIZE_MAX && Number.isInteger(size * 2)) {
      out.size = size
    }
  }
  const fonts = child(rPr, 'rFonts')
  const font = fonts
    ? ['eastAsia', 'ascii', 'hAnsi', 'cs']
        .map((key) => attr(fonts, key))
        .find((value): value is string => Boolean(value))
    : undefined
  // Pilot 自己导出的默认字体（Segoe UI / Microsoft YaHei）：读到它不算降级，导出再导入本来就是这个字体
  if (font && font !== FONT_CJK && font !== FONT_LATIN) out.font = font
  return out
}

/**
 * 读 `styles.xml` 里段落样式声明的编号与 `basedOn` 链。
 *
 * 编号不总写在段落上：`List Bullet` / `List Number` 这类样式把 `w:numPr` 写在样式
 * 定义里，段落只写 `w:pStyle`。不读它，这种文档导进来就成了一堆普通段落——
 * 项目符号与编号在可见层直接消失。
 */
function readStyleNumbering(stylesXml: string | undefined): {
  num: Map<string, { numId: string; ilvl?: number }>
  base: Map<string, string>
} {
  const num = new Map<string, { numId: string; ilvl?: number }>()
  const base = new Map<string, string>()
  if (!stylesXml) return { num, base }
  let root: XmlEl
  try {
    root = parseXml(stylesXml)
  } catch {
    return { num, base }
  }
  const stylesEl = elementChildren(root)[0]
  if (!stylesEl) return { num, base }
  for (const style of elementChildren(stylesEl)) {
    if (style.local !== 'style') continue
    if ((attr(style, 'type') ?? 'paragraph') !== 'paragraph') continue
    const id = attr(style, 'styleId')
    if (!id) continue
    const basedOn = attr(child(style, 'basedOn'), 'val')
    if (basedOn) base.set(id, basedOn)
    const numPr = child(child(style, 'pPr'), 'numPr')
    if (!numPr) continue
    const numId = attr(child(numPr, 'numId'), 'val')
    if (!numId || numId === '0') continue
    const ilvlRaw = attr(child(numPr, 'ilvl'), 'val')
    const ilvl = ilvlRaw !== undefined && Number.isFinite(Number(ilvlRaw)) ? Math.max(0, Math.trunc(Number(ilvlRaw))) : undefined
    num.set(id, { numId, ...(ilvl !== undefined ? { ilvl } : {}) })
  }
  return { num, base }
}

export function importDocxXml(parts: DocxParts, options: { title?: string } = {}): ImportedDocx {
  const report = createReport({ direction: 'import', sourceFormat: 'docx', targetFormat: 'model' })
  const defaults = readDocDefaults(parts.styles)
  const styles = readStyleNumbering(parts.styles)
  const theme = readThemeColors(parts.theme)
  const imp: Importer = {
    report,
    rels: readRels(parts.rels),
    numbering: readNumbering(parts.numbering),
    counters: new Map(),
    unknown: new Map(),
    styles: new Map(),
    styleNum: styles.num,
    styleBase: styles.base,
    theme,
    styleFormats: readStyleFormats(parts.styles, theme),
    styleInherited: 0,
    tableStyles: readTableStyles(parts.styles, theme),
    media: parts.media ?? {},
    ...(defaults.size !== undefined ? { docSize: defaults.size } : {}),
    seq: { value: 0 },
  }
  const root = parseXml(parts.document)
  const body = child(root, 'body') ?? child(elementChildren(root)[0], 'body') ?? root
  const entries: Entry[] = []
  collectEntries(body, imp, entries)
  // 文档默认字体不进模型（字体家族由渲染层统一决定），但要明说，不能默默换成视图自己的字体
  if (defaults.font) {
    recordReport(report, '字体名称', 'degraded', 1, `文档默认字体「${defaults.font}」不写入模型，由渲染层统一排版`)
  }
  const blocks = assembleBlocks(foldBlankLines(entries, imp), imp)
  const document: DocDocument = {
    ...createDocument({ format: 'docx' }, options.title),
    version: DOC_MODEL_VERSION,
    blocks,
  }

  // 无损项按模型实际落下来的东西统计，而不是按输入估计
  const tally = {
    paragraphs: 0,
    headings: 0,
    lists: 0,
    listItems: 0,
    tables: 0,
    tableRows: 0,
    mergedCells: 0,
    tableBorders: 0,
    cellBorders: 0,
    cellVAlign: 0,
    align: 0,
    format: 0,
    paragraphShades: 0,
    paragraphBorders: 0,
    images: 0,
    breaks: 0,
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
    font: 0,
    links: 0,
  }
  // 列表项里的段落算在「列表项」名下，不重复计成「段落」
  const visitBlock = (list: readonly DocBlockNode[], topLevel: boolean): void => {
    for (const block of list) {
      if (block.type === 'paragraph') {
        if (topLevel) tally.paragraphs += 1
        if (block.align && block.align !== 'left') tally.align += 1
        if (block.format) {
          tally.format += 1
          if (block.format.shade) tally.paragraphShades += 1
          if (block.format.borders && Object.keys(block.format.borders).length > 0) tally.paragraphBorders += 1
        }
      } else if (block.type === 'heading') {
        tally.headings += 1
        if (block.align && block.align !== 'left') tally.align += 1
        if (block.format) {
          tally.format += 1
          if (block.format.shade) tally.paragraphShades += 1
          if (block.format.borders && Object.keys(block.format.borders).length > 0) tally.paragraphBorders += 1
        }
      } else if (block.type === 'list') {
        tally.lists += 1
        tally.listItems += block.items.length
        for (const item of block.items) visitBlock(item.blocks, false)
      } else if (block.type === 'table') {
        tally.tables += 1
        tally.tableRows += block.rows.length
        if (block.borders && Object.keys(block.borders).length > 0) tally.tableBorders += 1
        for (const row of block.rows) {
          for (const cell of row.cells) {
            if ((cell.colSpan ?? 1) > 1 || (cell.rowSpan ?? 1) > 1) tally.mergedCells += 1
            if (cell.borders) tally.cellBorders += 1
            if (cell.vAlign) tally.cellVAlign += 1
          }
        }
      }
    }
  }
  visitBlock(blocks, true)
  walkInline(document, (node) => {
    if (node.type === 'break') {
      tally.breaks += 1
      return
    }
    if (node.type === 'image') {
      tally.images += 1
      return
    }
    for (const mark of node.marks ?? []) {
      if (mark.type === 'link') tally.links += 1
      else tally[mark.type] += 1
    }
  })
  recordReport(report, '标题', 'preserved', tally.headings)
  recordReport(report, '段落', 'preserved', tally.paragraphs)
  recordReport(report, '列表', 'preserved', tally.lists)
  recordReport(report, '列表项', 'preserved', tally.listItems)
  recordReport(report, '表格（行列结构 + 表头）', 'preserved', tally.tables)
  recordReport(report, '表格行', 'preserved', tally.tableRows)
  recordReport(report, '合并单元格', 'preserved', tally.mergedCells)
  recordReport(report, '表格边框', 'preserved', tally.tableBorders, '逐边线型/线宽/线色')
  recordReport(report, '单元格边框', 'preserved', tally.cellBorders, '逐边压过表格边框')
  recordReport(report, '单元格垂直对齐', 'preserved', tally.cellVAlign)
  recordReport(report, '段落对齐', 'preserved', tally.align)
  recordReport(report, '缩进、行距与段间距', 'preserved', tally.format)
  recordReport(report, '段落底纹', 'preserved', tally.paragraphShades)
  recordReport(report, '段落边框', 'preserved', tally.paragraphBorders, '周围四条边，逐边线型/线宽/线色')
  recordReport(report, '图片（内嵌）', 'preserved', tally.images, '原包里的位图字节内嵌进模型，预览按原图显示')
  recordReport(report, '段内换行', 'preserved', tally.breaks)
  recordReport(report, '粗体', 'preserved', tally.bold)
  recordReport(report, '斜体', 'preserved', tally.italic)
  recordReport(report, '下划线', 'preserved', tally.underline)
  recordReport(report, '删除线', 'preserved', tally.strike)
  recordReport(report, '上标/下标', 'preserved', tally.sup + tally.sub)
  recordReport(report, '等宽代码', 'preserved', tally.code)
  recordReport(report, '文字颜色', 'preserved', tally.color)
  recordReport(report, '文字高亮', 'preserved', tally.highlight)
  recordReport(report, '字号', 'preserved', tally.size)
  recordReport(report, '字体名', 'preserved', tally.font)
  recordReport(report, '超链接', 'preserved', tally.links)
  // 样式表里的字符格式（Word 内置 Heading 样式的主题色、引用样式的斜体等）已按样式带入模型
  recordReport(
    report,
    '样式里的字符格式（颜色/粗细/字号）',
    'preserved',
    imp.styleInherited,
    '段落样式与字符样式声明的颜色、粗细、字号按样式继承到文字上（标题的字号与粗细仍由渲染层按层级统一决定）',
  )

  if (imp.styles.size > 0) {
    const names = [...imp.styles.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([name, count]) => `${name}×${count}`)
    const total = [...imp.styles.values()].reduce((sum, value) => sum + value, 0)
    recordReport(report, '其他段落样式', 'degraded', total, `只继承样式里的字符格式，缩进、行距等段落版式不进模型，涉及 ${names.join('、')}`)
  }
  if (imp.unknown.size > 0) {
    const names = [...imp.unknown.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([name]) => name)
    const total = [...imp.unknown.values()].reduce((sum, value) => sum + value, 0)
    recordReport(report, '未识别的 OOXML 元素', 'dropped', total, `例如 ${names.join('、')}；原文仍在原始包里`)
  }
  const extras = parts.extraParts ?? []
  const headers = extras.filter((name) => /^word\/(header|footer)\d*\.xml$/i.test(name)).length
  if (headers > 0) recordReport(report, '页眉/页脚', 'dropped', headers, '不进入文档模型，原文仍在原始包里')
  const hasImageRef = report.entries.some((entry) => entry.feature === '图片/图形/嵌入对象')
  const media = extras.filter((name) => /^word\/media\//i.test(name)).length
  // 已经内嵌进模型的图不再重复报「丢失」；只有一张都没用上的媒体才算没带入
  if (media > 0 && !hasImageRef && tally.images === 0)
    recordReport(report, '包内图片（正文未引用）', 'dropped', media, '包里有媒体文件，但正文没引用它们（常见于页眉页脚里的 logo）；原图仍在原始 OOXML 包里')

  return { document, report }
}
