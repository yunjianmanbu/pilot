// macOS「登录窗口会话代理」的服务端 —— 随 Pilot 自己一起跑，不是独立程序。
//
// LaunchAgent（`/Library/LaunchAgents/com.pilot.agent.sessionproxy.plist`，见
// `plugins/mac-session-proxy.ts`）用 Pilot 自己的可执行文件加 `--session-proxy` 启动，
// 同一份代码因此在两个会话里各起一个实例：
// - 登录窗口会话（root，锁屏 / 停在登录窗口时才有）：socket 后缀 loginwindow；
// - 用户会话（Aqua，正常登录后）：socket 后缀 aqua。
// 入口在 `index.ts` 最前面看到 `--session-proxy` 就只调 `runSessionProxyMode()`：
// 不建窗口、不抢单实例锁、不碰 store。
//
// 协议是一行 JSON 一问一答（客户端见 `plugins/mac-session-proxy.ts`）：
//   {"cmd":"ping","token":"…"}                                  → {ok, version, session, uid, pid}
//   {"cmd":"status","token":"…"}                                → {ok, session, locked, axTrusted, …}
//   {"cmd":"capture","token":"…","maxWidth":1280,"quality":60}  → {ok, jpeg(base64), width, height, screenWidth, screenHeight, scaleFactor, session}
//   {"cmd":"input","token":"…","plan":{…}}                      → {ok}
// plan 与 `plugins/host-desktop-mac.ts` 的 MacInputPlan 同形。
//
// 鉴权：socket 文件 0666（root 会话的 socket 要让普通用户进程连得上），每条请求要带
// token。token 在安装时由 root 生成、写到 `/Library/Application Support/Pilot/session-proxy.token`
// （0600、属主是控制台用户），别的本地账户读不到。
import { execFile } from 'node:child_process'
import { chmod, unlink } from 'node:fs/promises'
import { createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MAC_INPUT_SCRIPT, type MacInputPlan } from './plugins/host-desktop-mac'
import {
  proxySocketPath,
  readProxyToken,
  type ProxySession,
} from './plugins/mac-session-proxy'

export const PROXY_MODE_VERSION = '1.0.0'
/** 单条请求的 JSON 上限。 */
const MAX_REQUEST_CHARS = 512 * 1024

function currentSession(): ProxySession {
  return (process.getuid?.() ?? 1) === 0 ? 'loginwindow' : 'aqua'
}

function runFile(
  command: string,
  args: string[],
  timeoutMs: number,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(command, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      const code =
        error && typeof (error as { code?: unknown }).code === 'number'
          ? ((error as { code: number }).code)
          : error
            ? 1
            : 0
      resolve({ code, stdout: String(stdout), stderr: String(stderr) })
    })
  })
}

/** `ioreg -n Root -d1` 文本里是否写着屏幕已锁定（与宿主同一判据）。 */
export function lockedFromIoreg(stdout: string): boolean {
  return /"CGSSessionScreenIsLocked"\s*=\s*(?:Yes|true)/.test(stdout)
}

export interface ProxyDeps {
  session: () => ProxySession
  capture: (maxWidth: number, quality: number) => Promise<Record<string, unknown>>
  input: (plan: MacInputPlan) => Promise<void>
  /** 期望的 token；null 表示读不到 token 文件（此时拒绝所有请求，不开放 socket）。 */
  token: () => Promise<string | null>
  locked?: () => Promise<boolean>
}

function positiveInt(value: unknown, fallback: number): number {
  const number = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(number) || number <= 0) return fallback
  return Math.round(number)
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

