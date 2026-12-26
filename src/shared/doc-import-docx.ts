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
  DOC_HIGHLIGHTS,
  DOC_DEFAULT_FONT_SIZE,
  DOC_FORMAT_LIMITS,
  DOC_MODEL_VERSION,
  DOC_SIZE_MAX,
  DOC_SIZE_MIN,
  walkInline,
  type DocAlign,
  type DocBlockNode,
  type DocDocument,
  type DocHighlight,
  type DocInline,
  type DocListFormat,
  type DocListItem,
  type DocMark,
  type DocParagraphFormat,
  type DocTableCell,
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
  /** `word/styles.xml`：只读文档默认字符属性（docDefaults）的字号与字体名。 */
  styles?: string
  /** 包里其余部件名，用来报告「正文没引用但包里有的东西」（页眉页脚、媒体）。 */
  extraParts?: string[]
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
  /** `styles.xml` docDefaults 里的字号（磅）；未声明或就是 11pt 时为 undefined。 */
  docSize?: number
  seq: { value: number }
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

const MARK_ORDER = ['bold', 'italic', 'underline', 'strike', 'sup', 'sub', 'code', 'color', 'highlight', 'size', 'link'] as const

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
    return true
  })
}

/** 合并相邻同样式的文本节点；丢掉空文本。 */
function normalizeInline(runs: readonly DocInline[]): DocInline[] {
  const out: DocInline[] = []
  for (const node of runs) {
    if (node.type === 'break') {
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
  return runs.some((node) => node.type === 'text' && node.text.trim() !== '')
}

function collectRun(el: XmlEl, base: DocMark[], out: DocInline[], imp: Importer, inheritSize?: number): void {
  const rPr = child(el, 'rPr')
  const marks: DocMark[] = [...base]
  // 字号是「看得见的字符格式」：Word 里用加粗大字段落当标题的文档，丢掉字号就缩回正文大小。
  // `w:sz` 的单位是半磅；正文默认 11pt 是「默认值」，与 align 的 left 一样不写进模型。
  // 放在 `if (rPr)` 外面：没有 `w:rPr` 的 run（Word 里很常见）同样要继承文档默认字号。
  const szRaw = attr(child(rPr, 'sz'), 'val')
  if (szRaw !== undefined) {
    const halfPoints = Number(szRaw)
    if (!Number.isFinite(halfPoints) || halfPoints <= 0) {
      recordReport(imp.report, '字号', 'degraded', 1, `字号「${szRaw}」无法识别，按正文大小保留`)
    } else if (halfPoints !== DOC_DEFAULT_FONT_SIZE * 2) {
      const size = halfPoints / 2
      if (size >= DOC_SIZE_MIN && size <= DOC_SIZE_MAX && Number.isInteger(size * 2)) {
        marks.push({ type: 'size', value: size })
      } else {
        recordReport(imp.report, '字号', 'degraded', 1, `字号 ${size}pt 超出模型范围（${DOC_SIZE_MIN}–${DOC_SIZE_MAX} 磅），按正文大小保留`)
      }
    }
  } else if (inheritSize !== undefined) {
    // run 上没写 `w:sz` 时，字号来自 `styles.xml` 的 docDefaults：Word 正文多数靠它定大小，
    // 不继承就只能按视图自己的 15px 排版，和 Word 里看到的大小对不上。
    marks.push({ type: 'size', value: inheritSize })
  }
  if (rPr) {
    if (isOn(child(rPr, 'b'))) marks.push({ type: 'bold' })
    if (isOn(child(rPr, 'i'))) marks.push({ type: 'italic' })
    const underline = child(rPr, 'u')
    if (underline && attr(underline, 'val') !== 'none') marks.push({ type: 'underline' })
    if (isOn(child(rPr, 'strike')) || isOn(child(rPr, 'dstrike'))) marks.push({ type: 'strike' })
    // 行内代码：字符样式名带 code，或是等宽字体 + 底纹（我们自己导出的代码就是长这样）
    const rStyle = attr(child(rPr, 'rStyle'), 'val')
    const monoFont = attr(child(rPr, 'rFonts'), 'ascii') ?? ''
    const isMono = /^(consolas|courier new|menlo|monaco|sfmono-regular|dejavu sans mono)$/i.test(monoFont)
    const code = Boolean((rStyle && /code/i.test(rStyle)) || (isMono && child(rPr, 'shd')))
    if (code) marks.push({ type: 'code' })
    // 文字颜色：`w:val` 是六位十六进制就是绝对颜色；只有 themeColor 的跟主题走，模型存不下
    const colorEl = child(rPr, 'color')
    const colorVal = colorEl ? attr(colorEl, 'val') : undefined
    if (colorVal && /^[0-9a-f]{6}$/i.test(colorVal)) {
      marks.push({ type: 'color', value: `#${colorVal.toUpperCase()}` })
    } else if (colorEl && attr(colorEl, 'themeColor')) {
      recordReport(imp.report, '主题色文字', 'degraded', 1, '颜色跟随 Word 主题，模型只存绝对颜色')
    }
    const highlightVal = attr(child(rPr, 'highlight'), 'val')
    if (highlightVal && (DOC_HIGHLIGHTS as readonly string[]).includes(highlightVal)) {
      marks.push({ type: 'highlight', value: highlightVal as DocHighlight })
    } else if (highlightVal && highlightVal !== 'none') {
      recordReport(imp.report, '文字高亮', 'degraded', 1, `高亮「${highlightVal}」不在模型预设的 15 种颜色里`)
    }
    // 非代码 run 上的底纹是字符底纹，模型没有这一项；代码 run 的底纹是代码块标记本身
    if (child(rPr, 'shd') && !code) {
      recordReport(imp.report, '字符底纹', 'degraded', 1, '模型只保留高亮与文字颜色，不保留字符底纹')
    }
    // Word 会给普通文字也写 `<w:vertAlign w:val="baseline"/>`，只有上下标才是标记
    const valign = attr(child(rPr, 'vertAlign'), 'val') ?? ''
    if (valign === 'superscript') marks.push({ type: 'sup' })
    else if (valign === 'subscript') marks.push({ type: 'sub' })
    // 字体家族仍由渲染层统一决定；`w:rFonts` 只带 `w:hint`（中英文提示）时并没有指定字体，不算降级。
    // 等宽代码的字体是「代码」标记的一部分，也不算降级。
    if (!code) {
      const fonts = child(rPr, 'rFonts')
      const named = fonts ? ['ascii', 'hAnsi', 'eastAsia', 'cs'].some((key) => Boolean(attr(fonts, key))) : false
      if (named) recordReport(imp.report, '字体名称', 'degraded', 1, '排版字体由渲染层统一决定，原字体家族不写入模型')
    }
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
      case 'object':
        recordReport(imp.report, '图片/图形/嵌入对象', 'dropped', 1, '模型第一版不含图片；原图仍在原始 OOXML 包里')
        break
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
const FORMAT_NEUTRAL: Record<keyof DocParagraphFormat, number> = {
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
  const put = (key: keyof DocParagraphFormat, value: number | undefined): void => {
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
}

function analyzeCell(tc: XmlEl, imp: Importer, header: boolean): AnalyzedCell {
  const tcPr = child(tc, 'tcPr')
  let colSpan: number | undefined
  let vMerge: 'restart' | 'continue' | undefined
  let shade: string | undefined
  let align: DocAlign | undefined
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
    // 单元格边框（`w:tcBorders`）没有模型字段，如实记降级；列宽走 `w:tblGrid`，
    // 单元格自身的 `w:tcW` 只是它的冗余副本，不再单算一项。
    if (child(tcPr, 'tcBorders')) {
      recordReport(imp.report, '单元格边框', 'degraded', 1, '边框线型未进模型，由渲染层统一决定')
    }
  }
  const runs: DocInline[] = []
  let paragraphs = 0
  const nested: DocTableNode[] = []
  const walk = (el: XmlEl): void => {
    for (const node of elementChildren(el)) {
      if (node.local === 'p') {
        const paraRuns: DocInline[] = []
        collectInline(node, [], paraRuns, imp, imp.docSize)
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
  }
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
  if (tblPr && (child(tblPr, 'tblBorders') || child(tblPr, 'tblStyle') || child(tblPr, 'shd'))) {
    recordReport(imp.report, '表格边框与样式', 'degraded', 1, '边框线型与内置表格样式未进模型，统一由渲染层决定')
  }
  // 列宽：按最宽的一行数出列数（横向合并按 colSpan 计），只取列数一致的 tblGrid
  const columns = Math.max(0, ...rows.map((row) => row.cells.reduce((sum, cell) => sum + (cell.colSpan ?? 1), 0)))
  const widths = columns > 0 ? gridWidths(tbl, columns) : {}
  if (widths.widths) recordReport(imp.report, '表格列宽', 'preserved', 1, '按表网格换算成百分比列宽')
  else if (widths.degraded) {
    recordReport(imp.report, '表格列宽', 'degraded', 1, '表网格列数与实际列数不一致，改由渲染层按内容均分')
  }
  return { id: nextId(imp, 't'), type: 'table', rows, ...(widths.widths ? { widths: widths.widths } : {}) }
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
          // 缩进与行距已进模型（formatOf），剩下的底纹/边框/分页/制表位没有模型字段，如实记降级
          const decoration = ['shd', 'pBdr', 'keepNext', 'keepLines', 'pageBreakBefore', 'framePr', 'tabs']
          if (decoration.some((name) => child(pPr, name))) {
            recordReport(imp.report, '段落装饰（底纹/边框/分页/制表位）', 'degraded', 1, '只保留文字、对齐、缩进与行距')
          }
        }
        const runs: DocInline[] = []
        // 标题的字号由渲染层按层级统一决定，不继承文档默认字号（否则 H1 会被压成正文大小）；
        // 正文、列表、表格单元格继承 docDefaults 的字号，Word 里看到多大、视图里就多大。
        const isHeading = headingLevelOf(pPr) !== undefined
        collectInline(node, [], runs, imp, isHeading ? undefined : imp.docSize)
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
  const imp: Importer = {
    report,
    rels: readRels(parts.rels),
    numbering: readNumbering(parts.numbering),
    counters: new Map(),
    unknown: new Map(),
    styles: new Map(),
    styleNum: styles.num,
    styleBase: styles.base,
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
    align: 0,
    format: 0,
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
    links: 0,
  }
  // 列表项里的段落算在「列表项」名下，不重复计成「段落」
  const visitBlock = (list: readonly DocBlockNode[], topLevel: boolean): void => {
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
        for (const item of block.items) visitBlock(item.blocks, false)
      } else {
        tally.tables += 1
        tally.tableRows += block.rows.length
        for (const row of block.rows) {
          for (const cell of row.cells) {
            if ((cell.colSpan ?? 1) > 1 || (cell.rowSpan ?? 1) > 1) tally.mergedCells += 1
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
  recordReport(report, '段落对齐', 'preserved', tally.align)
  recordReport(report, '缩进、行距与段间距', 'preserved', tally.format)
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
  recordReport(report, '超链接', 'preserved', tally.links)

  if (imp.styles.size > 0) {
    const names = [...imp.styles.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([name, count]) => `${name}×${count}`)
    const total = [...imp.styles.values()].reduce((sum, value) => sum + value, 0)
    recordReport(report, '其他段落样式', 'degraded', total, `按普通段落保留，涉及 ${names.join('、')}`)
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
  if (media > 0 && !hasImageRef) recordReport(report, '图片/图形/嵌入对象', 'dropped', media, '正文未引用或引用无法解析；原图仍在原始 OOXML 包里')

  return { document, report }
}
