// 窗口与托盘：主窗口创建、主题应用、显示置前与托盘菜单。
import { appState } from './app-state'
import type { RunEvent, ThemeMode, UpdateState } from '../shared/types'
import { titleForChannel } from '../shared/build-channel'
import { appIconPath } from './app-icon'
import { closeAllAppWindows } from './app-window'
import { processBuildChannel, processProductName } from './build-info'
import { localizeUpdateState } from './localize'
import { instructionTitle } from './notify/instruction-title'
import { sendToRenderers } from './renderer-sink'
import { openSuperWindow } from './super-window'
import { upgradePhaseOf, type UpgradePhase } from './update/close-guard'
import { setWindowBaseTitle, stopUnreadFlash } from './unread-badge'
import { trayClickAction } from './window-action'
import { windowPalette } from './window-platform'
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  Menu,
  nativeImage,
  Notification,
  session,
  shell,
  Tray,
} from 'electron'
import { join } from 'node:path'

function focusWindow(sessionId: string): void {
  if (!focusMainWindow()) return
  sendToRenderers('pilot:focus-session', sessionId)
}

/** Bring Pilot to the front without navigating anywhere. */
export function focusMainWindow(): boolean {
  if (!appState.mainWindow || appState.mainWindow.isDestroyed()) return false
  if (appState.mainWindow.isMinimized()) appState.mainWindow.restore()
  if (!appState.mainWindow.isVisible()) appState.mainWindow.show()
  appState.mainWindow.focus()
  return true
}

/**
 * 桌面通知的标题：用户这一次说的话，不是自动生成的会话名。
 * 「Pilot · 任务完成 · 新任务」看不出做完了什么，指令原文才看得出。
 */
function taskTitle(sessionId: string, runId: string | undefined, english: boolean): string {
  const messages = appState.store.session(sessionId)?.messages ?? []
  return instructionTitle(messages, runId, { fallback: english ? 'Current task' : '当前任务' })
}

/**
 * Desktop notifications are opt-out, only fire while Pilot is not focused,
 * and never carry message contents — just the user's instruction and the event.
 */
export function notifyEvent(event: RunEvent): void {
  // 质量闸门只在需要人做决定时发系统通知（bell=true）；一次例行复测不弹窗。
  if (event.type === 'quality.changed') {
    if (!event.bell || !event.message) return
    if (!appState.store.settings().notifyDesktop) return
    if (!Notification.isSupported()) return
    if (BrowserWindow.getFocusedWindow()) return
    const notification = new Notification({
      title: appState.store.uiLocale() === 'en' ? 'Pilot · Better version found' : 'Pilot · 发现更优版本',
      body: event.message.slice(0, 240),
    })
    notification.on('click', () => {
      if (!focusMainWindow()) return
      sendToRenderers('pilot:focus-quality', event.workspacePath)
    })
    notification.show()
    return
  }
  if (event.type !== 'tool.approval_required' && event.type !== 'run.failed') {
    return
  }
  if (!appState.store.settings().notifyDesktop) return
  if (!Notification.isSupported()) return
  // 只在「用户真的在看这个会话」时不发：窗口聚焦且活动会话就是它。
  // 原来是只要有窗口聚焦就整条不发——于是后台跑完的会话在界面上也没任何提示，
  // 用户完全没感知。应用内提醒由侧栏徽标负责，系统通知只管“人不在这”。
  if (viewingSession(event.sessionId)) return
  const english = appState.store.uiLocale() === 'en'
  let sessionId = ''
  let title = 'Pilot'
  let body = ''
  if (event.type === 'tool.approval_required') {
    sessionId = event.sessionId
    title = taskTitle(sessionId, event.runId, english)
    body = english
      ? `Approval needed · ${event.call.name}${event.reason ? ` · ${event.reason}` : ''}`
      : `需要确认 · ${event.call.name}${event.reason ? ` · ${event.reason}` : ''}`
  } else if (event.type === 'run.failed') {
    sessionId = event.sessionId
    title = taskTitle(sessionId, event.runId, english)
    body = english
      ? `Run failed · ${event.message.slice(0, 160)}`
      : `运行失败 · ${event.message.slice(0, 160)}`
  } else {
    // 正常跑完（run.completed）不发系统通知：桌面端的完成提醒只活在界面里
    // （侧栏行徽标 + 顶部「N 个任务已完成」，与手机端 unread-summary 同一套
    // 语义），不用弹窗/气泡打断。剩下两种是「需要你动手」，才值得弹。
    return
  }
  const notification = new Notification({ title, body })
  notification.on('click', () => focusWindow(sessionId))
  notification.show()
}

