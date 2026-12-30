/**
 * Canonical 文档模型 ← `.xlsx`（边界适配器，导入方向）。
 *
 * 一张工作表对应模型里的一个 `sheet` 顶层块：表名放进 `name`，单元格复用表格的
 * 行/格结构（`rows` / `cells`），合并区写成锚点格的 `colSpan` / `rowSpan`，列宽
 * 写成 `widths`（相对权重）。
 *
 * 单元格内容取 **Excel 显示的文本**（`cell.text`）：百分数、货币、日期在 Excel 里
 * 长什么样，模型里就是什么样——模型是可见层的权威事实源。同时把**原值与格式代码**
 * 记在同一个格子上（`value` / `numberFormat`）：`runs` 是看得见的 `12.50%`，`value`
 * 是能排序求和的 `0.125`。导出 XLSX 时按原值写回并套上格式代码，数字、日期、公式
 * 都是活的。模型里没有原值的格子（手改过、纯文字）就只能按文本写回。
 *
 * 公式**进模型**（`formula`，不含 `=`）：缓存结果写进 `runs` 当可见文本，导出时写回
 * 公式与缓存结果；Excel 还没算过结果的公式只有公式文本、可见层是空格，报告写明。
 *
 * 纯数据 + 纯函数（解析用 ExcelJS，不碰 DOM），主进程、渲染进程与 node 测试共用。
 */

import ExcelJS, {
  type Border as ExcelBorder,
  type Borders,
  type Cell as ExcelCell,
  type Color,
  type Font as ExcelFont,
  type Worksheet as ExcelWorksheet,
} from 'exceljs'
import JSZip from 'jszip'
import {
  DOC_BORDER_STYLES,
  DOC_FONT_NAME_BAD,
  DOC_FONT_NAME_MAX,
  DOC_FORMULA_MAX,
  DOC_MODEL_VERSION,
  DOC_ROW_HEIGHT_MAX,
  DOC_NUMBER_FORMAT_MAX,
  DOC_SIZE_MAX,
  DOC_SIZE_MIN,
  DOC_SHEET_NAME_BAD,
  DOC_SHEET_NAME_MAX,
  DocModelError,
  validateDocument,
  type DocAnchor,
  type DocBorderLine,
  type DocBorderStyle,
  type DocCellBorder,
  type DocCellBorders,
  type DocDocument,
  type DocInline,
  type DocMark,
  type DocSheetNode,
  type DocTableCell,
  type DocTableRow,
} from './doc-model'
import { createReport, recordReport, type ConversionReport } from './doc-report'

/** 一份工作簿最多导入这么多张表。 */
export const XLSX_IMPORT_MAX_SHEETS = 30
/** 单张表最多导入这么多行（表的「已用区域」）；超出部分记入报告。 */
export const XLSX_IMPORT_MAX_ROWS = 2000
/** 单张表最多导入这么多列；超出部分记入报告。 */
export const XLSX_IMPORT_MAX_COLUMNS = 64
/** 整份工作簿最多导入这么多单元格；预算用完后剩余的行/表记入报告。 */
export const XLSX_IMPORT_MAX_CELLS = 20_000

/** 列宽缺省值（Excel 默认列宽，单位是字符）。 */
const DEFAULT_COLUMN_WIDTH = 9
/** Excel 没写 `defaultRowHeight` 时的默认行高（磅）。 */
const DEFAULT_ROW_HEIGHT = 15

export interface ImportedXlsx {
  document: DocDocument
  report: ConversionReport
}

export interface ImportXlsxOptions {
  /** 工作区相对路径或文件名，写进 `provenance.path`。 */
  path?: string
  /** 文档标题；缺省时用文件名。 */
  title?: string
  /** 原始包的锚点（字节数 + sha256），由主进程算好传进来。 */
  anchor?: DocAnchor
}

interface Counts {
  sheets: number
  rows: number
  cells: number
  merges: number
  formulas: number
  missingResults: number
  numberFormats: number
  themeColors: number
  styledCells: number
  hiddenSheets: number
  headerRows: number
  frozenSheets: number
  rowHeightSheets: number
  drawings: number
  charts: number
  droppedRows: number
  droppedColumns: number
  droppedSheets: number
  droppedCells: number
  renamedSheets: number
}

function emptyCounts(): Counts {
  return {
    sheets: 0,
    rows: 0,
    cells: 0,
    merges: 0,
    formulas: 0,
    missingResults: 0,
    numberFormats: 0,
    themeColors: 0,
    styledCells: 0,
    hiddenSheets: 0,
    headerRows: 0,
    frozenSheets: 0,
    rowHeightSheets: 0,
    drawings: 0,
    charts: 0,
    droppedRows: 0,
    droppedColumns: 0,
    droppedSheets: 0,
    droppedCells: 0,
    renamedSheets: 0,
  }
}

/* ------------------------------------------------------------------ */
/* 颜色与样式                                                          */
/* ------------------------------------------------------------------ */

