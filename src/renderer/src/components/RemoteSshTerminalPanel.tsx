/**
 * 内嵌远程 SSH 终端面板：全窗浮层里挂一块 xterm，键盘输入经 `writeRemoteTerminal`
 * 送主进程，输出由 `remote.terminal` 事件推回来。
 *
 * 数据通道由主进程选：同一局域网能直连就走本机 ssh 子进程（`direct`，完整交互），
 * 直连不通才退回经中继逐行执行（`relay`）。面板只按结果在头部标出当前走哪条路。
 *
 * 交互约定（与常见桌面终端一致）：
 * - 打开即聚焦，点终端区空白处回到终端；
 * - 复制：Ctrl+Shift+C / Ctrl+Insert / Cmd+C（有选区时）；粘贴：Ctrl+Shift+V /
 *   Shift+Insert / Cmd+V，Windows 上额外认 Ctrl+V；
 * - 缩放字号：Ctrl+= / Ctrl+- / Ctrl+0（Windows 与 macOS 的 Cmd 同理），
 *   字号记在 localStorage，下次打开沿用；
 * - 右键菜单：复制、粘贴、全选、清屏、字号；
 * - 界面明暗主题切换时同步重设 xterm 配色；
 * - 会话结束后给出「重新连接」按钮。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ReactElement } from 'react'
import type { Terminal as XTermTerminal } from '@xterm/xterm'
import type {
  RemoteSshFix,
  RemoteTerminalEvent,
  RemoteTerminalTransport,
} from '../../../shared/types'
import { copyText } from '../clipboard'
import { t } from '../i18n'
import '@xterm/xterm/css/xterm.css'

/** 一条打开着的内嵌终端：`openRemoteSshTerminal` 的结果加上是哪台机器。 */
export interface EmbeddedTerminalInfo {
  sessionId: string
  hostId: string
  hostName: string
  target?: string
  port?: number
  transport: RemoteTerminalTransport
  /** 走中继且对方没开 SSH 时可执行的修复动作；有才在面板上显示按钮。 */
  fix?: RemoteSshFix
}

interface RemoteSshTerminalPanelProps {
  terminal: EmbeddedTerminalInfo
  /** 注册输出/退出事件的接收者，返回取消注册函数。 */
  subscribe: (sink: (event: RemoteTerminalEvent) => void) => () => void
  /** 用户点「关闭终端」：由调用方关闭会话并卸载面板。 */
  onClose: () => void
  /** 会话结束后点「重新连接」：由调用方按同一 hostId 重新打开终端。 */
  onReconnect?: () => void
  /** 对方没开 SSH 时的「在对方电脑上开启」按钮。 */
  onRunSshFix?: (hostId: string, fix: RemoteSshFix) => void
}

interface TerminalMenu {
  x: number
  y: number
  hasSelection: boolean
}

const FONT_SIZE_KEY = 'pilot.remote-terminal.font-size.v1'
const DEFAULT_FONT_SIZE = 13
const MIN_FONT_SIZE = 9
const MAX_FONT_SIZE = 22
const SCROLLBACK = 8000
const FONT_FAMILY =
  "'JetBrains Mono', 'Cascadia Code', Consolas, 'Liberation Mono', monospace"

function storedFontSize(): number {
  try {
    const raw = globalThis.localStorage?.getItem(FONT_SIZE_KEY)
    const parsed = raw ? Number(raw) : Number.NaN
    if (Number.isFinite(parsed) && parsed >= MIN_FONT_SIZE && parsed <= MAX_FONT_SIZE) {
      return Math.round(parsed)
    }
  } catch {
    // localStorage 不可用（隐私模式、测试环境）时用默认字号。
  }
  return DEFAULT_FONT_SIZE
}

function rememberFontSize(size: number): void {
  try {
    globalThis.localStorage?.setItem(FONT_SIZE_KEY, String(size))
  } catch {
    // 写不进去只是下次不记得，不影响当前会话。
  }
}

function isWindowsHost(): boolean {
  try {
    return (
      typeof navigator !== 'undefined' && /windows/i.test(navigator.userAgent || '')
    )
  } catch {
    return false
  }
}

/**
 * 主进程给的退出原因固定是中文（shared 的 `DIRECT_SSH_LOST_REASON`、中继的「已退出」等）；
 * 英文界面下经 `t()` 翻成英文，认不出的原因原样显示，不吞信息。
 */
export function localizeExitReason(reason: string): string {
  // key 必须是字面量，verify-i18n 只认 t('…') 的字面量 key；直连断开那句与
  // main/remote/embedded-terminal.ts 的 DIRECT_SSH_LOST_REASON 一致，由
  // tests/remote-terminal-panel-render.test.tsx 断言守护。
  switch (reason) {
    case 'SSH 连接失败或已断开（请检查对方 SSH 服务与网络后重连）':
      return t('SSH 连接失败或已断开（请检查对方 SSH 服务与网络后重连）')
    case '已退出':
      return t('已退出')
    case '已关闭':
      return t('已关闭')
    default:
      return reason
  }
}

