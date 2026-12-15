import { mkdir, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve } from 'node:path'
import WebSocket, { type RawData } from 'ws'
import {
  approachPoint,
  between,
  clickPointIn,
  createHumanizer,
  holdMs,
  isHumanizableTarget,
  keyHoldMs,
  mousePath,
  preKeyPauseMs,
  typingSchedule,
  type Box,
  type Humanizer,
} from '../browser/humanize'
import {
  blockedSignals,
  describeRiskSignals,
  detectRiskSignals,
  formatCooldownRemaining,
  noteRiskBlock,
  riskCooldown,
  riskProbeExpression,
  RISK_COOLDOWN_MS,
  type RiskSignal,
  type RiskSnapshot,
} from '../browser/risk-signal'

/**
 * Drive a running Chromium/Electron app through the DevTools protocol.
 *
 * This is the generic "operate what you just started" capability: list targets,
 * evaluate JavaScript, click, type, press keys, wait for UI state, read console
 * output and capture the rendered frame. It is deliberately process-agnostic:
 * anything that exposes a remote debugging port works, including a second
 * Pilot instance launched with its own PILOT_USER_DATA_DIR.
 *
 * The connection is per call and closes at the end. There is no background
 * daemon and no state that outlives the tool call.
 */
const DEFAULT_PORT = 9_222
const MAX_IMAGE_DATA_URL_CHARS = 110_000
const MAX_OUTPUT_CHARS = 32_000
const MAX_CONSOLE_EVENTS = 250
const MAX_KEPT_SCREENSHOTS = 40
const MAX_UPLOAD_FILES = 20

export interface AppTarget {
  id: string
  title: string
  url: string
  type: string
  webSocketDebuggerUrl: string
}

export interface AppActionInput {
  action: 'evaluate' | 'screenshot' | 'click' | 'type' | 'press' | 'wait' | 'console' | 'upload'
  port?: unknown
  targetId?: unknown
  targetTitle?: unknown
  targetUrl?: unknown
  expression?: unknown
  selector?: unknown
  nth?: unknown
  text?: unknown
  clear?: unknown
  key?: unknown
  timeoutMs?: unknown
  durationMs?: unknown
  quality?: unknown
  label?: unknown
  /** click: 'auto' (default) tries a real pointer click and falls back to el.click(). */
  mode?: unknown
  /** upload: one workspace-relative path or an array of them. */
  files?: unknown
  /** upload: workspace root used to resolve relative paths and to keep them inside it. */
  root?: unknown
  /**
   * click/type/press：是否把动作做得像人手（轨迹、偏移、逐字节奏）。
   * 缺省按目标页面判定：外部 http(s) 站点默认开，本机 / file:// 默认关。
   */
  humanize?: unknown
  /**
   * 动作之后是否巡检一次风控信号（验证码 / 滑块 / 封禁提示）。
   * 缺省按目标 URL 判定：外部 http(s) 站点开，本机页面关。
   * 显式 false 同时跳过冷却检查，表示「我知道有风险，继续做」。
   */
  detectRisk?: unknown
  /** 拟人化的随机种子；不给就用时间播种。测试传固定值以得到确定序列。 */
  seed?: unknown
  saveDir: string
}

export interface AppActionOutcome {
  output: string
  metadata: Record<string, unknown>
  images?: string[]
}

interface PendingCall {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

type CdpEventListener = (method: string, params: Record<string, unknown>) => void

export class CdpConnection {
  private readonly pending = new Map<number, PendingCall>()
  private readonly listeners = new Set<CdpEventListener>()
  private nextId = 0
  private closed = false

  private constructor(private readonly socket: WebSocket) {
    socket.on('message', (data: RawData) => this.handleMessage(data.toString()))
    socket.on('close', () => {
      this.closed = true
      this.failAll(new Error('DevTools connection closed'))
    })
    socket.on('error', (error: Error) => {
      this.failAll(error instanceof Error ? error : new Error(String(error)))
    })
  }

