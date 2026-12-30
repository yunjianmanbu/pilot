/**
 * 远程桌面窗口：经已建立的 Pilot 连接看对端屏幕，并把鼠标/键盘事件送回去。
 *
 * 两端都要安装并启用内置插件 `remote-desktop`：这里先问对端「插件就绪了吗」
 * （`remoteDesktopStatus`），就绪才开始拉帧，不猜也不自己造能力。传输走的是
 * 早已建立的那条连接——同网段局域网直连，不通时由连接层回退中继，这个窗口
 * 不需要区分，只把状态显示出来。
 *
 * 桌面端由主进程的 `remote-desktop-window.ts` 打开一个独立窗口（`remote.html` →
 * `RemoteDesktopWindow`），可最小化、不占主界面；网页版（`pilot serve`）开不了
 * 应用窗口，退回主界面里的浮层（`RemoteDesktopDialog`）。两者共用同一份
 * `RemoteDesktopView`。
 *
 * 拉帧策略：上一帧回来后才排下一帧，并带上上一帧的 frameId——画面没变时对端只回
 * 「没变」（`unchanged`），不重传图像，静置画面几乎不占带宽。有变化时按目标周期
 * 补齐、往返已超周期就回来即发；连着慢帧自动降质量换帧率，静止后逐轮恢复原画质。抓取宽度按舞台实际
 * CSS 宽度 × 设备像素比取，再受三档画质（清晰/均衡/流畅）上限约束；中继单帧上限
 * 1MB，被控端会在预算内自动降质量/缩尺寸。窗口被最小化或标签页切到后台时暂停拉帧，
 * 否则用户离开这段画面也在白白占用连接与对端 CPU。
 */
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
  type ReactElement,
} from 'react'
import type {
  RemoteDesktopFrame,
  RemoteDesktopInputEvent,
  RemoteDesktopStatus,
  RemoteHostView,
} from '../../../shared/types'
import { nextPollDelay, nextPollQuality } from '../../../shared/remote-desktop-poll'
import { isScreenLockedFailure } from '../../../shared/remote-desktop-lock'
import { RemoteDesktopCompositor, type CanvasLike } from '../remote-desktop-compositor'
import { XIcon } from '../icons'
import { t } from '../i18n'
import { stripIpcWrapper } from '../ui'

interface RemoteDesktopDialogProps {
  host: RemoteHostView
  onClose: () => void
}

/** 视图只需要主机这三项：编号用于 IPC，设备名与传输方式只用于标题。 */
type RemoteDesktopHost = Pick<RemoteHostView, 'id' | 'deviceName' | 'transport'>

interface RemoteDesktopViewProps {
  host: RemoteDesktopHost
  /** true：整个窗口都是远程桌面（独立窗口）；false：主界面里的浮层。 */
  standalone?: boolean
  onClose: () => void
}

/** 画面档位：清晰度与帧率的取舍。 */
export type RemoteDesktopQuality = 'sharp' | 'balanced' | 'fast'

interface RemoteDesktopQualityPreset {
  maxWidth: number
  quality: number
  /** 上一帧回来后才计时：动态画面下这就是最小帧间隔。 */
  intervalMs: number
}

// 增量分块后单帧只剩变化的块，原来为了控帧体积而压低的质量可以抬上去。
export const REMOTE_DESKTOP_QUALITY_PRESETS: Record<RemoteDesktopQuality, RemoteDesktopQualityPreset> = {
  sharp: { maxWidth: 2560, quality: 88, intervalMs: 90 },
  balanced: { maxWidth: 1600, quality: 78, intervalMs: 50 },
  fast: { maxWidth: 1024, quality: 60, intervalMs: 25 },
}

/** 舞台宽度换算成抓取宽度时的下限/上限与防抖。 */
const STAGE_MIN_NEED_WIDTH = 960
const STAGE_MAX_NEED_WIDTH = 2560
const STAGE_DEBOUNCE_MS = 160
/** 失败后退避：300ms、600ms…上限 5s，期间仍在自动重试，不会永久停在错误上。 */
const RETRY_BASE_MS = 300
const RETRY_MAX_MS = 5000
/** 鼠标移动转发节流：每次都是一次请求，太密会把拉帧挤在后面。 */
const MOVE_THROTTLE_MS = 50
/** 滚轮事件合并窗口：触控板一次滑动会连发几十个 wheel，合并成一个请求再发。 */
const WHEEL_COALESCE_MS = 40
/** 单次拉帧超过这个时间视为超时：记一次失败、退避重试，不让画面永久卡在「上一帧」。 */
const FRAME_TIMEOUT_MS = 12_000
/** 锁屏解锁：密码敲完后等这么久再回车，给被控端逐字注入留出时间。 */
const UNLOCK_ENTER_DELAY_MS = 400