/**
 * 用户此刻是不是正盯着这个会话。
 *
 * 两个条件缺一不可：窗口得是聚焦的（最小化或在后台时，活动会话字段还是旧值），
 * 而且活动会话得就是这个——在看 A 会话时 B 失败了，B 仍然应该弹一条。
 * 只用于「需要动手」的那两类（失败 / 等待审批）；正常跑完不发系统通知，
 * 由界面里的徽标负责。
 */
function viewingSession(sessionId: string): boolean {
  const focused = BrowserWindow.getFocusedWindow()
  if (!focused) return false
  return appState.store.activeSession() === sessionId
}

/** 现在是不是正处在「有进度可看」的升级阶段；updater 还没建好时按不在升级处理。 */
function currentUpgradePhase(): UpgradePhase | null {
  try {
    return upgradePhaseOf(appState.updater?.stateSnapshot().status)
  } catch {
    return null
  }
}

/** 同一次升级只提示一次：用户连点几次关闭键不该被气泡轮番轰炸。 */
let upgradeCloseHint: UpgradePhase | null = null

/**
 * 升级中按下窗口关闭时告诉用户「为什么没关」。窗口还在，所以用托盘气泡而不是
 * 系统通知：它贴在同一个图标上，恢复入口也在那里。
 */
function notifyUpgradeKeepsWindow(phase: UpgradePhase): void {
  if (upgradeCloseHint === phase) return
  upgradeCloseHint = phase
  const english = appState.store.uiLocale() === 'en'
  const title = english ? 'Pilot is updating' : 'Pilot 正在升级'
  const body =
    phase === 'installing'
      ? english
        ? 'Installing now. Pilot closes itself and reopens when the update is done.'
        : '正在安装更新。Pilot 会在装完后自行退出并重新打开，不需要你关窗口。'
      : english
        ? 'The download is still running, so the window stays open. Use “Continue in background” to hide the dialog.'
        : '更新还在下载，窗口先不关。想让它退到后台，点弹框里的「后台继续」。'
  appState.tray?.displayBalloon({ title, content: body })
  sendToRenderers('pilot:update-attention', { phase })
}