  static open(url: string, timeoutMs = 5_000): Promise<CdpConnection> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url, {
        maxPayload: 64 * 1024 * 1024,
        handshakeTimeout: timeoutMs,
      })
      const timer = setTimeout(() => {
        socket.terminate()
        reject(new Error(`Timed out connecting to DevTools at ${url}`))
      }, timeoutMs)
      socket.once('open', () => {
        clearTimeout(timer)
        resolve(new CdpConnection(socket))
      })
      socket.once('error', (error: Error) => {
        clearTimeout(timer)
        reject(error)
      })
    })
  }

  onEvent(listener: CdpEventListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  send<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 15_000,
  ): Promise<T> {
    if (this.closed) return Promise.reject(new Error('DevTools connection is closed'))
    this.nextId += 1
    const id = this.nextId
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`DevTools ${method} timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      })
      try {
        this.socket.send(JSON.stringify({ id, method, params }))
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    try {
      this.socket.close()
    } catch {
      // Already closed.
    }
    this.failAll(new Error('DevTools connection closed'))
  }

  private handleMessage(raw: string): void {
    let payload: unknown
    try {
      payload = JSON.parse(raw)
    } catch {
      return
    }
    if (!payload || typeof payload !== 'object') return
    const record = payload as Record<string, unknown>
    const id = record['id']
    if (typeof id === 'number') {
      const pending = this.pending.get(id)
      if (!pending) return
      this.pending.delete(id)
      clearTimeout(pending.timer)
      const error = record['error']
      if (error && typeof error === 'object') {
        const detail = error as Record<string, unknown>
        const message =
          typeof detail['message'] === 'string' ? detail['message'] : 'DevTools command failed'
        pending.reject(new Error(message))
        return
      }
      const result = record['result']
      pending.resolve(result && typeof result === 'object' ? result : {})
      return
    }
    const method = record['method']
    if (typeof method !== 'string') return
    const params =
      record['params'] && typeof record['params'] === 'object'
        ? (record['params'] as Record<string, unknown>)
        : {}
    for (const listener of this.listeners) {
      try {
        listener(method, params)
      } catch {
        // A broken listener must not tear down the connection.
      }
    }
  }

  private failAll(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.pending.clear()
  }
}

function clampInteger(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(max, Math.max(min, Math.round(parsed)))
}

export function normalizePort(value: unknown, fallback = DEFAULT_PORT): number {
  if (value === undefined || value === null || value === '') return fallback
  const port = Number(value)
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error('port must be an integer between 1 and 65535 (the app\'s --remote-debugging-port)')
  }
  return port
}

/**
 * Ports worth checking when a caller named one that has nothing behind it.
 *
 * The range is the Chromium default neighbourhood plus whatever the environment
 * declares, so a launcher that always uses the same port can be discovered
 * without hardcoding this machine's habit.
 */
export const DEVTOOLS_PROBE_PORTS = [
  9_222, 9_223, 9_224, 9_225, 9_226, 9_227, 9_228, 9_229, 9_230, 9_231, 9_232,
]

function devToolsProbePorts(): number[] {
  const envPort = Number(process.env['PILOT_DEBUG_PORT'])
  const extra = Number.isInteger(envPort) && envPort > 0 ? [envPort] : []
  return [...new Set([...extra, ...DEVTOOLS_PROBE_PORTS])]
}

export interface DevToolsPortHint {
  port: number
  titles: string[]
}

/**
 * Which local ports actually answer `/json/list`, and with what on them.
 *
 * Read-only and bounded: a closed port refuses at once on loopback, and the
 * whole sweep runs concurrently under one short timeout.
 */
export async function scanDevToolsPorts(timeoutMs = 400): Promise<DevToolsPortHint[]> {
  const ports = devToolsProbePorts()
  const results = await Promise.all(
    ports.map(async (port): Promise<DevToolsPortHint | null> => {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/json/list`, {
          signal: AbortSignal.timeout(timeoutMs),
        })
        if (!response.ok) return null
        const payload: unknown = await response.json().catch(() => null)
        const entries = Array.isArray(payload) ? payload : []
        const titles = entries.flatMap((entry) => {
          if (!entry || typeof entry !== 'object') return []
          const record = entry as Record<string, unknown>
          if (!record['webSocketDebuggerUrl']) return []
          const title = typeof record['title'] === 'string' ? record['title'] : ''
          return [title || '(untitled)']
        })
        // A port that answers but has no page is still useful evidence: the app
        // is listening, it just has nothing to drive yet.
        return { port, titles }
      } catch {
        return null
      }
    }),
  )
  return results.filter((entry): entry is DevToolsPortHint => entry !== null)
}

/** The sentence appended to a failed `/json/list` so one step is enough. */
export function describeDevToolsElsewhere(failedPort: number, elsewhere: DevToolsPortHint[]): string {
  const usable = elsewhere.filter((entry) => entry.titles.length > 0 && entry.port !== failedPort)
  if (usable.length > 0) {
    const listed = usable
      .slice(0, 4)
      .map((entry) => `${entry.port} (${entry.titles.slice(0, 3).join(' | ')})`)
      .join(', ')
    return `DevTools is answering on: ${listed}. Pass that port instead of scanning again.`
  }
  const silent = elsewhere.find((entry) => entry.port === failedPort)
  if (silent) {
    return 'That port answers but has no page target yet; wait for the window to load or open a tab.'
  }
  const scanned = devToolsProbePorts()
  return (
    `No DevTools endpoint on the scanned ports (${scanned[0]}-${scanned.at(-1)}). ` +
    `Start the app with --remote-debugging-port=<port> (for Electron: an extra flag after the app entry), ` +
    `or set PILOT_DEBUG_PORT to the port it already uses.`
  )
}

