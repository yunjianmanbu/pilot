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
import { basename, dirname, extname, join } from 'node:path'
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
import { recordReport, type ConversionReport } from '../shared/doc-report'
import { resolveExisting } from './workspace'
import {
  loadModelSource,
  sidecarModelPath,
  writeDocumentModel,
  writeDocumentOutput,
  type ModelOutputFormat,
} from './document-model'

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

const FORMAT_LABELS: Record<'pdf' | 'docx' | 'pptx' | 'xlsx', { name: string; extensions: string[] }> = {
  pdf: { name: 'PDF', extensions: ['pdf'] },
  docx: { name: 'Word', extensions: ['docx'] },
  pptx: { name: 'PowerPoint', extensions: ['pptx'] },
  xlsx: { name: 'Excel', extensions: ['xlsx'] },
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
  for (const part of docxParts(title, blocks, { language })) {
    if (part.base64 !== undefined) zip.file(part.name, part.base64, { base64: true })
    else zip.file(part.name, part.xml ?? '')
  }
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

export interface DocModelExportOptions {
  /** 工作区根：原文件的解析根与默认保存目录都在它里面。 */
  workspace: string
  /** 工作区内的相对路径，可以是 `.docx` / `.pptx` / `.xlsx` / `.md`。 */
  file: string
  /** 保存对话框的默认文件名，不含扩展名。 */
  baseName?: string
  language?: string
}

/** 模型导出的目标格式：原文件是什么 Office 格式就写回什么；Markdown 写到 Word。 */
function modelTargetFormat(ext: string): ModelOutputFormat | null {
  if (ext === '.pptx') return 'pptx'
  if (ext === '.xlsx') return 'xlsx'
  if (ext === '.docx' || ext === '.md' || ext === '.markdown') return 'docx'
  return null
}

/**
 * 把工作区里的一份文档经 Canonical 文档模型导出成 Office 文件。
 *
 * 与 `exportDocument` 的差别在输入：这里不是屏幕上的 HTML，而是模型整棵树，
 * 所以图片进 `word/media`、合并单元格与 Word 自动编号都按真结构写出。模型按
 * 「模型为真相源」取（`loadModelSource`）：原文件旁边有锚点一致的 `同名.cdm.json`
 * 就用改过的模型，否则从原文件或 `.md` 导入一份。
 *
 * 目标格式跟着原文件走：`.docx` / `.md` → Word，`.pptx` → PowerPoint，
 * `.xlsx` → Excel（由注册表里的后端写包）。
 *
 * 第一次从原文件导入时把模型顺手存成伴随文件（`同名.cdm.json`）：下一轮人
 * 或 Agent 改的就是这份模型，再导出时自动认它。伴随文件靠 `provenance.anchor`
 * 的 sha256 认源文件，原文件被换掉时会退回重新导入。
 *
 * 先整份取到模型再写盘，用户把保存位置选成原文件时也不会边写边读。
 * 返回落盘路径与导出方向的转换报告；取消保存时返回 `null`（不是失败）。
 */
export async function exportDocumentModel(
  options: DocModelExportOptions,
): Promise<{ path: string; report: ConversionReport } | null> {
  const source = await resolveExisting(options.workspace, options.file)
  const ext = extname(source).toLowerCase()
  const target = modelTargetFormat(ext)
  if (!target) throw new Error('文档模型导出只支持 .docx、.pptx、.xlsx 与 .md 文件')
  const sourceBase = basename(source).replace(/\.(docx|pptx|xlsx|md|markdown)$/i, '')
  const baseName = safeBaseName(options.baseName || sourceBase)
  const label = FORMAT_LABELS[target]

  const picked = await dialog.showSaveDialog({
    title: `按文档模型导出 ${label.name}`,
    defaultPath: join(dirname(source), `${baseName}（模型导出）.${target}`),
    filters: [
      { name: label.name, extensions: label.extensions },
      { name: 'All files', extensions: ['*'] },
    ],
  })
  if (picked.canceled || !picked.filePath) return null

  const loaded = await loadModelSource(source)
  if (loaded.source !== 'model' && loaded.source !== 'markdown') {
    await writeDocumentModel(loaded.document, sidecarModelPath(source))
  }
  const result = await writeDocumentOutput(loaded.document, picked.filePath, target, {
    language: options.language ?? 'zh-CN',
  })
  // 旁边有旧模型却没用上（原文件被换过 / 伴随文件坏了）：旧改动没有带入，
  // 写进导出报告让用户在界面上看到，而不是静默地导出另一份内容。
  if (loaded.stale) {
    recordReport(
      result.report,
      '文档模型里的改动（伴随文件）',
      'dropped',
      1,
      loaded.stale === 'anchor-mismatch'
        ? '原文件在模型之外被替换过（伴随文件的锚点对不上），已按原文件重新导入，之前的模型改动没有带入'
        : '伴随文件读不出来，已按原文件重新导入，之前的模型改动没有带入',
    )
  }
  return result
}
