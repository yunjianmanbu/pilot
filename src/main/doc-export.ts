/**
 * Markdown 文档导出：PDF 与 Word。
 *
 * 两条管道的输入是同一份东西——渲染层把 react-markdown 渲染出来的 DOM 的
 * innerHTML 交上来。这样导出的内容与屏幕上的一致，也不需要主进程再实现一遍
 * Markdown 解析。
 *
 * PDF：把文档块还原成一页**自带版式**的 HTML，塞进一个隐藏窗口，用 Chromium
 * 自己的 `printToPDF` 出图。字体、断行、中文回退都是 Chromium 的排版结果，
 * 比在 node 里手搓 PDF 稳得多，也不需要新依赖。
 *
 * Word：`shared/docx.ts` 拼 OOXML，`jszip` 打包（它已经是主进程的运行时依赖，
 * 导出诊断包与工作区包都在用）。
 */

import { BrowserWindow } from 'electron'
import { readFile, writeFile, unlink } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { app, dialog } from 'electron'
import JSZip from 'jszip'
import {
  blocksFromHtml,
  firstTextOf,
  printDocumentHtml,
  type DocExportFormat,
  type DocBlock,
} from '../shared/doc-export'
import { mediaPathFromUrl } from '../shared/media'
import { docxParts } from '../shared/docx'
import { resolveExisting } from './workspace'

export interface DocExportRequest {
  /** 报告标题或文件名，用于 PDF 元信息、Word 文档属性与默认保存名。 */
  title: string
  /** 渲染层给的 HTML 片段（不含 `<html>`/`<body>`）。 */
  html: string
  format: DocExportFormat
  /** 保存对话框的默认文件名，不含扩展名。 */
  baseName: string
  /** 默认保存目录，通常是当前工作区根。 */
  defaultDir: string
  /**
   * 工作区根，用来把 `pilot-media:` 图片换成真实文件地址。
   *
   * 导出的隐藏窗口跑在默认 session 里，能把 `pilot-media:` 解析出来；但光靠
   * 协议注册不够——用户可能在预览里看到图，导出却是一堆占位符。这里直接把
   * 地址落到磁盘，PDF 里是同一张图，也不再依赖协议是否装好。
   */
  mediaRoot?: string
  language?: string
}

const FORMAT_LABELS: Record<DocExportFormat, { name: string; extensions: string[] }> = {
  pdf: { name: 'PDF', extensions: ['pdf'] },
  docx: { name: 'Word', extensions: ['docx'] },
}