export async function listAppTargets(port: number, timeoutMs = 3_000): Promise<AppTarget[]> {
  let response: Response
  try {
    response = await fetch(`http://127.0.0.1:${port}/json/list`, {
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch {
    // Name the port that would work, not only the one that would not. Without
    // this a caller can only guess the next port and pay a full tool round trip
    // per guess: the run digest shows `No DevTools endpoint` as the single most
    // repeated failure signal (12 hits in 24h), each one a wasted step.
    const elsewhere = await scanDevToolsPorts().catch(() => [])
    throw new Error(
      `No DevTools endpoint on 127.0.0.1:${port}. ${describeDevToolsElsewhere(port, elsewhere)}`,
    )
  }
  if (!response.ok) {
    throw new Error(`DevTools endpoint on 127.0.0.1:${port} returned HTTP ${response.status}`)
  }
  const payload: unknown = await response.json().catch(() => null)
  const entries = Array.isArray(payload) ? payload : []
  return entries.flatMap((entry) => {
    if (!entry || typeof entry !== 'object') return []
    const record = entry as Record<string, unknown>
    const wsUrl = typeof record['webSocketDebuggerUrl'] === 'string' ? record['webSocketDebuggerUrl'] : ''
    if (!wsUrl) return []
    return [
      {
        id: String(record['id'] ?? ''),
        title: String(record['title'] ?? ''),
        url: String(record['url'] ?? ''),
        type: String(record['type'] ?? ''),
        webSocketDebuggerUrl: wsUrl,
      },
    ]
  })
}

export function pickTarget(
  targets: AppTarget[],
  selector: { targetId?: string; targetTitle?: string; targetUrl?: string },
): AppTarget {
  if (selector.targetId) {
    const exact = targets.find((target) => target.id === selector.targetId)
    if (exact) return exact
    throw new Error(`No DevTools target with id "${selector.targetId}". ${describeTargets(targets)}`)
  }
  const pages = targets.filter((target) => target.type === 'page' || target.type === 'webview')
  const pool = pages.length > 0 ? pages : targets
  if (selector.targetTitle) {
    const needle = selector.targetTitle.toLowerCase()
    const match = pool.find((target) => target.title.toLowerCase().includes(needle))
    if (match) return match
    throw new Error(`No target whose title contains "${selector.targetTitle}". ${describeTargets(targets)}`)
  }
  if (selector.targetUrl) {
    const needle = selector.targetUrl.toLowerCase()
    const match = pool.find((target) => target.url.toLowerCase().includes(needle))
    if (match) return match
    throw new Error(`No target whose URL contains "${selector.targetUrl}". ${describeTargets(targets)}`)
  }
  const first = pool[0]
  if (!first) {
    throw new Error(`The DevTools endpoint returned no page targets. ${describeTargets(targets)}`)
  }
  return first
}

export function describeTargets(targets: AppTarget[]): string {
  if (targets.length === 0) return 'No targets available.'
  return `Available targets: ${targets
    .map((target) => `[${target.type}] "${target.title}" ${target.url} (id ${target.id})`)
    .join(' | ')}`
}

function formatRemoteObject(value: unknown): unknown {
  if (!value || typeof value !== 'object') return value
  const record = value as Record<string, unknown>
  if ('value' in record) return record['value']
  if (typeof record['unserializableValue'] === 'string') return record['unserializableValue']
  if (typeof record['description'] === 'string') return record['description']
  return null
}

function describeException(details: unknown): string {
  if (!details || typeof details !== 'object') return 'Evaluation failed'
  const record = details as Record<string, unknown>
  const exception = record['exception']
  if (exception && typeof exception === 'object') {
    const description = (exception as Record<string, unknown>)['description']
    if (typeof description === 'string' && description) return description
  }
  return typeof record['text'] === 'string' ? record['text'] : 'Evaluation failed'
}

function toStringOutput(value: unknown): string {
  if (typeof value === 'string') return value
  try {
    const text = JSON.stringify(value, null, 2)
    return typeof text === 'string' ? text : String(value)
  } catch {
    return String(value)
  }
}

function truncate(text: string): string {
  return text.length > MAX_OUTPUT_CHARS
    ? `${text.slice(0, MAX_OUTPUT_CHARS)}\n… (truncated at ${MAX_OUTPUT_CHARS} characters)`
    : text
}

/** 拟人化节奏靠它拉开间隔；0 毫秒直接返回，不额外压一个 tick。 */
function sleep(ms: number): Promise<void> {
  if (!(ms > 0)) return Promise.resolve()
  return new Promise((resolvePromise) => setTimeout(resolvePromise, Math.round(ms)))
}

async function evaluateExpression(
  connection: CdpConnection,
  expression: string,
  options: { awaitPromise?: boolean; timeoutMs?: number } = {},
): Promise<unknown> {
  const response = await connection.send<{
    result?: unknown
    exceptionDetails?: unknown
  }>(
    'Runtime.evaluate',
    {
      expression,
      awaitPromise: options.awaitPromise ?? true,
      returnByValue: true,
      userGesture: true,
    },
    options.timeoutMs ?? 15_000,
  )
  if (response.exceptionDetails) throw new Error(describeException(response.exceptionDetails))
  return formatRemoteObject(response.result)
}

function selectorExpression(selector: string, nth: number): string {
  if (!selector.trim()) throw new Error('selector must be a non-empty CSS selector')
  const index = Math.max(0, Math.trunc(nth))
  return `document.querySelectorAll(${JSON.stringify(selector)})[${index}]`
}

function safeLabel(value: string | undefined): string {
  const text = (value ?? '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
  return text.slice(0, 48) || 'app'
}

async function prune(dir: string): Promise<void> {
  try {
    const names = (await readdir(dir)).filter((name) => /\.jpg$/i.test(name)).sort()
    const excess = names.length - MAX_KEPT_SCREENSHOTS
    for (const name of names.slice(0, Math.max(0, excess))) {
      await rm(join(dir, name), { force: true }).catch(() => undefined)
    }
  } catch {
    // Retention is best-effort.
  }
}

async function screenshot(
  connection: CdpConnection,
  input: { saveDir: string; label?: string; quality: number; target: AppTarget },
): Promise<AppActionOutcome> {
  const qualities = [...new Set([input.quality, 60, 45, 30])]
  let data = ''
  let usedQuality = input.quality
  for (const quality of qualities) {
    const response = await connection.send<{ data?: unknown }>(
      'Page.captureScreenshot',
      { format: 'jpeg', quality, fromSurface: true },
      20_000,
    )
    if (typeof response.data !== 'string' || !response.data) {
      throw new Error('DevTools returned an empty screenshot')
    }
    data = response.data
    usedQuality = quality
    if (`data:image/jpeg;base64,${data}`.length <= MAX_IMAGE_DATA_URL_CHARS) break
  }
  const dataUrl = `data:image/jpeg;base64,${data}`
  if (dataUrl.length > MAX_IMAGE_DATA_URL_CHARS) {
    throw new Error(
      `Screenshot is too large to attach (limit ${MAX_IMAGE_DATA_URL_CHARS} characters). Resize the window or capture a smaller target.`,
    )
  }

  const metrics = await connection
    .send<{ cssLayoutViewport?: { clientWidth?: number; clientHeight?: number } }>(
      'Page.getLayoutMetrics',
      {},
      5_000,
    )
    .catch(() => null)
  const viewport = metrics?.cssLayoutViewport ?? {}
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const file = join(input.saveDir, `${stamp}-app-${safeLabel(input.label)}.jpg`)
  let saved: string | null = null
  try {
    await mkdir(input.saveDir, { recursive: true })
    await prune(input.saveDir)
    await writeFile(file, Buffer.from(data, 'base64'))
    saved = file
  } catch {
    saved = null
  }

  return {
    output: `Captured ${input.target.title || input.target.url} via DevTools (quality ${usedQuality}).${saved ? `\nSaved: ${saved}` : ''}`,
    metadata: {
      screenshot: {
        target: `app:${input.target.title || input.target.id}`,
        width: viewport.clientWidth ?? null,
        height: viewport.clientHeight ?? null,
        path: saved,
      },
    },
    images: [dataUrl],
  }
}

const KEY_CODES: Record<string, { code: string; keyCode: number; text?: string }> = {
  Enter: { code: 'Enter', keyCode: 13, text: '\r' },
  Tab: { code: 'Tab', keyCode: 9 },
  Escape: { code: 'Escape', keyCode: 27 },
  Backspace: { code: 'Backspace', keyCode: 8 },
  Delete: { code: 'Delete', keyCode: 46 },
  ArrowUp: { code: 'ArrowUp', keyCode: 38 },
  ArrowDown: { code: 'ArrowDown', keyCode: 40 },
  ArrowLeft: { code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { code: 'ArrowRight', keyCode: 39 },
  Home: { code: 'Home', keyCode: 36 },
  End: { code: 'End', keyCode: 35 },
  PageUp: { code: 'PageUp', keyCode: 33 },
  PageDown: { code: 'PageDown', keyCode: 34 },
  Space: { code: 'Space', keyCode: 32, text: ' ' },
}

async function pressKey(
  connection: CdpConnection,
  input: { selector?: string; nth: number; key: string; human: Humanizer | null },
): Promise<string> {
  const definition = KEY_CODES[input.key]
  if (!definition) {
    throw new Error(`Unsupported key "${input.key}". Supported: ${Object.keys(KEY_CODES).join(', ')}`)
  }
  let focused: unknown = null
  if (input.selector) {
    focused = await evaluateExpression(
      connection,
      `(() => {
        const el = ${selectorExpression(input.selector, input.nth)};
        if (!el) return { ok: false, error: 'selector matched no element' };
        el.scrollIntoView({ block: 'center' });
        el.focus();
        return { ok: true, tag: el.tagName };
      })()`,
    )
    if (focused && typeof focused === 'object' && (focused as Record<string, unknown>)['ok'] === false) {
      return toStringOutput(focused)
    }
  }
  const base = {
    key: input.key,
    code: definition.code,
    windowsVirtualKeyCode: definition.keyCode,
    nativeVirtualKeyCode: definition.keyCode,
  }
  // 手指落下前的一小段犹豫，以及按住不放的时长；本地目标保持原来的零停顿。
  if (input.human) await sleep(preKeyPauseMs(input.human.rng))
  await connection.send('Input.dispatchKeyEvent', {
    type: 'keyDown',
    ...base,
    ...(definition.text ? { text: definition.text } : {}),
  })
  const hold = input.human ? keyHoldMs(input.human.rng) : 0
  await sleep(hold)
  await connection.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base })
  return `Pressed ${input.key}${input.selector ? ` in ${input.selector}` : ''}${
    input.human ? ` (humanized: ${hold}ms hold)` : ''
  }.`
}

async function typeText(
  connection: CdpConnection,
  input: { selector: string; nth: number; text: string; clear: boolean; human: Humanizer | null },
): Promise<string> {
  // 拟人化时先真的用鼠标点一下输入框：有些富文本编辑器只认指针事件来激活，
  // 单靠 el.focus() 能看到光标但输入不进去。点不到就退回原来的纯 focus 路径。
  let entry = ''
  if (input.human) {
    const box = await pointerBox(connection, input.selector, input.nth)
    if (box.ok && Number.isFinite(box.rect.left) && Number.isFinite(box.rect.top)) {
      const candidate = clickPointIn(box.rect, input.human.rng)
      const point = await pointHitsElement(connection, input.selector, input.nth, candidate)
        ? candidate
        : { x: box.x, y: box.y }
      const outcome = await dispatchPointerClick(connection, point, {
        human: input.human,
        viewport: box.viewport,
      })
      entry = `clicked into it (${outcome.moves} move(s), ${outcome.holdMs}ms hold), `
    }
  }
  const clear = input.clear ? 'true' : 'false'
  // 不替换原内容时把光标放到末尾，否则逐字插入会从中间插入，文本会被切开。
  const caretToEnd = input.human && !input.clear ? 'true' : 'false'
  const focused = await evaluateExpression(
    connection,
    `(() => {
      const el = ${selectorExpression(input.selector, input.nth)};
      if (!el) return { ok: false, error: 'selector matched no element' };
      el.scrollIntoView({ block: 'center' });
      el.focus();
      if (${clear}) {
        if (typeof el.select === 'function') el.select();
        else if (el.isContentEditable) {
          el.textContent = '';
          el.dispatchEvent(new Event('input', { bubbles: true }));
        }
      } else if (${caretToEnd}) {
        try {
          if (typeof el.setSelectionRange === 'function' && typeof el.value === 'string') {
            el.setSelectionRange(el.value.length, el.value.length);
          } else if (el.isContentEditable) {
            const range = document.createRange();
            range.selectNodeContents(el);
            range.collapse(false);
            const selection = window.getSelection();
            selection?.removeAllRanges();
            selection?.addRange(range);
          }
        } catch {
          /* 只读控件不需要光标定位 */
        }
      }
      return { ok: true, tag: el.tagName, type: el.type || '' };
    })()`,
  )
  if (focused && typeof focused === 'object' && (focused as Record<string, unknown>)['ok'] === false) {
    throw new Error(String((focused as Record<string, unknown>)['error'] ?? 'Selector matched no element'))
  }
  let rhythm = ''
  if (input.human) {
    // 逐字插入而不是一次性 insertText：站点的输入监听、字数统计、防抖校验
    // 看到的都是一串独立的 input 事件，而不是“一个字都没输就出现了整段”。
    const plan = typingSchedule(input.text, input.human.rng)
    for (let index = 0; index < plan.clusters.length; index += 1) {
      await connection.send('Input.insertText', { text: plan.clusters[index] })
      await sleep(plan.delays[index] ?? 0)
    }
    rhythm = ` (humanized: ${entry}${plan.clusters.length} keystroke(s), ${plan.totalMs}ms total)`
  } else {
    await connection.send('Input.insertText', { text: input.text })
  }
  const after = await evaluateExpression(
    connection,
    `(() => {
      const el = ${selectorExpression(input.selector, input.nth)};
      if (!el) return null;
      if (typeof el.value === 'string') return { value: el.value.slice(0, 500) };
      return { value: (el.textContent || '').slice(0, 500) };
    })()`,
    { awaitPromise: false },
  )
  return `Typed ${input.text.length} characters into ${input.selector}${
    input.clear ? ' (replaced existing value)' : ''
  }${rhythm}. Current value: ${toStringOutput(after)}`
}

type PointerBox =
  | {
      ok: true
      /** 元素几何中心；偏移落点不可用时回退到这里。 */
      x: number
      y: number
      rect: Box
      viewport: { width: number; height: number }
      tag: string
      text: string
    }
  | { ok: false; reason: string }

async function pointerBox(
  connection: CdpConnection,
  selector: string,
  nth: number,
): Promise<PointerBox> {
  let value: unknown
  try {
    value = await evaluateExpression(
      connection,
      `(() => {
        const el = ${selectorExpression(selector, nth)};
        if (!el) return { ok: false, reason: 'selector matched no element' };
        el.scrollIntoView({ block: 'center', inline: 'center' });
        const rect = el.getBoundingClientRect();
        if (!rect || rect.width <= 0 || rect.height <= 0) {
          return { ok: false, reason: 'element has no box (hidden or zero size)' };
        }
        const x = rect.left + rect.width / 2;
        const y = rect.top + rect.height / 2;
        if (!document.elementFromPoint(x, y)) {
          return { ok: false, reason: 'element centre is outside the viewport' };
        }
        return {
          ok: true,
          x,
          y,
          rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
          viewport: { width: window.innerWidth, height: window.innerHeight },
          tag: el.tagName,
          text: (el.innerText || el.value || '').trim().slice(0, 120),
        };
      })()`,
      { awaitPromise: false, timeoutMs: 5_000 },
    )
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) }
  }
  if (!value || typeof value !== 'object') {
    return { ok: false, reason: 'element geometry unavailable' }
  }
  const record = value as Record<string, unknown>
  if (record['ok'] !== true) {
    const reason = typeof record['reason'] === 'string' ? record['reason'] : 'element is not clickable'
    return { ok: false, reason }
  }
  const x = Number(record['x'])
  const y = Number(record['y'])
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    return { ok: false, reason: 'element geometry unavailable' }
  }
  const rawRect = record['rect']
  const rectRecord = rawRect && typeof rawRect === 'object' ? (rawRect as Record<string, unknown>) : {}
  const rect: Box = {
    left: Number(rectRecord['left'] ?? Number.NaN),
    top: Number(rectRecord['top'] ?? Number.NaN),
    width: Number(rectRecord['width'] ?? 0),
    height: Number(rectRecord['height'] ?? 0),
  }
  const rawViewport = record['viewport']
  const viewportRecord =
    rawViewport && typeof rawViewport === 'object' ? (rawViewport as Record<string, unknown>) : {}
  return {
    ok: true,
    x,
    y,
    rect,
    viewport: {
      width: Number(viewportRecord['width'] ?? 0),
      height: Number(viewportRecord['height'] ?? 0),
    },
    tag: typeof record['tag'] === 'string' ? record['tag'] : 'element',
    text: typeof record['text'] === 'string' ? record['text'] : '',
  }
}

