/**
 * 远程桌面的独立窗口。
 *
 * 之前它是主界面里的全屏浮层：`position: fixed; inset: 0` 盖住整个主窗口，既不能
 * 最小化，也让人没法在看着对端屏幕的同时操作本机 Pilot。改成独立的 BrowserWindow
 * 后它就是普通应用窗口：可以最小化、拖到副屏、随时切回主窗口。
 *
 * 安全口径与 `document-window.ts` / `super-window.ts` 一致：同一份 preload、拒绝
 * 一切导航与新窗口、禁止 webview。通道白名单单独一张（见 `ipc-context.ts` 的
 * `REMOTE_DESKTOP_CHANNELS`）：这个窗口只能问对端状态、拉帧、发输入，碰不到会话
 * 与设置。同一时刻只保留一个窗口，换一台主机就重新载入这一页。
 */
import { BrowserWindow, shell } from 'electron'
import { join } from 'node:path'
import type { ThemeMode } from '../shared/types'
import { titleForChannel } from '../shared/build-channel'
import { windowIconOption } from './app-icon'
import { processBuildChannel } from './build-info'

interface RemoteDesktopRecord {
  window: BrowserWindow
  contentsId: number
  hostId: string
}

let current: RemoteDesktopRecord | null = null

function alive(record: RemoteDesktopRecord | null): record is RemoteDesktopRecord {
  return Boolean(record) && !record!.window.isDestroyed()
}

/** 这条 IPC 是不是来自远程桌面窗口；主进程据此放行 `pilot:remote-desktop-*`。 */
export function isRemoteDesktopWindowContents(contentsId: number): boolean {
  const record = alive(current) ? current : null
  return Boolean(record && record.contentsId === contentsId)
}

export interface OpenRemoteDesktopWindowOptions {
  hostId: string
  deviceName: string
  /** 当前连接实际走的传输方式（只看不改，用于标题/查询串）。 */
  transport?: 'lan' | 'relay'
  theme: ThemeMode
}

function titleOf(deviceName: string): string {
  return titleForChannel(`Pilot · 远程桌面 · ${deviceName}`, processBuildChannel())
}

function load(win: BrowserWindow, options: OpenRemoteDesktopWindowOptions): void {
  const query = new URLSearchParams()
  query.set('host', options.hostId)
  query.set('name', options.deviceName)
  if (options.transport) query.set('transport', options.transport)
  const devUrl = process.env['ELECTRON_RENDERER_URL']
  if (devUrl) {
    void win.loadURL(`${devUrl.replace(/\/$/, '')}/remote.html?${query.toString()}`)
  } else {
    const params: Record<string, string> = {
      host: options.hostId,
      name: options.deviceName,
    }
    if (options.transport) params['transport'] = options.transport
    void win.loadFile(join(__dirname, '../renderer/remote.html'), { query: params })
  }
}

/**
 * 打开或聚焦远程桌面窗口。已经开着同一台主机时只提到前台（最小化了就还原）；
 * 换了一台主机就在同一窗口里重载，不堆出第二个。
 */
export function openRemoteDesktopWindow(options: OpenRemoteDesktopWindowOptions): BrowserWindow {
  const existing = alive(current) ? current : null
  const title = titleOf(options.deviceName)
  if (existing) {
    if (existing.hostId !== options.hostId) {
      existing.hostId = options.hostId
      existing.window.setTitle(title)
      load(existing.window, options)
    }
    if (existing.window.isMinimized()) existing.window.restore()
    existing.window.show()
    existing.window.focus()
    return existing.window
  }

  const created = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 640,
    minHeight: 420,
    show: false,
    title,
    ...windowIconOption(),
    backgroundColor: options.theme === 'light' ? '#ffffff' : '#191a1c',
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      spellcheck: false,
    },
  })
  const record: RemoteDesktopRecord = {
    window: created,
    contentsId: created.webContents.id,
    hostId: options.hostId,
  }
  current = record
  created.on('closed', () => {
    if (current === record) current = null
  })
  created.once('ready-to-show', () => created.show())
  created.webContents.setWindowOpenHandler(({ url }) => {
    if (/^(https?|mailto):/i.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  created.webContents.on('will-navigate', (event, url) => {
    if (url !== created.webContents.getURL()) event.preventDefault()
  })
  created.webContents.on('will-attach-webview', (event) => event.preventDefault())
  load(created, options)
  return created
}

/** 应用退出时收掉这个窗口（桌面窗口集合之外的单例，不随主窗口一起销毁）。 */
export function closeRemoteDesktopWindow(): void {
  if (!alive(current)) {
    current = null
    return
  }
  const record = current
  current = null
  if (!record.window.isDestroyed()) record.window.destroy()
}
