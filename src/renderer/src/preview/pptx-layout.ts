/**
 * `.pptx` 一页幻灯片的版式近似：把每个形状的位置、尺寸、字号、颜色读出来，
 * 让内置预览能按原文件的位置把这一页画出来，而不是把文字摊成一列大纲。
 *
 * 只读「看得见的定位」：形状几何（`a:xfrm`）、文字样式（`a:rPr`）、填充与边框、
 * 底色、图片与表格。占位符自己在幻灯片上没有写位置时，按 `slideLayout` →
 * `slideMaster` 里同一个占位符继承；母版 `p:txStyles` 给出默认字号与对齐方式。
 * 阴影、渐变、动画、主题字体、SmartArt 不在这项近似里——它们各自的形状仍按
 * 位置画出来，只是样式取近似值。
 *
 * 和预览的其它解析一样是纯字符串处理，不碰 DOM，单元测试可以直接喂 XML。
 */

import { decodeXmlText } from '../../../shared/pptx-xml'

/** 矩形（EMU，1 英寸 = 914400）。 */
export interface PptxBox {
  x: number
  y: number
  w: number
  h: number
}

export type PptxAlign = 'left' | 'center' | 'right'
export type PptxAnchor = 'top' | 'middle' | 'bottom'

/** 一段连续同格式的文字。 */
export interface PptxTextRun {
  text: string
  /** 字号（磅）；缺省用形状的默认字号 */
  size?: number
  bold?: boolean
  italic?: boolean
  underline?: boolean
  /** `#RRGGBB`；缺省用正文色 */
  color?: string
}

export interface PptxTextParagraph {
  align?: PptxAlign
  /** 缩进层级，0 开始 */
  level?: number
  /** 项目符号（`a:buChar` / `a:buAutoNum`） */
  bullet?: boolean
  /** `a:buChar@char`：项目符号的字符，缺省用圆点 */
  bulletChar?: string
  /** 行距倍数（`a:lnSpc/a:spcPct@val`，100% = 1） */
  lineHeight?: number
  /** 固定行距（磅，`a:lnSpc/a:spcPts@val`）；写了它就不用倍数 */
  lineHeightPt?: number
  /** 段前/段后间距（磅，`a:spcBef` / `a:spcAft` 的 `a:spcPts`） */
  spaceBefore?: number
  spaceAfter?: number
  /** 段落左缩进（EMU，`a:pPr@marL`） */
  marginLeft?: number
  /** 首行偏移（EMU，`a:pPr@indent`）；项目符号的悬挂缩进是负值 */
  indent?: number
  runs: PptxTextRun[]
}

export interface PptxPicture {
  /** 已内嵌的 `data:` URL */
  src: string
  name: string
  /** 替代文字（`p:cNvPr@descr`），给读屏与加载失败时看 */
  alt?: string
}

/** 表格单元格的一边：颜色 + 粗细（EMU）。 */
export interface PptxBorder {
  color: string
  width?: number
}

export type PptxBorderSide = 'top' | 'right' | 'bottom' | 'left'

/** 一个单元格：文字加上自己那份字号、粗细、颜色与底色。 */
export interface PptxTableCell {
  text: string
  /** 单元格文字字号（磅，取第一个写了字号的 run） */
  size?: number
  bold?: boolean
  color?: string
  /** CSS `background` 值（纯色或线性渐变） */
  fill?: string
  align?: PptxAlign
  anchor?: PptxAnchor
  /** 四边中写了的那几边；`null` 表示文件里明确写了无框 */
  borders?: Partial<Record<PptxBorderSide, PptxBorder | null>>
}

export interface PptxTable {
  rows: PptxTableCell[][]
  /** 各列宽度（EMU） */
  columns?: number[]
  /** 各行行高（EMU，`a:tr@h`） */
  rowHeights?: number[]
  /** 单元格内边距（EMU）：上左下右，沿用 `PptxBox` 的字段名 */
  margins?: PptxBox
}

/** 一个可定位的形状：文字框、图片或表格。 */
export interface PptxShape {
  id: string
  name?: string
  box: PptxBox
  /** CSS `background` 值：纯色 `#RRGGBB` 或 `linear-gradient(...)` */
  fill?: string
  /** 边框色 `#RRGGBB` */
  line?: string
  /** 边框粗细（EMU） */
  lineWidth?: number
  geometry?: 'round' | 'ellipse'
  /** 旋转角度（度，`a:xfrm@rot` 除以 60000） */
  rotation?: number
  /** 水平/垂直翻转（`a:xfrm@flipH` / `@flipV`） */
  flipH?: boolean
  flipV?: boolean
  anchor?: PptxAnchor
  /** 文字内边距（EMU）：上左下右 */
  insets?: PptxBox
  /** 形状默认字号（磅）：run 自己没写字号时用它 */
  fontSize?: number
  paragraphs: PptxTextParagraph[]
  picture?: PptxPicture
  table?: PptxTable
}

/** 一页幻灯片的版式近似；`shapes` 为空表示这一页没有可定位的内容。 */
export interface PptxSlideLayout {
  background?: string
  shapes: PptxShape[]
}

/** 主题色与母版默认字号：解析颜色与字号时的兜底。 */
export interface PptxTheme {
  colors: Record<string, string>
  titleSize: number
  bodySize: number
  otherSize: number
  titleAlign: PptxAlign
  bodyAlign: PptxAlign
}

