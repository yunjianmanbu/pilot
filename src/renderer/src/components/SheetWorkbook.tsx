/**
 * Read-only spreadsheet preview — a port of DeepSeek Harness's Excel surface.
 *
 * The body owns the whole lifetime: bytes arrive, a disposable Worker parses
 * them (`preview/excel-parse`), and the reader sees loading, a failure with a
 * retry button, or the grid. `preview/xlsx` has already chosen the opening
 * selection (`luckysheet_select_save`), so the name box and the formula bar
 * show A1 on the first paint — nothing is patched up after mount.
 *
 * FortuneSheet ships global CSS, so it is injected through `@scope` rather than
 * imported: the rules apply inside `[data-excel-preview]` only and cannot leak
 * into the rest of the app.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { Workbook } from '@fortune-sheet/react'
import fortuneCss from '@fortune-sheet/react/dist/index.css?inline'
import { parseExcel } from '../preview/excel-parse'
import {
  ExcelPreviewError,
  XLSX_LIMITS,
  type ExcelFailure,
  type ExcelPreview,
  type ExcelUnsupportedFeature,
} from '../preview/xlsx'
import { getLocale, t } from '../i18n'

const scopedStyles = `@scope ([data-excel-preview]) { ${fortuneCss} }`

type State = { value: ExcelPreview } | { failure: ExcelFailure }

/** Human name for each feature the preview does not draw. */
function featureLabel(feature: ExcelUnsupportedFeature): string {
  if (feature === 'charts') return t('图表')
  if (feature === 'images') return t('图片')
  if (feature === 'shapes') return t('形状')
  return t('条件格式')
}

/** What the reader can do about each parser failure, in words they can act on. */
function failureText(code: ExcelFailure): string {
  if (code === 'too-large') return t('这个表格太大，超出预览能处理的规模，请用系统应用打开。')
  if (code === 'timeout') return t('这个表格解析超时，可能过于复杂，请用系统应用打开。')
  return t('这个表格无法读取，可能已损坏或有密码保护。')
}

function WarningTriangle({ size }: { size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M8 2.2 14.4 13.2H1.6L8 2.2Z"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinejoin="round"
      />
      <path d="M8 6.2v3.2" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
      <circle cx="8" cy="11.3" r="0.75" fill="currentColor" />
    </svg>
  )
}

export function SheetWorkbook({ data }: { data: ArrayBuffer }) {
  const hostRef = useRef<HTMLDivElement | null>(null)
  const [state, setState] = useState<State | null>(null)
  const [attempt, setAttempt] = useState(0)
  const chinese = getLocale() === 'zh-CN'
  const language = chinese ? 'zh' : 'en'

  // One parse per attempt: closing the drawer, retrying or swapping the file
  // aborts the signal, which terminates whatever the Worker still runs.
  useEffect(() => {
    const controller = new AbortController()
    setState(null)
    void parseExcel(data, XLSX_LIMITS, controller.signal).then(
      (value) => {
        if (!controller.signal.aborted) setState({ value })
      },
      (error: unknown) => {
        if (controller.signal.aborted) return
        setState({
          failure: error instanceof ExcelPreviewError ? error.code : 'invalid',
        })
      },
    )
    return () => controller.abort()
  }, [attempt, data])

  // Ctrl + wheel zooms the grid, as in Excel. FortuneSheet's own wheel handler
  // only scrolls, and the browser's default would zoom the whole window, so the
  // event is caught on the host before either of them sees it. The built-in zoom
  // control stays the single source of truth: the clicks go through its buttons.
  useEffect(() => {
    const element = hostRef.current
    if (element === null || state === null || 'failure' in state) return
    let last = 0
    const onWheel = (event: WheelEvent): void => {
      if (!event.ctrlKey && !event.metaKey) return
      event.preventDefault()
      event.stopPropagation()
      if (event.deltaY === 0) return
      const now = Date.now()
      // One step per notch burst: a trackpad sends dozens of small events.
      if (now - last < 120) return
      last = now
      const buttons = element.querySelectorAll<HTMLElement>(
        '.fortune-zoom-container > .fortune-zoom-button',
      )
      const button = event.deltaY < 0 ? buttons[buttons.length - 1] : buttons[0]
      button?.click()
    }
    element.addEventListener('wheel', onWheel, { capture: true, passive: false })
    return () => element.removeEventListener('wheel', onWheel, { capture: true })
  }, [state])

  // FortuneSheet measures its canvas on window resize, but resizing the preview
  // pane (or the window's side panel) does not emit that event on its own.
  useEffect(() => {
    const element = hostRef.current
    if (element === null || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => {
      window.dispatchEvent(new Event('resize'))
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [state])

  const retry = useCallback(() => setAttempt((value) => value + 1), [])

  if (state === null) {
    return (
      <section className="doc-workbook" data-excel-preview aria-label={t('表格预览')}>
        <div className="doc-workbook-status">
          <span className="doc-spinner" aria-hidden="true" />
          <span>{t('正在解析表格…')}</span>
        </div>
      </section>
    )
  }

  if ('failure' in state) {
    return (
      <section className="doc-workbook" data-excel-preview aria-label={t('表格预览')}>
        <div className="doc-workbook-status" role="alert">
          <span>{failureText(state.failure)}</span>
          <button type="button" className="doc-open-external" onClick={retry}>
            {t('重试')}
          </button>
        </div>
      </section>
    )
  }

  const { value } = state
  // Formulas are shown, never recalculated: the result Excel saved last time is
  // all the file carries, so a missing one is worth a word in the formula bar.
  const hasFormulas = value.sheets.some((sheet) =>
    sheet.celldata?.some((cell) => cell.v?.f !== undefined),
  )
  const formulaWarning =
    value.missingResults > 0
      ? t('公式按上次保存的结果显示，不重新计算；其中 {v1} 个没有保存结果，显示为空。', {
          v1: value.missingResults,
        })
      : t('公式按上次保存的结果显示，不重新计算。')

  return (
    <section className="doc-workbook" data-excel-preview aria-label={t('表格预览')}>
      <style>{scopedStyles}</style>
      {value.unsupportedFeatures.length > 0 ? (
        <div className="doc-workbook-notice" role="note">
          <WarningTriangle size={14} />
          <span>
            {t('{v1} 不会在这里显示。', {
              v1: value.unsupportedFeatures.map(featureLabel).join(chinese ? '、' : ', '),
            })}
          </span>
        </div>
      ) : null}
      <div
        ref={hostRef}
        className={`doc-workbook-sheet${hasFormulas ? ' doc-workbook-with-warning' : ''}`}
      >
        {hasFormulas ? (
          <button
            type="button"
            className="doc-workbook-formula-warning"
            title={formulaWarning}
            aria-label={formulaWarning}
          >
            <WarningTriangle size={14} />
          </button>
        ) : null}
        <Workbook
          key={`${attempt}:${language}`}
          data={value.sheets}
          lang={language}
          allowEdit={false}
          showToolbar={false}
          showFormulaBar
          showSheetTabs
          forceCalculation={false}
          cellContextMenu={['copy']}
          headerContextMenu={[]}
          sheetTabContextMenu={[]}
          filterContextMenu={[]}
        />
      </div>
    </section>
  )
}
