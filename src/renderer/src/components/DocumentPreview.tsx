/**
 * In-app document preview: PDF, Word, Excel and PowerPoint.
 *
 * Everything here is parsed inside the renderer from bytes fetched over the same
 * workspace-jailed URL the media previews use, so a document outside the open
 * workspace behaves exactly like a missing file. Each parser is imported
 * lazily, which keeps the three heavy libraries out of the bundle a user pays
 * for until they open a document.
 *
 * Failure is a first-class state: a scan without a text layer, an encrypted
 * `.docx`, a spreadsheet with merged cells everywhere — the drawer shows what
 * went wrong and offers the same escape hatch as before (open it with the
 * system application), instead of rendering a blank page.
 */

import { lazy, Suspense, useEffect, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent } from 'react'
import type { DocumentRender, DocumentRenderEngine, FilePreview } from '../../../shared/types'
import { isDocumentKind, isParsedDocumentKind, legacyOfficeFamilyOf } from '../../../shared/media'
import { reportTotals, type ConversionReport, type ReportFidelity } from '../../../shared/doc-report'
import type { PptxDeck } from '../preview/pptx'
import type { OpenedPdf } from '../preview/pdf'
import { PdfScroll } from './PdfScroll'
import { t } from '../i18n'

/** The spreadsheet engine is a heavy chunk, so it arrives when a sheet opens. */
const SheetWorkbook = lazy(() =>
  import('./SheetWorkbook').then((module) => ({ default: module.SheetWorkbook })),
)

/** Past this the browser would stutter long before the parser saw the data. */
const MAX_DOCUMENT_BYTES = 64 * 1024 * 1024

type Loaded =
  | { kind: 'docx'; html: string; messages: string[]; report?: ConversionReport }
  | { kind: 'xlsx'; bytes: ArrayBuffer }
  | { kind: 'pptx'; deck: PptxDeck }
  | { kind: 'pdf'; pages: number; opened: OpenedPdf }

interface Failure {
  message: string
  hint?: string
}

/** Read the file through the protocol handler; the main side re-applies the jail. */
async function fetchBytes(url: string, signal: AbortSignal): Promise<ArrayBuffer> {
  // The first preview right after a workspace opens can race the main-side
  // protocol registration and answer 404; one short retry makes it a non-event.
  let response = await fetch(url, { signal })
  if (!response.ok && response.status === 404) {
    await new Promise((resolve) => setTimeout(resolve, 150))
    if (signal.aborted) throw new DOMException('aborted', 'AbortError')
    response = await fetch(url, { signal })
  }
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return response.arrayBuffer()
}

/** Human message for the exceptions the parsers actually throw. */
function explain(error: unknown): Failure {
  if (error instanceof Error && error.name === 'ExcelPreviewError') {
    const code = (error as Error & { code?: string }).code
    return code === 'too-large'
      ? { message: t('这个表格太大，超出预览能处理的规模，请用系统应用打开。') }
      : { message: t('这个表格无法读取，可能已损坏或有密码保护。') }
  }
  const raw = error instanceof Error ? error.message : String(error ?? '')
  const message = raw.trim() || '未知错误'
  if (/password|encrypt/i.test(message)) {
    return { message: t('这个文档有密码保护，无法在应用内打开。'), hint: tidyParserMessage(message) }
  }
  if (/zip|central directory|end of data|corrupt/i.test(message)) {
    return {
      message: t('文件结构损坏，或者扩展名和真实格式对不上。'),
      hint: tidyParserMessage(message),
    }
  }
  if (/Invalid PDF|PDF structure|Missing PDF/i.test(message)) {
    return { message: t('PDF 文件不完整，或者不是标准的 PDF。'), hint: tidyParserMessage(message) }
  }
  return { message: t('这个文件暂时无法在应用内渲染。'), hint: tidyParserMessage(message) }
}

/**
 * Keep the parser's own words as evidence, but not the library's help links or
 * a wall of text: this line is read by the person using the app, not by us.
 */
export function tidyParserMessage(raw: string): string {
  const oneLine = raw.replace(/\s+/g, ' ').replace(/https?:\/\/\S+/gi, '').trim()
  const cut = oneLine.replace(/[\s:;,]+$/, '')
  return cut.length > 160 ? `${cut.slice(0, 157)}…` : cut
}

