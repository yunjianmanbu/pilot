// macOS「登录窗口会话代理」的宿主侧客户端与安装器（随 Pilot 自己一起，不是独立程序）。
//
// 锁屏 / 停在登录窗口时，屏幕归 loginwindow 的登录窗口会话所有：用户会话（Aqua）
// 里的 Pilot 抓不到画面，CGEvent 也进不了登录窗口的密码框。ToDesk 的做法是往
// `/Library/LaunchAgents` 放一个 `LimitLoadToSessionType = [LoginWindow, Aqua]` 的
// LaunchAgent（mac-mini 上实测见 `com.youqu.todesk.session.plist`），让同一个程序
// 同时跑在两个会话里：登录窗口会话里的那个实例是 root，能抓登录窗口的画面、也能
// 把按键送进登录窗口。
//
// 这里不做单独的代理程序：LaunchAgent 直接启动 Pilot 自己的可执行文件，参数带
// `--session-proxy`，主进程入口看到它就不建窗口、不抢单实例锁，只在
// `src/main/session-proxy-mode.ts` 里提供本机 socket 服务。本文件是它的客户端：
// - 抓屏与输入都走 unix socket，一行 JSON 一问一答；
// - 安装 = 写 LaunchAgent plist + `launchctl load -w`，要管理员权限，所以走
//   `osascript ... with administrator privileges`（那台 mac 的屏幕上会弹密码框）；
// - 状态探测给「手机连接 → 本机权限与授权」那一行用。
//
// 本文件不 import electron：它会被单测在 node 里直接加载；Electron 路径按需动态 import。
import { execFile } from 'node:child_process'
import { access, readFile, writeFile, rm } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

/** LaunchAgent 的 Label，同时也是 plist 文件名与 launchctl 里的服务名。 */
export const PROXY_LABEL = 'com.pilot.agent.sessionproxy'
export const PROXY_PLIST_PATH = '/Library/LaunchAgents/com.pilot.agent.sessionproxy.plist'
export const PROXY_LOG_PATH = '/var/log/pilot-session-proxy.log'
export const PROXY_SOCKET_DIR = '/var/run'
/** root 安装时生成的共享 token：只有控制台用户能读（0600），socket 上的每个请求都要带它。 */
export const PROXY_TOKEN_PATH = '/Library/Application Support/Pilot/session-proxy.token'
/** 传给 Pilot 可执行文件的模式开关：带它启动就只跑会话代理，不开窗口。 */
export const PROXY_MODE_FLAG = '--session-proxy'

/** 两个会话各一个 socket 后缀，与 `session-proxy-mode.ts` 里的 socketPath 对应。 */
export type ProxySession = 'loginwindow' | 'aqua'
export const PROXY_SESSIONS: readonly ProxySession[] = ['loginwindow', 'aqua']

/** 单条回复的 JSON 上限：32MB，远大于 700K 字符的单帧预算，只是防止对端失控。 */
export const PROXY_MAX_REPLY_CHARS = 32 * 1024 * 1024

export function proxySocketPath(session: ProxySession, dir: string = PROXY_SOCKET_DIR): string {
  return `${dir.replace(/\/+$/, '')}/com.pilot.agent.sessionproxy.${session}.sock`
}

function escapeXml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

export interface ProxyProgram {
  execPath: string
  args: string[]
  workingDir: string
}

/**
 * LaunchAgent 要启动的那条命令：就是当前这个 Pilot 可执行文件本身。
 * 打包版直接指 `.app/Contents/MacOS/…`；从源码跑（`electron .`）时还要带上 app 目录，
 * 否则裸 Electron 启动后没有 app 入口。两个开关是 root 运行必需的（Chromium 拒绝
 * 带沙箱以 root 启动）与登录窗口会话里不需要 GPU 最小化风险。
 */
export function buildProxyProgram(input: {
  execPath: string
  packaged: boolean
  appPath: string
}): ProxyProgram {
  const args = [input.execPath]
  if (!input.packaged) args.push(input.appPath)
  args.push(PROXY_MODE_FLAG, '--no-sandbox', '--disable-gpu')
  return {
    execPath: input.execPath,
    args,
    workingDir: input.packaged ? dirname(input.execPath) : input.appPath,
  }
}

