/**
 * The standalone document window.
 *
 * A file preview inside the main window competes with the transcript for
 * space, and a long markdown page or an HTML report is easier to read in a
 * window of its own. This window loads the *same* renderer bundle as the main
 * window, but through `doc.html`, so `doc.tsx` mounts `DocumentWindow` instead
 * of the app shell: no sidebar, no transcript, no run of its own.
 *
 * 一个窗口承载多个文件：第二次「在独立窗口打开」不再弹出第二个窗口，而是把文件
 * 追加成标签页。预览本来就是拿来对比的（两个版本的报告、同一目录里的几个页面），
 * 每开一次就多一个几乎一样的窗口，只会让任务栏被同一批标题塞满。标签的增删切换
 * 由 `document-tabs.ts` 里的纯函数决定，这里只负责把它同步给渲染层与窗口标题。
 *
 * The file itself is still read through `pilot:file-preview`, which re-applies
 * the workspace jail on every call — the window never receives a raw path it
 * could turn into arbitrary disk access.
 */
import { BrowserWindow, shell } from 'electron'
import { basename, join } from 'node:path'
import type { DocumentTabsView, ThemeMode } from '../shared/types'
import { titleForChannel } from '../shared/build-channel'
import { windowIconOption } from './app-icon'
import { processBuildChannel } from './build-info'
import {
  activateTab,
  closeTab,
  describeTabs,
  openTab,
  type DocumentTab,
  type DocumentTabsState,
} from './document-tabs'

interface DocumentRecord {
  window: BrowserWindow
  contentsId: number
  tabs: DocumentTabsState
}

/**
 * 只有一个文档窗口：后来的文件都是它的标签页。它不是「最多 8 个窗口」的退化版
 * ——预览窗口共享同一套 webPreferences，一个就够用，也不会让内存随点击次数增长。
 */
let current: DocumentRecord | null = null

export interface OpenDocumentWindowOptions {
  /** Absolute path of the open workspace. */
  workspace: string
  /** Workspace-relative path of the file to show. */
  relativePath: string
  /** Absolute path of the preload bundle (same one the main window uses). */
  preload: string
  /**
   * The saved theme, so the first frame matches the content the window paints.
   * Read from the store by the caller: this module does not touch disk.
   */
  theme: ThemeMode
}

function alive(record: DocumentRecord | null): record is DocumentRecord {
  return Boolean(record) && !record!.window.isDestroyed()
}

/**
 * 取当前窗口，但只在「活着且调用方就是它」时返回：标签的增删改都要过这道门。
 */
function recordFor(contentsId: number): DocumentRecord | null {
  const record = current
  if (!record || record.window.isDestroyed()) return null
  return record.contentsId === contentsId ? record : null
}

/**
 * 同一时刻最多只有一个文档窗口（{@link documentWindowCount} 只会是 0 或 1），
 * 所以「当前那个窗口」本身就是身份：IPC 通道不需要再传 webContents id。
 *
 * 这里必须有一条不依赖发送者 id 的取记录路径——`ctx.handle` 只把业务参数交给
 * handler，不会带 `IpcMainInvokeEvent`（桌面端由 `assertTrustedSender` 单独校验
 * 发送者）。handler 想要 event 就只能拿到第一个业务参数，实测会把标签页的
 * 切换与关闭全部变成无声的空操作。
 */
function recordForCurrent(): DocumentRecord | null {
  return alive(current) ? current : null
}

/**
 * True when the IPC sender is our document window. The main window has its own
 * check; every other renderer (including the isolated HTML preview window)
 * stays rejected.
 */
export function isDocumentWindowContents(contentsId: number): boolean {
  return recordFor(contentsId) !== null
}

/** How many document windows are open; used by the tests and the menu. */
export function documentWindowCount(): number {
  return alive(current) ? 1 : 0
}

/**
 * 当前窗口的标签状态。`contentsId` 传 null 表示「当前那个唯一的文档窗口」，
 * 由主进程的 IPC 通道使用；传具体 id 只给测试与发送者校验使用。
 */
export function documentTabsFor(contentsId: number | null): DocumentTabsView | null {
  const record = contentsId === null ? recordForCurrent() : recordFor(contentsId)
  return record ? describeTabs(record.tabs) : null
}