/** 处理一条已解析的请求。纯逻辑，便于单测（不碰 Electron）。 */
export async function dispatchProxyRequest(
  request: Record<string, unknown>,
  deps: ProxyDeps,
): Promise<Record<string, unknown>> {
  const expected = await deps.token()
  if (expected === null) {
    return { ok: false, error: '登录窗口会话代理拒绝：本机没有 token 文件，请在「本机权限与授权」里重新安装' }
  }
  if (request['token'] !== expected) {
    return { ok: false, error: '登录窗口会话代理拒绝：token 不对' }
  }
  const cmd = typeof request['cmd'] === 'string' ? request['cmd'] : ''
  if (cmd === 'ping') {
    return {
      ok: true,
      version: PROXY_MODE_VERSION,
      session: deps.session(),
      uid: process.getuid?.() ?? -1,
      pid: process.pid,
    }
  }
  if (cmd === 'status') {
    return {
      ok: true,
      version: PROXY_MODE_VERSION,
      session: deps.session(),
      locked: deps.locked ? await deps.locked() : false,
    }
  }
  if (cmd === 'capture') {
    try {
      const reply = await deps.capture(
        clamp(positiveInt(request['maxWidth'], 1280), 320, 4096),
        clamp(positiveInt(request['quality'], 60), 10, 100),
      )
      return { ...reply, ok: true, session: deps.session() }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }
  if (cmd === 'input') {
    const plan = request['plan'] as MacInputPlan | undefined
    if (!plan || typeof plan !== 'object') return { ok: false, error: 'input 需要 plan' }
    if (plan.kind === 'paste') {
      return { ok: false, error: '锁屏或登录窗口里输入不了剪贴板文字：请只用英文、数字和符号' }
    }
    try {
      await deps.input(plan)
      return { ok: true }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }
  return { ok: false, error: `不认识的命令 ${cmd}` }
}

function writeLine(socket: Socket, object: Record<string, unknown>): void {
  try {
    socket.end(`${JSON.stringify(object)}\n`)
  } catch {
    socket.destroy()
  }
}

/** 起本机 socket 服务（测试里传临时目录 / Windows 命名管道路径）。 */
export function startSessionProxyServer(
  deps: ProxyDeps,
  socketPath: string,
): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = createServer((socket) => {
      socket.setEncoding('utf8')
      let buffer = ''
      let handled = false
      socket.on('error', () => undefined)
      socket.on('data', (chunk: string) => {
        if (handled) return
        buffer += chunk
        if (buffer.length > MAX_REQUEST_CHARS) {
          handled = true
          writeLine(socket, { ok: false, error: '请求过大' })
          return
        }
        const newline = buffer.indexOf('\n')
        if (newline < 0) return
        handled = true
        const line = buffer.slice(0, newline).trim()
        let parsed: unknown = null
        try {
          parsed = JSON.parse(line)
        } catch {
          writeLine(socket, { ok: false, error: '请求不是一行 JSON' })
          return
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          writeLine(socket, { ok: false, error: '请求格式不对' })
          return
        }
        void dispatchProxyRequest(parsed as Record<string, unknown>, deps)
          .then((reply) => writeLine(socket, reply))
          .catch((error: unknown) =>
            writeLine(socket, { ok: false, error: error instanceof Error ? error.message : String(error) }),
          )
      })
    })
    server.on('error', reject)
    // Unix socket 先删旧的；Windows 命名管道不用管。
    const prepare = process.platform === 'win32' ? Promise.resolve() : unlink(socketPath).catch(() => undefined)
    void prepare.then(() => {
      server.listen(socketPath, () => {
        if (process.platform !== 'win32') {
          void chmod(socketPath, 0o666).catch(() => undefined)
        }
        resolve(server)
      })
    })
  })
}

/** 读 token：默认就是安装时生成的那份（客户端也用同一个路径）。 */
export { readProxyToken }

// ---------------------------------------------------------------------------
// 代理进程本体（Electron 主进程里的 --session-proxy 模式）
// ---------------------------------------------------------------------------

type NativeImage = Awaited<ReturnType<typeof import('electron').nativeImage.createFromBuffer>>

async function captureWithDesktopCapturer(
  electron: typeof import('electron'),
  maxWidth: number,
  quality: number,
): Promise<Record<string, unknown>> {
  const display = electron.screen.getPrimaryDisplay()
  const scale = display.scaleFactor || 1
  const screenWidth = Math.max(1, Math.round(display.size.width))
  const screenHeight = Math.max(1, Math.round(display.size.height))
  const fullWidth = Math.max(1, Math.round(screenWidth * scale))
  const fullHeight = Math.max(1, Math.round(screenHeight * scale))
  const width = Math.min(maxWidth, fullWidth)
  const height = Math.max(1, Math.round((fullHeight * width) / fullWidth))
  const sources = await electron.desktopCapturer.getSources({
    types: ['screen'],
    thumbnailSize: { width, height },
    fetchWindowIcons: false,
  })
  const source = sources.find((item) => item.display_id === String(display.id)) ?? sources[0]
  if (!source || source.thumbnail.isEmpty()) throw new Error('desktopCapturer 没有返回可用的屏幕源')
  let image = source.thumbnail
  const size = image.getSize()
  if (size.width <= 0 || size.height <= 0) throw new Error('desktopCapturer 返回了空缩略图')
  if (size.width > width) image = image.resize({ width })
  const jpeg = image.toJPEG(quality)
  if (!jpeg || jpeg.length === 0) throw new Error('JPEG 编码结果为空')
  const finalSize = image.getSize()
  return {
    jpeg: Buffer.from(jpeg).toString('base64'),
    width: finalSize.width,
    height: finalSize.height,
    screenWidth,
    screenHeight,
    scaleFactor: scale,
  }
}

