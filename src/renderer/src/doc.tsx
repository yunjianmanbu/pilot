import React from 'react'
import ReactDOM from 'react-dom/client'
// 浏览器里没有 preload：文档窗口同样需要桥（它只用到 file-preview/doc-state）。
import './browser-bridge'
import { DocumentWindow } from './DocumentWindow'
import { t } from './i18n'
import './styles.css'

/**
 * Entry point of the standalone document window (`doc.html`).
 *
 * The main window keeps `index.html` → `main.tsx` → `App`; this one renders a
 * single file and nothing else, so a preview can never start a run or read a
 * session. Both share `styles.css`, so the palette and the markdown styles are
 * the same in the drawer and in the window.
 */
const params = new URLSearchParams(window.location.search)
const workspace = params.get('workspace') ?? ''
const path = params.get('path') ?? ''

function reportRendererError(summary: string, stack?: string): void {
  void window.pilot
    ?.reportRendererError({
      summary: `doc: ${summary.slice(0, 220)}`,
      stack: stack?.split('\n').slice(0, 9).join('\n').slice(0, 1200),
    })
    .catch(() => undefined)
}

window.addEventListener('error', (event) => {
  const error = event.error instanceof Error ? event.error : undefined
  reportRendererError(error ? `${error.name}: ${error.message}` : String(event.message || ''), error?.stack)
})

document.documentElement.dataset['doc'] = '1'
document.title = path ? `Pilot · ${path.split(/[\\/]/).pop() ?? path}` : 'Pilot'

// No React.StrictMode here, for the reason DSH's client has none either:
// FortuneSheet 1.0.4 is not StrictMode-safe. Its sheet-tab mount effect clears
// the opening selection, and StrictMode runs that effect twice, once after the
// workbook has already applied `luckysheet_select_save` — the name box and the
// formula bar then stay empty. In production builds StrictMode does nothing,
// so this is about the dev server only.
ReactDOM.createRoot(document.getElementById('root')!).render(
  workspace && path ? (
    <DocumentWindow workspace={workspace} path={path} />
  ) : (
    <div className="doc-window-error">{t('缺少文件参数，请从主界面重新打开。')}</div>
  ),
)