/** Real pointer events, for controls that ignore a synthetic el.click(). */
async function dispatchPointerClick(
  connection: CdpConnection,
  to: { x: number; y: number },
  options: { human: Humanizer | null; viewport: { width: number; height: number } },
): Promise<{ moves: number; holdMs: number }> {
  const { human } = options
  let moves = 0
  if (human) {
    // 先走一条弧线到落点：每步一次 mouseMoved，步间 9~26ms，靠近目标时减速。
    const from = approachPoint(to, human.rng, options.viewport)
    for (const step of mousePath(from, to, human.rng)) {
      await connection.send('Input.dispatchMouseEvent', {
        x: step.point.x,
        y: step.point.y,
        type: 'mouseMoved',
        button: 'none',
        buttons: 0,
      })
      moves += 1
      await sleep(step.delayMs)
    }
    await sleep(between(human.rng, 30, 120))
  } else {
    await connection.send('Input.dispatchMouseEvent', {
      ...to,
      type: 'mouseMoved',
      button: 'none',
      buttons: 0,
    })
  }
  await connection.send('Input.dispatchMouseEvent', {
    ...to,
    type: 'mousePressed',
    button: 'left',
    buttons: 1,
    clickCount: 1,
  })
  // 按住不放的时长：原来的实现在同一毫秒内按下又松开，这是最容易被判成脚本的特征之一。
  const hold = human ? holdMs(human.rng) : 0
  await sleep(hold)
  await connection.send('Input.dispatchMouseEvent', {
    ...to,
    type: 'mouseReleased',
    button: 'left',
    buttons: 0,
    clickCount: 1,
  })
  return { moves, holdMs: hold }
}