/** PowerPoint 出厂主题（Office Theme）的颜色与母版字号：缺主题部件的文件按它算。 */
const DEFAULT_THEME: PptxTheme = {
  colors: {
    dk1: '#000000',
    lt1: '#FFFFFF',
    dk2: '#44546A',
    lt2: '#E7E6E6',
    accent1: '#4472C4',
    accent2: '#ED7D31',
    accent3: '#A5A5A5',
    accent4: '#FFC000',
    accent5: '#5B9BD5',
    accent6: '#70AD47',
    hlink: '#0563C1',
    folHlink: '#954F72',
  },
  titleSize: 36,
  bodySize: 18,
  otherSize: 18,
  titleAlign: 'left',
  bodyAlign: 'left',
}

/** 16:9 幻灯片上文字的默认内边距：PowerPoint 的 0.1in / 0.05in。 */
const INSET_X = 91_440
const INSET_Y = 45_720

/** `schemeClr` 的名字到主题 `a:clrScheme` 条目的映射。 */
const SCHEME_ALIAS: Record<string, string> = { tx1: 'dk1', tx2: 'dk2', bg1: 'lt1', bg2: 'lt2' }

interface ElementBlock {
  xml: string
  inner: string
}

function escapeRe(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * 取出从 `from` 起第一个独立的 `<tag>` 元素（含自闭合写法）。
 *
 * 手写 OOXML 解析不能用 `<tag>[\s\S]*?</tag>`：同一个标签会嵌套，懒惰匹配会在
 * 内层闭合处提前收尾。这里按同名标签的开关计数配平。
 */
function sliceElement(xml: string, tag: string, from = 0): (ElementBlock & { end: number }) | null {
  if (!xml) return null
  const name = escapeRe(tag)
  const open = new RegExp(`<${name}(?=[\\s/>])`, 'g')
  open.lastIndex = from
  const head = open.exec(xml)
  if (!head) return null
  const gt = xml.indexOf('>', head.index)
  if (gt === -1) return null
  if (xml[gt - 1] === '/') {
    return { xml: xml.slice(head.index, gt + 1), inner: '', end: gt + 1 }
  }
  const any = new RegExp(`<${name}(?=[\\s/>])|</${name}\\s*>`, 'g')
  any.lastIndex = gt + 1
  let depth = 1
  let matched: RegExpExecArray | null
  while ((matched = any.exec(xml))) {
    if (matched[0].startsWith('</')) {
      depth -= 1
      if (depth === 0) {
        return {
          xml: xml.slice(head.index, any.lastIndex),
          inner: xml.slice(gt + 1, matched.index),
          end: any.lastIndex,
        }
      }
      continue
    }
    const selfEnd = xml.indexOf('>', any.lastIndex)
    if (selfEnd !== -1 && xml[selfEnd - 1] === '/') continue
    depth += 1
  }
  return { xml: xml.slice(head.index), inner: xml.slice(gt + 1), end: xml.length }
}

/** 元素开头标签上的属性（同名属性只取第一个）。 */
function attr(xml: string, name: string): string | undefined {
  const matched = new RegExp(`(?:^|[\\s<])${escapeRe(name)}="([^"]*)"`).exec(xml)
  return matched ? decodeXmlText(matched[1] ?? '') : undefined
}

/** 给定标签的同级元素，按文件顺序（遇到一个就跳过它的整个子树）。 */
function elementBlocks(xml: string, tags: readonly string[]): ElementBlock[] {
  const out: ElementBlock[] = []
  if (!xml || tags.length === 0) return out
  const pattern = new RegExp(`<(${tags.map(escapeRe).join('|')})(?=[\\s/>])`, 'g')
  let cursor = 0
  for (;;) {
    pattern.lastIndex = cursor
    const matched = pattern.exec(xml)
    if (!matched) break
    const element = sliceElement(xml, matched[1] ?? '', matched.index)
    if (!element) break
    out.push({ xml: element.xml, inner: element.inner })
    cursor = element.end
  }
  return out
}

function numberAttr(xml: string, name: string): number | undefined {
  const value = Number(attr(xml, name))
  return Number.isFinite(value) ? value : undefined
}

function mapAlign(value: string | undefined): PptxAlign | undefined {
  if (value === 'ctr' || value === 'center') return 'center'
  if (value === 'r' || value === 'right') return 'right'
  if (value === 'l' || value === 'left' || value === 'just' || value === 'dist') return 'left'
  return undefined
}

function mapAnchor(value: string | undefined): PptxAnchor | undefined {
  if (value === 'ctr' || value === 'middle') return 'middle'
  if (value === 'b' || value === 'bottom') return 'bottom'
  if (value === 't' || value === 'top') return 'top'
  return undefined
}

/** `a:xfrm` → 矩形；缺一边或数值不合法时返回 undefined（定位不了 = 不画）。 */
function readBox(xfrmXml: string): PptxBox | undefined {
  const off = /<a:off(?=[\s/>])[^>]*>/.exec(xfrmXml)
  const ext = /<a:ext(?=[\s/>])[^>]*>/.exec(xfrmXml)
  if (!off || !ext) return undefined
  const x = numberAttr(off[0], 'x')
  const y = numberAttr(off[0], 'y')
  const cx = numberAttr(ext[0], 'cx')
  const cy = numberAttr(ext[0], 'cy')
  if (x === undefined || y === undefined || cx === undefined || cy === undefined) return undefined
  if (cx <= 0 || cy <= 0) return undefined
  return { x, y, w: cx, h: cy }
}

/* --------------------------------------------------------------- colours ---- */

function hexColor(value: string | undefined): string | undefined {
  const clean = String(value ?? '').trim().replace(/^#/, '')
  return /^[0-9a-f]{6}$/i.test(clean) ? `#${clean.toUpperCase()}` : undefined
}

function rgbOf(hex: string): [number, number, number] {
  return [
    Number.parseInt(hex.slice(1, 3), 16),
    Number.parseInt(hex.slice(3, 5), 16),
    Number.parseInt(hex.slice(5, 7), 16),
  ]
}

function hexOfRgb(r: number, g: number, b: number): string {
  const byte = (value: number): string =>
    Math.max(0, Math.min(255, Math.round(value))).toString(16).padStart(2, '0')
  return `#${byte(r)}${byte(g)}${byte(b)}`.toUpperCase()
}

function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const red = r / 255
  const green = g / 255
  const blue = b / 255
  const max = Math.max(red, green, blue)
  const min = Math.min(red, green, blue)
  const light = (max + min) / 2
  if (max === min) return [0, 0, light]
  const delta = max - min
  const sat = light > 0.5 ? delta / (2 - max - min) : delta / (max + min)
  let hue: number
  if (max === red) hue = (green - blue) / delta + (green < blue ? 6 : 0)
  else if (max === green) hue = (blue - red) / delta + 2
  else hue = (red - green) / delta + 4
  return [hue / 6, sat, light]
}

function hslToRgb(hue: number, sat: number, light: number): [number, number, number] {
  if (sat <= 0) {
    const value = Math.round(light * 255)
    return [value, value, value]
  }
  const channel = (p: number, q: number, t: number): number => {
    let position = t
    if (position < 0) position += 1
    if (position > 1) position -= 1
    if (position < 1 / 6) return p + (q - p) * 6 * position
    if (position < 1 / 2) return q
    if (position < 2 / 3) return p + (q - p) * (2 / 3 - position) * 6
    return p
  }
  const q = light < 0.5 ? light * (1 + sat) : light + sat - light * sat
  const p = 2 * light - q
  return [
    Math.round(channel(p, q, hue + 1 / 3) * 255),
    Math.round(channel(p, q, hue) * 255),
    Math.round(channel(p, q, hue - 1 / 3) * 255),
  ]
}

/**
 * 颜色元素上的明暗修饰（`tint` / `shade` / `lumMod` / `lumOff`）。
 *
 * 真实幻灯片里 `schemeClr tx1` 常带 `lumMod 65000 / lumOff 35000`——不处理这些
 * 修饰，深灰的正文会变成纯黑，浅色底板会变成刺眼的主题色。
 */
function applyColorModifiers(hex: string, elementXml: string): string {
  let [red, green, blue] = rgbOf(hex)
  const ratio = (name: string): number | undefined => {
    const matched = new RegExp(`<a:${name}\\b[^>]*?\\bval="(-?\\d+)"`).exec(elementXml)
    return matched ? Number(matched[1]) / 100_000 : undefined
  }
  const shade = ratio('shade')
  if (shade !== undefined) {
    red *= shade
    green *= shade
    blue *= shade
  }
  const tint = ratio('tint')
  if (tint !== undefined) {
    red = red * tint + 255 * (1 - tint)
    green = green * tint + 255 * (1 - tint)
    blue = blue * tint + 255 * (1 - tint)
  }
  const lumMod = ratio('lumMod')
  const lumOff = ratio('lumOff')
  if (lumMod !== undefined || lumOff !== undefined) {
    const [hue, sat, light] = rgbToHsl(red, green, blue)
    const next = Math.max(0, Math.min(1, light * (lumMod ?? 1) + (lumOff ?? 0)))
    ;[red, green, blue] = hslToRgb(hue, sat, next)
  }
  return hexOfRgb(red, green, blue)
}

/** 一段 XML 里第一个颜色（`srgbClr` / `schemeClr` / `sysClr`）解析成 `#RRGGBB`。 */
function readColor(xml: string, theme: PptxTheme): string | undefined {
  const found = /<a:(srgbClr|schemeClr|sysClr)(?=[\s/>])/.exec(xml)
  if (!found) return undefined
  const kind = found[1] ?? ''
  const element = sliceElement(xml, `a:${kind}`, found.index)
  if (!element) return undefined
  let base: string | undefined
  if (kind === 'srgbClr') base = hexColor(attr(element.xml, 'val'))
  else if (kind === 'sysClr') base = hexColor(attr(element.xml, 'lastClr'))
  else {
    const name = attr(element.xml, 'val') ?? ''
    base = theme.colors[SCHEME_ALIAS[name] ?? name]
  }
  if (!base) return undefined
  return applyColorModifiers(base, element.inner)
}

/** `<a:solidFill>` 的颜色；渐变、图案与无填充返回 undefined。 */
function readSolidFill(xml: string, theme: PptxTheme): string | undefined {
  const fill = sliceElement(xml, 'a:solidFill')
  return fill ? readColor(fill.inner, theme) : undefined
}

/**
 * `<a:gradFill>` → CSS `linear-gradient(...)`。
 *
 * 只做线性渐变：标题页的底板、母版里的浅色背景大多是这一种；路径渐变与
 * 图案填充退化成无色，但形状与文字照样画得出来。
 */
function readGradientFill(xml: string, theme: PptxTheme): string | undefined {
  const grad = sliceElement(xml, 'a:gradFill')
  if (!grad) return undefined
  const list = sliceElement(grad.inner, 'a:gsLst')
  if (!list) return undefined
  const stops: string[] = []
  for (const stop of elementBlocks(list.inner, ['a:gs'])) {
    const color = readColor(stop.inner, theme)
    const position = numberAttr(stop.xml, 'pos')
    if (!color || position === undefined) continue
    stops.push(`${color} ${Math.max(0, Math.min(100, position / 1000)).toFixed(1)}%`)
  }
  if (stops.length < 2) return undefined
  // DrawingML 的 ang 以 1/60000 度计、0 表示从左到右；CSS 的 0deg 是「从下到上」，差 90°。
  const angle = ((numberAttr(sliceElement(grad.inner, 'a:lin')?.xml ?? '', 'ang') ?? 0) / 60_000 + 90) % 360
  return `linear-gradient(${angle.toFixed(1)}deg, ${stops.join(', ')})`
}

/** 填充：纯色优先，其次线性渐变。 */
function readFill(xml: string, theme: PptxTheme): string | undefined {
  return readSolidFill(xml, theme) ?? readGradientFill(xml, theme)
}

/** `a:xfrm` 开头标签上的旋转与翻转。 */
function readTransformFlags(xfrmXml: string): Pick<PptxShape, 'rotation' | 'flipH' | 'flipV'> {
  const head = xfrmXml.slice(0, xfrmXml.indexOf('>') + 1)
  const out: Pick<PptxShape, 'rotation' | 'flipH' | 'flipV'> = {}
  const rot = numberAttr(head, 'rot')
  if (rot !== undefined && rot % 21_600_000 !== 0) out.rotation = rot / 60_000
  const flip = attr(head, 'flipH')
  if (flip === '1' || flip === 'true') out.flipH = true
  const flipV = attr(head, 'flipV')
  if (flipV === '1' || flipV === 'true') out.flipV = true
  return out
}

/* ----------------------------------------------------------------- theme ---- */

function readLvl1Style(xml: string): { size?: number; align?: PptxAlign } {
  const lvl1 = sliceElement(xml, 'a:lvl1pPr')
  if (!lvl1) return {}
  const defRPr = sliceElement(lvl1.xml, 'a:defRPr')
  const size = numberAttr(defRPr?.xml ?? '', 'sz')
  return {
    size: size !== undefined && size > 0 ? size / 100 : undefined,
    align: mapAlign(attr(lvl1.xml, 'algn')),
  }
}

/** 主题部件的 `a:clrScheme` 与母版 `p:txStyles`：颜色与默认字号的来源。 */
export function parsePptxTheme(themeXml: string | undefined, masterXml: string | undefined): PptxTheme {
  const theme: PptxTheme = { ...DEFAULT_THEME, colors: { ...DEFAULT_THEME.colors } }
  const scheme = sliceElement(String(themeXml ?? ''), 'a:clrScheme')
  if (scheme) {
    for (const name of Object.keys(theme.colors)) {
      const entry = sliceElement(scheme.inner, `a:${name}`)
      if (!entry) continue
      const srgb = sliceElement(entry.inner, 'a:srgbClr')
      const color =
        hexColor(srgb ? attr(srgb.xml, 'val') : attr(entry.xml, 'lastClr')) ??
        hexColor(attr(entry.xml, 'lastClr'))
      if (color) theme.colors[name] = color
    }
  }
  const styles = sliceElement(String(masterXml ?? ''), 'p:txStyles')
  if (styles) {
    const title = sliceElement(styles.inner, 'p:titleStyle')
    if (title) {
      const style = readLvl1Style(title.inner)
      if (style.size !== undefined) theme.titleSize = style.size
      if (style.align !== undefined) theme.titleAlign = style.align
    }
    const body = sliceElement(styles.inner, 'p:bodyStyle')
    if (body) {
      const style = readLvl1Style(body.inner)
      if (style.size !== undefined) theme.bodySize = style.size
      if (style.align !== undefined) theme.bodyAlign = style.align
    }
    const other = sliceElement(styles.inner, 'p:otherStyle')
    if (other) {
      const style = readLvl1Style(other.inner)
      if (style.size !== undefined) theme.otherSize = style.size
    }
  }
  return theme
}

/* ---------------------------------------------------------- placeholders ---- */

interface Placeholder {
  box?: PptxBox
  size?: number
  align?: PptxAlign
  anchor?: PptxAnchor
}

const TITLE_TYPES = new Set(['title', 'ctrTitle'])
const BODY_TYPES = new Set(['body', 'obj', 'subTitle', 'tbl', 'chart', 'dgm', 'media', 'clipArt', 'pic'])

function defaultSizeOf(theme: PptxTheme, placeholderType: string | undefined): number {
  if (!placeholderType) return theme.otherSize
  if (TITLE_TYPES.has(placeholderType)) return theme.titleSize
  if (BODY_TYPES.has(placeholderType)) return theme.bodySize
  return theme.otherSize
}

function defaultAlignOf(theme: PptxTheme, placeholderType: string | undefined): PptxAlign {
  if (placeholderType === 'ctrTitle') return 'center'
  if (placeholderType && TITLE_TYPES.has(placeholderType)) return theme.titleAlign
  if (placeholderType && BODY_TYPES.has(placeholderType)) return theme.bodyAlign
  return theme.otherSize > 0 ? theme.bodyAlign : 'left'
}

/**
 * 版式（`slideLayout`）或母版（`slideMaster`）里的占位符：几何与文字默认值。
 * 键有 `type#idx` 与 `type` 两种，前者精确匹配、后者给没写 idx 的幻灯片用。
 */
export function readPlaceholders(xml: string): Map<string, Placeholder> {
  const map = new Map<string, Placeholder>()
  const tree = sliceElement(String(xml ?? ''), 'p:spTree')
  if (!tree) return map
  for (const block of elementBlocks(tree.inner, ['p:sp'])) {
    const ph = /<p:ph(?=[\s/>])([^>]*)>/.exec(block.xml)
    if (!ph) continue
    const attrs = ph[1] ?? ''
    const type = /\btype="([^"]*)"/.exec(attrs)?.[1] ?? 'body'
    const idx = /\bidx="([^"]*)"/.exec(attrs)?.[1] ?? '0'
    const spPr = sliceElement(block.xml, 'p:spPr')
    const xfrm = spPr ? sliceElement(spPr.inner, 'a:xfrm') : null
    const txBody = sliceElement(block.xml, 'p:txBody')
    const lstStyle = txBody ? sliceElement(txBody.inner, 'a:lstStyle') : null
    const style = lstStyle ? readLvl1Style(lstStyle.inner) : {}
    const bodyPr = txBody ? sliceElement(txBody.inner, 'a:bodyPr') : null
    const value: Placeholder = {
      box: xfrm ? readBox(xfrm.xml) : undefined,
      size: style.size,
      align: style.align,
      anchor: mapAnchor(attr(bodyPr?.xml ?? '', 'anchor')),
    }
    map.set(`${type}#${idx}`, value)
    if (!map.has(type)) map.set(type, value)
  }
  return map
}

