import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import type { FilePreview } from '../../../shared/types'
import type { DocExportFormat } from '../../../shared/doc-export'
import { reportTotals, type ConversionReport } from '../../../shared/doc-report'
import {
  clampZoom,
  isDocumentKind,
  parseMediaUrl,
  stepZoom,
  zoomLabel,
  zoomShortcut,
} from '../../../shared/media'
import { ConversionReportPanel, DocumentPreview } from './DocumentPreview'
import { Markdown } from './Markdown'
import { clearPageHighlights, findRanges, paintActiveHighlight, paintHighlights } from '../preview/page-find'
import { stepHit } from '../preview/pdf-find'
import { PopoutIcon } from '../icons'
import { t } from '../i18n'
import {
  documentHtmlFrom,
  exportBaseName,
  exportHtmlDocument,
  exportModelDocument,
} from '../export-document'
import { stripIpcWrapper } from '../ui'

/** Folder a previewed document lives in, decoded from its `pilot-media:` base. */
function documentFolder(preview: FilePreview): string {
  if (!preview.baseUrl) return ''
  return parseMediaUrl(preview.baseUrl)?.base ?? ''
}

/** 这份文件所属工作区（URL 自带根时才有）：收藏的文件常不在当前工作区里。 */
function documentWorkspace(preview: FilePreview): string | undefined {
  if (!preview.baseUrl) return undefined
  return parseMediaUrl(preview.baseUrl)?.workspace
}

/**
 * Shared body of the file preview: the drawer inside the main window and the
 * standalone document window both render this, so a zoom control or a new
 * renderer only has to be written once.
 *
 * Media and web pages come from the `pilot-media` protocol, so the renderer
 * never receives a raw local path and a file outside the open workspace simply
 * fails to load. HTML is shown in a sandboxed frame that may not reach the
 * network; markdown is rendered by the same component the transcript uses.
 */