async function captureWithScreencapture(
  electron: typeof import('electron'),
  maxWidth: number,
  quality: number,
): Promise<Record<string, unknown>> {
  const file = join(tmpdir(), `pilot-session-proxy-${process.pid}-${Date.now()}.jpg`)
  const result = await runFile('/usr/sbin/screencapture', ['-x', '-m', '-t', 'jpg', file], 8_000)
  if (result.code !== 0) {
    throw new Error(result.stderr.trim() || `screencapture 退出码 ${result.code}`)
  }
  try {
    const image = electron.nativeImage.createFromPath(file)
    if (image.isEmpty()) throw new Error('screencapture 生成的文件读不出画面')
    const display = electron.screen.getPrimaryDisplay()
    const scale = display.scaleFactor || 1
    const size = image.getSize()
    const resized = size.width > maxWidth ? image.resize({ width: maxWidth }) : image
    const jpeg = resized.toJPEG(quality)
    if (!jpeg || jpeg.length === 0) throw new Error('JPEG 编码结果为空')
    const finalSize = resized.getSize()
    return {
      jpeg: Buffer.from(jpeg).toString('base64'),
      width: finalSize.width,
      height: finalSize.height,
      screenWidth: Math.max(1, Math.round(display.size.width)),
      screenHeight: Math.max(1, Math.round(display.size.height)),
      scaleFactor: scale,
    }
  } finally {
    void unlink(file).catch(() => undefined)
  }
}

/**
 * 抓一帧：先 Electron 的 desktopCapturer，锁屏时它可能拿不到源，再退到系统自带的
 * screencapture（root 在登录窗口会话里跑时两者都可能拿到登录窗口画面）。
 */
async function captureFrame(
  electron: typeof import('electron'),
  maxWidth: number,
  quality: number,
): Promise<Record<string, unknown>> {
  let firstError: Error | null = null
  try {
    return await captureWithDesktopCapturer(electron, maxWidth, quality)
  } catch (error) {
    firstError = error instanceof Error ? error : new Error(String(error))
  }
  try {
    return await captureWithScreencapture(electron, maxWidth, quality)
  } catch (error) {
    const second = error instanceof Error ? error.message : String(error)
    throw new Error(
      `抓不到画面：desktopCapturer（${firstError?.message ?? '失败'}）与 screencapture（${second}）都没有拿到图像`,
    )
  }
}

async function injectPlan(plan: MacInputPlan): Promise<void> {
  const result = await runFile(
    '/usr/bin/osascript',
    ['-l', 'JavaScript', '-e', MAC_INPUT_SCRIPT, JSON.stringify(plan)],
    8_000,
  )
  if (result.code !== 0) throw new Error(result.stderr.trim() || 'osascript 注入失败')
}

async function screenLockedFromIoreg(): Promise<boolean> {
  const result = await runFile('/usr/sbin/ioreg', ['-n', 'Root', '-d1'], 4_000).catch(() => null)
  return result ? lockedFromIoreg(result.stdout) : false
}

/**
 * 以 `--session-proxy` 启动的入口：起本机 socket 服务后一直活着。由 `index.ts` 在
 * 最前面调用，不会走到正常的窗口/单实例/存储初始化。
 */
export async function runSessionProxyMode(): Promise<void> {
  const electron = await import('electron')
  const { app } = electron
  if (process.platform !== 'darwin') {
    console.error('[session-proxy] 只有 macOS 需要登录窗口会话代理')
    app.exit(1)
    return
  }
  const session = currentSession()
  // 代理不需要用户数据，别在 /var/root 或用户目录里留一份 profile。
  app.setPath('userData', join(tmpdir(), `pilot-session-proxy-${session}`))
  app.dock?.hide()
  await app.whenReady()
  const dir = process.env['PILOT_SESSION_PROXY_SOCKET_DIR'] || '/var/run'
  const socketPath = proxySocketPath(session, dir)
  const deps: ProxyDeps = {
    session: () => session,
    capture: (maxWidth, quality) => captureFrame(electron, maxWidth, quality),
    input: injectPlan,
    token: () => readProxyToken(),
    locked: screenLockedFromIoreg,
  }
  const server = await startSessionProxyServer(deps, socketPath)
  console.log(`[session-proxy] ${PROXY_MODE_VERSION} session=${session} uid=${process.getuid?.() ?? -1} listening ${socketPath}`)
  // 没有窗口也要让进程常驻：socket server 本身会持有事件循环，这里再加一层保险。
  setInterval(() => undefined, 1 << 30)
  app.on('window-all-closed', () => undefined)
  void server
}