/**
 * 占位符的继承链：版式优先、母版兜底，逐个字段取第一个写了值的那层。
 *
 * 不能按「哪层有这条记录就用哪层」整条覆盖：版式里的占位符常常只给文字默认值、
 * 把 `a:xfrm` 写成 0×0 或干脆不写，几何其实在母版上——整条覆盖会让这种页
 * 一个形状都定位不了（整页退化成大纲）。
 */
function placeholderOf(ctx: ParseContext, type: string, idx: string): Placeholder | undefined {
  const chain = [
    ctx.layout.get(`${type}#${idx}`),
    ctx.layout.get(type),
    ctx.master.get(`${type}#${idx}`),
    ctx.master.get(type),
  ].filter((entry): entry is Placeholder => entry !== undefined)
  if (chain.length === 0) return undefined
  const merged: Placeholder = {}
  for (const key of ['box', 'size', 'align', 'anchor'] as const) {
    for (const entry of chain) {
      if (entry[key] !== undefined) {
        // 四个字段类型互不相同，逐个赋值即可。
        ;(merged as Record<string, unknown>)[key] = entry[key]
        break
      }
    }
  }
  return merged
}

/* --------------------------------------------------------------- shapes ---- */

interface ParseContext {
  theme: PptxTheme
  layout: Map<string, Placeholder>
  master: Map<string, Placeholder>
  image: (relId: string) => PptxPicture | undefined
}