function publish(record: DocumentRecord): DocumentTabsView {
  const view = describeTabs(record.tabs)
  if (!record.window.isDestroyed()) {
    record.window.webContents.send('pilot:doc-tabs', view)
  }
  return view
}

/** 切换/关闭之后窗口标题要跟着当前标签走，任务栏上才不会留着一个旧文件名。 */
function syncTitle(record: DocumentRecord): void {
  const tab = record.tabs.tabs[record.tabs.active]
  if (!tab || record.window.isDestroyed()) return
  const title = basename(tab.relativePath)
  record.window.setTitle(titleForChannel(title, processBuildChannel()))
}

export function switchDocumentTab(contentsId: number | null, index: number): DocumentTabsView | null {
  const record = contentsId === null ? recordForCurrent() : recordFor(contentsId)
  if (!record) return null
  record.tabs = activateTab(record.tabs, index)
  syncTitle(record)
  return publish(record)
}

/**
 * 关掉一个标签；关的是最后一个就把窗口一起关掉（留着空窗口没有意义）。
 * 返回值在窗口关闭后仍是关闭前最后一次状态，方便调用方立即重画。
 */
export function closeDocumentTab(contentsId: number | null, index: number): DocumentTabsView | null {
  const record = contentsId === null ? recordForCurrent() : recordFor(contentsId)
  if (!record) return null
  if (!Number.isInteger(index) || index < 0 || index >= record.tabs.tabs.length) {
    return describeTabs(record.tabs)
  }
  if (record.tabs.tabs.length === 1) {
    record.window.close()
    return { tabs: [], active: 0 }
  }
  record.tabs = closeTab(record.tabs, index)
  syncTitle(record)
  return publish(record)
}

export function openDocumentWindow(options: OpenDocumentWindowOptions): DocumentTabsView {
  const tab: DocumentTab = {
    workspace: options.workspace,
    relativePath: options.relativePath,
  }

  // 已经开着预览窗口：追加成标签并把它提到前台，而不是再开一个窗口。
  if (alive(current)) {
    const record = current
    record.tabs = openTab(record.tabs, tab)
    syncTitle(record)
    const view = publish(record)
    if (record.window.isMinimized()) record.window.restore()
    record.window.show()
    record.window.focus()
    return view
  }

  const title = basename(options.relativePath)
  const created = new BrowserWindow({
    width: 1180,
    height: 880,
    minWidth: 640,
    minHeight: 420,
    show: false,
    title,
    ...windowIconOption(),
    backgroundColor: options.theme === 'light' ? '#ffffff' : '#191a1c',
    autoHideMenuBar: true,
    webPreferences: {
      preload: options.preload,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      // 报告这类长文不值得逐词拼写检查（还要单独下载词典）。
      spellcheck: false,
    },
  })

  const record: DocumentRecord = {
    window: created,
    contentsId: created.webContents.id,
    tabs: { tabs: [tab], active: 0 },
  }
  // `doc.tsx` 自己写 `Pilot · 文件名` 的页面标题，会覆盖上面传的 `title`，dev 版
  // 得把这层前缀换成「Pilot Dev」才能和产品版区分。
  const channel = processBuildChannel()
  if (channel === 'dev') {
    created.webContents.on('page-title-updated', (event, pageTitle) => {
      event.preventDefault()
      created.setTitle(titleForChannel(pageTitle, channel))
    })
  }
  current = record
  created.on('closed', () => {
    if (current === record) current = null
  })

  created.once('ready-to-show', () => created.show())
  created.webContents.setWindowOpenHandler(({ url }) => {
    // A document may not spawn more windows; web links go to the OS browser.
    if (/^(https?|mailto):/i.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  created.webContents.on('will-navigate', (event, url) => {
    if (url !== created.webContents.getURL()) event.preventDefault()
  })
  created.webContents.on('will-attach-webview', (event) => event.preventDefault())

  const query = `workspace=${encodeURIComponent(options.workspace)}&path=${encodeURIComponent(options.relativePath)}`
  const devUrl = process.env['ELECTRON_RENDERER_URL']
  if (devUrl) {
    void created.loadURL(`${devUrl.replace(/\/$/, '')}/doc.html?${query}`)
  } else {
    void created.loadFile(join(__dirname, '../renderer/doc.html'), {
      query: { workspace: options.workspace, path: options.relativePath },
    })
  }
  return describeTabs(record.tabs)
}
