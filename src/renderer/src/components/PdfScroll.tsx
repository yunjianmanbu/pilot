/**
 * A PDF shown the way a reader expects: every page stacked in one scrolling
 * column, fit to the pane width, at any zoom.
 *
 * Each page is painted only while it is near the viewport (IntersectionObserver
 * with a generous margin) and its bitmap is released once it leaves, so a
 * hundred-page Word export costs the memory of three pages instead of a
 * gigabyte — the same trade a native viewer makes. The toolbar keeps the pager
 * controls from before: previous/next scroll to the page, the indicator follows
 * the scroll position, and typing a page number jumps there.
 *
 * Reading behaves like a native viewer: PageUp/PageDown/Space/Home/End turn
 * pages, Ctrl with +/-/0 or a wheel zooms, and zooming keeps the line the
 * reader was looking at in place instead of leaving them somewhere else.
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent } from 'react'
import type { PDFDocumentProxy } from 'pdfjs-dist'
import type { PageRender } from '../preview/pdf'
import {
  clearHighlights,
  FIND_ACTIVE_CLASS,
  highlightTextLayer,
  hitPage,
  hitsBefore,
  normalizeFindQuery,
  pageHitCounts,
  stepHit,
  totalHits,
} from '../preview/pdf-find'
import { t } from '../i18n'

/** Reading width of a page at 100%; wider screens centre the page instead. */
const FIT_WIDTH = 900
const MIN_WIDTH = 240
const PRELOAD_MARGIN = '600px 0px'
const ZOOM_STEPS: readonly number[] = [0.5, 0.67, 0.8, 1, 1.25, 1.5, 2]
const MIN_ZOOM = 0.5
const MAX_ZOOM = 2