/** 标签里的文字（`a:t` 可能有多个，按顺序拼接）。 */
function textOf(xml: string): string {
  let out = ''
  for (const matched of String(xml ?? '').matchAll(/<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/g)) {
    out += decodeXmlText(matched[1] ?? '')
  }
  return out
}

/** 一个 `a:p` 里的文字（不含换行）：表格单元格用。 */
function paragraphText(xml: string): string {
  return textOf(xml)
}

function readParagraphs(
  txBodyInner: string,
  theme: PptxTheme,
  defaultAlign: PptxAlign,
  fontScale = 1,
): PptxTextParagraph[] {
  const out: PptxTextParagraph[] = []
  for (const block of elementBlocks(txBodyInner, ['a:p'])) {
    const pPr = sliceElement(block.inner, 'a:pPr')
    const props = pPr?.xml ?? ''
    const levelRaw = numberAttr(props, 'lvl')
    const paragraph: PptxTextParagraph = {
      align: mapAlign(attr(props, 'algn')) ?? defaultAlign,
      runs: [],
    }
    if (levelRaw !== undefined && levelRaw > 0) paragraph.level = Math.min(8, Math.round(levelRaw))
    const marL = numberAttr(props, 'marL')
    if (marL !== undefined && marL !== 0) paragraph.marginLeft = marL
    const indent = numberAttr(props, 'indent')
    if (indent !== undefined && indent !== 0) paragraph.indent = indent
    if (pPr) {
      if (/<a:buNone(?=[\s/>])/.test(pPr.inner)) paragraph.bullet = false
      else if (/<a:buChar(?=[\s/>])|<a:buAutoNum(?=[\s/>])/.test(pPr.inner)) paragraph.bullet = true
      const bulletChar = /<a:buChar(?=[\s/>])[^>]*\bchar="([^"]*)"/.exec(pPr.inner)
      if (paragraph.bullet && bulletChar) paragraph.bulletChar = decodeXmlText(bulletChar[1] ?? '')
      // 行距：百分比（spcPct）折算成倍数，固定值（spcPts）以磅记。
      const lineSpacing = sliceElement(pPr.inner, 'a:lnSpc')
      if (lineSpacing) {
        const pct = sliceElement(lineSpacing.inner, 'a:spcPct')
        const pts = sliceElement(lineSpacing.inner, 'a:spcPts')
        const pctValue = numberAttr(pct?.xml ?? '', 'val')
        const ptsValue = numberAttr(pts?.xml ?? '', 'val')
        if (pct && pctValue !== undefined && pctValue > 0) paragraph.lineHeight = pctValue / 100_000
        else if (pts && ptsValue !== undefined && ptsValue > 0) paragraph.lineHeightPt = ptsValue / 100
      }
      // 段前/段后：百分比形式（spcPct）依赖行高，近似里略过。
      for (const [tag, key] of [
        ['a:spcBef', 'spaceBefore'],
        ['a:spcAft', 'spaceAfter'],
      ] as const) {
        const spacing = sliceElement(pPr.inner, tag)
        if (!spacing) continue
        const pts = sliceElement(spacing.inner, 'a:spcPts')
        const value = numberAttr(pts?.xml ?? '', 'val')
        if (value !== undefined && value > 0) paragraph[key] = value / 100
      }
    }
    const runPattern = /<(a:r|a:br|a:fld)(?=[\s/>])/g
    let cursor = 0
    for (;;) {
      runPattern.lastIndex = cursor
      const matched = runPattern.exec(block.inner)
      if (!matched) break
      const element = sliceElement(block.inner, matched[1] ?? '', matched.index)
      if (!element) break
      cursor = element.end
      if (matched[1] === 'a:br') {
        paragraph.runs.push({ text: '\n' })
        continue
      }
      const text = textOf(element.inner)
      if (text.length === 0) continue
      const run: PptxTextRun = { text }
      const rPr = sliceElement(element.xml, 'a:rPr')
      if (rPr) {
        const size = numberAttr(rPr.xml, 'sz')
        if (size !== undefined && size > 0) run.size = (size / 100) * fontScale
        const bold = attr(rPr.xml, 'b')
        if (bold === '1' || bold === 'true') run.bold = true
        const italic = attr(rPr.xml, 'i')
        if (italic === '1' || italic === 'true') run.italic = true
        const underline = attr(rPr.xml, 'u')
        if (underline && underline !== 'none') run.underline = true
        const color = readSolidFill(rPr.inner, theme)
        if (color) run.color = color
      }
      paragraph.runs.push(run)
    }
    out.push(paragraph)
  }
  return out
}

