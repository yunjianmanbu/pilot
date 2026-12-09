/**
 * 「任务跑完了但人还没看」在窗口层的可见信号。
 *
 * 应用内已经有侧栏行徽标和侧栏顶部那条提示，但那两个只在用户正看着侧栏时有效：
 * 窗口在后台、最小化、或者被别的窗口盖住时，任务跑完一点动静都没有——用户说的
 * 「跑完了我没感知」主要指这一段。
 *
 * 这里补三个静默信号，都不弹框、不打断输入：
 * - 窗口标题前缀 `(2)`：任务栏按钮、Alt+Tab 列表里能看见；
 * - 托盘提示 `Pilot · 2 个任务已完成待查看`：鼠标悬停可见；
 * - 窗口不在前台时让任务栏按钮闪一下，窗口拿到焦点立刻停。
 *
 * 计数由渲染层汇总后上报（本机与远程会话都在那边），主进程不去猜会话归属。
 */
import { appState } from './app-state'
import { processProductName } from './build-info'
import { unreadTrayTooltip, unreadWindowTitle } from '../shared/unread-badge'

/** 上一次上报的计数：只在「多了一条新未读」时闪任务栏。 */
let lastCount = 0
/** 页面 `<title>` 的底稿（不含未读前缀），切工作区时会换。 */
let baseTitle = ''

/** 页面标题变了：记下底稿，按当前未读数重画。 */
export function setWindowBaseTitle(pageTitle: string): void {
  baseTitle = pageTitle
  const win = appState.mainWindow
  if (!win || win.isDestroyed()) return
  win.setTitle(unreadWindowTitle(pageTitle, lastCount))
}

/** 渲染层报来当前未读总数；0 表示全部看过了。 */
export function setUnreadCount(raw: number): void {
  const count = Number.isFinite(raw) ? Math.max(0, Math.floor(raw)) : 0
  const win = appState.mainWindow
  const base = baseTitle || processProductName()
  if (win && !win.isDestroyed()) {
    win.setTitle(unreadWindowTitle(base, count))
    // 只在「新增了一条未读」且窗口不在前台时闪；重复上报同一个数不该再闪。
    if (count > lastCount && !win.isFocused()) win.flashFrame(true)
    if (count === 0) win.flashFrame(false)
  }
  appState.tray?.setToolTip(
    unreadTrayTooltip(processProductName(), count, appState.store?.uiLocale?.() === 'en'),
  )
  lastCount = count
}

/** 窗口回到前台：任务栏闪烁到此为止（标题前缀与托盘提示继续留着）。 */
export function stopUnreadFlash(): void {
  const win = appState.mainWindow
  if (win && !win.isDestroyed()) win.flashFrame(false)
}

/** 当前计数，供排障与断言使用。 */
export function unreadCount(): number {
  return lastCount
}