const KEY_NAMES: Record<string, string> = {
  Enter: 'enter',
  Tab: 'tab',
  Escape: 'esc',
  Backspace: 'backspace',
  Delete: 'delete',
  Insert: 'insert',
  Home: 'home',
  End: 'end',
  PageUp: 'pageup',
  PageDown: 'pagedown',
  ArrowUp: 'arrowup',
  ArrowDown: 'arrowdown',
  ArrowLeft: 'arrowleft',
  ArrowRight: 'arrowright',
  ' ': 'space',
}

const IGNORED_KEYS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'CapsLock'])

const BUTTON_STYLE = {
  padding: '4px 10px',
  fontSize: 12,
  borderRadius: 8,
  border: '1px solid var(--line, #3a3a3c)',
  background: 'var(--bg-hover, #2c2c2e)',
  color: 'inherit',
  cursor: 'pointer',
} as const

const ACTIVE_BUTTON_STYLE = {
  ...BUTTON_STYLE,
  borderColor: 'var(--accent, #0a84ff)',
  background: 'var(--accent-soft, rgba(10, 132, 255, 0.18))',
} as const

const OVERLAY_STYLE: CSSProperties = {
  position: 'fixed',
  inset: 0,
  zIndex: 80,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  padding: 20,
  background: 'rgba(0, 0, 0, 0.55)',
}

const DIALOG_PANEL_STYLE: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  maxWidth: '92vw',
  maxHeight: '92vh',
  borderRadius: 12,
  overflow: 'hidden',
  background: 'var(--bg-elevated, #1c1c1e)',
  color: 'var(--text, #eeeeee)',
  boxShadow: '0 18px 48px rgba(0, 0, 0, 0.45)',
}

const WINDOW_PANEL_STYLE: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  width: '100%',
  height: '100%',
  overflow: 'hidden',
  background: 'var(--bg-elevated, #1c1c1e)',
  color: 'var(--text, #eeeeee)',
}

const DIALOG_STAGE_STYLE: CSSProperties = {
  position: 'relative',
  outline: 'none',
  background: '#000000',
  minWidth: 320,
  minHeight: 200,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
}

const WINDOW_STAGE_STYLE: CSSProperties = {
  position: 'relative',
  outline: 'none',
  background: '#000000',
  flex: '1 1 0',
  minWidth: 0,
  minHeight: 0,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  overflow: 'hidden',
}

const DIALOG_IMAGE_STYLE: CSSProperties = {
  display: 'block',
  maxWidth: '88vw',
  maxHeight: '74vh',
  objectFit: 'contain',
  cursor: 'crosshair',
  userSelect: 'none',
}

const WINDOW_IMAGE_STYLE: CSSProperties = {
  display: 'block',
  maxWidth: '100%',
  maxHeight: '100%',
  objectFit: 'contain',
  cursor: 'crosshair',
  userSelect: 'none',
}

/** 把对端报的插件状态翻成一句用户能照着做的话。 */
export function remoteDesktopUnavailableText(status: RemoteDesktopStatus): string {
  switch (status.reason) {
    case 'missing':
      return t('对端还没有安装「远程桌面」插件：请先在那台电脑上安装并启用它。')
    case 'disabled':
      return t('对端装了「远程桌面」插件但还没启用：请在那台电脑的插件页里启用。')
    case 'unauthorized':
      return t('对端还没有授予远程桌面权限：请在那边允许抓屏与输入。')
    case 'invalid':
      return t('对端的「远程桌面」插件清单无效：请把插件更新到最新版本。')
    case 'no-host':
      return t('对端的插件宿主还没准备好：请先在那台电脑的设置里启用插件功能。')
    default:
      return t('两端都安装并启用「远程桌面」插件后才能开始。')
  }
}