function readInsets(bodyPrXml: string): PptxBox {
  const pick = (name: string, fallback: number): number => {
    const value = numberAttr(bodyPrXml, name)
    return value !== undefined && value >= 0 ? value : fallback
  }
  return {
    x: pick('lIns', INSET_X),
    y: pick('tIns', INSET_Y),
    w: pick('rIns', INSET_X),
    h: pick('bIns', INSET_Y),
  }
}

function parseTextShape(block: ElementBlock, ctx: ParseContext): PptxShape | undefined {
  const cNvPr = sliceElement(block.xml, 'p:cNvPr')?.xml ?? ''
  const id = attr(cNvPr, 'id') ?? ''
  const name = attr(cNvPr, 'name') || undefined
  const ph = /<p:ph(?=[\s/>])([^>]*)>/.exec(block.xml)
  const phAttrs = ph?.[1] ?? ''
  const phType = ph ? (/\btype="([^"]*)"/.exec(phAttrs)?.[1] ?? 'body') : undefined
  const phIdx = /\bidx="([^"]*)"/.exec(phAttrs)?.[1] ?? '0'
  const inherited = phType === undefined ? undefined : placeholderOf(ctx, phType, phIdx)
  const spPr = sliceElement(block.xml, 'p:spPr')
  const xfrm = spPr ? sliceElement(spPr.inner, 'a:xfrm') : null
  const box = xfrm ? readBox(xfrm.xml) : inherited?.box
  if (!box) return undefined
  const prst = /<a:prstGeom(?=[\s/>])[^>]*\bprst="([^"]*)"/.exec(spPr?.inner ?? '')?.[1]
  const geometry: PptxShape['geometry'] =
    prst === 'ellipse' ? 'ellipse' : prst === 'roundRect' ? 'round' : undefined

  // 形状的填充与边框：`<a:ln>` 里的 solidFill 是边框，不是填充，先切掉它。
  const lineElement = spPr ? sliceElement(spPr.inner, 'a:ln') : null
  const fillHead = lineElement && spPr ? spPr.inner.slice(0, spPr.inner.indexOf(lineElement.xml)) : (spPr?.inner ?? '')
  const fill = readFill(fillHead, ctx.theme)
  let line: string | undefined
  let lineWidth: number | undefined
  if (lineElement && !/<a:noFill(?=[\s/>])/.test(lineElement.xml)) {
    line = readSolidFill(lineElement.xml, ctx.theme)
    const width = numberAttr(lineElement.xml, 'w')
    if (width !== undefined && width > 0) lineWidth = width
  }

  const txBody = sliceElement(block.xml, 'p:txBody')
  const bodyPr = txBody ? sliceElement(txBody.inner, 'a:bodyPr') : null
  const lstStyle = txBody ? sliceElement(txBody.inner, 'a:lstStyle') : null
  const own = lstStyle ? readLvl1Style(lstStyle.inner) : {}
  // 文本框开了「溢出时缩小文字」：normAutofit 把缩放比例写在 fontScale 上，
  // 不乘它，原文件里被缩到 80% 的那段文字在我们的版式里会撑破形状、被裁掉。
  const autofit = bodyPr ? sliceElement(bodyPr.inner, 'a:normAutofit') : null
  const fontScaleRaw = numberAttr(autofit?.xml ?? '', 'fontScale')
  const fontScale = fontScaleRaw !== undefined && fontScaleRaw > 0 ? fontScaleRaw / 100_000 : 1
  const fontSize = (own.size ?? inherited?.size ?? defaultSizeOf(ctx.theme, phType)) * fontScale
  const align = own.align ?? inherited?.align ?? defaultAlignOf(ctx.theme, phType)
  const anchor = mapAnchor(attr(bodyPr?.xml ?? '', 'anchor')) ?? inherited?.anchor ?? 'top'
  const paragraphs = txBody ? readParagraphs(txBody.inner, ctx.theme, align, fontScale) : []
  return {
    id,
    name,
    box,
    fill,
    line,
    lineWidth,
    geometry,
    ...(xfrm ? readTransformFlags(xfrm.xml) : {}),
    anchor,
    insets: readInsets(bodyPr?.xml ?? ''),
    fontSize,
    paragraphs,
  }
}