/** ExcelJS 的颜色：`argb`（8 位，前两位是透明度）或 `theme`（需工作簿主题，不进模型）。 */
function hexColor(color: Partial<Color> | undefined): string | undefined {
  const argb = color?.argb
  if (typeof argb !== 'string') return undefined
  const digits = argb.replace(/^#/, '')
  if (/^[0-9A-Fa-f]{8}$/.test(digits)) return `#${digits.slice(2).toUpperCase()}`
  if (/^[0-9A-Fa-f]{6}$/.test(digits)) return `#${digits.toUpperCase()}`
  return undefined
}

function fontMarks(font: Partial<ExcelFont> | undefined, counts: Counts): DocMark[] {
  if (!font) return []
  // ExcelJS 会给只设了数字格式、没单独设字体的格套上工作簿默认字体（Calibri 11），
  // 那不是模型里的显式样式，当它不存在
  const isDefault =
    font.size === 11 &&
    font.name === 'Calibri' &&
    font.scheme === 'minor' &&
    !font.bold &&
    !font.italic &&
    !font.strike &&
    !font.underline
  if (isDefault) return []
  const marks: DocMark[] = []
  if (font.bold) marks.push({ type: 'bold' })
  if (font.italic) marks.push({ type: 'italic' })
  const underline = font.underline as unknown
  if (underline && underline !== 'none') marks.push({ type: 'underline' })
  if (font.strike) marks.push({ type: 'strike' })
  const color = hexColor(font.color)
  if (color) marks.push({ type: 'color', value: color })
  else if (font.color && typeof font.color.theme === 'number') counts.themeColors += 1
  const size = typeof font.size === 'number' && Number.isFinite(font.size) ? font.size : undefined
  if (size !== undefined) {
    const points = Math.min(DOC_SIZE_MAX, Math.max(DOC_SIZE_MIN, Math.round(size * 2) / 2))
    marks.push({ type: 'size', value: points })
  }
  // 字体名：只有格子上确实指定了字体（不是 Calibri 那套工作簿默认字体）才进模型，
  // 否则一张表每个格都背一个字体名，导出时反倒把默认字体写死成各家不同名字
  const fontName = typeof font.name === 'string' ? font.name.trim() : ''
  if (fontName && fontName !== 'Calibri' && font.scheme !== 'minor' && fontName.length <= DOC_FONT_NAME_MAX && !DOC_FONT_NAME_BAD.test(fontName)) {
    marks.push({ type: 'font', value: fontName })
  }
  return marks
}

/** 边框线型归档到模型支持的四种可见线型，宽度取最接近的 1/8 磅步进值。 */
function borderLine(border: Partial<ExcelBorder> | undefined): DocCellBorder | undefined {
  const style = border?.style
  if (!style) return undefined
  let mapped: DocBorderStyle = 'solid'
  let width = 0.75
  if (style === 'double') {
    mapped = 'double'
    width = 1.5
  } else if (style === 'dotted') {
    mapped = 'dotted'
    width = 0.75
  } else if (style === 'dashed' || style === 'dashDot' || style === 'dashDotDot' || style === 'slantDashDot') {
    mapped = 'dashed'
    width = 0.75
  } else if (style === 'medium') width = 1.5
  else if (style === 'mediumDashed' || style === 'mediumDashDot' || style === 'mediumDashDotDot') {
    mapped = 'dashed'
    width = 1.5
  } else if (style === 'thick') width = 2.25
  else if (style === 'hair') width = 0.5
  if (!DOC_BORDER_STYLES.includes(mapped)) mapped = 'solid'
  const line: DocBorderLine = { style: mapped, width, color: hexColor(border.color) ?? '#000000' }
  return line
}

function cellBorders(borders: Partial<Borders> | undefined): DocCellBorders | undefined {
  if (!borders) return undefined
  const out: DocCellBorders = {}
  const top = borderLine(borders.top)
  const left = borderLine(borders.left)
  const bottom = borderLine(borders.bottom)
  const right = borderLine(borders.right)
  if (top) out.top = top
  if (left) out.left = left
  if (bottom) out.bottom = bottom
  if (right) out.right = right
  return Object.keys(out).length > 0 ? out : undefined
}

/** 单元格底纹：只认实心填充（渐变、图案填充不进模型）。 */
function cellShade(cell: ExcelCell): string | undefined {
  const fill = cell.fill as unknown
  if (!fill || typeof fill !== 'object') return undefined
  const record = fill as { type?: string; pattern?: string; fgColor?: Color }
  if (record.type !== 'pattern' || record.pattern !== 'solid') return undefined
  return hexColor(record.fgColor)
}

/* ------------------------------------------------------------------ */
/* 数字与日期的显示文本                                                */
/* ------------------------------------------------------------------ */

/**
 * ExcelJS 的 `cell.text` 对数字只给原始值（`0.25`），不套 `numFmt`；而模型要的是
 * Excel 里**显示出来**的文字（`25.00%`）。这里按常见格式代码还原：百分数、千分位、
 * 固定小数位、货币符号与日期/时间。认不出的格式返回 `undefined`，由调用方退回
 * `cell.text`。
 */

const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
]
const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

const pad2 = (value: number, width = 2): string => String(value).padStart(width, '0')