/** 偏移落点是否真的命中目标元素：命不中就退回中心，宁可不拟人也不能点错。 */
async function pointHitsElement(
  connection: CdpConnection,
  selector: string,
  nth: number,
  point: { x: number; y: number },
): Promise<boolean> {
  try {
    const value = await evaluateExpression(
      connection,
      `(() => {
        const el = ${selectorExpression(selector, nth)};
        if (!el) return false;
        const hit = document.elementFromPoint(${point.x}, ${point.y});
        return Boolean(hit && (hit === el || el.contains(hit)));
      })()`,
      { awaitPromise: false, timeoutMs: 3_000 },
    )
    return value === true
  } catch {
    return false
  }
}

async function clickElement(
  connection: CdpConnection,
  input: { selector: string; nth: number; mode: 'dom' | 'pointer' | 'auto'; human: Humanizer | null },
): Promise<string> {
  const domClick = async (): Promise<string> => {
    const value = await evaluateExpression(
      connection,
      `(() => {
        const el = ${selectorExpression(input.selector, input.nth)};
        if (!el) return { ok: false, error: 'selector matched no element' };
        el.scrollIntoView({ block: 'center', inline: 'center' });
        if (typeof el.click === 'function') el.click();
        else el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        return { ok: true, tag: el.tagName, text: (el.innerText || el.value || '').trim().slice(0, 200) };
      })()`,
      { awaitPromise: false },
    )
    return toStringOutput(value)
  }
  if (input.mode === 'dom') return domClick()
  const box = await pointerBox(connection, input.selector, input.nth)
  if (box.ok) {
    let target = { x: box.x, y: box.y }
    let offset = false
    if (input.human && Number.isFinite(box.rect.left) && Number.isFinite(box.rect.top)) {
      const candidate = clickPointIn(box.rect, input.human.rng)
      if (await pointHitsElement(connection, input.selector, input.nth, candidate)) {
        target = candidate
        offset = true
      }
    }
    const outcome = await dispatchPointerClick(connection, target, {
      human: input.human,
      viewport: box.viewport,
    })
    const humanNote = input.human
      ? `, humanized: ${outcome.moves} move(s), ${outcome.holdMs}ms hold${
          offset ? ', offset inside the element' : ''
        }`
      : ''
    return `Clicked <${box.tag}> with a real pointer event at (${Math.round(target.x)}, ${Math.round(
      target.y,
    )})${humanNote}${box.text ? `: ${box.text}` : ''}.`
  }
  if (input.mode === 'pointer') throw new Error(`pointer click failed: ${box.reason}`)
  const fallback = await domClick()
  return `${fallback} (pointer click not possible: ${box.reason}; used el.click())`
}