function parsePictureShape(block: ElementBlock, ctx: ParseContext): PptxShape | undefined {
  const cNvPr = sliceElement(block.xml, 'p:cNvPr')?.xml ?? ''
  const blip = /<a:blip(?=[\s/>])([^>]*)>/.exec(block.xml)?.[1] ?? ''
  const embed = /\br:embed="([^"]*)"/.exec(blip)?.[1]
  const picture = embed ? ctx.image(embed) : undefined
  const spPr = sliceElement(block.xml, 'p:spPr')
  const xfrm = spPr ? sliceElement(spPr.inner, 'a:xfrm') : null
  const box = xfrm ? readBox(xfrm.xml) : undefined
  if (!box || !picture) return undefined
  const alt = attr(cNvPr, 'descr') || undefined
  return {
    id: attr(cNvPr, 'id') ?? '',
    name: attr(cNvPr, 'name') || undefined,
    box,
    ...(xfrm ? readTransformFlags(xfrm.xml) : {}),
    paragraphs: [],
    anchor: 'top',
    picture: alt ? { ...picture, alt } : picture,
  }
}

/**
 * `a:tcPr` 的边框与填色：先剔掉 `a:lnL/lnR/lnT/lnB`，剩下的 `a:solidFill` 才是底色，
 * 否则会读到边框颜色上。
 *
 * 单元格的内边距用 `marL/marR/marT/marB`，和文本框的 `lIns/rIns` 不是同一套属性。
 */