/** 按键事件 → 插件认的 `ctrl+c` / `enter` 这种写法；不认识返回 null。 */
export function keyTextOf(event: KeyboardEvent<Element>): string | null {
  if (IGNORED_KEYS.has(event.key)) return null
  const named = KEY_NAMES[event.key]
  // 带 shift 的大写字母用小写发：修饰键已经带了 shift，再发大写会叠第二层。
  const main = named ?? (event.key.length === 1 ? event.key.toLowerCase() : '')
  if (!main) return null
  const modifiers: string[] = []
  if (event.ctrlKey) modifiers.push('ctrl')
  if (event.altKey) modifiers.push('alt')
  if (event.metaKey) modifiers.push('cmd')
  if (event.shiftKey) modifiers.push('shift')
  return [...modifiers, main].join('+')
}

/** 网页版与其它开不了独立窗口的宿主：主界面里的浮层。 */
export function RemoteDesktopDialog({ host, onClose }: RemoteDesktopDialogProps): ReactElement {
  return (
    <div
      className="remote-desktop-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={t('远程桌面：{name}', { name: host.deviceName })}
      style={OVERLAY_STYLE}
    >
      <RemoteDesktopView host={host} onClose={onClose} />
    </div>
  )
}

interface RemoteDesktopWindowProps {
  hostId: string
  deviceName: string
  transport?: 'lan' | 'relay'
}

/** 独立窗口（`remote.html`）：铺满整个 BrowserWindow，关闭即关窗。 */
export function RemoteDesktopWindow({
  hostId,
  deviceName,
  transport,
}: RemoteDesktopWindowProps): ReactElement {
  return (
    <RemoteDesktopView
      host={{ id: hostId, deviceName, transport }}
      standalone
      onClose={() => window.close()}
    />
  )
}

