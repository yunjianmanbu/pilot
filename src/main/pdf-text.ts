/**
 * PDF 文字层提取。
 *
 * 「读一份上传的 PDF」过去是模型自己临时 `npm i pdfjs-dist`、写脚本、再清理，
 * 一份两页的简历要花掉四五个工具往返。这里把同一件事收敛成 read_file 内部的
 * 一次调用：用的是渲染进程预览 PDF 时已经在用的那份 pdfjs-dist（legacy build
 * 可以在主进程的 Node 环境里跑），不新增依赖。
 *
 * 只取文字层，不渲染页面：扫描件或把文字画成曲线的 PDF 没有文字层，调用方拿到
 * 空文本时要明确报错，而不是让模型对着空白猜。
 */
/** 单个 PDF 的文件大小上限；比普通文本的 2 MB 放宽，带图的简历常常超过 2 MB。 */
export const PDF_MAX_BYTES = 32 * 1024 * 1024
/** 一次最多提取多少页，防止几百页的文档把上下文一次灌满。 */
export const PDF_MAX_PAGES = 200
/** 一次最多返回多少字符（约 20 万，折合中文约 10 万字）。 */
export const PDF_MAX_CHARS = 200_000

export interface PdfTextResult {
  /** 文档总页数。 */
  pages: number
  /** 按页提取出来的文字，页与页之间有空行和页码分隔行。 */
  text: string
  /** 超出页数或字符上限被截断。 */
  truncated: boolean
}

export function isPdfPath(path: string): boolean {
  return /\.pdf$/i.test(path)
}

interface PdfTextItem {
  str?: unknown
  transform?: unknown
  width?: unknown
}

interface PdfRow {
  y: number
  tolerance: number
  size: number
  parts: { x: number; end: number; text: string }[]
}

/**
 * 把 pdfjs 的 text content 拼回可读的行。
 *
 * pdfjs 给出的每一项只有坐标，没有行号：同一行（y 坐标相近）里的项按 x 排序后
 * 拼接，项之间的水平空隙超过约半个字宽时补一个空格（否则逐词给出的英文会连成
 * 一串），行与行按 y 从大到小（页面顶部在前）排列。
 */
function rowsToText(items: unknown[]): string {
  const rows: PdfRow[] = []
  for (const raw of items) {
    const item = raw as PdfTextItem
    if (typeof item.str !== 'string' || item.str === '') continue
    const transform = item.transform
    if (!Array.isArray(transform) || transform.length < 6) continue
    const x = Number(transform[4])
    const y = Number(transform[5])
    const size = Math.abs(Number(transform[3])) || 10
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue
    const width = typeof item.width === 'number' && Number.isFinite(item.width) ? item.width : 0
    const tolerance = Math.max(2, size * 0.5)
    let row = rows.find((one) => Math.abs(one.y - y) <= Math.min(one.tolerance, tolerance))
    if (!row) {
      row = { y, tolerance, size, parts: [] }
      rows.push(row)
    }
    row.parts.push({ x, end: x + width, text: item.str })
  }
  rows.sort((a, b) => b.y - a.y)
  const lines: string[] = []
  for (const row of rows) {
    row.parts.sort((a, b) => a.x - b.x)
    let line = ''
    let previousEnd: number | null = null
    for (const part of row.parts) {
      if (previousEnd !== null && part.x - previousEnd > row.size * 0.4) line += ' '
      line += part.text
      previousEnd = part.end
    }
    const trimmed = line.replace(/\s+$/u, '')
    if (trimmed !== '') lines.push(trimmed)
  }
  return lines.join('\n')
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return typeof error === 'string' ? error : String(error)
}

/**
 * 提取 PDF 每一页的文字层。解析失败（损坏、加密不可读）抛出带原因的 Error；
 * 没有文字层时返回空 text，由调用方决定怎么提示。
 */
export async function extractPdfText(
  data: Uint8Array,
  options: { maxPages?: number; maxChars?: number } = {},
): Promise<PdfTextResult> {
  const maxPages = options.maxPages ?? PDF_MAX_PAGES
  const maxChars = options.maxChars ?? PDF_MAX_CHARS
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
  // 主进程没有真正的 Web Worker，pdfjs 会退回「假 worker」并去 import workerSrc。
  // 打包后 chunk 旁边没有 pdf.worker.mjs 文件，路径解析会失败；worker 模块本身在
  // import 时就会把 WorkerMessageHandler 挂到 globalThis.pdfjsWorker，先把它加载进来，
  // 假 worker 就直接用内存里的处理器，不再依赖磁盘上那份文件。
  await import('pdfjs-dist/legacy/build/pdf.worker.mjs')
  // pdfjs 会把传入的 buffer 转移给 worker，复制一份避免调用方的 Buffer 被掏空。
  const task = pdfjs.getDocument({ data: new Uint8Array(data), useSystemFonts: true })
  let doc: Awaited<typeof task.promise>
  try {
    doc = await task.promise
  } catch (error) {
    await task.destroy().catch(() => undefined)
    throw new Error(`PDF could not be parsed: ${errorMessage(error)}`)
  }
  const pages = doc.numPages
  const pageLimit = Math.min(pages, Math.max(1, maxPages))
  const sections: string[] = []
  let chars = 0
  let truncated = pages > pageLimit
  try {
    for (let pageNumber = 1; pageNumber <= pageLimit; pageNumber += 1) {
      const page = await doc.getPage(pageNumber)
      let text = ''
      try {
        const content = await page.getTextContent()
        text = rowsToText(content.items)
      } finally {
        page.cleanup()
      }
      if (text.trim() === '') continue
      const header = `----- page ${pageNumber} / ${pages} -----`
      const section = `${header}\n${text}`
      if (chars + section.length > maxChars) {
        const room = Math.max(0, maxChars - chars)
        if (room > header.length + 1) sections.push(section.slice(0, room))
        truncated = true
        chars = maxChars
        break
      }
      sections.push(section)
      chars += section.length + 2
    }
  } finally {
    await task.destroy().catch(() => undefined)
  }
  return { pages, text: sections.join('\n\n'), truncated }
}