function readTableCellStyle(
  cellInner: string,
  theme: PptxTheme,
): Pick<PptxTableCell, 'fill' | 'borders'> & { margins?: PptxBox } {
  const tcPr = sliceElement(cellInner, 'a:tcPr')
  if (!tcPr) return {}
  const borders: NonNullable<PptxTableCell['borders']> = {}
  const sides: [string, PptxBorderSide][] = [
    ['a:lnL', 'left'],
    ['a:lnR', 'right'],
    ['a:lnT', 'top'],
    ['a:lnB', 'bottom'],
  ]
  for (const [tag, side] of sides) {
    const ln = sliceElement(tcPr.inner, tag)
    if (!ln) continue
    const width = numberAttr(ln.xml, 'w') ?? 0
    const color = width > 0 && !/<a:noFill(?=[\s/>])/.test(ln.inner) ? readSolidFill(ln.inner, theme) : undefined
    borders[side] = color ? { color, ...(width > 0 ? { width } : {}) } : null
  }
  const borderless = tcPr.inner.replace(/<a:ln[LRTB]\b[^>]*\/>|<a:ln[LRTB]\b[^>]*>[\s\S]*?<\/a:ln[LRTB]>/g, '')
  const fill = readFill(borderless, theme)
  const pick = (name: string, fallback: number): number => {
    const value = numberAttr(tcPr.xml, name)
    return value !== undefined && value >= 0 ? value : fallback
  }
  const margins: PptxBox = {
    x: pick('marL', INSET_X),
    y: pick('marT', INSET_Y),
    w: pick('marR', INSET_X),
    h: pick('marB', INSET_Y),
  }
  return {
    ...(fill ? { fill } : {}),
    ...(Object.keys(borders).length > 0 ? { borders } : {}),
    ...(margins ? { margins } : {}),
  }
}

function parseTableShape(block: ElementBlock, theme: PptxTheme): PptxShape | undefined {
  const tbl = sliceElement(block.xml, 'a:tbl')
  if (!tbl) return undefined
  const xfrm = sliceElement(block.xml, 'p:xfrm')
  const box = xfrm ? readBox(xfrm.xml) : undefined
  if (!box) return undefined
  const grid = sliceElement(tbl.inner, 'a:tblGrid')
  const columns = grid
    ? [...grid.inner.matchAll(/<a:gridCol(?=[\s/>])[^>]*\bw="(\d+)"/g)].map((entry) => Number(entry[1]))
    : []
  let margins: PptxBox | undefined
  const rows = elementBlocks(tbl.inner, ['a:tr']).map((row) =>
    elementBlocks(row.inner, ['a:tc']).map((cell): PptxTableCell => {
      const style = readTableCellStyle(cell.inner, theme)
      if (!margins && style.margins) margins = style.margins
      const body = sliceElement(cell.inner, 'a:txBody')
      if (!body) return { text: '', ...style }
      const paragraphs = elementBlocks(body.inner, ['a:p'])
      const text = paragraphs
        .map((paragraph) => paragraphText(paragraph.inner))
        .filter((line) => line.length > 0)
        .join('\n')
      let size: number | undefined
      let bold: boolean | undefined
      let color: string | undefined
      let align: PptxAlign | undefined
      for (const paragraph of paragraphs) {
        const pPr = sliceElement(paragraph.inner, 'a:pPr')
        if (!align) align = mapAlign(attr(pPr?.xml ?? '', 'algn'))
        for (const run of elementBlocks(paragraph.inner, ['a:r'])) {
          const rPr = sliceElement(run.xml, 'a:rPr')
          if (!rPr) continue
          if (size === undefined) {
            const raw = numberAttr(rPr.xml, 'sz')
            if (raw !== undefined && raw > 0) size = raw / 100
          }
          if (bold === undefined) {
            const flag = attr(rPr.xml, 'b')
            if (flag === '1' || flag === 'true') bold = true
            else if (flag === '0' || flag === 'false') bold = false
          }
          if (color === undefined) color = readColor(rPr.inner, theme)
        }
      }
      const anchor = mapAnchor(attr(sliceElement(cell.inner, 'a:tcPr')?.xml ?? '', 'anchor'))
      return {
        text,
        ...style,
        ...(size !== undefined ? { size } : {}),
        ...(bold !== undefined ? { bold } : {}),
        ...(color ? { color } : {}),
        ...(align ? { align } : {}),
        ...(anchor ? { anchor } : {}),
      }
    }),
  )
  const rowHeights = elementBlocks(tbl.inner, ['a:tr']).map((row) => numberAttr(row.xml, 'h') ?? 0)
  const table: PptxTable = {
    rows,
    ...(columns.length === rows[0]?.length ? { columns } : {}),
    ...(rowHeights.some((height) => height > 0) ? { rowHeights } : {}),
    ...(margins ? { margins } : {}),
  }
  const cNvPr = sliceElement(block.xml, 'p:cNvPr')?.xml ?? ''
  return {
    id: attr(cNvPr, 'id') ?? '',
    name: attr(cNvPr, 'name') || undefined,
    box,
    paragraphs: [],
    anchor: 'top',
    table,
  }
}