/** 当前进程对应的代理启动命令（需要 Electron 的 app；单测环境里返回 null）。 */
export async function currentProxyProgram(): Promise<ProxyProgram | null> {
  try {
    const electron = (await import('electron')) as unknown as {
      app?: { isPackaged?: boolean; getAppPath?: () => string }
    }
    const app = electron.app
    if (!app?.getAppPath) return null
    return buildProxyProgram({
      execPath: process.execPath,
      packaged: app.isPackaged === true,
      appPath: app.getAppPath?.() ?? process.cwd(),
    })
  } catch {
    return null
  }
}

/**
 * LaunchAgent 的 plist。字段照 ToDesk 那份可用的抄：`LimitLoadToSessionType` 同时列
 * LoginWindow 与 Aqua，`ProcessType=Interactive`，`KeepAlive`。
 */
export function proxyPlistXml(
  program: ProxyProgram,
  options: { label?: string; logPath?: string; socketDir?: string } = {},
): string {
  const label = options.label ?? PROXY_LABEL
  const logPath = options.logPath ?? PROXY_LOG_PATH
  const programArguments = program.args.map((arg) => `\t\t<string>${escapeXml(arg)}</string>`).join('\n')
  const socketDir = options.socketDir
    ? `\t<key>EnvironmentVariables</key>\n\t<dict>\n\t\t<key>PILOT_SESSION_PROXY_SOCKET_DIR</key>\n\t\t<string>${escapeXml(options.socketDir)}</string>\n\t</dict>\n`
    : ''
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>${escapeXml(label)}</string>
	<key>ProgramArguments</key>
	<array>
${programArguments}
	</array>
	<key>LimitLoadToSessionType</key>
	<array>
		<string>LoginWindow</string>
		<string>Aqua</string>
	</array>
	<key>RunAtLoad</key>
	<true/>
	<key>KeepAlive</key>
	<true/>
	<key>ProcessType</key>
	<string>Interactive</string>
	<key>ThrottleInterval</key>
	<integer>5</integer>
	<key>ExitTimeOut</key>
	<integer>5</integer>
	<key>WorkingDirectory</key>
	<string>${escapeXml(program.workingDir)}</string>
	<key>StandardOutPath</key>
	<string>${escapeXml(logPath)}</string>
	<key>StandardErrorPath</key>
	<string>${escapeXml(logPath)}</string>
${socketDir}</dict>
</plist>
`
}

// ---------------------------------------------------------------------------
// socket 协议
// ---------------------------------------------------------------------------

export interface ProxyReply {
  ok?: unknown
  error?: unknown
  [key: string]: unknown
}

/** 从已收到的缓冲里解出第一条回复；还没收到完整一行时返回 null。 */
export function parseProxyLine(buffer: string): ProxyReply | null {
  const index = buffer.indexOf('\n')
  if (index < 0) return null
  const line = buffer.slice(0, index).trim()
  if (!line) return null
  try {
    const parsed: unknown = JSON.parse(line)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return parsed as ProxyReply
  } catch {
    return null
  }
}

export interface ProxyRequestOptions {
  timeoutMs?: number
  /** token 文件位置，默认 `/Library/Application Support/Pilot/session-proxy.token`。 */
  tokenPath?: string
}

/** 读 token 文件；读不到返回 null。 */
export async function readProxyToken(path: string = PROXY_TOKEN_PATH): Promise<string | null> {
  try {
    const token = (await readFile(path, 'utf8')).trim()
    return token || null
  } catch {
    return null
  }
}

/**
 * 往代理的 socket 发一条请求并等一行回复。`socketPath` 原样传给 net，测试里可以给
 * Windows 的命名管道路径（`\\.\pipe\...`）。请求会自动带上 token 文件里的共享密钥。
 */
export function proxyRequest(
  socketPath: string,
  payload: Record<string, unknown>,
  options: ProxyRequestOptions = {},
): Promise<ProxyReply> {
  return new Promise((resolve, reject) => {
    let settled = false
    let buffer = ''
    const socket = createConnection(socketPath)
    const finish = (error: Error | null, reply?: ProxyReply): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      if (error) reject(error)
      else resolve(reply ?? {})
    }
    const timer = setTimeout(() => finish(new Error('登录窗口会话代理响应超时')), options.timeoutMs ?? 4_000)
    socket.setEncoding('utf8')
    socket.on('error', (error) =>
      finish(new Error(`连不上登录窗口会话代理：${error.message}`)),
    )
    socket.on('connect', () => {
      void readProxyToken(options.tokenPath).then((token) => {
        if (settled) return
        const body = token && payload['token'] === undefined ? { ...payload, token } : payload
        try {
          socket.write(`${JSON.stringify(body)}\n`)
        } catch (error) {
          finish(error instanceof Error ? error : new Error(String(error)))
        }
      })
    })
    socket.on('data', (chunk: string) => {
      buffer += chunk
      if (buffer.length > PROXY_MAX_REPLY_CHARS) {
        finish(new Error('登录窗口会话代理回复过大'))
        return
      }
      const reply = parseProxyLine(buffer)
      if (reply) finish(null, reply)
    })
    socket.on('end', () => finish(new Error('登录窗口会话代理没有返回内容')))
    socket.on('close', () => finish(new Error('登录窗口会话代理没有返回内容')))
  })
}

export async function proxyPing(
  socketPath: string,
  options: ProxyRequestOptions = {},
): Promise<ProxyReply | null> {
  try {
    const reply = await proxyRequest(socketPath, { cmd: 'ping' }, { timeoutMs: 1_200, ...options })
    return reply.ok === true ? reply : null
  } catch {
    return null
  }
}

export interface ProxyCapture {
  jpeg: Buffer
  width: number
  height: number
  screenWidth: number
  screenHeight: number
  scaleFactor: number
  /** 这一帧是哪个会话里的实例给的（loginwindow / aqua）。 */
  session: string
}

function positiveInt(value: unknown, fallback: number): number {
  const number = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(number) || number <= 0) return fallback
  return Math.round(number)
}

/** 把 `capture` 的回复解成一帧；失败、缺字段或不是 base64 时抛带原因的错。 */
export function parseProxyCapture(reply: ProxyReply): ProxyCapture {
  if (reply.ok !== true) {
    throw new Error(typeof reply.error === 'string' ? reply.error : '登录窗口会话代理抓屏失败')
  }
  const jpeg = typeof reply.jpeg === 'string' ? Buffer.from(reply.jpeg, 'base64') : Buffer.alloc(0)
  if (jpeg.length === 0) throw new Error('登录窗口会话代理没有返回画面数据')
  return {
    jpeg,
    width: positiveInt(reply.width, 0),
    height: positiveInt(reply.height, 0),
    screenWidth: positiveInt(reply.screenWidth, 0),
    screenHeight: positiveInt(reply.screenHeight, 0),
    scaleFactor: Number(reply.scaleFactor) > 0 ? Number(reply.scaleFactor) : 1,
    session: typeof reply.session === 'string' ? reply.session : '',
  }
}

export interface ProxyCallOptions {
  /** 默认 /var/run；单测可换成临时目录。 */
  socketDir?: string
  /** 先试哪个会话，默认 loginwindow → aqua。 */
  sessions?: readonly ProxySession[]
  timeoutMs?: number
  tokenPath?: string
}

/**
 * 经登录窗口会话代理抓一帧。锁屏时只有 loginwindow 会话里的实例能出图；未锁屏时
 * 它可能没在跑，aqua 会话的实例也行。都拿不到返回 null（由调用方出诊断提示）。
 */
export async function captureViaSessionProxy(
  maxWidth: number,
  quality: number,
  options: ProxyCallOptions = {},
): Promise<ProxyCapture | null> {
  for (const session of options.sessions ?? PROXY_SESSIONS) {
    const socket = proxySocketPath(session, options.socketDir)
    try {
      const reply = await proxyRequest(
        socket,
        { cmd: 'capture', maxWidth, quality },
        { timeoutMs: options.timeoutMs ?? 3_000, ...(options.tokenPath ? { tokenPath: options.tokenPath } : {}) },
      )
      return parseProxyCapture(reply)
    } catch {
      // 换下一个会话的 socket。
    }
  }
  return null
}

/** 经登录窗口会话代理注入一次输入（plan 与 host-desktop-mac.ts 的 MacInputPlan 同形）。 */
export async function inputViaSessionProxy(
  plan: Record<string, unknown>,
  options: ProxyCallOptions = {},
): Promise<{ session: ProxySession }> {
  let lastError: Error | null = null
  for (const session of options.sessions ?? PROXY_SESSIONS) {
    const socket = proxySocketPath(session, options.socketDir)
    try {
      const reply = await proxyRequest(
        socket,
        { cmd: 'input', plan: structuredClone(plan) },
        { timeoutMs: options.timeoutMs ?? 3_000, ...(options.tokenPath ? { tokenPath: options.tokenPath } : {}) },
      )
      if (reply.ok === true) return { session }
      lastError = new Error(typeof reply.error === 'string' ? reply.error : '登录窗口会话代理注入失败')
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error))
    }
  }
  throw lastError ?? new Error('登录窗口会话代理没有应答')
}

// ---------------------------------------------------------------------------
// 状态与安装
// ---------------------------------------------------------------------------

export type SessionProxyState = 'ready' | 'missing' | 'stopped' | 'unsupported'

export interface SessionProxyStatus {
  platform: NodeJS.Platform
  supported: boolean
  /** LaunchAgent plist 是否已落盘。 */
  installed: boolean
  /** 每个会话的 socket 是否能应答 ping。 */
  sockets: Partial<Record<ProxySession, boolean>>
  state: SessionProxyState
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

export interface ProxyStatusOptions {
  platform?: NodeJS.Platform
  plistPath?: string
  socketDir?: string
  tokenPath?: string
  /** 测试注入：探测某个会话的 socket 是否能应答。 */
  probe?: (socketPath: string) => Promise<boolean>
}

export async function sessionProxyStatus(options: ProxyStatusOptions = {}): Promise<SessionProxyStatus> {
  const platform = options.platform ?? process.platform
  if (platform !== 'darwin') {
    return { platform, supported: false, installed: false, sockets: {}, state: 'unsupported' }
  }
  const plistPath = options.plistPath ?? PROXY_PLIST_PATH
  const probe =
    options.probe ??
    (async (socketPath: string) =>
      (await proxyPing(socketPath, options.tokenPath ? { tokenPath: options.tokenPath } : {})) !== null)
  const installed = await fileExists(plistPath)
  const sockets: Partial<Record<ProxySession, boolean>> = {}
  for (const session of PROXY_SESSIONS) {
    sockets[session] = await probe(proxySocketPath(session, options.socketDir))
  }
  const answering = PROXY_SESSIONS.some((session) => sockets[session] === true)
  const state: SessionProxyState = !installed ? 'missing' : answering ? 'ready' : 'stopped'
  return { platform, supported: true, installed, sockets, state }
}

const shellQuote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`

/**
 * 安装脚本（以 root 身份跑）：写 LaunchAgent plist 并重新 load。不做编译、不装额外
 * 程序 —— ProgramArguments 就是当前 Pilot 可执行文件加 `--session-proxy`。
 */
export function proxyInstallScript(
  program: ProxyProgram,
  options: { plistPath?: string; logPath?: string; label?: string; tokenPath?: string } = {},
): string {
  const plistPath = options.plistPath ?? PROXY_PLIST_PATH
  const logPath = options.logPath ?? PROXY_LOG_PATH
  const label = options.label ?? PROXY_LABEL
  const tokenPath = options.tokenPath ?? PROXY_TOKEN_PATH
  const plist = proxyPlistXml(program, { logPath, label })
  return [
    '#!/bin/sh',
    'set -e',
    `PLIST=${shellQuote(plistPath)}`,
    `LABEL=${shellQuote(label)}`,
    'mkdir -p "$(dirname "$PLIST")"',
    `cat > "$PLIST" <<'PILOT_SESSION_PROXY_PLIST'`,
    plist.replace(/\n$/, ''),
    'PILOT_SESSION_PROXY_PLIST',
    'chown root:wheel "$PLIST"',
    'chmod 644 "$PLIST"',
    // 共享 token：首次安装时生成，交给控制台用户（0600），宿主侧凭它连 socket。
    `TOKEN=${shellQuote(tokenPath)}`,
    'mkdir -p "$(dirname "$TOKEN")"',
    'if [ ! -s "$TOKEN" ]; then',
    '  (umask 077; /usr/bin/od -An -tx1 -N24 /dev/urandom | /usr/bin/tr -d " \\n" > "$TOKEN")',
    'fi',
    'CONSOLE_UID=$(stat -f%u /dev/console 2>/dev/null || echo 0)',
    'CONSOLE_GID=$(stat -f%g /dev/console 2>/dev/null || echo 0)',
    'if [ "$CONSOLE_UID" != "0" ]; then chown "$CONSOLE_UID:$CONSOLE_GID" "$TOKEN"; fi',
    'chmod 600 "$TOKEN"',
    // 旧实例先退掉：launchctl 老语法认不出时忽略，后面 load -w 会覆盖。
    'launchctl unload -w "$PLIST" >/dev/null 2>&1 || true',
    'launchctl load -w -F "$PLIST"',
    // 已经解锁时会话里马上起一个 Aqua 实例；登录窗口会话的实例在锁屏/登录窗口出现时由 launchd 拉起。
    'CONSOLE_UID=$(stat -f%u /dev/console 2>/dev/null || echo 0)',
    'launchctl kickstart -k "gui/$CONSOLE_UID/$LABEL" >/dev/null 2>&1 || true',
    'echo "PILOT_SESSION_PROXY_INSTALLED"',
    'exit 0',
  ].join('\n').concat('\n')
}

/** 卸载脚本（root）：卸下服务、删 plist、清掉两个 socket。 */
export function proxyUninstallScript(
  options: { plistPath?: string; socketDir?: string; tokenPath?: string } = {},
): string {
  const plistPath = options.plistPath ?? PROXY_PLIST_PATH
  const socketDir = options.socketDir
  const tokenPath = options.tokenPath ?? PROXY_TOKEN_PATH
  // 任意角色的旧实例都要退：unload 会按 Label 找所有会话里的实例。
  return [
    '#!/bin/sh',
    `PLIST=${shellQuote(plistPath)}`,
    `LABEL=${shellQuote(PROXY_LABEL)}`,
    'if [ -f "$PLIST" ]; then',
    '  launchctl unload -w "$PLIST" >/dev/null 2>&1 || true',
    'fi',
    'launchctl remove "$LABEL" >/dev/null 2>&1 || true',
    'rm -f "$PLIST"',
    `rm -f ${shellQuote(tokenPath)}`,
    `rm -f ${shellQuote(proxySocketPath('loginwindow', socketDir))} ${shellQuote(proxySocketPath('aqua', socketDir))}`,
    'echo "PILOT_SESSION_PROXY_UNINSTALLED"',
    'exit 0',
  ].join('\n').concat('\n')
}

/** 用管理员权限跑一条 shell 命令的 AppleScript（那台 mac 的屏幕上会弹管理员密码框）。 */
export function adminAppleScript(command: string): string {
  return `do shell script (quoted form of ${JSON.stringify(command)}) with administrator privileges`
}

function runFile(
  command: string,
  args: string[],
  timeoutMs: number,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(command, args, { timeout: timeoutMs, windowsHide: true }, (error, stdout, stderr) => {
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

export interface ProxyRunOptions {
  platform?: NodeJS.Platform
  /** 测试注入：换掉 osascript 的执行。 */
  run?: (command: string, args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>
}

async function runAdminScript(script: string, options: ProxyRunOptions): Promise<{ ok: boolean; message: string }> {
  const platform = options.platform ?? process.platform
  if (platform !== 'darwin') {
    return { ok: false, message: '登录窗口会话代理只有 macOS 需要安装' }
  }
  const file = join(tmpdir(), `pilot-session-proxy-${Date.now()}.sh`)
  await writeFile(file, script, { encoding: 'utf8', mode: 0o700 })
  try {
    const run = options.run ?? ((command: string, args: string[]) => runFile(command, args, 300_000))
    const result = await run('osascript', ['-e', adminAppleScript(`/bin/sh ${file}`)])
    if (result.code === 0) return { ok: true, message: result.stdout.trim() }
    const detail = (result.stderr || result.stdout || '').trim()
    if (/User canceled|-128/i.test(detail)) {
      return { ok: false, message: '已取消安装：需要在弹出的管理员密码框里输入这台 mac 的管理员密码' }
    }
    return { ok: false, message: detail ? `安装失败：${detail.slice(0, 300)}` : '安装失败：系统没有给出原因' }
  } finally {
    await rm(file, { force: true }).catch(() => undefined)
  }
}

export async function installSessionProxy(
  program: ProxyProgram,
  options: ProxyRunOptions & { plistPath?: string; logPath?: string; tokenPath?: string } = {},
): Promise<{ ok: boolean; message: string }> {
  const script = proxyInstallScript(program, {
    ...(options.plistPath ? { plistPath: options.plistPath } : {}),
    ...(options.logPath ? { logPath: options.logPath } : {}),
    ...(options.tokenPath ? { tokenPath: options.tokenPath } : {}),
  })
  return runAdminScript(script, options)
}

export async function uninstallSessionProxy(
  options: ProxyRunOptions & { plistPath?: string; socketDir?: string; tokenPath?: string } = {},
): Promise<{ ok: boolean; message: string }> {
  const script = proxyUninstallScript({
    ...(options.plistPath ? { plistPath: options.plistPath } : {}),
    ...(options.socketDir ? { socketDir: options.socketDir } : {}),
    ...(options.tokenPath ? { tokenPath: options.tokenPath } : {}),
  })
  return runAdminScript(script, options)
}
