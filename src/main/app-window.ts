// 内置浏览器：在 Pilot 自己的窗口里打开一个应用。
//
// 应用页面来自 `app-server.ts` 起的本机 HTTP 服务（`127.0.0.1:<随机端口>`），
// 所以窗口里跑的是一个真正的 origin：相对资源能解析、fetch 能过同源检查、
// 与应用数据接口之间不需要任何跨域放宽。窗口本身不给 Node、不给 preload，
// 它只是一个浏览器。
//
// 一个应用一个窗口（重复打开就聚焦已有的那个）：同一份业务在两处同时编辑
// 最容易出错的不是并发，而是用户分不清哪个窗口是活的。
import { BrowserWindow, shell } from 'electron'
import { titleForChannel } from '../shared/build-channel'
import { windowIconOption } from './app-icon'
import { processBuildChannel } from './build-info'
import type { ThemeMode } from '../shared/types'

interface AppWindowRecord {
  id: string
  window: BrowserWindow
}

const windows = new Map<string, AppWindowRecord>()

/** 桌面端才有的能力：无界面服务器里 `BrowserWindow` 不是构造器。 */
function hasDesktopWindows(): boolean {
  return typeof BrowserWindow === 'function'
}

function dropClosed(): void {
  for (const [id, record] of windows) {
    if (record.window.isDestroyed()) windows.delete(id)
  }
}

export function appWindowCount(): number {
  dropClosed()
  return windows.size
}

export interface OpenAppWindowOptions {
  id: string
  title: string
  /** 带票据的本机地址，由 `AppPreviewServer.url()` 生成。 */
  url: string
  theme: ThemeMode
}

export function openAppWindow(options: OpenAppWindowOptions): boolean {
  if (!hasDesktopWindows()) {
    throw new Error('内置浏览器在服务器模式（无界面）下不可用，请在桌面端打开应用。')
  }
  dropClosed()
  const existing = windows.get(options.id)
  if (existing && !existing.window.isDestroyed()) {
    if (existing.window.isMinimized()) existing.window.restore()
    existing.window.show()
    existing.window.focus()
    return true
  }

  const created = new BrowserWindow({
    width: 960,
    height: 760,
    minWidth: 420,
    minHeight: 420,
    show: false,
    title: options.title,
    ...windowIconOption(),
    backgroundColor: options.theme === 'light' ? '#f6f8fb' : '#0f1216',
    autoHideMenuBar: true,
    webPreferences: {
      // 应用是外部内容：不给 Node、不给 preload，也不允许它跳去别处。
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      spellcheck: false,
    },
  })

  const channel = processBuildChannel()
  if (channel === 'dev') {
    created.webContents.on('page-title-updated', (event, pageTitle) => {
      event.preventDefault()
      created.setTitle(titleForChannel(pageTitle, channel))
    })
  }

  // 应用里的 target=_blank / window.open 一律交给系统浏览器，并且只放行 http(s)。
  // 预览窗口只承载这一个应用，不能变成第二个浏览器标签页。
  created.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })

  created.once('ready-to-show', () => created.show())
  created.on('closed', () => windows.delete(options.id))
  windows.set(options.id, { id: options.id, window: created })
  void created.loadURL(options.url)
  return true
}

/** 关闭某个应用的预览窗口（面板上的「关闭」用）。 */
export function closeAppWindow(id: string): boolean {
  const record = windows.get(id)
  if (!record || record.window.isDestroyed()) return false
  record.window.close()
  windows.delete(id)
  return true
}

/** 关掉全部预览窗口，退出前调用。 */
export function closeAllAppWindows(): void {
  for (const record of windows.values()) {
    if (!record.window.isDestroyed()) record.window.destroy()
  }
  windows.clear()
}