/** 升级中从托盘退出：先问一次，默认留下继续升级。 */
function confirmQuitWhileUpgrading(phase: UpgradePhase, english: boolean): boolean {
  const options = {
    type: 'warning' as const,
    buttons: english ? ['Keep updating', 'Quit anyway'] : ['继续升级', '仍然退出'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
    title: english ? 'Pilot is updating' : 'Pilot 正在升级',
    message:
      phase === 'installing'
        ? english
          ? 'The update is being installed right now.'
          : '更新正在安装中。'
        : english
          ? 'The update is still downloading.'
          : '更新还在下载中。',
    detail: english
      ? 'Quitting now interrupts the update and the new version will not be installed. Let Pilot finish and it will restart on its own.'
      : '现在退出会中断这次升级，新版本不会装上。留在后台等它完成，Pilot 会自己重启。',
  }
  const parent = appState.mainWindow && !appState.mainWindow.isDestroyed() ? appState.mainWindow : null
  const response = parent
    ? dialog.showMessageBoxSync(parent, options)
    : dialog.showMessageBoxSync(options)
  return response === 1
}

export function broadcastUpdate(state: UpdateState): void {
  // 升级结束就允许下一次关闭再提示一次。
  if (!upgradePhaseOf(state.status)) upgradeCloseHint = null
  const localized = localizeUpdateState(state, appState.store.uiLocale())
  sendToRenderers('pilot:update-state', localized)
  // Paired phones show the same progress; they may also have started it.
  appState.companion?.publish({ type: 'update.changed', state: localized })
}

export function applyTheme(theme: ThemeMode): void {
  if (!appState.mainWindow || appState.mainWindow.isDestroyed()) return
  const palette = windowPalette(theme)
  appState.mainWindow.setBackgroundColor(palette.color)
  if (process.platform === 'win32' || process.platform === 'linux') {
    try {
      appState.mainWindow.setTitleBarOverlay({ ...palette, height: 38 })
    } catch {
      // Older window managers may not support the overlay.
    }
  }
}

export function createWindow(): void {
  const theme = appState.store.settingsView().theme
  const palette = windowPalette(theme)

  const iconPath = appIconPath()
  appState.mainWindow = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 980,
    minHeight: 640,
    show: false,
    backgroundColor: palette.color,
    title: processProductName(),
    // Windows takes the icon from the window (WM_GETICON); the installed
    // build also keeps a shortcut icon, but only one of the two is reliable
    // across themes, so both are set.
    ...(iconPath ? { icon: iconPath } : {}),
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'hidden',
    ...(process.platform !== 'darwin'
      ? { titleBarOverlay: { ...palette, height: 38 } }
      : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      spellcheck: true,
    },
  })

  // 页面自带的 <title> 会覆盖上面设的窗口标题，而标题是同机两套版本在任务栏、
  // Alt+Tab 里唯一能分辨的地方：dev 版把它换成「Pilot Dev」。
  //
  // 两个通道都接管这一条：标题还要承载「跑完未查看」的 `(N)` 前缀，交给
  // `unread-badge` 统一画。产品版接过来以后文本与以前完全一致（仍是页面标题）。
  const channel = processBuildChannel()
  const titleBase = (pageTitle: string): string =>
    channel === 'dev' ? titleForChannel(pageTitle, channel) : pageTitle
  appState.mainWindow.webContents.on('page-title-updated', (event, pageTitle) => {
    event.preventDefault()
    setWindowBaseTitle(titleBase(pageTitle))
  })

  // 窗口回到前台：任务栏闪烁到此为止（标题前缀与托盘提示继续留着）。
  appState.mainWindow.on('focus', () => stopUnreadFlash())

  // ready-to-show 与 did-finish-load 都会调到这里，以 isVisible 为准做幂等和有限重试。
  let showAttempts = 0
  const showWindow = (): void => {
    if (!appState.mainWindow || appState.mainWindow.isDestroyed()) return
    if (appState.mainWindow.isVisible()) {
      refreshTrayMenu()
      return
    }
    appState.mainWindow.show()
    if (appState.mainWindow.isVisible()) {
      refreshTrayMenu()
      return
    }
    // Windows 上首帧之前调 show() 会被丢弃：窗口对象不报错、`show` 事件也发了，
    // 但 IsWindowVisible 仍是 false，结果进程在跑、窗口永远不出现。重试到真的可见为止。
    if (showAttempts >= 20) {
      console.error('[pilot] window never became visible')
      return
    }
    showAttempts += 1
    setTimeout(showWindow, 300)
  }
  appState.mainWindow.once('ready-to-show', () => {
    showWindow()
  })
  appState.mainWindow.on('hide', () => refreshTrayMenu())
  appState.mainWindow.on('show', () => refreshTrayMenu())
  // 加载完成后也试一次：极少数情况下首帧被推迟，ready-to-show 不来。
  appState.mainWindow.webContents.once('did-finish-load', () => setTimeout(showWindow, 200))

  // 关闭按钮收起窗口而不是退出：任务继续跑，托盘图标留着恢复。真退出走
  // 托盘菜单（或更新器的重启），它们会先置 `quitting`。托盘没建成时退回
  // 「关闭即退出」，否则窗口会藏起来而无处恢复。
  //
  // macOS 同理：关窗是 hide，应用仍常驻 Dock，恢复入口是点 Dock 图标后由
  // `activate`（index.ts）调 `revealMainWindow` 显示回来。那边的判断不能再退回
  // 「`getAllWindows()` 为空才建窗」——隐藏的窗口仍在列表里，那样的判断会让
  // Dock 点击彻底没有反应。
  appState.mainWindow.on('close', (event) => {
    if (appState.quitting || !appState.tray) return
    const phase = currentUpgradePhase()
    if (phase) {
      // 升级中窗口不消失：进度弹框就挂在这个窗口里，收起窗口等于把唯一的进度
      // 来源一起收走（安装阶段 1.5 秒后 updater 自己会退出，用户只需要看着）。
      event.preventDefault()
      focusMainWindow()
      notifyUpgradeKeepsWindow(phase)
      return
    }
    event.preventDefault()
    appState.mainWindow?.hide()
    notifyTrayHint()
  })

  session.defaultSession.setPermissionRequestHandler((_webContents, permission, callback) => {
    // The renderer uses the Clipboard API for code blocks and fallbacks. A
    // blanket denial made every copy button fail; allow the write-only
    // permission and keep everything else denied.
    callback(permission === 'clipboard-sanitized-write')
  })
  session.defaultSession.setPermissionCheckHandler((_webContents, permission) => {
    return permission === 'clipboard-sanitized-write'
  })

  appState.mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  appState.mainWindow.webContents.on('will-navigate', (event, url) => {
    const current = appState.mainWindow?.webContents.getURL()
    if (current && url !== current) event.preventDefault()
  })
  appState.mainWindow.webContents.on('will-attach-webview', (event) => event.preventDefault())

  const rendererUrl = process.env['ELECTRON_RENDERER_URL']
  if (rendererUrl) {
    void appState.mainWindow.loadURL(rendererUrl)
  } else {
    void appState.mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }

  appState.mainWindow.on('closed', () => {
    appState.mainWindow = null
    // 主窗口关了，应用预览窗口不能留着：`window-all-closed` 只会在一个窗口都不剩
    // 时触发，留一个预览窗口就等于让 Pilot 变成关不掉的后台进程。
    closeAllAppWindows()
    refreshTrayMenu()
  })
}