export function FilePreviewBody({
  preview,
  workspacePath,
  onOpenWindow,
  onOpenExternal,
  onNotice,
  toolsTarget,
}: {
  preview: FilePreview
  /**
   * Absolute path of the open workspace. The high-fidelity document render
   * needs it: the main process resolves the file inside this root and only then
   * hands it to an office application.
   */
  workspacePath?: string
  /** Omit inside the standalone window: opening a window from it would nest. */
  onOpenWindow?: () => void
  /**
   * Opens this file with the system application. Document previews offer it as
   * the way out when the bytes cannot be drawn in-app (legacy Office formats,
   * an encrypted PDF, an oversized scan).
   */
  onOpenExternal?: () => void
  /** Where "exported to …" goes. Failures stay inline, right above the file. */
  onNotice?: (message: string) => void
  /**
   * Element to render the tool row into, instead of above the file.
   *
   * The standalone document window already has a header carrying the file name
   * and 「刷新」, so a second row of bar right under it only costs height. The row
   * keeps its state here and is portaled into that header; every other host
   * (the drawer, favourites) leaves this unset and keeps the inline row.
   */
  toolsTarget?: HTMLElement | null
}) {
  const url = preview.url ?? ''
  const [zoom, setZoom] = useState(1)
  const scrollRef = useRef<HTMLDivElement>(null)
  // The wheel and key listeners are registered once per file; they read the
  // latest zoom through a ref so a fast Ctrl+wheel does not need a re-bind.
  const zoomRef = useRef(1)
  zoomRef.current = zoom

  // A new file starts at 100%: inheriting the previous zoom would make the
  // next file look like it rendered wrong.
  useEffect(() => {
    setZoom(1)
    setExportReport(null)
  }, [preview.path])

  // Code, prose and pictures all scale; a video or a <audio> player does not.
  const zoomable =
    preview.kind === 'text' || preview.kind === 'markdown' || preview.kind === 'image'

  /*
   * 页内查找（Ctrl + F）。PDF 与走高保真预览的办公文档在 PdfScroll 里自带一份，
   * 这里补上由 React 直接渲染的 Markdown 与纯文本：命中用 Range 交给 CSS 上色，
   * 不动 DOM。
   */
  const findable = preview.kind === 'text' || preview.kind === 'markdown'
  const [findOpen, setFindOpen] = useState(false)
  const [findQuery, setFindQuery] = useState('')
  const [findTotal, setFindTotal] = useState(0)
  const [findActive, setFindActive] = useState(-1)
  const findRangesRef = useRef<Range[]>([])
  const findInputRef = useRef<HTMLInputElement>(null)

  // 换了文件，上一份的命中坐标全部失效。
  useEffect(() => {
    setFindOpen(false)
    setFindQuery('')
    setFindTotal(0)
    setFindActive(-1)
    findRangesRef.current = []
    clearPageHighlights()
  }, [preview.path, preview.content])

  useEffect(() => {
    if (!findable) return
    const onKey = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey) return
      if (event.key.toLowerCase() !== 'f') return
      event.preventDefault()
      setFindOpen(true)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [findable])

  // 查找条第一次打开才挂载，聚焦放在它渲染之后。
  useEffect(() => {
    if (!findOpen) return
    const input = findInputRef.current
    if (!input) return
    input.focus()
    input.select()
  }, [findOpen])

  // 查询或正文变了就重算命中；正文是同步渲染的，不用防抖。
  useEffect(() => {
    if (!findOpen || !findable) return
    const root = scrollRef.current
    if (!root) return
    const ranges = findRanges(root, findQuery)
    findRangesRef.current = ranges
    setFindTotal(ranges.length)
    setFindActive(ranges.length > 0 ? 0 : -1)
    paintHighlights(ranges)
  }, [findOpen, findable, findQuery, preview.content, preview.kind])

  // 当前那一处描深并滚进视野。
  useEffect(() => {
    if (!findOpen) return
    paintActiveHighlight(findRangesRef.current[findActive])
  }, [findOpen, findActive, findTotal])

  useEffect(() => {
    if (findOpen) return
    clearPageHighlights()
  }, [findOpen])

  useEffect(() => () => clearPageHighlights(), [])

  const stepFind = useCallback(
    (delta: 1 | -1) => setFindActive((previous) => stepHit([findTotal], previous, delta)),
    [findTotal],
  )

  const closeFind = useCallback(() => {
    setFindOpen(false)
    setFindQuery('')
  }, [])

  const applyZoom = useCallback((next: number) => {
    setZoom(clampZoom(next))
  }, [])

  // Ctrl/Cmd + wheel is the gesture every editor uses. Registered natively
  // because React's wheel listener is passive and could not preventDefault.
  useEffect(() => {
    const node = scrollRef.current
    if (!node || !zoomable) return
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return
      event.preventDefault()
      applyZoom(stepZoom(zoomRef.current, event.deltaY < 0 ? 1 : -1))
    }
    node.addEventListener('wheel', onWheel, { passive: false })
    return () => node.removeEventListener('wheel', onWheel)
  }, [applyZoom, zoomable, preview.path])

  // Ctrl/Cmd + `=`, `-`, `0` while the preview is open. Same guard as the
  // wheel: only when this body is the one on screen.
  useEffect(() => {
    if (!zoomable) return
    const onKey = (event: KeyboardEvent) => {
      const intent = zoomShortcut(event.key, event.metaKey || event.ctrlKey)
      if (intent === null) return
      event.preventDefault()
      setZoom(intent === 0 ? 1 : stepZoom(zoomRef.current, intent))
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [zoomable])

  const folder = preview.baseUrl ? documentFolder(preview) : undefined
  const scope = documentWorkspace(preview)
  // 打开 HTML 用的根：优先文件 URL 自带的那个（收藏的文件常不在当前工作区），
  // 其次才是调用方给的当前工作区。
  const browserRoot = scope ?? workspacePath

  // Export only exists for markdown: it is the one format the app itself writes
  // (reports, plans, notes), and the one where the preview really is the paper.
  const docRef = useRef<HTMLDivElement>(null)
  const [exporting, setExporting] = useState<DocExportFormat | 'model' | null>(null)
  const [exportError, setExportError] = useState('')
  const [exportNote, setExportNote] = useState('')
  const [exportReport, setExportReport] = useState<ConversionReport | null>(null)

  const runExport = async (format: DocExportFormat): Promise<void> => {
    const html = documentHtmlFrom(docRef.current)
    if (!html.trim()) {
      setExportError(t('没有可导出的内容'))
      return
    }
    setExporting(format)
    setExportError('')
    setExportNote('')
    try {
      const saved = await exportHtmlDocument({
        html,
        format,
        title: exportBaseName(preview.path),
        baseName: exportBaseName(preview.path),
        ...(workspacePath ? { workspace: workspacePath } : {}),
      })
      // `null` is the user cancelling the save dialog, not a failure.
      if (saved) {
        onNotice?.(t('已导出到 {v1}', { v1: saved }))
        if (preview.truncated) setExportNote(t('预览已截断，导出内容不完整'))
      }
    } catch (reason) {
      const message =
        reason instanceof Error ? stripIpcWrapper(reason.message) : String(reason)
      setExportError(t('导出失败：{v1}', { v1: message }))
    } finally {
      setExporting(null)
    }
  }

  /**
   * 把这份 `.docx`（或 `.md`）经 Canonical 文档模型重新导出。
   *
   * 与 Markdown 的导出不同，输入不是屏幕上的 HTML：主进程自己把工作区里的原文件
   * 读进模型（`.docx` / `.pptx` / `.xlsx` 走各自的导入器，`.md` 走 Markdown 边界
   * 导入器）再写回，目标格式跟着原文件走：所以图片进 `word/media`、合并单元格、
   * Word 自动编号、幻灯片分页与演讲者备注都是真结构。返回的转换报告接在提示
   * 下面，降级或没带入的项能点开看明细。
   */
  const runModelExport = async (): Promise<void> => {
    if (!browserRoot) {
      setExportError(t('这个文件不在已打开的工作区里，无法导出'))
      return
    }
    setExporting('model')
    setExportError('')
    setExportNote('')
    setExportReport(null)
    try {
      const result = await exportModelDocument({
        workspace: browserRoot,
        file: preview.path,
        baseName: exportBaseName(preview.path),
      })
      // `null` is the user cancelling the save dialog, not a failure.
      if (result) {
        onNotice?.(t('已导出到 {v1}', { v1: result.path }))
        setExportReport(result.report)
      }
    } catch (reason) {
      const message =
        reason instanceof Error ? stripIpcWrapper(reason.message) : String(reason)
      setExportError(t('导出失败：{v1}', { v1: message }))
    } finally {
      setExporting(null)
    }
  }

  // 导出报告的计数：这一行只报无损 / 降级 / 没带入的行数，明细交给转换说明面板。
  const exportTotals = exportReport ? reportTotals(exportReport) : null

  const previewTools = (
    <div className="preview-tools">
      {zoomable ? (
        <>
          <button
            type="button"
            className="preview-zoom-step"
            title={t('缩小（Ctrl + -）')}
            aria-label={t('缩小')}
            disabled={zoom <= 0.5}
            onClick={() => applyZoom(stepZoom(zoom, -1))}
          >
            −
          </button>
          <button
            type="button"
            className="preview-zoom-value"
            title={t('重置为 100%（Ctrl + 0）')}
            onClick={() => applyZoom(1)}
          >
            {zoomLabel(zoom)}
          </button>
          <button
            type="button"
            className="preview-zoom-step"
            title={t('放大（Ctrl + =）')}
            aria-label={t('放大')}
            disabled={zoom >= 3}
            onClick={() => applyZoom(stepZoom(zoom, 1))}
          >
            +
          </button>
        </>
      ) : (
        <span className="preview-tools-hint">{preview.language}</span>
      )}
      <span className="preview-tools-gap" />
      {/*
          Always reachable, whatever the in-app renderer managed to draw: the
          layout a document will really have is sometimes only visible in the
          application that authored it.
        */}
      {isDocumentKind(preview.kind) && onOpenExternal ? (
        <button
          type="button"
          className="preview-window-button"
          title={t('用本机的 Word / Excel / PowerPoint 等软件打开')}
          onClick={onOpenExternal}
        >
          {t('本地软件打开')}
        </button>
      ) : null}
      {preview.kind === 'html' && browserRoot ? (
        <button
          type="button"
          className="preview-window-button"
          title={t('用系统默认浏览器打开这个文件：脚本、外部接口和模块在这层沙箱里不工作')}
          onClick={() => {
            setExportError('')
            void window.pilot
              .openFileInBrowser(browserRoot, preview.path)
              .catch((reason: unknown) => {
                const message =
                  reason instanceof Error ? stripIpcWrapper(reason.message) : String(reason)
                setExportError(t('打不开这个文件：{v1}', { v1: message }))
              })
          }}
        >
          {t('浏览器打开')}
        </button>
      ) : null}
      {onOpenWindow ? (
        <button
          type="button"
          className="preview-window-button"
          title={t('在独立窗口打开，不影响正在执行的任务')}
          onClick={onOpenWindow}
        >
          <PopoutIcon width={12} height={12} />
          {t('新窗口')}
        </button>
      ) : null}
      {findable ? (
        <button
          type="button"
          className="preview-window-button"
          title={t('在文档中查找（Ctrl + F）')}
          onClick={() => setFindOpen(true)}
        >
          {t('查找')}
        </button>
      ) : null}
      {preview.kind === 'markdown' ? (
        <>
          <button
            type="button"
            className="preview-window-button"
            title={t('导出为 PDF，版面与当前预览一致')}
            disabled={exporting !== null}
            onClick={() => void runExport('pdf')}
          >
            {exporting === 'pdf' ? t('导出中…') : t('导出 PDF')}
          </button>
          <button
            type="button"
            className="preview-window-button"
            title={t('导出为 Word（.docx），可在 Word / WPS 里继续编辑')}
            disabled={exporting !== null}
            onClick={() => void runExport('docx')}
          >
            {exporting === 'docx' ? t('导出中…') : t('导出 Word')}
          </button>
        </>
      ) : null}
      {preview.kind === 'docx' && browserRoot ? (
        <button
          type="button"
          className="preview-window-button"
          title={t(
            '按文档模型重新导出一份 .docx：图片内嵌，合并单元格与自动编号按结构写出，降级或没带入的内容会在下方列出',
          )}
          disabled={exporting !== null}
          onClick={() => void runModelExport()}
        >
          {exporting === 'model' ? t('导出中…') : t('导出 Word')}
        </button>
      ) : null}
      {preview.kind === 'markdown' && browserRoot ? (
        <button
          type="button"
          className="preview-window-button"
          title={t(
            '先把这份 Markdown 读进文档模型，再按模型导出 .docx：标题层级、列表与表格按结构写出，降级或没带入的内容会在下方列出',
          )}
          disabled={exporting !== null}
          onClick={() => void runModelExport()}
        >
          {exporting === 'model' ? t('导出中…') : t('导出 Word（按模型）')}
        </button>
      ) : null}
      {preview.kind === 'pptx' && browserRoot ? (
        <button
          type="button"
          className="preview-window-button"
          title={t(
            '按文档模型重新导出一份 .pptx：每页幻灯片重排为标题 + 正文，表格与演讲者备注写成真结构，降级或没带入的内容会在下方列出',
          )}
          disabled={exporting !== null}
          onClick={() => void runModelExport()}
        >
          {exporting === 'model' ? t('导出中…') : t('导出 PowerPoint（按模型）')}
        </button>
      ) : null}
      {preview.kind === 'xlsx' && browserRoot ? (
        <button
          type="button"
          className="preview-window-button"
          title={t(
            '按文档模型重新导出一份 .xlsx：每个工作表写回一张表，合并单元格、列宽与字体底纹按结构写出，降级或没带入的内容会在下方列出',
          )}
          disabled={exporting !== null}
          onClick={() => void runModelExport()}
        >
          {exporting === 'model' ? t('导出中…') : t('导出 Excel（按模型）')}
        </button>
      ) : null}
    </div>
  )

  return (
    <div className="preview-body">
      {toolsTarget ? createPortal(previewTools, toolsTarget) : previewTools}

      {exportError ? (
        <div className="preview-export-error" role="status">
          {exportError}
        </div>
      ) : null}

      {/*
        预览只读前 20 万字符（`workspace.ts` 的 limit）。文档比这更长时导出的
        就是截断版，必须明说，否则用户会以为文件坏了。
      */}
      {!exportError && exportNote ? (
        <div className="preview-export-note" role="status">
          {exportNote}
        </div>
      ) : null}

      {/*
        文档模型导出的保真结果：无损时只报一行计数；一旦有降级或没带入的项，
        就把转换说明面板一起拿出来，能点开看逐项明细。
      */}
      {exportReport && exportTotals ? (
        <div className="preview-export-note" role="status">
          {exportTotals.degraded + exportTotals.dropped === 0
            ? t('已按文档模型导出，无损保留 {v1} 处', { v1: exportTotals.preserved })
            : t('已按文档模型导出：降级 {v1} 处、没带入 {v2} 处，说明见下方', {
                v1: exportTotals.degraded,
                v2: exportTotals.dropped,
              })}
        </div>
      ) : null}
      {exportReport ? <ConversionReportPanel report={exportReport} /> : null}

      {findOpen && findable ? (
        <div className="doc-find preview-find" role="search">
          <input
            ref={findInputRef}
            className="doc-find-input"
            type="text"
            value={findQuery}
            placeholder={t('在文档中查找')}
            aria-label={t('在文档中查找')}
            onChange={(event) => setFindQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                stepFind(event.shiftKey ? -1 : 1)
              } else if (event.key === 'Escape') {
                event.preventDefault()
                closeFind()
              }
            }}
          />
          <span className="doc-find-count" aria-live="polite">
            {findQuery.trim()
              ? findTotal > 0
                ? t('第 {v1}/{v2} 处', { v1: findActive + 1, v2: findTotal })
                : t('没有匹配')
              : ''}
          </span>
          <button
            type="button"
            className="doc-find-step"
            disabled={findTotal === 0}
            onClick={() => stepFind(-1)}
            title={t('上一处（Shift + Enter）')}
            aria-label={t('上一处（Shift + Enter）')}
          >
            ↑
          </button>
          <button
            type="button"
            className="doc-find-step"
            disabled={findTotal === 0}
            onClick={() => stepFind(1)}
            title={t('下一处（Enter）')}
            aria-label={t('下一处（Enter）')}
          >
            ↓
          </button>
          <button
            type="button"
            className="doc-find-step"
            onClick={closeFind}
            title={t('关闭查找（Esc）')}
            aria-label={t('关闭查找（Esc）')}
          >
            ×
          </button>
        </div>
      ) : null}

      <div
        className={`preview-surface${zoomable ? ' zoomable' : ''}`}
        ref={scrollRef}
        style={{ '--preview-zoom': String(zoom) } as CSSProperties}
      >
        {preview.kind === 'image' && url ? (
          <div className="preview-media">
            <img src={url} alt={preview.path} />
          </div>
        ) : null}

        {preview.kind === 'video' && url ? (
          <div className="preview-media">
            <video src={url} controls preload="metadata" playsInline />
          </div>
        ) : null}

        {preview.kind === 'audio' && url ? (
          <div className="preview-media audio">
            <audio src={url} controls preload="metadata" />
            <span className="preview-media-hint">
              {t('音频文件，可在应用内直接播放和拖动进度。')}
            </span>
          </div>
        ) : null}

        {preview.kind === 'html' && url ? (
          <div className="preview-doc-html">
            {/*
              Sandboxed to inline script only: no same-origin access, no
              top-level navigation. The protocol response carries its own CSP
              as well, so a page cannot lift the restriction on itself.
            */}
            <iframe
              src={url}
              title={preview.path}
              sandbox="allow-scripts"
              referrerPolicy="no-referrer"
            />
          </div>
        ) : null}

        {preview.kind === 'markdown' ? (
          <div className="preview-doc" ref={docRef}>
            <Markdown content={preview.content} baseDir={folder} {...(scope ? { workspace: scope } : {})} />
          </div>
        ) : null}

        {isDocumentKind(preview.kind) ? (
          <DocumentPreview
            preview={preview}
            {...(workspacePath ? { workspacePath } : {})}
            onOpenFallback={onOpenExternal}
          />
        ) : null}

        {preview.kind === 'text' ? <pre className="preview-code">{preview.content}</pre> : null}
      </div>
    </div>
  )
}