async function evaluateObjectRef(
  connection: CdpConnection,
  expression: string,
): Promise<string | null> {
  const response = await connection.send<{ result?: unknown; exceptionDetails?: unknown }>(
    'Runtime.evaluate',
    { expression, returnByValue: false, userGesture: true },
    10_000,
  )
  if (response.exceptionDetails) throw new Error(describeException(response.exceptionDetails))
  const result = response.result
  if (!result || typeof result !== 'object') return null
  const objectId = (result as Record<string, unknown>)['objectId']
  return typeof objectId === 'string' && objectId ? objectId : null
}

/** Resolve upload paths and keep every one of them inside the workspace. */
async function resolveUploadFiles(root: unknown, raw: unknown): Promise<string[]> {
  const list = typeof raw === 'string' ? [raw] : Array.isArray(raw) ? raw : []
  const entries = list.filter((entry): entry is string => typeof entry === 'string' && entry.trim() !== '')
  if (entries.length === 0) {
    throw new Error('upload needs files: a workspace-relative path, or an array of paths')
  }
  if (entries.length > MAX_UPLOAD_FILES) {
    throw new Error(`upload accepts at most ${MAX_UPLOAD_FILES} files per call (got ${entries.length})`)
  }
  if (typeof root !== 'string' || !root.trim()) {
    throw new Error('upload needs the workspace root to resolve relative paths')
  }
  const rootReal = await realpath(root).catch(() => resolve(root))
  const resolved: string[] = []
  for (const entry of entries) {
    const absolute = isAbsolute(entry) ? resolve(entry) : resolve(rootReal, entry)
    const real = await realpath(absolute).catch(() => null)
    if (!real) throw new Error(`upload: "${entry}" does not exist`)
    const rel = relative(rootReal, real)
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
      throw new Error(
        `upload: "${entry}" resolves outside the workspace (${real}). Copy the file into the workspace and pass a path relative to it.`,
      )
    }
    const info = await stat(real).catch(() => null)
    if (!info || !info.isFile()) throw new Error(`upload: "${entry}" is not a file`)
    resolved.push(real)
  }
  return resolved
}

async function uploadFiles(
  connection: CdpConnection,
  input: { selector: string; nth: number; files: string[] },
): Promise<string> {
  const descriptor = await evaluateExpression(
    connection,
    `(() => {
      const el = ${selectorExpression(input.selector, input.nth)};
      if (!el) return { ok: false, error: 'selector matched no element' };
      el.scrollIntoView({ block: 'center' });
      return { ok: true, tag: el.tagName, type: el.type || '', accept: el.accept || '', multiple: !!el.multiple };
    })()`,
    { awaitPromise: false },
  )
  const info = (descriptor && typeof descriptor === 'object' ? descriptor : {}) as Record<string, unknown>
  if (info['ok'] === false) {
    throw new Error(String(info['error'] ?? 'selector matched no element'))
  }
  const tag = String(info['tag'] ?? '').toUpperCase()
  const type = String(info['type'] ?? '').toLowerCase()
  if (tag !== 'INPUT' || type !== 'file') {
    throw new Error(
      `upload needs a file input: "${input.selector}" matched <${tag || '?'} type="${type}">. Point the selector at the <input type="file"> element (it may be visually hidden).`,
    )
  }
  if (input.files.length > 1 && info['multiple'] !== true) {
    throw new Error(
      `upload: "${input.selector}" does not accept multiple files, so only pass one (got ${input.files.length}).`,
    )
  }
  const objectId = await evaluateObjectRef(connection, `(${selectorExpression(input.selector, input.nth)})`)
  if (!objectId) throw new Error(`upload: could not resolve "${input.selector}" to a DOM node`)
  await connection.send('DOM.enable').catch(() => null)
  await connection.send('DOM.setFileInputFiles', { files: input.files, objectId }, 20_000)
  const after = await evaluateExpression(
    connection,
    `(() => {
      const el = ${selectorExpression(input.selector, input.nth)};
      if (!el || !el.files) return null;
      return { count: el.files.length, names: Array.from(el.files).map((file) => file.name).slice(0, 20) };
    })()`,
    { awaitPromise: false },
  )
  const seen = (after && typeof after === 'object' ? after : {}) as Record<string, unknown>
  const names = Array.isArray(seen['names']) ? seen['names'].map((name) => String(name)) : []
  const accept = typeof info['accept'] === 'string' && info['accept'] ? `, accept="${info['accept']}"` : ''
  return `Uploaded ${input.files.length} file(s) into ${input.selector}${accept}. The page now sees ${
    typeof seen['count'] === 'number' ? seen['count'] : input.files.length
  } file(s)${names.length > 0 ? `: ${names.join(', ')}` : ''}.`
}

async function waitFor(
  connection: CdpConnection,
  input: { selector?: string; expression?: string; timeoutMs: number },
): Promise<string> {
  if (!input.selector && !input.expression) {
    throw new Error('wait needs either selector or expression')
  }
  const probe = input.selector
    ? `!!(${selectorExpression(input.selector, 0)})`
    : String(input.expression)
  const deadline = Date.now() + input.timeoutMs
  let lastError = ''
  let attempts = 0
  while (Date.now() < deadline) {
    attempts += 1
    try {
      const value = await evaluateExpression(connection, probe, {
        awaitPromise: false,
        timeoutMs: 2_000,
      })
      if (value) {
        return `Condition met after ${attempts} probe(s): ${input.selector ? `selector "${input.selector}" exists` : `expression returned ${toStringOutput(value)}`}.`
      }
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
    }
    await new Promise<void>((resolvePromise) => setTimeout(resolvePromise, 150))
  }
  throw new Error(
    `wait timed out after ${input.timeoutMs}ms (${attempts} probes).${
      lastError ? ` Last error: ${lastError}` : ''
    }`,
  )
}