/** 日期格式代码：没有数字占位符，字母只有 y/m/d/h/s（以及 am/pm）。 */
function isDatePattern(pattern: string): boolean {
  const probe = pattern
    .replace(/"[^"]*"/g, '')
    .replace(/\[[^\]]*\]/g, '')
    .replace(/\\(.)/g, '')
    .replace(/[^\x20-\x7e]/g, '')
  if (/[#0?]/.test(probe)) return false
  if (!/[ymdhs]/i.test(probe)) return false
  const letters = probe.toLowerCase().replace(/am\/pm|a\/p/g, '').replace(/[^a-z]/g, '')
  return /^[ymdhs]+$/.test(letters)
}

/** 日期按格式代码渲染；`AM/PM`、月/分同名时依靠相邻的 `:` 与小时标记区分。 */
function formatDateDisplay(date: Date, pattern: string | undefined): string | undefined {
  if (!pattern || !isDatePattern(pattern)) return undefined
  const year = date.getUTCFullYear()
  const month = date.getUTCMonth() + 1
  const day = date.getUTCDate()
  const hour = date.getUTCHours()
  const minute = date.getUTCMinutes()
  const second = date.getUTCSeconds()
  const twelve = hour % 12 === 0 ? 12 : hour % 12
  const hasAmPm = /am\/pm|a\/p/i.test(pattern)
  const parts = pattern.match(/"[^"]*"|\\.|yyyy|yy|mmmm|mmm|mm|m|dddd|ddd|dd|d|hh|h|ss|s|am\/pm|a\/p|./gi) ?? []
  const out: string[] = []
  let afterHour = false
  for (const [index, raw] of parts.entries()) {
    const token = raw.toLowerCase()
    let text = raw
    if (raw.startsWith('"')) text = raw.slice(1, -1)
    else if (raw.startsWith('\\')) text = raw.slice(1)
    else if (token === 'yyyy') text = pad2(year, 4)
    else if (token === 'yy') text = pad2(year % 100)
    else if (token === 'mmmm') text = MONTH_NAMES[month - 1] ?? ''
    else if (token === 'mmm') text = (MONTH_NAMES[month - 1] ?? '').slice(0, 3)
    else if (token === 'dddd') text = WEEKDAY_NAMES[date.getUTCDay()] ?? ''
    else if (token === 'ddd') text = (WEEKDAY_NAMES[date.getUTCDay()] ?? '').slice(0, 3)
    else if (token === 'dd') text = pad2(day)
    else if (token === 'd') text = String(day)
    else if (token === 'hh') text = pad2(hasAmPm ? twelve : hour)
    else if (token === 'h') text = String(hasAmPm ? twelve : hour)
    else if (token === 'ss') text = pad2(second)
    else if (token === 's') text = String(second)
    else if (token === 'am/pm') text = hour < 12 ? 'AM' : 'PM'
    else if (token === 'a/p') text = hour < 12 ? 'A' : 'P'
    else if (token === 'mm' || token === 'm') {
      const next = (parts[index + 1] ?? '').trim()
      const isMinute = afterHour || next.startsWith(':')
      if (isMinute) text = token === 'mm' ? pad2(minute) : String(minute)
      else text = token === 'mm' ? pad2(month) : String(month)
    }
    if (token === 'h' || token === 'hh') afterHour = true
    else if (token !== ':') afterHour = false
    out.push(text)
  }
  return out.join('').trim()
}

/** 没有可用格式代码时的日期写法（`yyyy-mm-dd`，带时间时补 `hh:mm`）。 */
function isoDateText(date: Date): string {
  const ymd = `${pad2(date.getUTCFullYear(), 4)}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`
  const hm = `${pad2(date.getUTCHours())}:${pad2(date.getUTCMinutes())}`
  return hm === '00:00' ? ymd : `${ymd} ${hm}`
}

/** 按 `;` 切格式段，忽略引号与方括号里的分号（正数段;负数段;零值段;文本段）。 */
function splitFormatSections(pattern: string): string[] {
  const sections: string[] = []
  let current = ''
  let quoted = false
  let bracketed = false
  for (const ch of pattern) {
    if (ch === '"') quoted = !quoted
    else if (!quoted && ch === '[') bracketed = true
    else if (!quoted && ch === ']') bracketed = false
    if (ch === ';' && !quoted && !bracketed) {
      sections.push(current)
      current = ''
      continue
    }
    current += ch
  }
  sections.push(current)
  return sections
}

/** `[$¥-804]` 展开成货币符号；`[Red]` 这类颜色/条件标记与 `_` `*` 占位丢掉。 */
function normalizeFormatSection(section: string): string {
  let out = ''
  let quoted = false
  for (let i = 0; i < section.length; i += 1) {
    const ch = section[i] ?? ''
    if (ch === '"') {
      quoted = !quoted
      out += ch
      continue
    }
    if (quoted) {
      out += ch
      continue
    }
    if (ch === '\\') {
      out += section[i + 1] ?? ''
      i += 1
      continue
    }
    if (ch === '[') {
      const end = section.indexOf(']', i)
      const body = end < 0 ? '' : section.slice(i + 1, end)
      i = end < 0 ? section.length : end
      if (body.startsWith('$')) out += body.slice(1).split('-')[0] ?? ''
      continue
    }
    if (ch === '_' || ch === '*') {
      out += ch === '_' ? ' ' : ''
      i += 1
      continue
    }
    out += ch
  }
  return out
}

function unquoteFormatText(text: string): string {
  return text.replace(/"([^"]*)"/g, '$1').replace(/\?/g, '').trim()
}

/** 拆成货币/前缀 + 数字核心 + 后缀，带千分位与固定小数位。 */
function formatFixedNumber(value: number, decimals: number, grouping: boolean): string {
  const places = Math.max(0, Math.min(10, decimals))
  const [whole, fraction] = Math.abs(value).toFixed(places).split('.')
  const head = grouping ? (whole ?? '0').replace(/\B(?=(\d{3})+(?!\d))/g, ',') : whole ?? '0'
  const sign = value < 0 ? '-' : ''
  return fraction !== undefined ? `${sign}${head}.${fraction}` : `${sign}${head}`
}