export function RemoteDesktopView({
  host,
  standalone = false,
  onClose,
}: RemoteDesktopViewProps): ReactElement {
  const [status, setStatus] = useState<RemoteDesktopStatus | null>(null)
  const [statusBusy, setStatusBusy] = useState(true)
  const [statusError, setStatusError] = useState('')
  const [statusAttempt, setStatusAttempt] = useState(0)
  const [frame, setFrame] = useState<RemoteDesktopFrame | null>(null)
  const [frameError, setFrameError] = useState('')
  const [frameAttempt, setFrameAttempt] = useState(0)
  // 输入送不到被控端时的原因（锁屏、缺辅助功能授权……）：以前这些失败被静默吞掉，
  // 控制端只看到「点了没反应」。现在把原因写在窗口里。
  const [inputError, setInputError] = useState('')
  const [paused, setPaused] = useState(false)
  const [hidden, setHidden] = useState(false)
  const [typed, setTyped] = useState('')
  const [unlockPassword, setUnlockPassword] = useState('')
  const [unlocking, setUnlocking] = useState(false)
  const [quality, setQuality] = useState<RemoteDesktopQuality>('balanced')
  const [needWidth, setNeedWidth] = useState(STAGE_MIN_NEED_WIDTH)
  const [fps, setFps] = useState(0)
  const [kick, setKick] = useState(0)

  const frameRef = useRef<RemoteDesktopFrame | null>(null)
  const frameIdRef = useRef('')
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  // 合成器：被控端只发变化的块时，在离屏画布上把块叠到上一帧，得到完整画面。
  const compositorRef = useRef<RemoteDesktopCompositor | null>(null)
  if (!compositorRef.current) {
    compositorRef.current = new RemoteDesktopCompositor({
      createCanvas: (width, height) => {
        const canvas = document.createElement('canvas')
        canvas.width = width
        canvas.height = height
        return canvas as unknown as CanvasLike
      },
      decode: (dataUrl) =>
        new Promise<HTMLImageElement>((resolve, reject) => {
          const image = new Image()
          image.onload = () => resolve(image)
          image.onerror = () => reject(new Error('image decode failed'))
          image.src = dataUrl
        }),
    })
  }
  const stageRef = useRef<HTMLDivElement | null>(null)
  const moveAtRef = useRef(0)
  const wheelRef = useRef({ dx: 0, dy: 0, x: 0, y: 0, timer: 0 })

  const ready = status?.reason === 'ready'

  useEffect(() => {
    let cancelled = false
    setStatusBusy(true)
    setStatusError('')
    window.pilot
      .remoteDesktopStatus(host.id)
      .then((next) => {
        if (!cancelled) setStatus(next)
      })
      .catch((error: unknown) => {
        if (cancelled) return
        setStatus(null)
        setStatusError(stripIpcWrapper(error instanceof Error ? error.message : String(error)))
      })
      .finally(() => {
        if (!cancelled) setStatusBusy(false)
      })
    return () => {
      cancelled = true
    }
  }, [host.id, statusAttempt])

  // 窗口最小化 / 标签页切到后台：暂停拉帧，回到前台再继续。
  useEffect(() => {
    const sync = (): void => setHidden(document.hidden)
    document.addEventListener('visibilitychange', sync)
    sync()
    return () => document.removeEventListener('visibilitychange', sync)
  }, [])

  // 独立窗口里画面一就绪就把焦点放到画面上，键盘事件直接开始生效。
  useEffect(() => {
    if (standalone && ready) stageRef.current?.focus()
  }, [standalone, ready])

  // 舞台变宽后按实际需要的像素重新抓：小窗不拉 2560 白费带宽，拉大窗口才提高清晰度。
  useEffect(() => {
    if (!ready) return
    const stage = stageRef.current
    if (!stage || typeof ResizeObserver === 'undefined') return
    const sync = (): void => {
      const cssWidth = stage.clientWidth
      if (cssWidth <= 0) return
      const need = Math.min(
        STAGE_MAX_NEED_WIDTH,
        Math.max(STAGE_MIN_NEED_WIDTH, Math.round(cssWidth * (window.devicePixelRatio || 1))),
      )
      setNeedWidth((prev) => (prev === need ? prev : need))
    }
    let timer: number | undefined
    const observer = new ResizeObserver(() => {
      if (timer !== undefined) window.clearTimeout(timer)
      timer = window.setTimeout(sync, STAGE_DEBOUNCE_MS)
    })
    observer.observe(stage)
    return () => {
      if (timer !== undefined) window.clearTimeout(timer)
      observer.disconnect()
    }
  }, [ready, standalone])

  useEffect(() => {
    if (!ready || paused || hidden) return
    const preset = REMOTE_DESKTOP_QUALITY_PRESETS[quality]
    const maxWidth = Math.min(preset.maxWidth, needWidth)
    let stopped = false
    let timer: number | undefined
    let failures = 0
    let frameTimes: number[] = []
    let lastChangeAt = 0
    let delay = preset.intervalMs
    // 自适应质量：连续慢帧逐级降、静止/快帧逐级恢复（nextPollQuality）。
    let slowScore = 0
    let requestQuality = preset.quality
    let active: Promise<unknown> | null = null
    let applying: Promise<void> = Promise.resolve()
    const publishFps = (value: number): void => setFps((prev) => (prev === value ? prev : value))
    const retryDelay = (): number =>
      Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.min(Math.max(failures, 1) - 1, 5))
    const fail = (error: unknown): void => {
      failures += 1
      frameTimes = []
      publishFps(0)
      delay = preset.intervalMs
      // 失败后回到档位原画质，成功恢复的那一轮重新开始自适应。
      slowScore = 0
      requestQuality = preset.quality
      if (failures >= 3) {
        setFrameError(stripIpcWrapper(error instanceof Error ? error.message : String(error)))
      }
    }
    const copyToView = (width: number, height: number): void => {
      const view = canvasRef.current
      const output = compositorRef.current?.output
      if (!view || !output) return
      if (view.width !== width || view.height !== height) {
        view.width = width
        view.height = height
      }
      const context = view.getContext('2d')
      if (context) context.drawImage(output as unknown as CanvasImageSource, 0, 0, width, height)
    }
    const applyFrame = async (next: RemoteDesktopFrame): Promise<void> => {
      const compositor = compositorRef.current
      if (!compositor) return
      const ok = next.tiles
        ? await compositor.applyTiles(next.tiles)
        : await compositor.applyFull(next.width, next.height, next.dataUrl)
      if (!ok) {
        // 没有可用的基础帧（或增量数据不完整）：下一次请求不带 sinceId，让对端回整帧。
        frameIdRef.current = ''
        return
      }
      if (stopped) return
      frameRef.current = next
      const at = Date.now()
      lastChangeAt = at
      frameTimes = [...frameTimes.filter((time) => at - time < 1000), at]
      publishFps(frameTimes.length)
      setFrame(next)
      copyToView(next.width, next.height)
    }
    const frameCharsOf = (next: RemoteDesktopFrame): number => {
      if (next.unchanged) return 0
      if (next.tiles) return next.tiles.items.reduce((sum, item) => sum + item.dataUrl.length, 0)
      return next.dataUrl.length
    }
    const step = async (): Promise<void> => {
      if (stopped) return
      // 上一次请求还没回来（多半是超时后仍挂在中继上）：先不发新请求，免得堆积。
      if (active) {
        timer = window.setTimeout(() => void step(), 250)
        return
      }
      const startedAt = Date.now()
      const request = window.pilot.remoteDesktopScreen(host.id, {
        maxWidth,
        quality: requestQuality,
        ...(frameIdRef.current ? { sinceId: frameIdRef.current } : {}),
      })
      active = request
      const settle = (): void => {
        if (active === request) active = null
      }
      request.then(settle, settle)
      let timeoutHandle: number | undefined
      const timeout = new Promise<{ kind: 'timeout' }>((resolve) => {
        timeoutHandle = window.setTimeout(() => resolve({ kind: 'timeout' }), FRAME_TIMEOUT_MS)
      })
      const outcome = await Promise.race([
        request.then(
          (next) => ({ kind: 'frame' as const, next }),
          (error: unknown) => ({ kind: 'error' as const, error }),
        ),
        timeout,
      ])
      if (timeoutHandle !== undefined) window.clearTimeout(timeoutHandle)
      if (stopped) return
      if (outcome.kind === 'timeout') {
        fail(new Error('拉取画面超时'))
        timer = window.setTimeout(() => void step(), retryDelay())
        return
      }
      if (outcome.kind === 'error') {
        fail(outcome.error)
        // 失败后退避并继续自动重试：网络抖一下不该让画面永久停在错误上。
        timer = window.setTimeout(() => void step(), retryDelay())
        return
      }
      const next = outcome.next
      failures = 0
      if (next.frameId) frameIdRef.current = next.frameId
      const now = Date.now()
      if (next.unchanged) {
        // 内容没变：对端没有重传图像，保留上一张画面，只继续轮询。
        if (now - lastChangeAt >= 1000) {
          frameTimes = []
          publishFps(0)
        }
      } else {
        // 解码与合成排进队列、不阻塞下一次拉帧：网络往返与解码重叠进行。
        // 队列保证分块增量按到达顺序叠到同一张合成画布上，不会乱序错位。
        const incoming = next
        applying = applying.then(() => applyFrame(incoming)).catch(() => undefined)
      }
      setFrameError('')
      const elapsedMs = now - startedAt
      const frameChars = frameCharsOf(next)
      // 节拍自适应：静止放大间隔；有变化时按目标周期补齐，往返已超周期就回来即发。
      delay = nextPollDelay({
        baseMs: preset.intervalMs,
        unchanged: Boolean(next.unchanged),
        elapsedMs,
        frameChars,
        currentMs: delay,
      })
      // 质量自适应：慢帧降质量换帧率，静止/快帧恢复档位原画质。
      const nextQuality = nextPollQuality({
        preset: preset.quality,
        unchanged: Boolean(next.unchanged),
        elapsedMs,
        frameChars,
        slowScore,
      })
      slowScore = nextQuality.slowScore
      requestQuality = nextQuality.quality
      if (!stopped) timer = window.setTimeout(() => void step(), delay)
    }
    if (kick > 0) delay = preset.intervalMs
    void step()
    return () => {
      stopped = true
      if (timer !== undefined) window.clearTimeout(timer)
    }
  }, [host.id, ready, paused, hidden, frameAttempt, quality, needWidth, kick])

  const sendInput = useCallback(
    (event: RemoteDesktopInputEvent): Promise<void> =>
      window.pilot
        .remoteDesktopInput(host.id, event)
        .then(() => {
          setInputError((prev) => (prev === '' ? prev : ''))
        })
        .catch((error: unknown) => {
          const message = stripIpcWrapper(error instanceof Error ? error.message : String(error))
          setInputError((prev) => (prev === message ? prev : message))
        }),
    [host.id],
  )

  /** 画面上的鼠标位置 → 被控端逻辑屏幕坐标（抓屏返回的那组尺寸）。 */
  const pointOf = (event: MouseEvent<Element>): { x: number; y: number } | null => {
    const current = frameRef.current
    const img = canvasRef.current
    if (!current || !img) return null
    const rect = img.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return null
    const relX = (event.clientX - rect.left) / rect.width
    const relY = (event.clientY - rect.top) / rect.height
    if (relX < 0 || relX > 1 || relY < 0 || relY > 1) return null
    return {
      x: Math.round(relX * current.screenWidth),
      y: Math.round(relY * current.screenHeight),
    }
  }

  const handleMouseDown = (event: MouseEvent<HTMLCanvasElement>): void => {
    stageRef.current?.focus()
    const point = pointOf(event)
    if (!point) return
    void sendInput({
      action: 'click',
      x: point.x,
      y: point.y,
      button: event.button === 2 ? 'right' : 'left',
    })
    // 点击后立刻拉一帧：不用等下一个轮询间隔才看到反应。
    window.setTimeout(() => setKick((value) => value + 1), 40)
  }

  const handleMouseMove = (event: MouseEvent<HTMLCanvasElement>): void => {
    const now = Date.now()
    if (now - moveAtRef.current < MOVE_THROTTLE_MS) return
    const point = pointOf(event)
    if (!point) return
    moveAtRef.current = now
    void sendInput({ action: 'move', x: point.x, y: point.y })
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const key = keyTextOf(event)
    if (!key) return
    event.preventDefault()
    void sendInput({ action: 'key', key })
  }

  // 滚轮：触控板一次滑动会连发几十个 wheel，按 40ms 合并成一个请求再发。
  // 用原生监听（passive: false）才能在画面上 preventDefault，不带动外层页面滚动。
  useEffect(() => {
    if (!ready) return
    const stage = stageRef.current
    if (!stage) return
    const state = wheelRef.current
    const flush = (): void => {
      state.timer = 0
      const { dx, dy, x, y } = state
      state.dx = 0
      state.dy = 0
      if (dx === 0 && dy === 0) return
      void sendInput({ action: 'wheel', x, y, deltaX: dx, deltaY: dy })
      // 滚完立刻补一帧，不等下一个轮询间隔。
      window.setTimeout(() => setKick((value) => value + 1), 40)
    }
    const onWheel = (event: WheelEvent): void => {
      const current = frameRef.current
      const img = canvasRef.current
      if (!current || !img) return
      event.preventDefault()
      const rect = img.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) return
      const relX = (event.clientX - rect.left) / rect.width
      const relY = (event.clientY - rect.top) / rect.height
      if (relX < 0 || relX > 1 || relY < 0 || relY > 1) return
      // deltaMode：0 像素、1 行（约 40px）、2 页（约 800px）。
      const unit = event.deltaMode === 1 ? 40 : event.deltaMode === 2 ? 800 : 1
      const clamp = (value: number): number => Math.max(-600, Math.min(600, Math.round(value)))
      state.x = Math.round(relX * current.screenWidth)
      state.y = Math.round(relY * current.screenHeight)
      state.dx = clamp(state.dx + event.deltaX * unit)
      state.dy = clamp(state.dy + event.deltaY * unit)
      if (state.timer) return
      flush()
      state.timer = window.setTimeout(flush, WHEEL_COALESCE_MS)
    }
    stage.addEventListener('wheel', onWheel, { passive: false })
    return () => {
      stage.removeEventListener('wheel', onWheel)
      if (state.timer) {
        window.clearTimeout(state.timer)
        state.timer = 0
      }
      state.dx = 0
      state.dy = 0
    }
  }, [ready, host.id, sendInput])

  const sendTyped = (): void => {
    if (!typed) return
    void sendInput({ action: 'type', text: typed })
    setTyped('')
    stageRef.current?.focus()
  }

  /**
   * 是不是停在锁屏界面：两种迹象——抓屏失败的原因里带锁屏字样；或抓屏成功但对端说屏幕锁着
   * （有的 macOS 版本上 desktopCapturer 能截到锁屏画面，光看 frameError 发现不了）。
   */
  const lockedNow = isScreenLockedFailure(frameError) || frame?.locked === true
  /** 锁屏画面由登录窗口会话代理给出（lockedInput）才算能操作；没装代理时画面能看不能点。 */
  const unlockReady = frame?.locked === true && frame?.lockedInput === true

  /**
   * 锁屏解锁：密码按现有输入注入逐字敲进被控端，等这一串敲完、停一下再回车。发完立刻清空
   * 输入框，密码不在窗口里多留；解锁后主动拉一帧，不等自动重试的退避间隔。
   *
   * 回车必须等「敲密码」那条请求回来再发：两次输入各自是一次往返，经中继时先后不保证，
   * 固定延时会在密码还没敲完就按下回车（对端远的时候尤其），看起来就是「密码输不进去」。
   */
  const sendUnlock = async (): Promise<void> => {
    if (unlocking || !unlockPassword) return
    const password = unlockPassword
    setUnlockPassword('')
    setUnlocking(true)
    await sendInput({ action: 'type', text: password })
    window.setTimeout(() => {
      void sendInput({ action: 'key', key: 'enter' })
      setUnlocking(false)
      setFrameAttempt((value) => value + 1)
    }, UNLOCK_ENTER_DELAY_MS)
  }

  const unlockBox = unlockReady ? (
    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
      <input
        type="password"
        value={unlockPassword}
        disabled={unlocking}
        autoComplete="off"
        aria-label={t('锁屏密码')}
        placeholder={t('锁屏密码')}
        style={{
          width: 170,
          padding: '4px 8px',
          borderRadius: 6,
          border: '1px solid rgba(255, 255, 255, 0.18)',
          background: 'transparent',
          color: 'inherit',
          fontSize: 13,
        }}
        onChange={(event) => setUnlockPassword(event.target.value)}
        onKeyDown={(event) => {
          // 输入框在舞台里面，按键不能冒泡成「远程按键」。
          event.stopPropagation()
          if (event.key === 'Enter') {
            event.preventDefault()
            void sendUnlock()
          }
        }}
      />
      <button
        type="button"
        style={BUTTON_STYLE}
        disabled={unlocking || !unlockPassword}
        onClick={() => void sendUnlock()}
      >
        {unlocking ? t('正在解锁…') : t('发送密码解锁')}
      </button>
    </div>
  ) : null

  return (
    <div
      className={standalone ? 'remote-desktop-window standalone' : 'remote-desktop-window'}
      style={standalone ? WINDOW_PANEL_STYLE : DIALOG_PANEL_STYLE}
    >
      <div
        className="remote-desktop-head"
        style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 14px' }}
      >
        <strong style={{ fontSize: 13 }}>
          {t('远程桌面：{name}', { name: host.deviceName })}
        </strong>
        {host.transport ? (
          <span style={{ fontSize: 11, opacity: 0.7 }}>
            {host.transport === 'lan' ? t('局域网直连') : t('经中继')}
          </span>
        ) : null}
        {ready && frame ? (
          <span style={{ fontSize: 11, opacity: 0.7 }}>
            {t('{width}×{height} · {fps} fps', { width: frame.width, height: frame.height, fps })}
          </span>
        ) : null}
        <span style={{ flex: 1 }} />
        {ready ? (
          <>
            <div role="group" aria-label={t('画面档位')} style={{ display: 'flex', gap: 4 }}>
              <button
                type="button"
                aria-pressed={quality === 'sharp'}
                style={quality === 'sharp' ? ACTIVE_BUTTON_STYLE : BUTTON_STYLE}
                onClick={() => setQuality('sharp')}
              >
                {t('清晰')}
              </button>
              <button
                type="button"
                aria-pressed={quality === 'balanced'}
                style={quality === 'balanced' ? ACTIVE_BUTTON_STYLE : BUTTON_STYLE}
                onClick={() => setQuality('balanced')}
              >
                {t('均衡')}
              </button>
              <button
                type="button"
                aria-pressed={quality === 'fast'}
                style={quality === 'fast' ? ACTIVE_BUTTON_STYLE : BUTTON_STYLE}
                onClick={() => setQuality('fast')}
              >
                {t('流畅')}
              </button>
            </div>
            <button type="button" style={BUTTON_STYLE} onClick={() => setPaused((value) => !value)}>
              {paused ? t('继续') : t('暂停')}
            </button>
          </>
        ) : null}
        <button
          type="button"
          aria-label={t('关闭')}
          title={t('关闭')}
          style={{ ...BUTTON_STYLE, padding: '4px 8px' }}
          onClick={onClose}
        >
          <XIcon width={14} height={14} />
        </button>
      </div>

      {statusBusy && !status ? (
        <div style={{ padding: 24, fontSize: 13 }}>{t('正在检查对端的远程桌面插件…')}</div>
      ) : statusError ? (
        <div style={{ padding: 24, fontSize: 13, maxWidth: 420 }}>
          <div>{t('取不到对端的远程桌面状态：{reason}', { reason: statusError })}</div>
          <button
            type="button"
            style={{ ...BUTTON_STYLE, marginTop: 12 }}
            onClick={() => setStatusAttempt((value) => value + 1)}
          >
            {t('重试')}
          </button>
        </div>
      ) : status && !ready ? (
        <div style={{ padding: 24, fontSize: 13, maxWidth: 460 }}>
          <div>{remoteDesktopUnavailableText(status)}</div>
          {status.hint ? (
            <div style={{ opacity: 0.6, marginTop: 8, fontSize: 12 }}>{status.hint}</div>
          ) : null}
          <button
            type="button"
            style={{ ...BUTTON_STYLE, marginTop: 14 }}
            onClick={() => setStatusAttempt((value) => value + 1)}
          >
            {t('重新检查')}
          </button>
        </div>
      ) : (
        <>
          <div
            ref={stageRef}
            tabIndex={0}
            onKeyDown={handleKeyDown}
            className="remote-desktop-stage"
            style={standalone ? WINDOW_STAGE_STYLE : DIALOG_STAGE_STYLE}
          >
            {frame ? (
              <div
                className="remote-desktop-frame"
                style={{
                  position: 'relative',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  width: '100%',
                  height: '100%',
                }}
              >
                <canvas
                  ref={canvasRef}
                  role="img"
                  aria-label={t('远程屏幕')}
                  onMouseDown={handleMouseDown}
                  onMouseMove={handleMouseMove}
                  onContextMenu={(event) => event.preventDefault()}
                  style={{ ...(standalone ? WINDOW_IMAGE_STYLE : DIALOG_IMAGE_STYLE), position: 'relative' }}
                />
              </div>
            ) : frameError ? null : (
              <div style={{ padding: 24, fontSize: 13 }}>{t('正在取第一帧画面…')}</div>
            )}
            {frameError ? (
              <div
                style={{
                  position: 'absolute',
                  inset: 0,
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 10,
                  padding: 24,
                  textAlign: 'center',
                  fontSize: 13,
                }}
              >
                <div>{t('拉取画面失败：{reason}', { reason: frameError })}</div>
                <button
                  type="button"
                  style={BUTTON_STYLE}
                  onClick={() => {
                    setFrameError('')
                    setFrameAttempt((value) => value + 1)
                  }}
                >
                  {t('重试')}
                </button>
                {unlockBox}
              </div>
            ) : null}
          </div>
          {lockedNow && !unlockReady ? (
            <div
              role="status"
              className="remote-desktop-lock-note"
              style={{
                padding: '6px 14px',
                fontSize: 12,
                color: '#f0b429',
                borderTop: '1px solid var(--line, #3a3a3c)',
              }}
            >
              {t('被控电脑的屏幕已锁定，远程鼠标键盘送不进锁屏界面：请先在那台电脑上解锁；要在锁屏下远程操作，在那台 mac 的「本机权限与授权」里给「登录窗口会话代理」点「安装会话代理」。')}
            </div>
          ) : null}
          {lockedNow && unlockReady && !frameError ? (
            <div
              className="remote-desktop-unlock"
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                padding: '6px 14px',
                borderTop: '1px solid var(--line, #3a3a3c)',
              }}
            >
              {unlockBox}
            </div>
          ) : null}
          {inputError ? (
            <div
              role="alert"
              className="remote-desktop-input-error"
              style={{
                padding: '6px 14px',
                fontSize: 12,
                color: '#ff6b6b',
                borderTop: '1px solid var(--line, #3a3a3c)',
              }}
            >
              {t('远程操作没有生效：{reason}', { reason: inputError })}
            </div>
          ) : null}
          <div
            className="remote-desktop-foot"
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              padding: '8px 14px',
              borderTop: '1px solid var(--line, #3a3a3c)',
            }}
          >
            <input
              type="text"
              value={typed}
              placeholder={t('要发送的文字（回车发送）')}
              onChange={(event) => setTyped(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  sendTyped()
                }
              }}
              style={{
                flex: 1,
                minWidth: 0,
                padding: '5px 9px',
                fontSize: 12,
                borderRadius: 8,
                border: '1px solid var(--line, #3a3a3c)',
                background: 'transparent',
                color: 'inherit',
              }}
            />
            <button type="button" style={BUTTON_STYLE} onClick={sendTyped}>
              {t('发送文字')}
            </button>
          </div>
        </>
      )}
    </div>
  )
}