/** 首次收起窗口时告诉用户去哪儿找它，之后不再打扰。 */
function notifyTrayHint(): void {
  if (appState.trayHintShown || !appState.tray) return
  appState.trayHintShown = true
  const english = appState.store.uiLocale() === 'en'
  const title = english ? 'Pilot is still running' : 'Pilot 仍在后台运行'
  // 恢复入口按平台说：macOS 的窗口藏在 Dock 后面，指到托盘等于指错地方。
  const body =
    process.platform === 'darwin'
      ? english
        ? 'The window is hidden. Click the Pilot icon in the Dock to reopen it, or quit from the menu bar.'
        : '窗口已隐藏。点击 Dock 里的 Pilot 图标重新打开，或从菜单栏退出。'
      : english
        ? 'The window is hidden in the tray. Click the tray icon to reopen it, or quit from the tray menu.'
        : '窗口已隐藏到托盘。点击托盘图标重新打开，或从托盘菜单退出。'
  if (process.platform === 'win32') {
    try {
      appState.tray.displayBalloon({ title, content: body })
      return
    } catch {
      // 部分外壳不支持气泡通知，托盘菜单本身就是入口。
    }
  }
  if (!Notification.isSupported()) return
  const notification = new Notification({ title, body })
  notification.on('click', () => focusMainWindow())
  notification.show()
}