/** Excel 序列值转日期（1900 日期系统，`25569` 即 1970-01-01 的序列值）。 */
function excelSerialDate(serial: number): Date {
  return new Date(Math.round((serial - 25569) * 86400000))
}

/** 日期转 Excel 序列值；与 ExcelJS 的 `dateToExcel` 同一算法，导出再导入不漂移。 */
function excelDateSerial(date: Date): number {
  return date.getTime() / 86400000 + 25569
}

function formatNumberDisplay(value: number, fmt: string | undefined): string | undefined {
  const pattern = fmt?.trim()
  if (!pattern || /^general$/i.test(pattern)) return undefined
  const sections = splitFormatSections(pattern)
  let section = sections[0] ?? ''
  let magnitude = value
  if (value < 0 && sections.length > 1) {
    section = sections[1] ?? ''
    magnitude = -value
  }
  if (/^general$/i.test(section.trim())) return undefined
  if (isDatePattern(section)) return formatDateDisplay(excelSerialDate(magnitude), section)

  const normalized = normalizeFormatSection(section)
  // 引号里的字面文字等长替换成 x，这样正则命中位置还能直接拿来切 normalized
  const probe = normalized.replace(/"[^"]*"/g, (quote) => 'x'.repeat(quote.length))
  const match = /[#0?][#0?,]*(?:\.[#0?]+)?/.exec(probe)
  if (!match) return undefined
  const core = match[0]
  const fraction = /\.([#0?]+)/.exec(core)?.[1] ?? ''
  const decimals = fraction.replace(/\?/g, '').length
  const grouping = core.includes(',')
  const percent = probe.includes('%')
  const shown = percent ? magnitude * 100 : magnitude
  const digits = formatFixedNumber(shown, decimals, grouping)
  const prefix = unquoteFormatText(normalized.slice(0, match.index))
  const suffix = unquoteFormatText(normalized.slice(match.index + core.length))
  return `${prefix}${digits}${suffix}`
}

/** 单元格的显示文本：数字/日期按 `numFmt` 还原，其余直接用 `cell.text`。 */
function cellDisplayText(cell: ExcelCell): string {
  const value = cell.value
  const fmt = typeof cell.numFmt === 'string' ? cell.numFmt : undefined
  if (typeof value === 'number') return formatNumberDisplay(value, fmt) ?? cell.text
  if (value instanceof Date) return formatDateDisplay(value, fmt) ?? isoDateText(value)
  if (typeof value === 'object' && value !== null && 'formula' in value) {
    const result = cell.result
    if (typeof result === 'number') return formatNumberDisplay(result, fmt) ?? cell.text
    if (result instanceof Date) return formatDateDisplay(result, fmt) ?? isoDateText(result)
  }
  return cell.text
}

/** 首行能不能当表头：每个有内容的格都是文字（含富文本、链接、文字结果的公式）。 */
function isTextCell(cell: ExcelCell): boolean {
  const value = cell.value
  if (typeof value === 'string') return true
  if (typeof value !== 'object' || value === null) return false
  if ('richText' in value || 'hyperlink' in value) return true
  if ('formula' in value) return typeof cell.result === 'string'
  return false
}

/* ------------------------------------------------------------------ */
/* 单元格 → 行内内容                                                   */
/* ------------------------------------------------------------------ */

function textRuns(text: string, marks: DocMark[]): DocInline[] {
  const out: DocInline[] = []
  const pieces = text.split(/\r?\n/)
  for (const [index, piece] of pieces.entries()) {
    if (index > 0) out.push({ type: 'break' })
    if (piece === '') continue
    out.push(marks.length > 0 ? { type: 'text', text: piece, marks } : { type: 'text', text: piece })
  }
  return out
}

/** 只放行能在应用内安全打开的链接协议；其余只留文字并记入报告。 */
const SAFE_LINK = /^(https?:|mailto:)/i

interface CellContent {
  runs: DocInline[]
  /** 单元格是否有内容（含纯样式空单元格不算内容）。 */
  hasText: boolean
  /** 原始值：数字、布尔，日期写成 Excel 序列值。 */
  value?: number | boolean
  /** Excel 数字格式代码（`0.00%`、`#,##0.00`、`yyyy-mm-dd`）。 */
  numberFormat?: string
  /** 公式文本（不含开头的 `=`）。 */
  formula?: string
  /** 格子读不到可见文字时，格子自身的字符格式（导出时不再丢粗体、字号）。 */
  marks?: DocMark[]
}

/** 公式文本：去掉开头的 `=`；过长的不进模型（返回 undefined）。 */
function formulaText(cell: ExcelCell): string | undefined {
  const raw = typeof cell.formula === 'string' ? cell.formula.trim().replace(/^=/, '') : ''
  return raw !== '' && raw.length <= DOC_FORMULA_MAX ? raw : undefined
}

/** 单元格带的数字格式代码；`General` 或缺省、超长的不进模型。 */
function numberFormatOf(cell: ExcelCell): string | undefined {
  const fmt = typeof cell.numFmt === 'string' ? cell.numFmt.trim() : ''
  return fmt !== '' && !/^general$/i.test(fmt) && fmt.length <= DOC_NUMBER_FORMAT_MAX ? fmt : undefined
}

/** 单元格的原值与格式代码；没有可计算的值（纯文字、富文本）时返回空对象。 */
function cellRaw(cell: ExcelCell): { value?: number | boolean; numberFormat?: string } {
  const value = cell.value
  const result = typeof cell.formula === 'string' ? cell.result : undefined
  let raw: number | boolean | undefined
  if (typeof value === 'number') raw = value
  else if (typeof value === 'boolean') raw = value
  else if (value instanceof Date) raw = excelDateSerial(value)
  else if (typeof result === 'number') raw = result
  else if (typeof result === 'boolean') raw = result
  else if (result instanceof Date) raw = excelDateSerial(result)
  if (raw === undefined) return {}
  const numberFormat = numberFormatOf(cell)
  return { value: raw, ...(numberFormat ? { numberFormat } : {}) }
}

function readCellContent(cell: ExcelCell, counts: Counts, report: ConversionReport): CellContent {
  const value = cell.value
  if (value === null || value === undefined) return { runs: [], hasText: false }

  // 富文本：逐段读字体，保留粗体 / 斜体 / 颜色 / 字号
  if (typeof value === 'object' && 'richText' in value && Array.isArray(value.richText)) {
    const runs: DocInline[] = []
    for (const part of value.richText) {
      if (typeof part.text !== 'string' || part.text === '') continue
      const marks = fontMarks(part.font ?? cell.font, counts)
      runs.push(...textRuns(part.text, marks))
    }
    return { runs, hasText: runs.length > 0 }
  }

  // 公式：缓存结果当可见文本，公式文本本身进模型
  const hasFormula = typeof cell.formula === 'string'
  if (hasFormula) {
    counts.formulas += 1
    if (cell.result === undefined || cell.result === null) {
      counts.missingResults += 1
      const formula = formulaText(cell)
      // 缓存结果缺席就把可见文字落空，但格子自己的格式（合计行常见粗体）不能跟着丢：
      // 数字格式代码进 `numberFormat`，字体进 `marks`，导出时照样写回
      const numberFormat = numberFormatOf(cell)
      const marks = fontMarks(cell.font, counts)
      return {
        runs: [],
        hasText: false,
        ...(numberFormat ? { numberFormat } : {}),
        ...(formula ? { formula } : {}),
        ...(marks.length > 0 ? { marks } : {}),
      }
    }
  }

  // 超链接：文字保留，安全的协议带成链接标记
  if (typeof value === 'object' && 'hyperlink' in value && typeof value.hyperlink === 'string') {
    const text = typeof value.text === 'string' ? value.text : cellDisplayText(cell)
    if (text === '') return { runs: [], hasText: false }
    const marks = fontMarks(cell.font, counts)
    if (SAFE_LINK.test(value.hyperlink)) marks.push({ type: 'link', href: value.hyperlink })
    else recordReport(report, '无法识别的链接协议', 'degraded', 1, '只保留链接文字，协议不进入模型')
    return { runs: textRuns(text, marks), hasText: true }
  }

  const text = cellDisplayText(cell)
  if (typeof text !== 'string' || text.trim() === '') {
    const raw = cellRaw(cell)
    const formula = formulaText(cell)
    const numberFormat = raw.numberFormat ?? numberFormatOf(cell)
    if (raw.value === undefined && formula === undefined) return { runs: [], hasText: false }
    const marks = fontMarks(cell.font, counts)
    return {
      runs: [],
      hasText: false,
      ...raw,
      ...(numberFormat ? { numberFormat } : {}),
      ...(formula ? { formula } : {}),
      ...(marks.length > 0 ? { marks } : {}),
    }
  }
  const marks = fontMarks(cell.font, counts)
  const formula = formulaText(cell)
  return { runs: textRuns(text, marks), hasText: true, ...cellRaw(cell), ...(formula ? { formula } : {}) }
}

function horizontalAlign(cell: ExcelCell): DocTableCell['align'] | undefined {
  const raw = cell.alignment?.horizontal
  if (raw === 'center' || raw === 'centerContinuous') return 'center'
  if (raw === 'right') return 'right'
  if (raw === 'justify' || raw === 'distributed') return 'justify'
  return undefined
}

function verticalAlign(cell: ExcelCell): DocTableCell['vAlign'] | undefined {
  const raw = cell.alignment?.vertical
  if (raw === 'middle') return 'center'
  if (raw === 'bottom') return 'bottom'
  return undefined
}

function wrapTextOn(cell: ExcelCell): boolean {
  return cell.alignment?.wrapText === true
}

/* ------------------------------------------------------------------ */
/* 包准备：去掉 ExcelJS 读不动的 DrawingML                             */
/* ------------------------------------------------------------------ */

/**
 * 去掉绘图部件（图表、图片、形状）再交给 ExcelJS：它会因读不懂的 drawing
 * 拒掉整份工作簿，而我们要的只是单元格的值与样式。同时数一下删掉了什么，
 * 好写进转换报告。源文件不动。
 */
async function stripDrawings(bytes: Uint8Array): Promise<{ bytes: Uint8Array; drawings: number; charts: number }> {
  const zip = await JSZip.loadAsync(bytes)
  const names = Object.keys(zip.files)
  const drawingParts = names.filter((name) => /^xl\/drawings\/.+\.xml$/i.test(name))
  const chartParts = names.filter((name) => /^xl\/charts\/.+\.xml$/i.test(name))
  if (drawingParts.length === 0) return { bytes, drawings: 0, charts: chartParts.length }

  for (const name of drawingParts) zip.remove(name)
  for (const name of drawingParts) {
    const slash = name.lastIndexOf('/')
    const rels = `${name.slice(0, slash + 1)}_rels/${name.slice(slash + 1)}.rels`
    zip.remove(rels)
  }
  for (const name of names) {
    if (!/\.rels$/i.test(name)) continue
    const file = zip.file(name)
    if (!file) continue
    const xml = await file.async('string')
    const cleaned = xml.replace(/<Relationship\b[^>]*\/drawing"[^>]*\/>/g, '')
    if (cleaned !== xml) zip.file(name, cleaned)
  }
  const rebuilt = await zip.generateAsync({ type: 'uint8array', compression: 'STORE' })
  return { bytes: rebuilt, drawings: drawingParts.length, charts: chartParts.length }
}

/* ------------------------------------------------------------------ */
/* 一张表                                                              */
/* ------------------------------------------------------------------ */

function sheetName(raw: string, index: number, counts: Counts): string {
  const cleaned = raw.replace(DOC_SHEET_NAME_BAD, '_').trim().slice(0, DOC_SHEET_NAME_MAX)
  const name = cleaned === '' ? `Sheet${index + 1}` : cleaned
  if (name !== raw) counts.renamedSheets += 1
  return name
}

/** 工作表视图里的冻结窗格：冻结的行数 / 列数，两个都 0 或没有冻结时返回 undefined。 */
function readFreeze(worksheet: ExcelWorksheet): { rows: number; cols: number } | undefined {
  const views = (worksheet.views ?? []) as Array<{ state?: string; xSplit?: number; ySplit?: number }>
  for (const view of views) {
    if (view.state !== 'frozen') continue
    const rows = Math.max(0, Math.round(view.ySplit ?? 0))
    const cols = Math.max(0, Math.round(view.xSplit ?? 0))
    if (rows > 0 || cols > 0) return { rows, cols }
  }
  return undefined
}

interface SheetPlan {
  node: DocSheetNode | null
  droppedRows: number
  droppedColumns: number
  droppedCells: number
}

function planSheet(
  worksheet: ExcelWorksheet,
  index: number,
  counts: Counts,
  report: ConversionReport,
  budget: { cells: number },
): SheetPlan {
  const plan: SheetPlan = { node: null, droppedRows: 0, droppedColumns: 0, droppedCells: 0 }
  if (worksheet.state !== 'visible') counts.hiddenSheets += 1

  const merges = (worksheet.model.merges ?? []) as string[]
  interface Anchor {
    rowSpan: number
    colSpan: number
  }
  const anchors = new Map<string, Anchor>()
  const covered = new Set<string>()
  let maxRow = Math.max(1, worksheet.rowCount)
  let maxCol = Math.max(1, worksheet.columnCount)
  for (const range of merges) {
    const [start, end] = range.split(':') as [string, string]
    if (!start || !end) continue
    const first = worksheet.getCell(start)
    const last = worksheet.getCell(end)
    const row0 = Number(first.row)
    const col0 = Number(first.col)
    const rowSpan = Math.max(1, Number(last.row) - row0 + 1)
    const colSpan = Math.max(1, Number(last.col) - col0 + 1)
    if (rowSpan === 1 && colSpan === 1) continue
    anchors.set(`${row0},${col0}`, { rowSpan, colSpan })
    maxRow = Math.max(maxRow, row0 + rowSpan - 1)
    maxCol = Math.max(maxCol, col0 + colSpan - 1)
    for (let r = row0; r < row0 + rowSpan; r += 1) {
      for (let c = col0; c < col0 + colSpan; c += 1) {
        if (r === row0 && c === col0) continue
        covered.add(`${r},${c}`)
      }
    }
  }

  const rowsTotal = Math.min(maxRow, XLSX_IMPORT_MAX_ROWS)
  const colsTotal = Math.min(maxCol, XLSX_IMPORT_MAX_COLUMNS)
  plan.droppedRows = Math.max(0, maxRow - rowsTotal)
  plan.droppedColumns = Math.max(0, maxCol - colsTotal)

  // 单元格预算：整份工作簿共用一份，超出时这张表只读一部分行
  let rowsAllowed = rowsTotal
  const perRow = colsTotal
  if (perRow > 0) {
    const affordableRows = Math.floor(Math.max(0, XLSX_IMPORT_MAX_CELLS - budget.cells) / perRow)
    if (affordableRows < rowsAllowed) {
      plan.droppedCells = (rowsAllowed - affordableRows) * perRow
      plan.droppedRows += rowsAllowed - affordableRows
      rowsAllowed = affordableRows
    }
  }
  if (rowsAllowed <= 0) {
    plan.droppedCells += rowsAllowed === 0 ? rowsTotal * colsTotal : 0
    return plan
  }

  const rows: DocTableRow[] = []
  let firstRowLabels = false
  for (let r = 1; r <= rowsAllowed; r += 1) {
    const row = worksheet.getRow(r)
    const cells: DocTableCell[] = []
    let labelsOnly = true
    for (let c = 1; c <= colsTotal; c += 1) {
      if (covered.has(`${r},${c}`)) continue
      const cell = row.getCell(c)
      const content = readCellContent(cell, counts, report)
      if (content.hasText && !isTextCell(cell)) labelsOnly = false
      const anchor = anchors.get(`${r},${c}`)
      const colSpan = anchor && anchor.colSpan > 1 ? anchor.colSpan : undefined
      const rowSpan = anchor && anchor.rowSpan > 1 ? anchor.rowSpan : undefined
      const shade = cellShade(cell)
      const align = horizontalAlign(cell)
      const vAlign = verticalAlign(cell)
      const borders = cellBorders(cell.border as Partial<Borders> | undefined)
      const wrap = wrapTextOn(cell)
      if (content.hasText) {
        counts.cells += 1
        const fmt = cell.numFmt
        if (typeof fmt === 'string' && fmt !== '' && fmt.toLowerCase() !== 'general') counts.numberFormats += 1
      }
      if (shade || align || vAlign || borders || wrap) counts.styledCells += 1
      if (
        content.runs.length === 0 &&
        content.value === undefined &&
        content.formula === undefined &&
        !content.marks &&
        !colSpan &&
        !rowSpan &&
        !shade &&
        !align &&
        !vAlign &&
        !borders &&
        !wrap
      ) {
        cells.push({ runs: [] })
        continue
      }
      cells.push({
        runs: content.runs,
        ...(content.value !== undefined ? { value: content.value } : {}),
        ...(content.numberFormat ? { numberFormat: content.numberFormat } : {}),
        ...(content.formula ? { formula: content.formula } : {}),
        ...(content.marks ? { marks: content.marks } : {}),
        ...(colSpan ? { colSpan } : {}),
        ...(rowSpan ? { rowSpan } : {}),
        ...(shade ? { shade } : {}),
        ...(align ? { align } : {}),
        ...(vAlign ? { vAlign } : {}),
        ...(borders ? { borders } : {}),
        ...(wrap ? { wrap } : {}),
      })
    }
    budget.cells += perRow
    // 去掉行尾的空格（不含合并锚点与带样式/边框的格）
    while (cells.length > 0) {
      const last = cells[cells.length - 1] as DocTableCell
      const plain =
        last.runs.length === 0 &&
        last.value === undefined &&
        last.formula === undefined &&
        !last.marks &&
        !last.colSpan &&
        !last.rowSpan &&
        !last.shade &&
        !last.align &&
        !last.vAlign &&
        !last.borders &&
        !last.wrap
      if (!plain) break
      cells.pop()
    }
    rows.push(cells.length > 0 ? { cells } : { cells: [] })
    if (r === 1 && cells.length > 0 && labelsOnly) firstRowLabels = true
    if (cells.length > 0) counts.rows += 1
  }
  while (rows.length > 0 && (rows[rows.length - 1] as DocTableRow).cells.length === 0) rows.pop()

  // 表头行：Excel 只在「表格对象」里才有显式的表头标记，这里没读它；按惯例把
  // 首行当表头——首行全是文字标签，且下面还有数据行
  if (firstRowLabels && rows.length >= 2) {
    rows[0] = { ...(rows[0] as DocTableRow), header: true }
    counts.headerRows += 1
  }

  // 列宽：只读被导入的列；ExcelJS 的列宽单位是字符数，直接当相对权重用
  const widths: number[] = []
  let hasWidth = false
  for (let c = 1; c <= colsTotal; c += 1) {
    const width = worksheet.getColumn(c).width
    if (typeof width === 'number' && Number.isFinite(width) && width > 0) {
      hasWidth = true
      widths.push(Math.min(1000, Math.max(0.5, Math.round(width * 100) / 100)))
    } else widths.push(DEFAULT_COLUMN_WIDTH)
  }

  // 行高：ExcelJS 把 `row/@ht` 读成 `row.height`（磅）；整张表都是默认行高时不写
  const defaultHeight =
    typeof worksheet.properties?.defaultRowHeight === 'number' ? worksheet.properties.defaultRowHeight : DEFAULT_ROW_HEIGHT
  const heights: number[] = []
  let hasHeight = false
  for (let r = 1; r <= rows.length; r += 1) {
    const height = worksheet.getRow(r).height
    const value =
      typeof height === 'number' && Number.isFinite(height) && height > 0 && height <= DOC_ROW_HEIGHT_MAX
        ? Math.round(height * 100) / 100
        : defaultHeight
    if (Math.abs(value - defaultHeight) > 0.05) hasHeight = true
    heights.push(value)
  }
  if (hasHeight) counts.rowHeightSheets += 1

  // 冻结窗格：ExcelJS 把 `pane` 的 xSplit / ySplit 读成视图上的冻结列数 / 行数
  const freeze = readFreeze(worksheet)
  if (freeze) counts.frozenSheets += 1

  counts.merges += anchors.size
  counts.sheets += 1
  plan.node = {
    type: 'sheet',
    name: sheetName(worksheet.name, index, counts),
    ...(rows.length > 0 && hasWidth ? { widths } : {}),
    ...(rows.length > 0 && hasHeight ? { heights } : {}),
    ...(freeze ? { freeze } : {}),
    rows,
  }
  return plan
}

/* ------------------------------------------------------------------ */
/* 入口                                                                */
/* ------------------------------------------------------------------ */

/**
 * 解析一份 `.xlsx` 的字节成模型 + 转换报告。
 *
 * 读不动的文件（不是 zip、没有工作表、ExcelJS 解析失败）抛错，错误消息写明
 * 原因——调用方会把它原样显示在界面上。
 */
export async function importXlsxBytes(bytes: Uint8Array, options: ImportXlsxOptions = {}): Promise<ImportedXlsx> {
  const prepared = await stripDrawings(bytes)
  const workbook = new ExcelJS.Workbook()
  try {
    const copy = prepared.bytes.buffer.slice(
      prepared.bytes.byteOffset,
      prepared.bytes.byteOffset + prepared.bytes.byteLength,
    ) as ArrayBuffer
    // 绘图部件已经被去掉，这一步只是再让 ExcelJS 跳过残留的 drawing 引用
    await workbook.xlsx.load(copy, { ignoreNodes: ['drawing'] })
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new Error(`不是有效的 .xlsx，或文件已损坏（${reason}）`)
  }
  const worksheets = workbook.worksheets
  if (worksheets.length === 0) throw new Error('这份 .xlsx 里没有任何工作表')

  const counts = emptyCounts()
  counts.drawings = prepared.drawings
  counts.charts = prepared.charts
  const report = createReport({ direction: 'import', sourceFormat: 'xlsx', targetFormat: 'model' })

  const budget = { cells: 0 }
  const readable = worksheets.slice(0, XLSX_IMPORT_MAX_SHEETS)
  counts.droppedSheets = worksheets.length - readable.length
  const sheets: DocSheetNode[] = []
  for (const [index, worksheet] of readable.entries()) {
    const plan = planSheet(worksheet, index, counts, report, budget)
    counts.droppedRows += plan.droppedRows
    counts.droppedColumns += plan.droppedColumns
    counts.droppedCells += plan.droppedCells
    if (plan.node) sheets.push(plan.node)
    else counts.droppedSheets += 1
  }
  if (sheets.length === 0) throw new Error('这份 .xlsx 里没有可导入的工作表内容')

  const document: DocDocument = {
    version: DOC_MODEL_VERSION,
    ...(options.title ? { title: options.title } : {}),
    provenance: {
      format: 'xlsx',
      ...(options.path ? { path: options.path } : {}),
      ...(options.anchor ? { anchor: options.anchor } : {}),
    },
    blocks: sheets,
  }
  const problems = validateDocument(document)
  if (problems.length > 0) {
    throw new DocModelError(
      `Excel 导入的模型校验失败（${problems.length} 项）：${problems.slice(0, 3).join('；')}`,
      problems,
    )
  }

  if (options.anchor) report.source = options.anchor
  recordReport(report, '工作表', 'preserved', counts.sheets)
  recordReport(report, '有内容的行', 'preserved', counts.rows)
  recordReport(report, '单元格内容', 'preserved', counts.cells)
  recordReport(report, '合并单元格', 'preserved', counts.merges)
  recordReport(
    report,
    '表头行',
    'degraded',
    counts.headerRows,
    '工作表没有显式表头标记，首行全是文字标签时按表头写入模型',
  )
  recordReport(report, '单元格样式', 'preserved', counts.styledCells, '字体、字号、字色、底纹、对齐与边框按模型写入')
  recordReport(
    report,
    '数字格式',
    'preserved',
    counts.numberFormats,
    '显示文本之外，原值与格式代码也进模型（value / numberFormat），导出时按数值写回',
  )
  recordReport(
    report,
    '公式',
    'preserved',
    counts.formulas - counts.missingResults,
    '公式文本与缓存结果都进模型，导出时写回公式，Excel 打开时重算',
  )
  recordReport(
    report,
    '缺少缓存结果的公式',
    'degraded',
    counts.missingResults,
    '公式文本与数字格式代码进模型，但源文件里没存算过的结果，可见层是空格；导出后在 Excel / WPS 里打开才会重算并显示',
  )
  recordReport(
    report,
    '按主题着色的文字',
    'degraded',
    counts.themeColors,
    '主题色需要工作簿主题才能解析，这些文字按默认黑色带入',
  )
  recordReport(report, '隐藏的工作表', 'degraded', counts.hiddenSheets, '隐藏的工作表按普通工作表导入')
  recordReport(report, '重命名的表名', 'degraded', counts.renamedSheets, '表名超长或含 Excel 不允许的字符，已清洗成合法表名')
  recordReport(
    report,
    '图片、图表与形状',
    'dropped',
    counts.drawings + counts.charts,
    '绘图部件不进入模型，导入后需要重新插入',
  )
  recordReport(
    report,
    '超出上限的工作表',
    'dropped',
    counts.droppedSheets,
    `一份工作簿只导入前 ${XLSX_IMPORT_MAX_SHEETS} 张表`,
  )
  recordReport(
    report,
    '冻结窗格',
    'preserved',
    counts.frozenSheets,
    '冻结的行数/列数进模型，导出后还原；滚动时表头与左侧标签保持可见',
  )
  recordReport(
    report,
    '行高',
    'preserved',
    counts.rowHeightSheets,
    '自定义过的行高进模型，导出后按原值还原',
  )
  recordReport(report, '超出上限的行', 'dropped', counts.droppedRows, `单张表只导入前 ${XLSX_IMPORT_MAX_ROWS} 行`)
  recordReport(
    report,
    '超出上限的列',
    'dropped',
    counts.droppedColumns,
    `单张表只导入前 ${XLSX_IMPORT_MAX_COLUMNS} 列`,
  )
  recordReport(
    report,
    '超出上限的单元格',
    'dropped',
    counts.droppedCells,
    `整份工作簿最多导入 ${XLSX_IMPORT_MAX_CELLS} 个单元格`,
  )
  return { document, report }
}
