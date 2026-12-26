/**
 * Word / Excel / PowerPoint 的文字提取，给 `read_file` 用。
 *
 * 和 `pdf-text.ts` 同一个理由：「读一份上传的 Word / Excel / PPT」过去是模型
 * 自己临时装库、写脚本、再清理，一次要花四五个工具往返；PDF 收敛进 `read_file`
 * 之后，办公三件套也走同一条路——用包里已有的 mammoth / exceljs / jszip，不新增
 * 依赖，也不要求机器上装 Python。
 *
 * 只取文字，不还原排版：Word 段落、Excel 单元格（按行列成 TSV）、PPT 按页和备注。
 * 排版、图片、图表要看效果走应用内预览（LibreOffice 转 PDF）。
 */
import JSZip from 'jszip'
import {
  notesParagraphs,
  notesPartOf,
  parseRelationships,
  relsPathOf,
  slideNumber,
  slideOrder,
  slideParagraphs,
} from '../shared/pptx-xml'

export type OfficeTextFormat = 'docx' | 'xlsx' | 'pptx'

/** 源文件大小上限；带图带版的办公文件常见 5–20 MB，与 PDF 一样给到 32 MB。 */
export const OFFICE_MAX_BYTES = 32 * 1024 * 1024
/** 一次最多返回多少字符，和 `pdf-text.ts` 同口径（约 20 万，中文约 10 万字）。 */
export const OFFICE_MAX_CHARS = 200_000
/** Excel：最多读几个工作表、每个表多少行、多少列。 */
export const XLSX_MAX_SHEETS = 20
export const XLSX_MAX_ROWS = 200
export const XLSX_MAX_COLUMNS = 40
/** PowerPoint：最多读多少页幻灯片（与预览的 MAX_SLIDES 对齐）。 */
export const PPTX_MAX_SLIDES = 200

const FORMAT_BY_EXTENSION: Record<string, OfficeTextFormat> = {
  docx: 'docx',
  docm: 'docx',
  dotx: 'docx',
  xlsx: 'xlsx',
  xlsm: 'xlsx',
  xltx: 'xlsx',
  pptx: 'pptx',
  pptm: 'pptx',
  potx: 'pptx',
}

export interface OfficeTextResult {
  /** 提取到的纯文字；空串表示文件里没有可读文字。 */
  text: string
  /** 超出上限被截断。 */
  truncated: boolean
  /** Excel 的工作表数 / PowerPoint 的幻灯片数；Word 不填。 */
  units?: number
}

/** 这个路径是不是 read_file 能直接取文字的办公文档；不是返回 null。 */
export function officeTextFormatOf(path: string): OfficeTextFormat | null {
  const matched = /\.([^./\\]+)$/.exec(path)
  if (!matched) return null
  return FORMAT_BY_EXTENSION[(matched[1] ?? '').toLowerCase()] ?? null
}