/** Name of the office application that produced a PDF, as users know it. */
export function renderEngineLabel(engine: DocumentRenderEngine | null): string {
  if (engine === 'wps') return 'WPS'
  if (engine === 'office') return 'Microsoft Office'
  if (engine === 'libreoffice' || engine === 'libreoffice-kit') return 'LibreOffice'
  return ''
}

/**
 * What to tell the user when the native layout was not used.
 *
 * The title is written to stand on its own, because it is shown twice: as the
 * only explanation when the built-in parser cannot read the format either, and
 * as a thin line above the parsed result when the document could still be read.
 */
export function renderFallbackCopy(result: DocumentRender | null): {
  title: string
  detail?: string
} {
  if (result?.reason === 'no-engine') {
    return {
      title: t('内置的 LibreOffice 排版引擎没有就绪。'),
      detail: t('重装 Pilot 或装一个 LibreOffice 后，文档就会按它自己的排版显示；现在用的是应用内置解析。'),
    }
  }
  if (result?.reason === 'failed') {
    return {
      title: t('LibreOffice 没能把这份文档转成 PDF。'),
      detail: t('现在用的是应用内置解析；要看真正的排版，可以用系统应用打开。'),
    }
  }
  if (result?.reason === 'large') {
    return {
      title: t('文件太大，没有交给 LibreOffice 排版。'),
      detail: t('现在用的是应用内置解析；用系统应用打开可以保留完整排版。'),
    }
  }
  return { title: t('LibreOffice 不可用，现在用的是应用内置解析。') }
}

/**
 * What the drawer says when a document can be neither parsed in the renderer
 * nor handed to the office engine: a legacy Office file with no workspace to
 * lay it out, or an Apple document no engine opens. Exported so the copy can
 * be asserted without a DOM.
 */
export function unavailableCopy(path: string): { title: string; detail: string } {
  if (legacyOfficeFamilyOf(path) !== null) {
    return {
      title: t('这份旧版 Office 文档要先由 LibreOffice 排版成 PDF 才能显示'),
      detail: t('打开一个工作区后就会用它排版；也可以在系统应用里打开。'),
    }
  }
  return {
    title: t('这类文档还不支持应用内预览'),
    detail: t('可以在系统应用里打开查看（.pages / .numbers / .key 这类 Apple 文档请用系统应用）。'),
  }
}

