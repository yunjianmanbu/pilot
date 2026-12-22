import React from 'react'
import ReactDOM from 'react-dom/client'
// 桌面端由 preload 放好 window.pilot；同一份页面在浏览器里也能用（退化成页内浮层）。
import './browser-bridge'
import { RemoteDesktopWindow } from './components/RemoteDesktopDialog'
import { t } from './i18n'
import './styles.css'

/**
 * 独立远程桌面窗口的入口（`remote.html`）。
 *
 * 和 `doc.tsx` / `super.tsx` 一样，只渲染一个页面：没有侧栏、没有对话，也不订阅
 * 主引擎的事件。主机编号、设备名、传输方式从查询串里读，由主进程的
 * `remote-desktop-window.ts` 写好。
 */
const params = new URLSearchParams(window.location.search)
const hostId = params.get('host') ?? ''
const deviceName = params.get('name') || hostId
const transportParam = params.get('transport')
const transport: 'lan' | 'relay' | undefined =
  transportParam === 'lan' || transportParam === 'relay' ? transportParam : undefined

function reportRendererError(summary: string, stack?: string): void {
  void window.pilot
    ?.reportRendererError({
      summary: `remote: ${summary.slice(0, 220)}`,
      stack: stack?.split('\n').slice(0, 9).join('\n').slice(0, 1200),
    })
    .catch(() => undefined)
}

window.addEventListener('error', (event) => {
  const error = event.error instanceof Error ? event.error : undefined
  reportRendererError(error ? `${error.name}: ${error.message}` : String(event.message || ''), error?.stack)
})

document.documentElement.dataset['remote'] = '1'

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    {hostId ? (
      <RemoteDesktopWindow hostId={hostId} deviceName={deviceName} transport={transport} />
    ) : (
      <div style={{ padding: 24, fontSize: 13 }}>{t('缺少远程主机参数，请从主界面重新打开。')}</div>
    )}
  </React.StrictMode>,
)