function readGroupTransform(block: ElementBlock): {
  off: { x: number; y: number }
  ext: { cx: number; cy: number }
  childOff: { x: number; y: number }
  childExt: { cx: number; cy: number }
} | null {
  const grpSpPr = sliceElement(block.xml, 'p:grpSpPr')
  const xfrm = grpSpPr ? sliceElement(grpSpPr.inner, 'a:xfrm') : null
  if (!xfrm) return null
  const pick = (tag: string, name: string): number => numberAttr(xfrm.xml.slice(xfrm.xml.indexOf(`<${tag}`)), name) ?? 0
  const off = { x: pick('a:off', 'x'), y: pick('a:off', 'y') }
  const ext = { cx: pick('a:ext', 'cx'), cy: pick('a:ext', 'cy') }
  const childOff = { x: pick('a:chOff', 'x'), y: pick('a:chOff', 'y') }
  const childExt = { cx: pick('a:chExt', 'cx'), cy: pick('a:chExt', 'cy') }
  return { off, ext, childOff, childExt }
}

function transformBox(box: PptxBox, transform: NonNullable<ReturnType<typeof readGroupTransform>>): PptxBox {
  const scaleX = transform.childExt.cx > 0 ? transform.ext.cx / transform.childExt.cx : 1
  const scaleY = transform.childExt.cy > 0 ? transform.ext.cy / transform.childExt.cy : 1
  return {
    x: transform.off.x + (box.x - transform.childOff.x) * scaleX,
    y: transform.off.y + (box.y - transform.childOff.y) * scaleY,
    w: box.w * scaleX,
    h: box.h * scaleY,
  }
}

const SHAPE_TAGS = ['p:sp', 'p:pic', 'p:grpSp', 'p:graphicFrame', 'mc:AlternateContent'] as const

function readShapes(xml: string, ctx: ParseContext, prefix = ''): PptxShape[] {
  const out: PptxShape[] = []
  const pattern = new RegExp(`<(${SHAPE_TAGS.map(escapeRe).join('|')})(?=[\\s/>])`, 'g')
  let cursor = 0
  for (;;) {
    pattern.lastIndex = cursor
    const matched = pattern.exec(xml)
    if (!matched) break
    const tag = matched[1] ?? ''
    const element = sliceElement(xml, tag, matched.index)
    if (!element) break
    cursor = element.end
    const block: ElementBlock = { xml: element.xml, inner: element.inner }
    if (tag === 'mc:AlternateContent') {
      // 同一形状在 Choice 与 Fallback 里各写一遍；画 Fallback（标准 DrawingML）那套。
      const fallback = sliceElement(element.xml, 'mc:Fallback')
      if (fallback) out.push(...readShapes(fallback.inner, ctx, prefix))
      continue
    }
    if (tag === 'p:grpSp') {
      const transform = readGroupTransform(block)
      const children = readShapes(element.inner, ctx, `${prefix}g${out.length}-`)
      for (const [childIndex, child] of children.entries()) {
        out.push({
          ...child,
          id: `${prefix}g${out.length}-${childIndex}-${child.id}`,
          box: transform ? transformBox(child.box, transform) : child.box,
        })
      }
      continue
    }
    const shape =
      tag === 'p:pic'
        ? parsePictureShape(block, ctx)
        : tag === 'p:graphicFrame'
          ? parseTableShape(block, ctx.theme)
          : parseTextShape(block, ctx)
    if (!shape) continue
    out.push({ ...shape, id: shape.id ? `${prefix}${shape.id}` : `${prefix}${tag}-${out.length}` })
  }
  return out
}

function readBackground(cSldInner: string, theme: PptxTheme): string | undefined {
  const bg = sliceElement(cSldInner, 'p:bg')
  if (!bg) return undefined
  return readFill(bg.inner, theme)
}

/** 页面底色：幻灯片自己没写 `p:bg` 时按版式、母版继承。 */
function inheritedBackground(options: {
  theme: PptxTheme
  layoutXml?: string
  masterXml?: string
}): string | undefined {
  for (const xml of [options.layoutXml ?? '', options.masterXml ?? '']) {
    const cSld = sliceElement(xml, 'p:cSld')
    const color = cSld ? readBackground(cSld.inner, options.theme) : undefined
    if (color) return color
  }
  return undefined
}

/** 解析一页幻灯片的形状版式。 */
export function parseSlideLayout(
  slideXml: string,
  options: {
    theme: PptxTheme
    layoutXml?: string
    masterXml?: string
    image?: (relId: string) => PptxPicture | undefined
  },
): PptxSlideLayout {
  const ctx: ParseContext = {
    theme: options.theme,
    layout: readPlaceholders(options.layoutXml ?? ''),
    master: readPlaceholders(options.masterXml ?? ''),
    image: options.image ?? (() => undefined),
  }
  const cSld = sliceElement(String(slideXml ?? ''), 'p:cSld')
  if (!cSld) return { shapes: [] }
  const tree = sliceElement(cSld.inner, 'p:spTree')
  const background =
    readBackground(cSld.inner, options.theme) ??
    inheritedBackground({ theme: options.theme, layoutXml: options.layoutXml, masterXml: options.masterXml })
  return {
    ...(background ? { background } : {}),
    shapes: tree ? readShapes(tree.inner, ctx) : [],
  }
}
