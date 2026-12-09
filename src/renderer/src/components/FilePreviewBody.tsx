import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import type { FilePreview } from '../../../shared/types'
import type { DocExportFormat } from '../../../shared/doc-export'
import {
  clampZoom,
  isDocumentKind,
  parseMediaUrl,
  stepZoom,
  zoomLabel,
  zoomShortcut,
} from '../../../shared/media'
import { DocumentPreview } from './DocumentPreview'
import { Markdown } from './Markdown'
import { PopoutIcon } from '../icons'
import { t } from '../i18n'
import { documentHtmlFrom, exportBaseName, exportHtmlDocument } from '../export-document'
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
  }, [preview.path])

  // Code, prose and pictures all scale; a video or a <audio> player does not.
  const zoomable =
    preview.kind === 'text' || preview.kind === 'markdown' || preview.kind === 'image'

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
  const [exporting, setExporting] = useState<DocExportFormat | null>(null)
  const [exportError, setExportError] = useState('')
  const [exportNote, setExportNote] = useState('')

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