/** 结束条上的说明：有原因用原因，否则按退出码给「会话已结束 / 连接已断开」。 */
export function exitSummary(reason: string | undefined, code: number | null): string {
  const localized = reason ? localizeExitReason(reason) : ''
  const base = localized || (code === 0 ? t('会话已结束') : t('连接已断开'))
  return code === null || code === 0
    ? base
    : t('{v1}（exit {v2}）', { v1: base, v2: String(code) })
}

/**
 * 读取剪贴板文本：桌面端走主进程（`pilot:clipboard-read`），浏览器 / 服务器模式
 * 退回 Clipboard API。拿不到就返回空串，调用方按「没有可粘贴内容」处理。
 */
function readClipboardText(): Promise<string> {
  try {
    const bridge = (
      globalThis as { pilot?: { readClipboard?: () => Promise<string> } }
    ).pilot
    if (bridge && typeof bridge.readClipboard === 'function') {
      return Promise.resolve(bridge.readClipboard()).catch(() => browserClipboardText())
    }
  } catch {
    // 桥不可用：走浏览器接口。
  }
  return browserClipboardText()
}

function browserClipboardText(): Promise<string> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.readText) {
      return navigator.clipboard.readText().catch(() => '')
    }
  } catch {
    // 剪贴板 API 被拒：没有可粘贴的内容。
  }
  return Promise.resolve('')
}