function remoteObjectText(value: unknown): string {
  if (!value || typeof value !== 'object') return String(value)
  const record = value as Record<string, unknown>
  if ('value' in record) return typeof record['value'] === 'string' ? record['value'] : toStringOutput(record['value'])
  if (typeof record['unserializableValue'] === 'string') return record['unserializableValue']
  if (typeof record['description'] === 'string') return record['description']
  return String(record['type'] ?? 'unknown')
}

async function collectConsole(
  connection: CdpConnection,
  durationMs: number,
): Promise<string> {
  const events: string[] = []
  const push = (kind: string, text: string): void => {
    const time = new Date().toISOString().slice(11, 23)
    events.push(`${time} ${kind} ${text}`)
    if (events.length > MAX_CONSOLE_EVENTS) events.shift()
  }
  connection.onEvent((method, params) => {
    if (method === 'Runtime.consoleAPICalled') {
      const type = typeof params['type'] === 'string' ? params['type'] : 'log'
      const args = Array.isArray(params['args']) ? params['args'] : []
      push(type, args.map(remoteObjectText).join(' '))
      return
    }
    if (method === 'Runtime.exceptionThrown') {
      push('exception', describeException(params['exceptionDetails']))
      return
    }
    if (method === 'Log.entryAdded') {
      const entry = params['entry']
      if (!entry || typeof entry !== 'object') return
      const record = entry as Record<string, unknown>
      const level = typeof record['level'] === 'string' ? record['level'] : 'log'
      const text = typeof record['text'] === 'string' ? record['text'] : ''
      const url = typeof record['url'] === 'string' ? record['url'] : ''
      push(level, `${text}${url ? ` (${url})` : ''}`)
    }
  })
  await connection.send('Runtime.enable')
  await connection.send('Log.enable')
  await new Promise<void>((resolvePromise) => setTimeout(resolvePromise, durationMs))
  const header = `Listened for ${durationMs}ms. ${events.length} console/exception/log event(s) received (events before attachment are not replayed).`
  return truncate(events.length > 0 ? `${header}\n${events.join('\n')}` : `${header}\n(no console output)`)
}

async function runActionOnce(
  input: AppActionInput,
  port: number,
  target: AppTarget,
): Promise<AppActionOutcome> {
  const connection = await CdpConnection.open(target.webSocketDebuggerUrl)
  // 拟人化只对真实外部站点开：站点看的是行为序列，本地页面（Electron 自己的 UI、
  // 预览服务）被点几下不会被任何平台记成自动化，拟人化只会拖慢验证。
  const human = createHumanizer(
    input.humanize,
    target.url,
    typeof input.seed === 'number' && Number.isFinite(input.seed) ? input.seed : undefined,
  )
  const metadata: Record<string, unknown> = {
    action: input.action,
    port,
    targetId: target.id,
    targetTitle: target.title,
    targetUrl: target.url,
    humanized: human !== null,
  }

  try {
    switch (input.action) {
      case 'evaluate': {
        if (typeof input.expression !== 'string' || !input.expression.trim()) {
          throw new Error('evaluate needs a non-empty expression')
        }
        const value = await evaluateExpression(connection, input.expression, {
          awaitPromise: true,
          timeoutMs: clampInteger(input.timeoutMs, 15_000, 500, 120_000),
        })
        return { output: truncate(toStringOutput(value)), metadata }
      }
      case 'screenshot': {
        const outcome = await screenshot(connection, {
          saveDir: input.saveDir,
          ...(typeof input.label === 'string' ? { label: input.label } : {}),
          quality: clampInteger(input.quality, 72, 10, 100),
          target,
        })
        return { ...outcome, metadata: { ...metadata, ...outcome.metadata } }
      }
      case 'click': {
        if (typeof input.selector !== 'string' || !input.selector.trim()) {
          throw new Error('click needs a CSS selector')
        }
        const mode = typeof input.mode === 'string' ? input.mode.trim().toLowerCase() : 'auto'
        if (mode !== 'dom' && mode !== 'pointer' && mode !== 'auto') {
          throw new Error(`click mode must be dom, pointer or auto (got "${mode}")`)
        }
        const output = await clickElement(connection, {
          selector: input.selector,
          nth: clampInteger(input.nth, 0, 0, 10_000),
          mode,
          human,
        })
        return { output: truncate(output), metadata: { ...metadata, clickMode: mode } }
      }
      case 'upload': {
        if (typeof input.selector !== 'string' || !input.selector.trim()) {
          throw new Error('upload needs the CSS selector of an <input type="file">')
        }
        const files = await resolveUploadFiles(input.root, input.files)
        const output = await uploadFiles(connection, {
          selector: input.selector,
          nth: clampInteger(input.nth, 0, 0, 10_000),
          files,
        })
        return { output, metadata: { ...metadata, uploaded: files.length, files } }
      }
      case 'type': {
        if (typeof input.selector !== 'string' || !input.selector.trim()) {
          throw new Error('type needs a CSS selector')
        }
        if (typeof input.text !== 'string') throw new Error('type needs text')
        const output = await typeText(connection, {
          selector: input.selector,
          nth: clampInteger(input.nth, 0, 0, 10_000),
          text: input.text,
          clear: input.clear === true,
          human,
        })
        return { output, metadata }
      }
      case 'press': {
        if (typeof input.key !== 'string' || !input.key.trim()) throw new Error('press needs key')
        const output = await pressKey(connection, {
          ...(typeof input.selector === 'string' && input.selector.trim()
            ? { selector: input.selector }
            : {}),
          nth: clampInteger(input.nth, 0, 0, 10_000),
          key: input.key.trim(),
          human,
        })
        return { output, metadata }
      }
      case 'wait': {
        const output = await waitFor(connection, {
          ...(typeof input.selector === 'string' && input.selector.trim()
            ? { selector: input.selector }
            : {}),
          ...(typeof input.expression === 'string' && input.expression.trim()
            ? { expression: input.expression }
            : {}),
          timeoutMs: clampInteger(input.timeoutMs, 5_000, 200, 60_000),
        })
        return { output, metadata }
      }
      case 'console': {
        const output = await collectConsole(
          connection,
          clampInteger(input.durationMs, 2_000, 200, 15_000),
        )
        return { output, metadata }
      }
      default:
        throw new Error(`Unknown app action: ${String(input.action)}`)
    }
  } finally {
    connection.close()
  }
}