export function PdfScroll({ doc, pages }: { doc: PDFDocumentProxy; pages: number }) {
  const scrollerRef = useRef<HTMLDivElement>(null)
  const pageRefs = useRef<Array<HTMLDivElement | null>>([])
  /** The zoom actually applied, readable without waiting for a re-render. */
  const zoomRef = useRef(1)
  /** Page and offset the reader was on just before a zoom changed the layout. */
  const anchorRef = useRef<{ index: number; ratio: number } | null>(null)
  const [paneWidth, setPaneWidth] = useState(0)
  const [zoom, setZoom] = useState(1)
  const [current, setCurrent] = useState(1)
  const [draft, setDraft] = useState('1')
  const [visible, setVisible] = useState<ReadonlySet<number>>(() => new Set([0]))
  const [busy, setBusy] = useState<ReadonlySet<number>>(() => new Set())
  const [findOpen, setFindOpen] = useState(false)
  const [findQuery, setFindQuery] = useState('')
  const [findCounts, setFindCounts] = useState<number[]>([])
  /** 全局第几处命中（0 起）；-1 表示没有选中的那一处。 */
  const [findActive, setFindActive] = useState(-1)
  const findInputRef = useRef<HTMLInputElement>(null)
  /** 每页的纯文字：第一次查找时取一遍，之后按页复用。 */
  const pageTextsRef = useRef<Map<number, string>>(new Map())
  const findTotal = totalHits(findCounts)
  const findPage = findActive >= 0 ? hitPage(findCounts, findActive) : -1
  const findPageHit = findPage >= 0 ? findActive - hitsBefore(findCounts, findPage) : -1

  // Measure the pane and keep measuring while the drawer or window resizes.
  useEffect(() => {
    const node = scrollerRef.current
    if (!node) return
    const measure = (): void => setPaneWidth(node.clientWidth)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

  const pageWidth = Math.round(Math.min(FIT_WIDTH, Math.max(MIN_WIDTH, paneWidth - 32)) * zoom)

  // Paint pages near the viewport; without IntersectionObserver, paint them all.
  useEffect(() => {
    const root = scrollerRef.current
    if (!root || paneWidth <= 0) return
    if (typeof IntersectionObserver === 'undefined') {
      setVisible(new Set(Array.from({ length: pages }, (_, index) => index)))
      return
    }
    const observer = new IntersectionObserver(
      (entries) => {
        setVisible((previous) => {
          const next = new Set(previous)
          for (const entry of entries) {
            const index = Number((entry.target as HTMLElement).dataset.pageIndex)
            if (!Number.isFinite(index)) continue
            if (entry.isIntersecting) next.add(index)
            else next.delete(index)
          }
          return next
        })
      },
      { root, rootMargin: PRELOAD_MARGIN },
    )
    for (const element of pageRefs.current) {
      if (element) observer.observe(element)
    }
    return () => observer.disconnect()
  }, [pages, paneWidth > 0, doc])

  // Follow the scroll position: the page under the upper third is "current".
  useEffect(() => {
    const root = scrollerRef.current
    if (!root) return
    let frame = 0
    const onScroll = (): void => {
      if (frame) return
      frame = requestAnimationFrame(() => {
        frame = 0
        const anchor = root.scrollTop + root.clientHeight * 0.3
        let found = 1
        pageRefs.current.forEach((element, index) => {
          if (element && element.offsetTop <= anchor) found = index + 1
        })
        setCurrent(found)
      })
    }
    root.addEventListener('scroll', onScroll, { passive: true })
    onScroll()
    return () => {
      root.removeEventListener('scroll', onScroll)
      if (frame) cancelAnimationFrame(frame)
    }
  }, [pages, paneWidth > 0, doc])

  useEffect(() => {
    setDraft(String(current))
  }, [current])

  const markBusy = useCallback((page: number, busyNow: boolean) => {
    setBusy((previous) => {
      if (previous.has(page) === busyNow) return previous
      const next = new Set(previous)
      if (busyNow) next.add(page)
      else next.delete(page)
      return next
    })
  }, [])

  const jump = useCallback(
    (target: number) => {
      const root = scrollerRef.current
      const page = Math.min(pages, Math.max(1, Math.trunc(target)))
      const element = pageRefs.current[page - 1]
      if (!root || !element) return
      // A hidden window never animates a smooth scroll, so a page turned in a
      // background tab would otherwise stay where it was while the pager moved.
      const calm =
        document.visibilityState !== 'visible' ||
        Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
      root.scrollTo({
        top: Math.max(0, element.offsetTop - 14),
        behavior: calm ? 'auto' : 'smooth',
      })
      setCurrent(page)
    },
    [pages],
  )

  /** Remember the reader's place so a zoom does not scroll them away from it. */
  const captureAnchor = useCallback(() => {
    const root = scrollerRef.current
    if (!root) return
    let index = 0
    let ratio = 0
    pageRefs.current.forEach((element, position) => {
      if (element && element.offsetTop <= root.scrollTop + 1) {
        index = position
        ratio = (root.scrollTop - element.offsetTop) / Math.max(1, element.offsetHeight)
      }
    })
    anchorRef.current = { index, ratio }
  }, [])

  const applyZoom = useCallback(
    (next: number) => {
      const target = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, next))
      if (Math.abs(target - zoomRef.current) < 0.001) return
      captureAnchor()
      zoomRef.current = target
      setZoom(target)
    },
    [captureAnchor],
  )

  const stepZoom = useCallback(
    (direction: -1 | 1) => {
      const current = zoomRef.current
      let next = direction > 0 ? (ZOOM_STEPS[ZOOM_STEPS.length - 1] ?? 1) : (ZOOM_STEPS[0] ?? 1)
      if (direction > 0) {
        const above = ZOOM_STEPS.find((entry) => entry > current + 0.001)
        if (above !== undefined) next = above
      } else {
        let below = ZOOM_STEPS[0] ?? 1
        for (const entry of ZOOM_STEPS) if (entry < current - 0.001) below = entry
        next = below
      }
      applyZoom(next)
    },
    [applyZoom],
  )

  // A zoom changes every page's height, so put the reading line back where it was.
  useLayoutEffect(() => {
    const anchor = anchorRef.current
    const root = scrollerRef.current
    anchorRef.current = null
    if (!anchor || !root) return
    const element = pageRefs.current[anchor.index]
    if (!element) return
    root.scrollTop = Math.max(0, element.offsetTop + anchor.ratio * element.offsetHeight - 14)
  }, [pageWidth])

  // Ctrl + wheel zooms, as in a native viewer. The listener is attached by hand
  // because React's own wheel listener is passive and cannot stop the page scroll.
  useEffect(() => {
    const root = scrollerRef.current
    if (!root) return
    const onWheel = (event: WheelEvent): void => {
      if (!event.ctrlKey && !event.metaKey) return
      event.preventDefault()
      if (event.deltaY === 0) return
      stepZoom(event.deltaY < 0 ? 1 : -1)
    }
    root.addEventListener('wheel', onWheel, { passive: false })
    return () => root.removeEventListener('wheel', onWheel)
  }, [stepZoom])

  /*
   * 文档内查找（Ctrl+F）。PDF 自己的文字层，以及 Word / Excel / PPT 由
   * LibreOffice 或本机 Office 排成 PDF 的高保真预览，最后都落在这个组件里，
   * 所以一处实现同时覆盖四类文档。
   */

  useEffect(() => {
    const onShortcut = (event: KeyboardEvent): void => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey) return
      if (event.key.toLowerCase() !== 'f') return
      event.preventDefault()
      setFindOpen(true)
    }
    window.addEventListener('keydown', onShortcut)
    return () => window.removeEventListener('keydown', onShortcut)
  }, [])

  // 查找条是第一次按 Ctrl+F 才挂载的，聚焦放在它渲染之后。
  useEffect(() => {
    if (!findOpen) return
    const input = findInputRef.current
    if (!input) return
    input.focus()
    input.select()
  }, [findOpen])

  // 整页文字只用来算「第几处 / 共几处」；底色由每页在文字层上自己画。
  useEffect(() => {
    const needle = normalizeFindQuery(findQuery)
    if (!needle) {
      setFindCounts([])
      setFindActive(-1)
      return
    }
    let cancelled = false
    // 每敲一个字就把所有页读一遍太浪费，停顿一下再算。
    const timer = window.setTimeout(() => {
      void (async () => {
        const texts: string[] = []
        for (let index = 0; index < pages; index += 1) {
          let text = pageTextsRef.current.get(index)
          if (text === undefined) {
            const loaded = await doc.getPage(index + 1)
            const content = await loaded.getTextContent()
            text = content.items
              .map((item) => ('str' in item ? `${item.str}${item.hasEOL ? '\n' : ''}` : ''))
              .join('')
            pageTextsRef.current.set(index, text)
          }
          if (cancelled) return
          texts.push(text)
        }
        const counts = pageHitCounts(texts, needle)
        if (cancelled) return
        setFindCounts(counts)
        setFindActive(totalHits(counts) > 0 ? 0 : -1)
      })()
    }, 160)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [findQuery, pages, doc])

  // 换到另一处命中时先翻到它所在的页；页面画完后由 PdfPage 把那一处滚进视野。
  useEffect(() => {
    if (findPage < 0) return
    jump(findPage + 1)
  }, [findPage, jump])

  const stepFind = useCallback(
    (delta: 1 | -1) => {
      setFindActive((previous) => stepHit(findCounts, previous, delta))
    },
    [findCounts],
  )

  const closeFind = useCallback(() => {
    setFindOpen(false)
    setFindQuery('')
    setFindCounts([])
    setFindActive(-1)
  }, [])

  const onKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      const target = event.target as HTMLElement | null
      const tag = target?.tagName ?? ''
      if (tag === 'INPUT' || tag === 'TEXTAREA' || target?.isContentEditable) return
      if (event.altKey) return
      if (event.ctrlKey || event.metaKey) {
        if (event.key === '=' || event.key === '+') {
          event.preventDefault()
          stepZoom(1)
        } else if (event.key === '-' || event.key === '_') {
          event.preventDefault()
          stepZoom(-1)
        } else if (event.key === '0') {
          event.preventDefault()
          applyZoom(1)
        }
        return
      }
      if (tag === 'BUTTON' || tag === 'SELECT') return
      const forward = event.code === 'PageDown' || (event.code === 'Space' && !event.shiftKey)
      const backward = event.code === 'PageUp' || (event.code === 'Space' && event.shiftKey)
      if (forward) {
        event.preventDefault()
        jump(current + 1)
      } else if (backward) {
        event.preventDefault()
        jump(current - 1)
      } else if (event.code === 'Home') {
        event.preventDefault()
        jump(1)
      } else if (event.code === 'End') {
        event.preventDefault()
        jump(pages)
      }
    },
    [applyZoom, current, jump, pages, stepZoom],
  )

  return (
    <div className="doc-pdf" onKeyDown={onKeyDown}>
      <div className="doc-toolbar">
        <button type="button" disabled={current <= 1} onClick={() => jump(current - 1)} title={t('上一页')}>
          ‹
        </button>
        <span className="doc-toolbar-label doc-page-input-wrap">
          <input
            className="doc-page-input"
            type="text"
            inputMode="numeric"
            value={draft}
            aria-label={t('跳转到页码')}
            onFocus={(event) => event.target.select()}
            onChange={(event) => setDraft(event.target.value.replace(/\D/g, ''))}
            onBlur={() => setDraft(String(current))}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                setDraft(String(current))
                event.currentTarget.blur()
                return
              }
              if (event.key !== 'Enter') return
              const target = Number(draft)
              if (Number.isFinite(target) && target >= 1) jump(target)
              else setDraft(String(current))
            }}
          />
          / {pages}
        </span>
        <button type="button" disabled={current >= pages} onClick={() => jump(current + 1)} title={t('下一页')}>
          ›
        </button>
        <span className="doc-toolbar-gap" />
        <button type="button" disabled={zoom <= MIN_ZOOM} onClick={() => stepZoom(-1)} title={t('缩小')}>
          −
        </button>
        <button
          type="button"
          className="doc-toolbar-wide"
          onClick={() => applyZoom(1)}
          title={t('重置为 100%（Ctrl + 0）')}
        >
          {Math.round(zoom * 100)}%
        </button>
        <button
          type="button"
          disabled={zoom >= MAX_ZOOM}
          onClick={() => stepZoom(1)}
          title={t('放大')}
        >
          +
        </button>
        <button
          type="button"
          className="doc-toolbar-wide"
          onClick={() => setFindOpen(true)}
          title={t('在文档中查找（Ctrl + F）')}
        >
          {t('查找')}
        </button>
        {busy.size > 0 ? <span className="doc-toolbar-hint">{t('渲染中…')}</span> : null}
      </div>
      {findOpen ? (
        <div className="doc-find" role="search">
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
            {normalizeFindQuery(findQuery)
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
        className="doc-pdf-scroll"
        ref={scrollerRef}
        tabIndex={0}
        aria-label={t('文档页面，PageUp/PageDown 翻页，Ctrl 加滚轮缩放')}
      >
        <div className="doc-pdf-pages">
          {Array.from({ length: pages }, (_, index) => (
            <div
              key={index}
              className="doc-pdf-page"
              data-page-index={index}
              ref={(element) => {
                pageRefs.current[index] = element
              }}
            >
              {paneWidth > 0 ? (
                <PdfPage
                  doc={doc}
                  page={index + 1}
                  width={pageWidth}
                  active={visible.has(index)}
                  onBusy={markBusy}
                  findQuery={findQuery.trim()}
                  findHit={index === findPage ? findPageHit : -1}
                />
              ) : null}
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}

/** One page's canvas: painted while active, released when scrolled away. */
function PdfPage({
  doc,
  page,
  width,
  active,
  onBusy,
  findQuery,
  findHit,
}: {
  doc: PDFDocumentProxy
  page: number
  width: number
  active: boolean
  onBusy: (page: number, busy: boolean) => void
  /** 正在查找的词；空串表示没有在查找。 */
  findQuery: string
  /** 这一页内第几处命中是「当前」的（0 起）；-1 表示只画底色、不滚动。 */
  findHit: number
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const textRef = useRef<HTMLDivElement>(null)
  const pendingRef = useRef<PageRender | null>(null)
  const [ratio, setRatio] = useState(1.4142)
  const [error, setError] = useState<string | null>(null)
  /** Bumped by the retry button: a failed paint is usually a transient decode error. */
  const [attempt, setAttempt] = useState(0)
  /** 每画完一页加一：查找高亮跟着这个计数重画。 */
  const [painted, setPainted] = useState(0)

  // Reserve the page's real height before it is painted, so the scrollbar does
  // not jump while pages below come into view.
  useEffect(() => {
    let cancelled = false
    void doc.getPage(page).then(
      (loaded) => {
        if (cancelled) return
        const viewport = loaded.getViewport({ scale: 1 })
        if (viewport.width > 0 && viewport.height > 0) setRatio(viewport.height / viewport.width)
      },
      () => undefined,
    )
    return () => {
      cancelled = true
    }
  }, [doc, page])

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas || width <= 0) return
    if (!active) {
      pendingRef.current?.cancel()
      if (canvas.width > 0 || canvas.height > 0) {
        canvas.width = 0
        canvas.height = 0
      }
      // The overlay is rebuilt from the page's text stream, so releasing it with
      // the bitmap is what keeps a long document's DOM as small as its pixels.
      textRef.current?.replaceChildren()
      return
    }
    let cancelled = false
    onBusy(page, true)
    setError(null)
    void (async () => {
      try {
        const { renderPdfPage, PdfRenderCancelled } = await import('../preview/pdf')
        /*
          The drawer resizes while it opens, so a render is often replaced
          mid-paint. PDF.js refuses a second paint on a canvas whose previous
          task has not settled, hence the wait on the cancelled handle.
        */
        await pendingRef.current?.done.catch(() => undefined)
        pendingRef.current = null
        if (cancelled) return
        const handle = renderPdfPage(doc, page, canvas, width, textRef.current)
        pendingRef.current = handle
        await handle.done
        if (cancelled) return
        onBusy(page, false)
        setPainted((count) => count + 1)
      } catch (caught) {
        if (cancelled) return
        const { PdfRenderCancelled } = await import('../preview/pdf')
        if (caught instanceof PdfRenderCancelled) return
        setError(caught instanceof Error ? caught.message : String(caught ?? ''))
        onBusy(page, false)
      }
    })()
    return () => {
      cancelled = true
      pendingRef.current?.cancel()
      pendingRef.current = null
      onBusy(page, false)
    }
  }, [doc, page, width, active, onBusy, attempt])

  // 文字层每次进出视口都是重建的，所以高亮不能只在查找词变化时画，而要跟着「画完」重画。
  useEffect(() => {
    const host = textRef.current
    if (!host) return
    clearHighlights(host)
    if (!findQuery || !host.firstChild) return
    highlightTextLayer(host, findQuery, findHit)
    if (findHit < 0) return
    const hit = host.querySelector(`mark.${FIND_ACTIVE_CLASS}`)
    if (hit instanceof HTMLElement) hit.scrollIntoView({ block: 'center' })
  }, [findQuery, findHit, painted])

  return (
    <div
      className="doc-pdf-page-body"
      style={{ width: Math.round(width), height: Math.round(width * ratio) }}
    >
      <canvas ref={canvasRef} className="doc-pdf-canvas" />
      <div ref={textRef} className="doc-pdf-text" />
      {error ? (
        <p className="doc-state-detail doc-pdf-error">
          {t('这一页渲染失败：{v1}', { v1: error })}
          <button type="button" className="doc-pdf-retry" onClick={() => setAttempt((n) => n + 1)}>
            {t('重试')}
          </button>
        </p>
      ) : null}
    </div>
  )
}