export async function extractOfficeText(
  bytes: Uint8Array,
  format: OfficeTextFormat,
  maxChars = OFFICE_MAX_CHARS,
): Promise<OfficeTextResult> {
  if (format === 'docx') return extractDocx(bytes, maxChars)
  if (format === 'xlsx') return extractXlsx(bytes, maxChars)
  return extractPptx(bytes, maxChars)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 行尾空格、三连空行、NUL 这类在提取结果里只会浪费上下文的噪音。 */
function tidyText(raw: string): string {
  return raw
    .replace(/\u0000/g, '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** 在字符上限处截断，并保证不把最后一个代理对切成两半。 */
function capText(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false }
  const cut = text.slice(0, maxChars)
  const last = cut.charCodeAt(cut.length - 1)
  const safe = last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut
  return { text: `${safe.trimEnd()}\n…[truncated]`, truncated: true }
}

/* ── Word ─────────────────────────────────────────────────────────── */

async function extractDocx(bytes: Uint8Array, maxChars: number): Promise<OfficeTextResult> {
  const mammoth = (await import('mammoth')).default
  let raw: string
  try {
    // 原样把 Uint8Array 交给 mammoth；Node 的 Buffer 也是 Uint8Array，JSZip 会按视图读取。
    const converted = await mammoth.extractRawText({ buffer: bytes })
    raw = converted.value
  } catch (error) {
    throw new Error(`Word document could not be parsed: ${errorMessage(error)}`)
  }
  return capText(tidyText(raw), maxChars)
}

/* ── Excel ────────────────────────────────────────────────────────── */

/**
 * ExcelJS 遇到不懂的绘图部件（图表、形状）会放弃整本工作簿，所以像渲染进程的
 * 预览那样先剥掉 `xl/drawings/*` 再读；只剥绘图，单元格、公式结果、合并都留着。
 */
async function stripDrawings(bytes: Uint8Array): Promise<Buffer | null> {
  try {
    const zip = await JSZip.loadAsync(bytes)
    const drawings = Object.keys(zip.files).filter((path) => path.toLowerCase().startsWith('xl/drawings/'))
    if (drawings.length === 0) return null
    for (const path of drawings) zip.remove(path)
    return await zip.generateAsync({ type: 'nodebuffer' })
  } catch {
    return null
  }
}

type Workbook = import('exceljs').Workbook
/** ExcelJS 自己声明了一个 `Buffer extends ArrayBuffer`，和 Node 的 Buffer 对不上，按参数类型取别名做一次转换。 */
type XlsxLoadInput = Parameters<Workbook['xlsx']['load']>[0]

async function openWorkbook(bytes: Uint8Array): Promise<Workbook> {
  const ExcelJS = (await import('exceljs')).default
  const load = async (input: Buffer): Promise<Workbook> => {
    const workbook = new ExcelJS.Workbook()
    await workbook.xlsx.load(input as unknown as XlsxLoadInput, { ignoreNodes: ['drawing'] })
    return workbook
  }
  try {
    return await load(Buffer.from(bytes))
  } catch (first) {
    const stripped = await stripDrawings(bytes)
    if (!stripped) throw new Error(`Excel workbook could not be parsed: ${errorMessage(first)}`)
    try {
      return await load(stripped)
    } catch (second) {
      throw new Error(`Excel workbook could not be parsed: ${errorMessage(second)}`)
    }
  }
}

/** 单元格里不能有换行和制表符，否则一格会把一行 TSV 撕成两行。 */
function cleanCell(value: string): string {
  return value.replace(/[\t\r\n]+/g, ' ').trim()
}

function formatDate(value: Date): string {
  const pad = (n: number): string => String(n).padStart(2, '0')
  const date = `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`
  const h = value.getHours()
  const m = value.getMinutes()
  const s = value.getSeconds()
  if (h === 0 && m === 0 && s === 0) return date
  return `${date} ${pad(h)}:${pad(m)}${s ? `:${pad(s)}` : ''}`
}

/**
 * 把 ExcelJS 的 `CellValue` 变成看得懂的文字：富文本拼起来、日期按 ISO 写、
 * 公式用缓存结果（没缓存结果就写 `=公式`，而不是留空），超链接显示其文字。
 */
export function cellText(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return cleanCell(value)
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (value instanceof Date) return formatDate(value)
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>
    if (Array.isArray(record.richText)) {
      return cleanCell(
        (record.richText as Array<{ text?: string }>).map((run) => run.text ?? '').join(''),
      )
    }
    if ('result' in record) {
      const result = record.result
      if (result !== null && result !== undefined) return cellText(result)
      const formula = record.formula ?? record.sharedFormula
      return formula ? `=${String(formula)}` : ''
    }
    if ('error' in record) return String(record.error)
    if (typeof record.text === 'string') return cleanCell(record.text)
    if (record.text && typeof record.text === 'object') return cellText(record.text)
  }
  return ''
}

const COLUMN_LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'

/** 0 → A，25 → Z，26 → AA。 */
function columnLetter(index: number): string {
  let n = index
  let out = ''
  do {
    out = COLUMN_LETTERS[n % 26] + out
    n = Math.floor(n / 26) - 1
  } while (n >= 0)
  return out
}

async function extractXlsx(bytes: Uint8Array, maxChars: number): Promise<OfficeTextResult> {
  const workbook = await openWorkbook(bytes)
  const sheets = workbook.worksheets
  const parts: string[] = []
  let truncated = sheets.length > XLSX_MAX_SHEETS
  let used = 0
  for (const [index, sheet] of sheets.slice(0, XLSX_MAX_SHEETS).entries()) {
    if (used >= maxChars) {
      truncated = true
      break
    }
    const totalRows = sheet.actualRowCount
    const totalColumns = sheet.actualColumnCount
    const lines: string[] = []
    let shown = 0
    sheet.eachRow({ includeEmpty: false }, (row) => {
      if (shown >= XLSX_MAX_ROWS) {
        truncated = true
        return
      }
      const cells: string[] = []
      let last = -1
      row.eachCell({ includeEmpty: false }, (cell, colNumber) => {
        if (colNumber > XLSX_MAX_COLUMNS) {
          truncated = true
          return
        }
        const text = cellText(cell.value)
        if (text === '') return
        cells[colNumber - 1] = text
        last = Math.max(last, colNumber - 1)
      })
      if (last < 0) return
      lines.push(Array.from({ length: last + 1 }, (_, i) => cells[i] ?? '').join('\t'))
      shown += 1
    })
    const body = lines.join('\n')
    if (body === '') {
      parts.push(`## Sheet ${index + 1}: ${sheet.name} (empty)`)
      continue
    }
    const range = `${columnLetter(0)}1:${columnLetter(Math.max(totalColumns, 1) - 1)}${Math.max(totalRows, 1)}`
    const clipped =
      shown < totalRows || totalColumns > XLSX_MAX_COLUMNS
        ? ` — showing ${shown} of ${totalRows} rows, ${Math.min(totalColumns, XLSX_MAX_COLUMNS)} of ${totalColumns} columns`
        : ''
    parts.push(`## Sheet ${index + 1}: ${sheet.name} (${totalRows} rows × ${totalColumns} columns, ${range}${clipped})\n${body}`)
    used += body.length
  }
  const text = parts.join('\n\n')
  const capped = capText(text, maxChars)
  return { text: capped.text, truncated: truncated || capped.truncated, units: sheets.length }
}

/* ── PowerPoint ───────────────────────────────────────────────────── */

async function extractPptx(bytes: Uint8Array, maxChars: number): Promise<OfficeTextResult> {
  let zip: JSZip
  try {
    zip = await JSZip.loadAsync(bytes)
  } catch (error) {
    throw new Error(`PowerPoint presentation could not be parsed: ${errorMessage(error)}`)
  }
  const readText = async (path: string): Promise<string> => {
    const entry = zip.file(path)
    return entry ? entry.async('string') : ''
  }
  const presentationXml = await readText('ppt/presentation.xml')
  const presentationRels = parseRelationships(await readText('ppt/_rels/presentation.xml.rels'))
  let order = slideOrder(presentationXml, presentationRels)
  if (order.length === 0) {
    // 缺 `sldIdLst` 的坏文件：退回按文件名里的编号排序，页面仍按数字顺序出现。
    order = Object.keys(zip.files)
      .filter((path) => /^ppt\/slides\/slide\d+\.xml$/.test(path))
      .sort((left, right) => slideNumber(left) - slideNumber(right))
  }
  const parts: string[] = []
  let truncated = order.length > PPTX_MAX_SLIDES
  let used = 0
  for (const [index, part] of order.slice(0, PPTX_MAX_SLIDES).entries()) {
    if (used >= maxChars) {
      truncated = true
      break
    }
    const xml = await readText(part)
    const paragraphs = slideParagraphs(xml)
    const rels = parseRelationships(await readText(relsPathOf(part)))
    const notesPart = notesPartOf(part, rels)
    const notes = notesPart ? notesParagraphs(await readText(notesPart)) : []
    const blocks: string[] = [`## Slide ${index + 1}`]
    blocks.push(paragraphs.length > 0 ? paragraphs.join('\n') : '(no text)')
    if (notes.length > 0) blocks.push(`[Speaker notes]\n${notes.join('\n')}`)
    const block = blocks.join('\n')
    parts.push(block)
    used += block.length
  }
  const text = parts.join('\n\n')
  const capped = capText(text, maxChars)
  return { text: capped.text, truncated: truncated || capped.truncated, units: order.length }
}