/**
 * 会改变页面状态的动作。
 *
 * 冷却期只拦这四个：`evaluate` / `wait` / `screenshot` / `console` 放行，因为被拦下来
 * 之后人和模型都得先看清页面到底停在哪一步，把观察也一起关掉只会让人无从下手。
 */
const INTERACTIVE_ACTIONS = new Set(['click', 'type', 'press', 'upload'])

/**
 * 命中风控信号后抛出的错误。
 *
 * 用独立类型而不是普通 Error，调用方才能区分「动作失败了」和「不能再继续了」：
 * `drive_run` 据此把它归成不可重试的失败签名并停下后续步骤，工具层据此要求人工介入。
 */
export class RiskBlockedError extends Error {
  readonly signals: RiskSignal[]
  readonly cooldownUntil: number

  constructor(message: string, signals: RiskSignal[], cooldownUntil: number) {
    super(message)
    this.name = 'RiskBlockedError'
    this.signals = signals
    this.cooldownUntil = cooldownUntil
  }
}

/** 与拟人化共用同一条判据：只有真实外部站点才会被平台当成自动化。 */
function resolveRiskInspection(value: unknown, url: string): boolean {
  if (typeof value === 'boolean') return value
  return isHumanizableTarget(url)
}

function toRiskSnapshot(value: unknown): RiskSnapshot | null {
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  const url = typeof record['url'] === 'string' ? record['url'] : ''
  if (!url) return null
  const strings = (item: unknown): string[] =>
    Array.isArray(item) ? item.filter((entry): entry is string => typeof entry === 'string') : []
  return {
    url,
    title: typeof record['title'] === 'string' ? record['title'] : '',
    text: typeof record['text'] === 'string' ? record['text'] : '',
    frames: strings(record['frames']),
    hits: strings(record['hits']),
    passwordInput: record['passwordInput'] === true,
  }
}

/**
 * 巡检一次页面。
 *
 * 开独立连接而不是复用动作那条：动作可能已经触发导航，原连接会被进程销毁；
 * 巡检要看的是导航之后的新页面。任何失败都当作「没有证据」——拿不到页面状态时
 * 误报会让工具把自己锁死，比漏报更糟。
 */
async function inspectRiskSignals(target: AppTarget): Promise<RiskSignal[]> {
  let connection: CdpConnection | null = null
  try {
    connection = await CdpConnection.open(target.webSocketDebuggerUrl)
    const value = await evaluateExpression(connection, riskProbeExpression(), {
      awaitPromise: false,
      timeoutMs: 5_000,
    })
    const snapshot = toRiskSnapshot(value)
    return snapshot ? detectRiskSignals(snapshot) : []
  } catch {
    return []
  } finally {
    connection?.close()
  }
}

export async function runAppAction(input: AppActionInput): Promise<AppActionOutcome> {
  const port = normalizePort(input.port)
  const targets = await listAppTargets(port)
  const target = pickTarget(targets, {
    ...(typeof input.targetId === 'string' ? { targetId: input.targetId } : {}),
    ...(typeof input.targetTitle === 'string' ? { targetTitle: input.targetTitle } : {}),
    ...(typeof input.targetUrl === 'string' ? { targetUrl: input.targetUrl } : {}),
  })
  const inspectRisk = resolveRiskInspection(input.detectRisk, target.url)
  const interactive = INTERACTIVE_ACTIONS.has(String(input.action))

  if (interactive && !inspectRisk) {
    // 显式关掉检测就是「我知道有风险，继续」，此时也不再受冷却限制。
  } else if (interactive) {
    const active = riskCooldown(port)
    if (active) {
      throw new RiskBlockedError(
        `[风控退避中] 这个窗口（端口 ${port}）此前命中 ${active.ids.join(', ')}，` +
          `还需等待约 ${formatCooldownRemaining(active.remainingMs)}。` +
          `请先在浏览器窗口里人工完成验证；确认已恢复后可用 detectRisk:false 继续，` +
          `或重启该账号窗口复位。`,
        [],
        active.until,
      )
    }
    // 动作前先巡检一次：验证框经常是**上一次**动作触发后留下的，动作后才发现
    // 意味着这一下点击已经发出去了——平台看到的正是「已经弹出验证还在点」。
    // 拿不到页面状态时（导航中、连接失败）巡检返回空，按下限处理为放行。
    const before = blockedSignals(await inspectRiskSignals(target))
    if (before.length > 0) {
      const until = noteRiskBlock(port, before)
      throw new RiskBlockedError(
        `[风控拦截] 本次动作没有发送：页面上已有验证证据（${describeRiskSignals(before)}）。` +
          `这个窗口（端口 ${port}）已进入 ${formatCooldownRemaining(RISK_COOLDOWN_MS)} 冷却。` +
          `请人工完成验证后再继续；在验证框上反复点击只会抬高风控等级。`,
        before,
        until,
      )
    }
  }

  const outcome = await runActionOnce(input, port, target)
  if (!inspectRisk) return outcome

  const signals = await inspectRiskSignals(target)
  if (signals.length === 0) return outcome

  const blocked = blockedSignals(signals)
  const summary = describeRiskSignals(signals)
  const metadata = { ...outcome.metadata, riskSignals: signals }

  if (blocked.length > 0) {
    // 命中的就记冷却：即使是只读动作发现的，也说明这个窗口现在不能再交互了。
    const until = noteRiskBlock(port, blocked)
    const cooldown = formatCooldownRemaining(RISK_COOLDOWN_MS)
    if (interactive) {
      throw new RiskBlockedError(
        `[风控拦截] ${summary}。已停止对这个窗口（端口 ${port}）的自动化，冷却 ${cooldown}。` +
          `请人工在窗口里完成验证；验证通过前继续重试只会让风险更高。`,
        blocked,
        until,
      )
    }
    return {
      ...outcome,
      metadata,
      output: `${outcome.output}\n\n[风控拦截] ${summary}。该窗口已进入 ${cooldown} 冷却，期间点击 / 输入会被拒绝，只读动作仍可用。`,
    }
  }

  return { ...outcome, metadata, output: `${outcome.output}\n\n[风控提示] ${summary}` }
}