export function RemoteSshTerminalPanel({
  terminal,
  subscribe,
  onClose,
  onReconnect,
  onRunSshFix,
}: RemoteSshTerminalPanelProps): ReactElement {
  const hostRef = useRef<HTMLDivElement | null>(null)
  const fitRef = useRef<(() => void) | null>(null)
  const termRef = useRef<XTermTerminal | null>(null)
  const fittedSizeRef = useRef('')
  const [exited, setExited] = useState<string | null>(null)
  const [fontSize, setFontSize] = useState<number>(() => storedFontSize())
  const [menu, setMenu] = useState<TerminalMenu | null>(null)
  const fontSizeRef = useRef(fontSize)
  fontSizeRef.current = fontSize
  const { sessionId, hostId, hostName, target, port, transport, fix } = terminal
  const endpoint = target ? (port ? `${target}:${port}` : target) : ''

  const zoomFont = useCallback((delta: number | 'reset'): void => {
    setFontSize((prev) => {
      const next =
        delta === 'reset'
          ? DEFAULT_FONT_SIZE
          : Math.min(MAX_FONT_SIZE, Math.max(MIN_FONT_SIZE, prev + delta))
      rememberFontSize(next)
      return next
    })
  }, [])

  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    let cancelled = false
    let term: XTermTerminal | null = null
    let dataSub: { dispose(): void } | null = null
    let unsubscribe = () => {}
    let observer: ResizeObserver | null = null
    let themeObserver: MutationObserver | null = null
    setExited(null)
    setMenu(null)
    fittedSizeRef.current = ''

    // 记下上一次真正 fit 时的容器尺寸：xterm 的 fit() 会改写终端行数，进而改内部
    // 行高/滚动区，又触发 ResizeObserver 再回调 fit，形成「ResizeObserver loop」自放
    // 大循环（日志里一天 1800+ 条）。尺寸没变就不必再 fit，循环自然断开。
    const doFit = () => {
      const size = `${host.clientWidth}x${host.clientHeight}`
      if (size === fittedSizeRef.current) return
      fittedSizeRef.current = size
      try {
        fitRef.current?.()
      } catch {
        // 容器还没量到尺寸时 fit 会抛：等下一次 resize 回调。
      }
    }
    const onWindowResize = () => doFit()
    window.addEventListener('resize', onWindowResize)

    // 右键菜单：捕获阶段挂，避免 xterm 内部先拦下 contextmenu。
    const showMenu = (event: MouseEvent) => {
      const target = event.target as Element | null
      if (!target || typeof target.closest !== 'function' || !target.closest('.xterm')) {
        return
      }
      event.preventDefault()
      const width = 176
      const height = 240
      const x = Math.max(8, Math.min(event.clientX, window.innerWidth - width - 8))
      const y = Math.max(8, Math.min(event.clientY, window.innerHeight - height - 8))
      setMenu({ x, y, hasSelection: Boolean(termRef.current?.hasSelection()) })
    }
    host.addEventListener('contextmenu', showMenu, true)

    void (async () => {
      try {
        const [{ Terminal }, { FitAddon }] = await Promise.all([
          import('@xterm/xterm'),
          import('@xterm/addon-fit'),
        ])
        if (cancelled) return
        const styles = getComputedStyle(host)
        const background = styles.getPropertyValue('--bg').trim() || '#191c22'
        const foreground = styles.getPropertyValue('--text').trim() || '#e4e9f0'
        const instance = new Terminal({
          cursorBlink: true,
          fontFamily: FONT_FAMILY,
          fontSize: fontSizeRef.current,
          scrollback: SCROLLBACK,
          theme: { background, foreground, cursor: foreground },
        })
        const fit = new FitAddon()
        instance.loadAddon(fit)
        instance.open(host)
        term = instance
        termRef.current = instance
        fitRef.current = () => fit.fit()
        // open 时终端刚挂到 DOM 上，尚未 fit 过：清一次缓存让这次一定生效。
        fittedSizeRef.current = ''
        doFit()

        // 明暗主题切换（<html data-theme> 变化）时重设终端配色，别让黑底白字卡在浅色界面上。
        const applyTheme = () => {
          const current = getComputedStyle(host)
          const nextBackground =
            current.getPropertyValue('--bg').trim() || '#191c22'
          const nextForeground =
            current.getPropertyValue('--text').trim() || '#e4e9f0'
          instance.options.theme = {
            background: nextBackground,
            foreground: nextForeground,
            cursor: nextForeground,
          }
        }
        if (typeof MutationObserver === 'function' && typeof document !== 'undefined') {
          themeObserver = new MutationObserver(applyTheme)
          themeObserver.observe(document.documentElement, {
            attributes: true,
            attributeFilter: ['data-theme', 'class', 'style'],
          })
        }

        // 复制 / 粘贴 / 缩放快捷键。xterm 收到返回 false 的事件后不会把它发往远端。
        instance.attachCustomKeyEventHandler((event) => {
          if (event.type !== 'keydown') return true
          if (event.altKey || (!event.ctrlKey && !event.metaKey)) return true
          const key = event.key.toLowerCase()
          const metaOnly = event.metaKey && !event.ctrlKey
          const copyCombo =
            (event.ctrlKey && event.shiftKey && key === 'c') ||
            (event.ctrlKey && key === 'insert') ||
            (metaOnly && key === 'c')
          if (copyCombo) {
            event.preventDefault()
            const selection = instance.getSelection()
            if (selection) void copyText(selection)
            return false
          }
          const pasteCombo =
            (event.ctrlKey && event.shiftKey && key === 'v') ||
            (metaOnly && key === 'v') ||
            (event.shiftKey && !event.ctrlKey && key === 'insert') ||
            (event.ctrlKey && !event.shiftKey && key === 'v' && isWindowsHost())
          if (pasteCombo) {
            event.preventDefault()
            void readClipboardText().then((text) => {
              if (cancelled) return
              if (text) instance.paste(text)
              instance.focus()
            })
            return false
          }
          if (key === '=' || key === '+') {
            event.preventDefault()
            zoomFont(1)
            return false
          }
          if (key === '-' || key === '_') {
            event.preventDefault()
            zoomFont(-1)
            return false
          }
          if (key === '0') {
            event.preventDefault()
            zoomFont('reset')
            return false
          }
          return true
        })

        dataSub = instance.onData((data) => {
          void window.pilot.writeRemoteTerminal(sessionId, data).catch(() => undefined)
        })
        if (typeof ResizeObserver === 'function') {
          observer = new ResizeObserver(() => doFit())
          observer.observe(host)
        }

        unsubscribe = subscribe((event) => {
          if (event.sessionId !== sessionId) return
          if (event.kind === 'data') {
            instance.write(event.data)
            return
          }
          setExited(exitSummary(event.reason, event.code))
          setMenu(null)
        })
        // 挂好面板再 attach：主进程补发此前缓冲的输出。
        void window.pilot.attachRemoteTerminal(sessionId).catch((error: unknown) => {
          setExited(error instanceof Error ? error.message : String(error))
        })
        instance.focus()
      } catch (error) {
        if (!cancelled) {
          setExited(error instanceof Error ? error.message : String(error))
        }
      }
    })()

    return () => {
      cancelled = true
      unsubscribe()
      observer?.disconnect()
      themeObserver?.disconnect()
      host.removeEventListener('contextmenu', showMenu, true)
      window.removeEventListener('resize', onWindowResize)
      dataSub?.dispose()
      fitRef.current = null
      termRef.current = null
      term?.dispose()
    }
  }, [sessionId, subscribe, zoomFont])

  // 字号变了：改 xterm 的 fontSize 并强制重新 fit（容器尺寸没变，要清掉尺寸缓存）。
  useEffect(() => {
    const instance = termRef.current
    if (!instance) return
    instance.options.fontSize = fontSize
    fittedSizeRef.current = ''
    try {
      fitRef.current?.()
    } catch {
      // 容器还没量到尺寸：等下一次 resize 回调。
    }
  }, [fontSize])

  // 右键菜单打开期间：点别处或按 Esc 关闭。
  useEffect(() => {
    if (!menu) return
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Element | null
      if (
        target &&
        typeof target.closest === 'function' &&
        target.closest('.remote-terminal-menu')
      ) {
        return
      }
      setMenu(null)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMenu(null)
    }
    window.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, [menu])

  const runMenu = (run: () => void) => () => {
    setMenu(null)
    run()
    termRef.current?.focus()
  }

  return (
    <div className="modal-backdrop remote-terminal-backdrop" role="dialog" aria-modal="true">
      <div className="remote-terminal">
        <div className="remote-terminal-head">
          <span className="remote-terminal-title">
            {t('远程终端')} · {hostName}
          </span>
          {endpoint ? (
            <code className="remote-terminal-endpoint">{endpoint}</code>
          ) : null}
          <span
            className={
              transport === 'direct'
                ? 'remote-terminal-chip direct'
                : 'remote-terminal-chip relay'
            }
            title={
              transport === 'direct'
                ? t('与对方在同一局域网，已走直连 SSH（完整交互）')
                : t('直连不通，已改经中继逐行执行；对方开启 SSH 后可直连')
            }
          >
            {transport === 'direct' ? t('局域网直连') : t('经中继')}
          </span>
          <span className="remote-terminal-font" role="group" aria-label={t('终端字号')}>
            <button
              type="button"
              className="remote-terminal-font-button"
              title={t('缩小字号')}
              aria-label={t('缩小字号')}
              onClick={() => zoomFont(-1)}
            >
              A−
            </button>
            <span className="remote-terminal-font-value" title={t('当前字号')}>
              {fontSize}
            </span>
            <button
              type="button"
              className="remote-terminal-font-button"
              title={t('放大字号')}
              aria-label={t('放大字号')}
              onClick={() => zoomFont(1)}
            >
              A+
            </button>
          </span>
          <button
            type="button"
            className="button ghost small remote-terminal-close"
            onClick={onClose}
          >
            {t('关闭终端')}
          </button>
        </div>

        {fix ? (
          <div className="remote-terminal-fix" role="status">
            <span>{t('对方没有开启 SSH，当前经中继逐行执行。')}</span>
            <button
              type="button"
              className="button ghost small plugins-ssh-fix-button"
              title={t('在对方电脑上打开系统设置页；仍需对方本人开启 SSH 服务')}
              onClick={() => onRunSshFix?.(hostId, fix)}
            >
              {t(fix.label)}
            </button>
          </div>
        ) : null}

        <div
          className="remote-terminal-body"
          ref={hostRef}
          onMouseDown={(event) => {
            // 点在终端区的留白上时也把焦点交回终端，不然键盘输入会落空。
            if (event.target === event.currentTarget) termRef.current?.focus()
          }}
        />

        {exited ? (
          <div className="remote-terminal-exit" role="status">
            <span>{t('会话已结束：{v1}', { v1: exited })}</span>
            {onReconnect ? (
              <button
                type="button"
                className="button ghost small remote-terminal-reconnect"
                onClick={onReconnect}
              >
                {t('重新连接')}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>

      {menu ? (
        <div
          className="remote-terminal-menu"
          role="menu"
          style={{ left: menu.x, top: menu.y }}
          onContextMenu={(event) => event.preventDefault()}
        >
          <button
            type="button"
            role="menuitem"
            disabled={!menu.hasSelection}
            onClick={runMenu(() => {
              const selection = termRef.current?.getSelection() ?? ''
              if (selection) void copyText(selection)
            })}
          >
            {t('复制')}
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={runMenu(() => {
              void readClipboardText().then((text) => {
                if (!text) return
                termRef.current?.paste(text)
                termRef.current?.focus()
              })
            })}
          >
            {t('粘贴')}
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={runMenu(() => termRef.current?.selectAll())}
          >
            {t('全选')}
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={runMenu(() => termRef.current?.clear())}
          >
            {t('清屏')}
          </button>
          <div className="remote-terminal-menu-sep" role="separator" />
          <button type="button" role="menuitem" onClick={runMenu(() => zoomFont(1))}>
            {t('放大字号')}
          </button>
          <button type="button" role="menuitem" onClick={runMenu(() => zoomFont(-1))}>
            {t('缩小字号')}
          </button>
          <button type="button" role="menuitem" onClick={runMenu(() => zoomFont('reset'))}>
            {t('重置字号')}
          </button>
        </div>
      ) : null}
    </div>
  )
}
