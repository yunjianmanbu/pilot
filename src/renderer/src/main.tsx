import React from 'react'
import ReactDOM from 'react-dom/client'
// 浏览器里（`pilot serve` 托管）没有 preload，这一行装上 `WS /bridge` 版的
// `window.pilot`；桌面客户端里 preload 已经放好了同一个对象，它直接返回。
import './browser-bridge'
import { App } from './App'
import './styles.css'

/**
 * 渲染进程的崩溃现场：白屏时最有用的一条信息。转发给主进程写进应用日志，
 * 因为渲染进程一旦崩溃就没有任何界面能把错误显示出来。
 *
 * 只发摘要与前八层栈帧，并且经过 IPC 后才落盘 —— 主进程会再走一遍
 * `sanitizeStack`、`redactSecrets` 与截断，避免渲染期文本（可能含用户输入）整段进日志。
 */
function reportRendererError(summary: string, stack?: string, source?: string): void {
  void window.pilot
    ?.reportRendererError({
      summary: summary.slice(0, 240),
      stack: stack?.split('\n').slice(0, 9).join('\n').slice(0, 1200),
      source,
    })
    .catch(() => undefined)
}

window.addEventListener('error', (event) => {
  const error = event.error instanceof Error ? event.error : undefined
  reportRendererError(
    error ? `${error.name}: ${error.message}` : String(event.message || '渲染进程错误'),
    error?.stack,
    event.filename,
  )
})

window.addEventListener('unhandledrejection', (event) => {
  const reason = event.reason
  reportRendererError(
    reason instanceof Error ? `${reason.name}: ${reason.message}` : String(reason),
    reason instanceof Error ? reason.stack : undefined,
  )
})

/**
 * 拖到会话框以外的地方时，Electron 默认会导航到那个 file:// 地址，整个界面就
 * 跟着白屏了。窗口级只做一件事：吃掉这个默认行为（会话框自己的 drop 先消化
 * 文件，它的 handler 在冒泡前已经 preventDefault）。
 */
for (const type of ['dragover', 'drop'] as const) {
  window.addEventListener(type, (event) => event.preventDefault())
}

// No React.StrictMode: the file preview renders FortuneSheet 1.0.4, which is not
// StrictMode-safe — its sheet-tab mount effect clears the opening selection, and
// the second invocation StrictMode adds in dev leaves the name box and formula
// bar empty. document window doc.tsx omits it for the same reason.
ReactDOM.createRoot(document.getElementById('root')!).render(<App />)