export function DocumentPreview({
  preview,
  workspacePath,
  onOpenFallback,
}: {
  preview: FilePreview
  /**
   * Absolute root of the open workspace. With it, an Office document is first
   * converted by the office application on this machine and shown as the pages
   * that application would print; without it (a browser tab, or no workspace)
   * only the built-in parsers are available.
   */
  workspacePath?: string
  /** Opens the file with the system application; omitted when unavailable. */
  onOpenFallback?: () => void
}) {
  const [loaded, setLoaded] = useState<Loaded | null>(null)
  const [failure, setFailure] = useState<Failure | null>(null)
  const [loading, setLoading] = useState(true)
  /** Shown above the document: which engine laid it out, or why it did not. */
  const [note, setNote] = useState<string | null>(null)
  /** 'render' means an office application is running — it takes seconds. */
  const [stage, setStage] = useState<'render' | 'parse'>('parse')
  /**
   * The user chose the built-in parser instead of waiting for the office
   * application. Keyed by path, so opening another file tries the native layout
   * again without a second effect racing the loader.
   */
  const [skipped, setSkipped] = useState<{ path: string; value: boolean }>({
    path: '',
    value: false,
  })

  const url = preview.url ?? ''
  const parsable = isParsedDocumentKind(preview.kind)
  const skipNative = skipped.path === preview.path && skipped.value
  // A PDF is already a layout, and a workbook reads better as a live grid than
  // as the printed pages an office application would produce, so only Word and
  // PowerPoint are handed to the office application.
  // Legacy formats (`.doc` / `.xls` / `.ppt` / `.rtf` / `.odt` …) have no
  // built-in parser at all: the office engine is their only way into the app.
  const legacy = legacyOfficeFamilyOf(preview.path) !== null
  const renderable =
    Boolean(workspacePath) &&
    (preview.kind === 'docx' || preview.kind === 'pptx' || (preview.kind === 'document' && legacy)) &&
    !skipNative

  useEffect(() => {
    if (!isDocumentKind(preview.kind)) {
      setLoading(false)
      setLoaded(null)
      setFailure(null)
      return
    }
    if (!parsable && !renderable) return
    if (preview.size > MAX_DOCUMENT_BYTES) {
      setLoading(false)
      setFailure({ message: t('文件超过 64 MB，应用内预览会拖慢界面，请用系统应用打开。') })
      return
    }

    const controller = new AbortController()
    let cancelled = false
    let opened: OpenedPdf | null = null
    setLoading(true)
    setFailure(null)
    setLoaded(null)
    setNote(null)
    setStage(renderable ? 'render' : 'parse')

    void (async () => {
      try {
        if (renderable && workspacePath) {
          // A failure here is not an error the user has to fix: it only decides
          // whether the page shows native layout or the built-in parsers.
          const rendered = await window.pilot
            .renderFile(workspacePath, preview.path)
            .catch(() => null)
          if (cancelled) return
          if (rendered?.pdf && rendered.pdf.byteLength > 0) {
            const { openPdfDocument } = await import('../preview/pdf')
            // Copy out of the transferred view: PDF.js detaches its input.
            const bytes = rendered.pdf.slice()
            const pdf = await openPdfDocument(bytes.buffer as ArrayBuffer)
            if (cancelled) {
              void pdf.destroy()
              return
            }
            opened = pdf
            const label = renderEngineLabel(rendered.engine)
            if (label) {
              setNote(
                rendered.engine === 'libreoffice-kit'
                  ? t('由内置 LibreOffice 排版，与它自己打印出来的一致。')
                  : t('由本机 {v1} 排版，与它自己打印出来的一致。', { v1: label }),
              )
            }
            setLoaded({ kind: 'pdf', pages: pdf.doc.numPages, opened: pdf })
            return
          }
          if (!parsable) {
            const copy = renderFallbackCopy(rendered)
            setFailure({
              message: copy.title,
              ...(copy.detail ? { hint: copy.detail } : {}),
            })
            return
          }
          setNote(renderFallbackCopy(rendered).title)
        }
        if (!url) {
          setFailure({ message: t('没有拿到这个文件的读取地址。') })
          return
        }
        setStage('parse')
        const data = await fetchBytes(url, controller.signal)
        if (cancelled) return
        if (preview.kind === 'docx') {
          const { docxToHtml, reportMessages } = await import('../preview/docx')
          const result = await docxToHtml(data)
          if (cancelled) return
          // 报告里的降级/丢失项由下面的明细面板展示，这里只留报告之外的话（如截断提示），
          // 避免同一件事在页面下方说两遍。
          const report = result.report
          const fromReport = new Set(report ? reportMessages(report) : [])
          setLoaded({
            kind: 'docx',
            html: result.html,
            messages: result.messages.filter((message) => !fromReport.has(message)),
            ...(report ? { report } : {}),
          })
        } else if (preview.kind === 'xlsx') {
          // The spreadsheet surface parses its own bytes in a Worker, so loading,
          // failure and retry stay where the reader can see them.
          setLoaded({ kind: 'xlsx', bytes: data })
        } else if (preview.kind === 'pptx') {
          const { parsePptx } = await import('../preview/pptx')
          const deck = await parsePptx(data)
          if (cancelled) return
          if (deck.slides.length === 0) {
            setFailure({ message: t('这个演示文稿里没有找到幻灯片。') })
          } else {
            setLoaded({ kind: 'pptx', deck })
          }
        } else if (preview.kind === 'pdf') {
          const { openPdfDocument } = await import('../preview/pdf')
          const pdf = await openPdfDocument(data)
          if (cancelled) {
            void pdf.destroy()
            return
          }
          opened = pdf
          setLoaded({ kind: 'pdf', pages: pdf.doc.numPages, opened: pdf })
        }
      } catch (error) {
        if (cancelled || controller.signal.aborted) return
        setFailure(explain(error))
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()

    return () => {
      cancelled = true
      controller.abort()
      // PDF.js keeps a worker and decoded page buffers alive until destroyed.
      void opened?.destroy()
    }
  }, [parsable, renderable, skipNative, workspacePath, preview.kind, preview.path, preview.size, url])

  if (!parsable && !renderable) {
    const copy = unavailableCopy(preview.path)
    return <Unavailable title={copy.title} detail={copy.detail} onOpenFallback={onOpenFallback} />
  }

  if (loading) {
    return (
      <div className="doc-state">
        <span className="doc-spinner" aria-hidden />
        <p>{stage === 'render' ? t('正在用 LibreOffice 排版…') : t('正在解析文档…')}</p>
        {stage === 'render' ? (
          <p className="doc-state-detail">
            {t('第一次打开要等几秒，之后同一个文件会直接读缓存。')}
          </p>
        ) : null}
        {/*
          A damaged file can keep the office application busy until the timeout,
          so waiting is never the only option: the parsed view is available at
          once, and the system application always is.
        */}
        {stage === 'render' ? (
          <div className="doc-state-actions">
            {parsable ? (
              <button
                type="button"
                className="doc-open-external"
                onClick={() => setSkipped({ path: preview.path, value: true })}
              >
                {t('先看内置版式')}
              </button>
            ) : null}
            {onOpenFallback ? (
              <button type="button" className="doc-open-external" onClick={onOpenFallback}>
                {t('用系统应用打开')}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    )
  }

  if (failure) {
    return (
      <Unavailable
        title={failure.message}
        detail={failure.hint}
        onOpenFallback={onOpenFallback}
      />
    )
  }

  if (!loaded) return null

  const body =
    loaded.kind === 'pdf' ? (
      <PdfScroll doc={loaded.opened.doc} pages={loaded.pages} />
    ) : loaded.kind === 'docx' ? (
      <DocxFrame html={loaded.html} messages={loaded.messages} report={loaded.report} />
    ) : loaded.kind === 'xlsx' ? (
      <Suspense fallback={null}>
        <SheetWorkbook data={loaded.bytes} />
      </Suspense>
    ) : (
      <SlideDeck deck={loaded.deck} />
    )

  return (
    <div className="doc-rendered">
      {note ? <p className="doc-render-note">{note}</p> : null}
      {body}
    </div>
  )
}

function Unavailable({
  title,
  detail,
  onOpenFallback,
}: {
  title: string
  detail?: string
  onOpenFallback?: () => void
}) {
  return (
    <div className="doc-state doc-state-error">
      <p className="doc-state-title">{title}</p>
      {detail ? <p className="doc-state-detail">{detail}</p> : null}
      {onOpenFallback ? (
        <button type="button" className="doc-open-external" onClick={onOpenFallback}>
          {t('用系统应用打开')}
        </button>
      ) : null}
    </div>
  )
}

/* --------------------------------------------------------------- Word ---- */

function DocxFrame({
  html,
  messages,
  report,
}: {
  html: string
  messages: string[]
  /** 走文档模型时的导入报告：逐项说明哪些无损、哪些降级/未带入。 */
  report?: ConversionReport
}) {
  const [source, setSource] = useState('')

  // The frame document is built off the render thread: a 2 MB conversion would
  // otherwise block the first paint of the drawer.
  useEffect(() => {
    let cancelled = false
    void (async () => {
      const { docxFrameDocument } = await import('../preview/docx')
      const theme = readThemeColors()
      if (!cancelled) setSource(docxFrameDocument(html, theme))
    })()
    return () => {
      cancelled = true
    }
  }, [html])

  return (
    <div className="doc-docx">
      <div className="doc-frame-holder">
        {source ? (
          /*
            `sandbox=""` is the whole point: no scripts, no forms, no
            same-origin access, no navigation. The parent CSP is inherited on
            top of it, so even an inline handler cannot run.
          */
          <iframe className="doc-docx-frame" title={t('文档预览')} sandbox="" srcDoc={source} />
        ) : null}
      </div>
      {report ? <ConversionReportPanel report={report} /> : null}
      {messages.length > 0 ? (
        <p className="doc-note">{messages.slice(0, 3).join('；')}</p>
      ) : null}
    </div>
  )
}

/**
 * 转换说明面板：Word 预览页面下方的一行计数，展开后逐项列出降级与未带入
 * 的内容及原因。报告本来就在每次导入时产出，这里只是把它从一行小字变成
 * 用户能查的账——「导出后样式变了」时能回答变了哪一项。
 *
 * 没有降级也没有丢失时不占位：那是 Word 里看到什么、这里就显示什么的情况。
 */
export function ConversionReportPanel({ report }: { report: ConversionReport }) {
  const totals = reportTotals(report)
  if (totals.degraded + totals.dropped === 0) return null
  // 标签用字面量 t() 写出：verify-i18n 靠静态扫描统计用到的 key，动态拼 key 会被当成死文案。
  const groups: Array<{ fidelity: ReportFidelity; label: string; place: number }> = [
    { fidelity: 'degraded', label: t('降级'), place: totals.degraded },
    { fidelity: 'dropped', label: t('未带入'), place: totals.dropped },
  ]
  return (
    <details className="doc-report">
      <summary className="doc-report-line">
        {t('转换说明：降级 {v1} 处 · 未带入 {v2} 处（无损保留 {v3} 处）', {
          v1: totals.degraded,
          v2: totals.dropped,
          v3: totals.preserved,
        })}
      </summary>
      <div className="doc-report-body">
        {groups.map((group) => {
          const entries = report.entries.filter((entry) => entry.fidelity === group.fidelity)
          if (entries.length === 0) return null
          return (
            <div className="doc-report-group" key={group.fidelity}>
              <p className="doc-report-group-title">
                {group.label}（{group.place}）
              </p>
              <ul className="doc-report-list">
                {entries.map((entry) => (
                  <li key={`${entry.fidelity}:${entry.feature}`}>
                    <span className="doc-report-feature">
                      {entry.feature}（{entry.count}）
                    </span>
                    {entry.detail ? (
                      <span className="doc-report-detail">{entry.detail}</span>
                    ) : null}
                  </li>
                ))}
              </ul>
            </div>
          )
        })}
      </div>
    </details>
  )
}

/** Theme colours for the frame, read from the app's own CSS variables. */
function readThemeColors(): { fg?: string; bg?: string } {
  try {
    const style = getComputedStyle(document.documentElement)
    return {
      fg: style.getPropertyValue('--text').trim() || undefined,
      bg: style.getPropertyValue('--bg-elev').trim() || undefined,
    }
  } catch {
    return {}
  }
}

/* --------------------------------------------------------- PowerPoint ---- */

function SlideDeck({ deck }: { deck: PptxDeck }) {
  const [index, setIndex] = useState(0)
  const slide = deck.slides[Math.min(index, deck.slides.length - 1)]
  const total = deck.slides.length

  if (!slide) return null
  const ratio = deck.width > 0 && deck.height > 0 ? deck.width / deck.height : 16 / 9
  const turn = (delta: -1 | 1): void =>
    setIndex((current) => Math.min(total - 1, Math.max(0, current + delta)))

  // The arrow and page keys turn slides, the way a native office viewer does.
  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.ctrlKey || event.metaKey || event.altKey) return
    const target = event.target as HTMLElement | null
    if (target?.tagName === 'INPUT' || target?.tagName === 'TEXTAREA') return
    if (event.code === 'ArrowLeft' || event.code === 'PageUp') {
      event.preventDefault()
      turn(-1)
    } else if (event.code === 'ArrowRight' || event.code === 'PageDown' || event.code === 'Space') {
      event.preventDefault()
      turn(1)
    } else if (event.code === 'Home') {
      event.preventDefault()
      setIndex(0)
    } else if (event.code === 'End') {
      event.preventDefault()
      setIndex(total - 1)
    }
  }

  return (
    <div className="doc-slides" onKeyDown={onKeyDown} tabIndex={0}>
      <div className="doc-toolbar">
        <button
          type="button"
          disabled={index <= 0}
          onClick={() => turn(-1)}
          title={t('上一页')}
        >
          ‹
        </button>
        <span className="doc-toolbar-label">
          {slide.number} / {total}
        </span>
        <button
          type="button"
          disabled={index >= total - 1}
          onClick={() => turn(1)}
          title={t('下一页')}
        >
          ›
        </button>
        <span className="doc-toolbar-hint">{t('大纲预览：文字与图片按阅读顺序排列，不含原版式')}</span>
      </div>
      <div className="doc-slide-scroll">
        <div className="doc-slide" style={{ aspectRatio: String(ratio) }}>
          <div className="doc-slide-body">
            {slide.paragraphs.length === 0 && slide.images.length === 0 ? (
              <p className="doc-slide-empty">{t('这一页没有可提取的文字或图片。')}</p>
            ) : null}
            {slide.paragraphs.map((paragraph, paragraphIndex) => (
              <p key={paragraphIndex}>{paragraph}</p>
            ))}
            {slide.images.map((image, imageIndex) => (
              <img key={imageIndex} src={image.src} alt={image.name} />
            ))}
          </div>
        </div>
        {slide.notes.length > 0 ? (
          <div className="doc-slide-notes">
            <p className="doc-slide-notes-title">{t('备注')}</p>
            {slide.notes.map((note, noteIndex) => (
              <p key={noteIndex}>{note}</p>
            ))}
          </div>
        ) : null}
        {deck.truncated ? <p className="doc-note">{t('演示文稿页数较多，只显示前 200 页。')}</p> : null}
      </div>
    </div>
  )
}