/** 文件名里不能出现的字符，以及超长标题的截断（Windows 全路径 260 上限）。 */
function safeBaseName(input: string): string {
  const cleaned = input
    .replace(/[\\/:*?"<>|\r\n\t]+/g, '-')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .trim()
    .slice(0, 80)
  return cleaned || 'document'
}

/**
 * 等页面里的图片落地。
 *
 * `loadFile` 只保证文档加载完，`<img>` 还在异步解码；这时直接 `printToPDF`
 * 会把图打成空白。最多等 3 秒，超时就按当前状态出图——宁可少一张图，也不能
 * 让导出卡住。
 */
async function waitForImages(win: BrowserWindow, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const settled = await win.webContents
      .executeJavaScript(
        'Array.from(document.images).every((img) => img.complete && img.naturalWidth >= 0)',
        true,
      )
      .catch(() => true)
    if (settled) return
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

/** 图片扩展名 → MIME。未知扩展名内联后反而可能被浏览器拒绝，所以只认这些。 */
const IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
}

/** 单张与整篇的内联上限：超过就保留原引用，不能让一次导出把内存拖爆。 */
const MAX_INLINE_IMAGE_BYTES = 8 * 1024 * 1024
const MAX_INLINE_TOTAL_BYTES = 32 * 1024 * 1024

/**
 * 把 `pilot-media:` 图片内联成 data URL。
 *
 * 为什么不是 `file://`：出 PDF 的隐藏窗口是沙箱化的 `file://` 页面，能不能
 * 读工作区的图片取决于 Chromium 的文件访问策略；把字节直接写进文档，页面自成
 * 一体，在任何策略下都能出图，也不需要在导出窗口里再开一个协议入口。
 *
 * Word 那条路里图片本来降级成图注，但两条路共用一份块列表，所以统一在这里做
 * 一次。读不到的图片保留原引用，出图时自然缺那张，不会让整次导出失败。
 */
export async function localizeMediaSources(
  blocks: DocBlock[],
  root: string,
  budget = { left: MAX_INLINE_TOTAL_BYTES },
): Promise<DocBlock[]> {
  const out: DocBlock[] = []
  for (const block of blocks) {
    if (block.type === 'image') {
      const relative = mediaPathFromUrl(block.src)
      const mime = IMAGE_MIME[extname(relative ?? '').toLowerCase()]
      if (!relative || !mime) {
        out.push(block)
        continue
      }
      const file = await resolveExisting(root, relative).catch(() => null)
      if (!file) {
        out.push(block)
        continue
      }
      const bytes = await readFile(file).catch(() => null)
      if (!bytes || bytes.byteLength > MAX_INLINE_IMAGE_BYTES || bytes.byteLength > budget.left) {
        out.push(block)
        continue
      }
      budget.left -= bytes.byteLength
      out.push({ ...block, src: `data:${mime};base64,${bytes.toString('base64')}` })
      continue
    }
    if (block.type === 'quote') {
      out.push({ ...block, blocks: await localizeMediaSources(block.blocks, root, budget) })
      continue
    }
    if (block.type === 'list') {
      out.push({
        ...block,
        items: await Promise.all(
          block.items.map((item) => localizeMediaSources(item, root, budget)),
        ),
      })
      continue
    }
    out.push(block)
  }
  return out
}

/**
 * 文档块 → PDF 字节。
 *
 * 页面走隐藏窗口而不是离屏渲染：`printToPDF` 在 `show: false` 的普通窗口上
 * 一样工作，而离屏模式会额外拉起一套合成器，导出一页说明文档不值当。
 * 版式完全由 `printDocumentHtml` 里的 `@page` 决定（`preferCSSPageSize`），
 * 所以这里的 margins 只是兜底值，不会和 CSS 叠加。
 */
export async function renderPdfBytes(
  title: string,
  blocks: DocBlock[],
  language = 'zh-CN',
): Promise<Buffer> {
  const html = printDocumentHtml(title, blocks, language)
  const tempPath = join(app.getPath('temp'), `pilot-export-${process.pid}-${Date.now()}.html`)
  await writeFile(tempPath, html, 'utf8')

  const win = new BrowserWindow({
    show: false,
    width: 960,
    height: 1280,
    webPreferences: {
      // 导出页是自己拼的静态 HTML，不给它任何桥接能力
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  })
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))

  try {
    await win.loadFile(tempPath)
    await waitForImages(win)
    return await win.webContents.printToPDF({
      printBackground: true,
      preferCSSPageSize: true,
      pageSize: 'A4',
      margins: { top: 0, bottom: 0, left: 0, right: 0 },
    })
  } finally {
    if (!win.isDestroyed()) win.destroy()
    await unlink(tempPath).catch(() => undefined)
  }
}

/** 文档块 → `.docx` 字节。 */
export async function renderDocxBytes(
  title: string,
  blocks: DocBlock[],
  language = 'zh-CN',
): Promise<Buffer> {
  const zip = new JSZip()
  for (const part of docxParts(title, blocks, { language })) zip.file(part.name, part.xml)
  return zip.generateAsync({
    type: 'nodebuffer',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
  })
}

/**
 * 导出一次：解析 HTML → 选路径 → 写文件。
 *
 * 返回落盘路径；用户在保存对话框里取消时返回 `null`（不是失败，界面不该报错）。
 */
export async function exportDocument(request: DocExportRequest): Promise<string | null> {
  const parsed = blocksFromHtml(request.html)
  const blocks = request.mediaRoot
    ? await localizeMediaSources(parsed, request.mediaRoot)
    : parsed
  const title = request.title.trim() || firstTextOf(blocks) || 'document'
  const format = request.format
  const label = FORMAT_LABELS[format]
  const baseName = safeBaseName(request.baseName || title)

  const picked = await dialog.showSaveDialog({
    title: format === 'pdf' ? '导出为 PDF' : '导出为 Word',
    defaultPath: join(request.defaultDir, `${baseName}.${label.extensions[0]}`),
    filters: [
      { name: label.name, extensions: label.extensions },
      { name: 'All files', extensions: ['*'] },
    ],
  })
  if (picked.canceled || !picked.filePath) return null

  const language = request.language ?? 'zh-CN'
  const bytes =
    format === 'pdf'
      ? await renderPdfBytes(title, blocks, language)
      : await renderDocxBytes(title, blocks, language)
  await writeFile(picked.filePath, bytes)
  return picked.filePath
}