/**
 * 托盘图标的单击/双击：只负责把窗口叫回来，从不隐藏。
 *
 * 以前这里是 toggle —— 窗口可见时点击就 hide，Windows 随即移除任务栏按钮，
 * 下次点击又生成一个新的按钮，用户看到的就是「任务栏图标关掉又重启一个」。
 * 而且 Windows 的双击会先发 click 再发 double-click，原来的 click=hide、
 * double-click=focus 组合在双击时必然闪一下。隐藏改由托盘菜单项与窗口关闭
 * 按钮负责，那是用户明确要求的动作。
 */
export function revealMainWindow(): void {
  const action = trayClickAction({
    exists: Boolean(appState.mainWindow && !appState.mainWindow.isDestroyed()),
    visible: appState.mainWindow?.isVisible() ?? false,
    minimized: appState.mainWindow?.isMinimized() ?? false,
  })
  if (action === 'create') {
    createWindow()
    return
  }
  focusMainWindow()
}

function refreshTrayMenu(): void {
  if (!appState.tray) return
  // 启动早期（主 store 还没加载 / 加载失败）也要能建出托盘：locale 与主题读不到
  // 就用中文 + 深色，绝不因为在修复路径上抛错而让托盘的「超级 Pilot」入口消失。
  let english = false
  let theme: ThemeMode = 'dark'
  try {
    english = appState.store.uiLocale() === 'en'
    theme = appState.store.settings().theme
  } catch {
    english = false
    theme = 'dark'
  }
  const open = Boolean(appState.mainWindow && !appState.mainWindow.isDestroyed() && appState.mainWindow.isVisible() && !appState.mainWindow.isMinimized())
  appState.tray.setContextMenu(
    Menu.buildFromTemplate([
      {
        label: english
          ? open
            ? 'Hide Pilot'
            : 'Show Pilot'
          : open
            ? '隐藏 Pilot'
            : '显示 Pilot',
        click: () => {
          const current = appState.mainWindow
          if (open && current && !current.isDestroyed()) {
            current.hide()
            return
          }
          revealMainWindow()
        },
      },
      { type: 'separator' },
      {
        // 主窗口白屏 / 主引擎卡死时，这是唯一还能摸到的应急入口：与设置里那个
        // 按钮走同一个 `openSuperWindow`，不依赖主 store 与主 IPC 表。
        label: english ? 'Super Pilot (emergency)' : '超级 Pilot（应急）',
        click: () => {
          try {
            openSuperWindow({ theme })
          } catch {
            // 唯一后果是这次没打开；托盘菜单下次仍可再点。
          }
        },
      },
      { type: 'separator' },
      {
        label: english ? 'Quit Pilot' : '退出 Pilot',
        click: () => {
          const phase = currentUpgradePhase()
          if (phase && !confirmQuitWhileUpgrading(phase, english)) return
          appState.quitting = true
          app.quit()
        },
      },
    ]),
  )
}

/**
 * 托盘常驻：关窗后仍有入口，所以这里必须真的建成，否则「关闭 = 隐藏」就会让
 * 应用失去唯一的恢复路径。图标缺失时宁可不建托盘并退回关窗即退出。
 */
export function createTray(): void {
  if (appState.tray) return
  const iconPath = appIconPath()
  if (!iconPath) return
  const image = nativeImage.createFromPath(iconPath)
  if (image.isEmpty()) return
  appState.tray = new Tray(process.platform === 'win32' ? image : image.resize({ width: 22, height: 22 }))
  appState.tray.setToolTip(processProductName())
  refreshTrayMenu()
  // Windows 上双击会连发一次 click，两个回调都收敛到同一条幂等的「显示并置前」，
  // 所以双击不会再先隐藏再显示。
  appState.tray.on('click', () => revealMainWindow())
  appState.tray.on('double-click', () => revealMainWindow())
}
