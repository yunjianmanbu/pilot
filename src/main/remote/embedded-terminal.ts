// 应用内的远程终端会话：把「打开 SSH 终端」从系统终端窗口搬进界面里。
//
// 两条数据通道，优先直连：
// 1. `direct`：控制端本机起一个 `ssh -tt` 子进程直接连对端 sshd。同一局域网时
//    对端 `ssh.tunnel` 给的就是它的局域网地址，TCP 可达即走这条；输入输出是
//    真正的字节流，远端分配 pty，vim / top 这类交互程序也能用。
// 2. `relay`：直连探测不通、本机没有 ssh、或对端没开 sshd 时，回退到已有中继的
//    `ssh.exec` 逐行执行（中继只转发请求/响应帧，没有 pty、没有 TCP 转发）。
//
// 两条路都对界面产出同一串 `RemoteTerminalEvent`（data / exit），界面只挂一个
// 终端渲染器，不关心背后是 ssh 还是中继。
//
// 事件时机：界面是在 `openSshTerminal` 返回之后才挂载终端并调用 `attach` 的，
// 在那之前到达的输出先存在会话的 backlog 里（上限 256KB），attach 时一次性补发，
// 保证第一条 motd / 提示符不会丢，也不会乱序。
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { posix, win32 } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import type {
  RemoteTerminalEvent,
  RemoteTerminalTransport,
} from '../../shared/types'

/** 经中继执行一条命令；由调用方接到 `link.request('ssh.exec', …)`。 */
export type TerminalExec = (
  command: string,
  cwd?: string,
  timeoutMs?: number,
) => Promise<unknown>

/** 每条经中继命令的默认超时（对端 `ssh.exec` 自身上限 600s）。 */
export const RELAY_TERMINAL_TIMEOUT_MS = 120_000

/** attach 之前最多攒这么多输出，超出丢最旧的头部。 */
const BACKLOG_LIMIT = 262_144

/** 已经结束但界面还没 attach 的会话保留多久（毫秒）。 */
const FINISHED_TTL_MS = 120_000

/** 中继行终端记住的历史命令条数上限。 */
const HISTORY_LIMIT = 200

/** ssh 以 255 退出时给界面的说明（ssh 自身认证失败、连不上、连接中断都走这个退出码）。 */
export const DIRECT_SSH_LOST_REASON =
  'SSH 连接失败或已断开（请检查对方 SSH 服务与网络后重连）'

/** 被控端 `ssh.exec` 的回答（归一化后）。 */
export interface TerminalCommandResult {
  stdout: string
  stderr: string
  exitCode: number | null
  timedOut: boolean
  truncated?: boolean
}

export function normalizeTerminalExecResult(raw: unknown): TerminalCommandResult {
  const value =
    raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  return {
    stdout: typeof value['stdout'] === 'string' ? value['stdout'] : '',
    stderr: typeof value['stderr'] === 'string' ? value['stderr'] : '',
    exitCode: typeof value['exitCode'] === 'number' ? value['exitCode'] : null,
    timedOut: value['timedOut'] === true,
    ...(value['truncated'] === true ? { truncated: true } : {}),
  }
}

/** 直连 ssh 子进程的句柄。 */
export interface DirectSshHandle {
  write(data: string): void
  close(): void
}

export type DirectSshOpener = (options: {
  target: string
  port?: number
  onData: (chunk: string) => void
  onExit: (code: number | null) => void
}) => Promise<DirectSshHandle>

/**
 * 起本机 `ssh` 直连对端的 sshd。
 *
 * `-tt` 让 ssh 在没有本地 tty 的情况下也向远端申请 pty：远端进入交互模式、
 * 自己回显输入、Ctrl-C 由远端 pty 变成 SIGINT。`accept-new` 只在首次连接时
 * 自动接受新主机密钥（仍然记录），之后的密钥变化照常拒绝。
 *
 * `ServerAliveInterval=30` + `ServerAliveCountMax=3`：没有保活的 ssh 在对端断网、
 * 休眠或 sshd 被杀后会一直挂着不退出，界面既看不到「已断开」也没法重连；
 * 30 秒探测一次、连续 3 次无回应即退出。
 */
/** 直连 ssh 子进程的参数（单独导出供测试校对保活与主机密钥策略）。 */
export function buildDirectSshArgs(target: string, port?: number): string[] {
  const args = [
    '-tt',
    '-o',
    'StrictHostKeyChecking=accept-new',
    '-o',
    'ServerAliveInterval=30',
    '-o',
    'ServerAliveCountMax=3',
  ]
  if (port && port !== 22) args.push('-p', String(port))
  args.push(target)
  return args
}

export async function openDirectSsh(options: {
  target: string
  port?: number
  onData: (chunk: string) => void
  onExit: (code: number | null) => void
}): Promise<DirectSshHandle> {
  const args = buildDirectSshArgs(options.target, options.port)
  const child = spawn('ssh', args, {
    windowsHide: true,
    // TERM 固定成 xterm-256color：宿主进程（IDE、后台服务启动的 Electron）
    // 的 TERM 可能是 dumb，透传给远端会让配色、行编辑和交互程序全部降级。
    env: { ...process.env, TERM: 'xterm-256color' },
  })
  const outDecoder = new StringDecoder('utf8')
  const errDecoder = new StringDecoder('utf8')
  await new Promise<void>((resolve, reject) => {
    child.once('spawn', () => resolve())
    child.once('error', (error) => reject(new Error(`启动 ssh 失败：${error.message}`)))
  })
  child.stdout.on('data', (chunk: Buffer) => {
    const text = outDecoder.write(chunk)
    if (text) options.onData(text)
  })
  child.stderr.on('data', (chunk: Buffer) => {
    const text = errDecoder.write(chunk)
    if (text) options.onData(text)
  })
  // ssh 退出后继续写 stdin 会 EPIPE；这不是需要上报给用户的错误。
  child.stdin.on('error', () => undefined)
  child.once('close', (code) => {
    const rest = outDecoder.end() + errDecoder.end()
    if (rest) options.onData(rest)
    options.onExit(typeof code === 'number' ? code : null)
  })
  return {
    write: (data) => {
      try {
        child.stdin.write(data)
      } catch {
        // 子进程已结束：退出事件会告知界面。
      }
    },
    close: () => {
      try {
        child.kill()
      } catch {
        // ignore
      }
    },
  }
}

/**
 * 中继终端的行模式：把界面送来的按键攒成一行，回车时发一条 `ssh.exec`。
 *
 * 对端 `ssh.exec` 是「一条命令、收完输出就返回」，没有 pty 也没有增量流，
 * 所以这里自己回显输入、维护当前目录、给每条命令补一个模拟提示符。
 */
export class RelayLineTerminal {
  private buffer = ''
  private cwd = ''
  private readonly queue: string[] = []
  private running = false
  private closed = false
  /** 转义序列解析状态：'' 正常、'esc' 刚收到 ESC、'csi' 在 CSI 序列里、'ss3' 刚收到 `ESC O`。 */
  private esc: '' | 'esc' | 'csi' | 'ss3' = ''
  /** CSI 序列在最终字节前累积的参数 / 中间字节。 */
  private csi = ''
  private lastWasCr = false
  /** 已提交的命令（旧 → 新）与上下键浏览位置；-1 表示正在编辑新输入。 */
  private readonly history: string[] = []
  private historyIndex = -1
  private draft = ''

  constructor(
    private readonly exec: TerminalExec,
    private readonly send: (text: string) => void,
    private readonly onExit: (code: number | null, reason?: string) => void,
    private readonly timeoutMs: number = RELAY_TERMINAL_TIMEOUT_MS,
  ) {}

  /** 开场白与第一条提示符。 */
  start(): void {
    this.send('经中继的远程终端：逐行执行，不支持全屏交互程序。输入 exit 退出。\r\n')
    this.prompt()
  }

  /** 界面送来的按键文本（xterm 的 onData 原样透传）。 */
  input(data: string): void {
    if (this.closed) return
    for (const ch of data) this.handleChar(ch)
  }

  /** 会话被关闭：不再执行排队命令，也不回调 onExit（调用方自己收尾）。 */
  dispose(): void {
    this.closed = true
    this.queue.length = 0
  }

  private handleChar(ch: string): void {
    if (this.esc) {
      this.handleEscape(ch)
      return
    }
    if (ch === '\x1b') {
      this.esc = 'esc'
      return
    }
    if (ch === '\r' || ch === '\n') {
      // Windows 终端可能发两字节的 `\r\n`：只当一次回车。
      if (ch === '\n' && this.lastWasCr) {
        this.lastWasCr = false
        return
      }
      this.lastWasCr = ch === '\r'
      this.submit()
      return
    }
    this.lastWasCr = false
    if (ch === '\x7f' || ch === '\b') {
      this.backspace()
      return
    }
    if (ch === '\x03') {
      this.buffer = ''
      this.historyIndex = -1
      this.draft = ''
      this.send('^C\r\n')
      this.prompt()
      return
    }
    if (ch === '\x04') {
      if (!this.buffer) this.exit('已退出')
      return
    }
    if (ch === '\x0c') {
      // Ctrl+L：清屏并重画当前行（与常见 shell 一致）。
      this.redrawLine(true)
      return
    }
    if (ch === '\x15') {
      // Ctrl+U：清掉当前输入行。
      this.buffer = ''
      this.historyIndex = -1
      this.draft = ''
      this.redrawLine()
      return
    }
    if (ch === '\t') return
    if ((ch.codePointAt(0) ?? 0) < 0x20) return
    this.buffer += ch
    this.send(ch)
  }

  /**
   * 处理 `ESC` 之后的字符：只认上下方向键（历史命令回放），其余整段吞掉。
   * 早先只跳到「字母就结束」，`ESC [ A` 会把 `A` 当普通字符写进输入行，
   * 按一次上箭头就多出一个 `A`；现在按 CSI / SS3 完整解析。
   */
  private handleEscape(ch: string): void {
    if (this.esc === 'esc') {
      if (ch === '[') {
        this.esc = 'csi'
        this.csi = ''
        return
      }
      if (ch === 'O') {
        this.esc = 'ss3'
        return
      }
      this.esc = ''
      return
    }
    if (this.esc === 'csi') {
      const code = ch.codePointAt(0) ?? 0
      if (code >= 0x40 && code <= 0x7e) {
        this.esc = ''
        if (this.csi === '') {
          if (ch === 'A') this.browseHistory(-1)
          else if (ch === 'B') this.browseHistory(1)
        }
        return
      }
      if (code >= 0x20 && code <= 0x3f) {
        this.csi += ch
        return
      }
      this.esc = ''
      return
    }
    // SS3：`ESC O A` / `ESC O B`（终端处于应用光标键模式时会发这种）。
    this.esc = ''
    if (ch === 'A') this.browseHistory(-1)
    else if (ch === 'B') this.browseHistory(1)
  }

  /** 上下键浏览历史命令：-1 上一条，+1 下一条；回到末尾时恢复正在编辑的草稿。 */
  private browseHistory(step: -1 | 1): void {
    if (this.history.length === 0) return
    if (this.historyIndex === -1) {
      if (step > 0) return
      this.draft = this.buffer
      this.historyIndex = this.history.length - 1
    } else {
      const next = this.historyIndex + step
      if (next >= this.history.length) {
        this.historyIndex = -1
      } else if (next < 0) {
        return
      } else {
        this.historyIndex = next
      }
    }
    this.buffer =
      this.historyIndex === -1
        ? this.draft
        : (this.history[this.historyIndex] ?? this.draft)
    this.redrawLine()
  }

  /** 用 `\r\x1b[K` 擦掉当前行后重画提示符与输入；clearScreen 时先清整屏（Ctrl+L）。 */
  private redrawLine(clearScreen = false): void {
    if (this.closed) return
    const prompt = this.promptText()
    if (clearScreen) this.send(`\x1b[2J\x1b[H${prompt}${this.buffer}`)
    else this.send(`\r\x1b[K${prompt}${this.buffer}`)
  }

  private backspace(): void {
    if (!this.buffer) return
    const chars = Array.from(this.buffer)
    const last = chars.pop() ?? ''
    this.buffer = chars.join('')
    const width = Math.max(1, charWidth(last))
    this.send(`${'\b'.repeat(width)}${' '.repeat(width)}${'\b'.repeat(width)}`)
  }

  private submit(): void {
    const line = this.buffer.trim()
    this.buffer = ''
    if (line) {
      if (this.history[this.history.length - 1] !== line) this.history.push(line)
      if (this.history.length > HISTORY_LIMIT) {
        this.history.splice(0, this.history.length - HISTORY_LIMIT)
      }
    }
    this.historyIndex = -1
    this.draft = ''
    this.send('\r\n')
    if (!line) {
      this.prompt()
      return
    }
    if (/^(exit|quit|logout)\b/i.test(line)) {
      this.exit('已退出')
      return
    }
    this.queue.push(line)
    this.drain()
  }

  private drain(): void {
    if (this.running || this.closed) return
    const next = this.queue.shift()
    if (next === undefined) return
    this.running = true
    void this.runLine(next)
      .catch((error) => {
        this.send(`\r\n[失败] ${errorMessage(error)}\r\n`)
      })
      .finally(() => {
        this.running = false
        if (this.closed) return
        this.drain()
        if (!this.running) this.prompt()
      })
  }

  private async runLine(line: string): Promise<void> {
    const cd = /^cd(?:\s+(.*))?$/.exec(line)
    if (cd) {
      await this.changeDirectory((cd[1] ?? '').trim())
      return
    }
    const result = normalizeTerminalExecResult(
      await this.exec(line, this.cwd || undefined, this.timeoutMs),
    )
    if (result.stdout) this.send(toCrlf(result.stdout))
    if (result.stderr) this.send(toCrlf(result.stderr))
    if (result.truncated) this.send('\r\n[输出过长，已截断]\r\n')
    if (result.timedOut) this.send('\r\n[命令超时，已在对方电脑上终止]\r\n')
    else if (typeof result.exitCode === 'number' && result.exitCode !== 0) {
      this.send(`\r\n[exit ${result.exitCode}]\r\n`)
    }
  }

  /**
   * 切换当前目录：绝对路径直接记下；相对路径在已知目录上拼；不知道当前目录
   * 或 `~` 开头时问对端一次真实路径（`cd X && pwd`，Windows 的 cmd 没有 pwd，
   * 再退一步用不带参数的 `cd` 取当前目录）。
   */
  private async changeDirectory(rawTarget: string): Promise<void> {
    const target = stripQuotes(rawTarget)
    if (!target || target === '~') {
      this.cwd = ''
      return
    }
    const homeRelative = /^~[\\/]/.test(target)
    if (!homeRelative && isAbsoluteRemotePath(target)) {
      this.cwd = trimTrailingSeparators(target)
      return
    }
    if (!homeRelative && this.cwd) {
      this.cwd = joinRemotePath(this.cwd, target)
      return
    }
    const attempts = [`cd ${target} && pwd`, `cd ${target} && cd`]
    let lastError = ''
    for (const command of attempts) {
      const result = normalizeTerminalExecResult(
        await this.exec(command, undefined, this.timeoutMs),
      )
      const first = result.stdout
        .split(/\r?\n/)
        .map((entry) => entry.trim())
        .find((entry) => entry.length > 0)
      if (result.exitCode === 0 && first) {
        this.cwd = trimTrailingSeparators(first)
        return
      }
      lastError = result.stderr.trim() || lastError
    }
    this.send(`\r\n[失败] ${lastError || '切换目录失败'}\r\n`)
  }

  private promptText(): string {
    return this.cwd ? `${this.cwd} relay$ ` : 'relay$ '
  }

  private prompt(): void {
    if (this.closed) return
    this.send(this.promptText())
  }

  private exit(reason: string): void {
    if (this.closed) return
    this.closed = true
    this.queue.length = 0
    this.send(`\r\n[${reason}]\r\n`)
    this.onExit(0, reason)
  }
}

interface ManagedSession {
  id: string
  hostId: string
  transport: RemoteTerminalTransport
  attached: boolean
  exited: boolean
  backlog: string
  write(data: string): void
  close(): Promise<void> | void
}

interface FinishedSession {
  sessionId: string
  backlog: string
  code: number | null
  reason?: string
}

export interface RemoteTerminalManagerOptions {
  emit: (event: RemoteTerminalEvent) => void
  /** 直连 ssh 的启动器；测试注入假实现。 */
  directOpener?: DirectSshOpener
  /** 经中继每条命令的超时。 */
  relayTimeoutMs?: number
}

/**
 * 内嵌远程终端的会话表：一条会话对应一个 hostId 的终端面板，
 * 负责缓冲 attach 之前的输出并把 data / exit 事件交给界面。
 */
export class RemoteTerminalManager {
  private readonly sessions = new Map<string, ManagedSession>()
  private readonly byHost = new Map<string, string>()
  private readonly finished = new Map<string, FinishedSession>()

  constructor(private readonly options: RemoteTerminalManagerOptions) {}

  /** 开一条本机 ssh 直连的会话；失败时抛错（调用方据此回退中继）。 */
  async openDirect(hostId: string, target: string, port?: number): Promise<string> {
    await this.closeHost(hostId)
    const id = newSessionId()
    const session = this.createSession(id, hostId, 'direct')
    let handle: DirectSshHandle | null = null
    try {
      const opener = this.options.directOpener ?? openDirectSsh
      handle = await opener({
        target,
        ...(port ? { port } : {}),
        onData: (chunk) => this.push(session, chunk),
        onExit: (code) =>
          this.finish(session, code, code === 255 ? DIRECT_SSH_LOST_REASON : undefined),
      })
    } catch (error) {
      this.sessions.delete(id)
      if (this.byHost.get(hostId) === id) this.byHost.delete(hostId)
      session.exited = true
      throw error
    }
    if (!session.exited) {
      const opened = handle
      session.write = (data) => opened?.write(data)
      session.close = () => opened?.close()
    }
    return id
  }

  /** 开一条经中继逐行执行的会话。 */
  async openRelay(hostId: string, exec: TerminalExec): Promise<string> {
    await this.closeHost(hostId)
    const id = newSessionId()
    const session = this.createSession(id, hostId, 'relay')
    const relay = new RelayLineTerminal(
      exec,
      (text) => this.push(session, text),
      (code, reason) => this.finish(session, code, reason),
      this.options.relayTimeoutMs ?? RELAY_TERMINAL_TIMEOUT_MS,
    )
    session.write = (data) => relay.input(data)
    session.close = () => {
      relay.dispose()
    }
    relay.start()
    return id
  }

  /**
   * 界面把终端面板挂好之后调用：补发此前攒下的输出；会话已经结束就立刻发 exit。
   * 重复调用无副作用。
   */
  attach(sessionId: string): void {
    const session = this.sessions.get(sessionId)
    if (session) {
      if (session.attached) return
      session.attached = true
      const backlog = session.backlog
      session.backlog = ''
      if (backlog) this.emitData(sessionId, backlog)
      return
    }
    const done = this.finished.get(sessionId)
    if (!done) return
    this.finished.delete(sessionId)
    if (done.backlog) this.emitData(sessionId, done.backlog)
    this.emitExit(sessionId, done.code, done.reason)
  }

  write(sessionId: string, data: string): void {
    const session = this.sessions.get(sessionId)
    if (!session || session.exited) return
    session.write(String(data ?? ''))
  }

  async close(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId)
    if (!session) return
    try {
      await session.close()
    } catch {
      // 关闭失败也照样从表里摘掉，避免界面上的面板再也关不掉。
    }
    this.finish(session, 0, '已关闭')
  }

  async closeHost(hostId: string): Promise<void> {
    const sessionId = this.byHost.get(hostId)
    if (sessionId) await this.close(sessionId)
  }

  async closeAll(): Promise<void> {
    const ids = [...this.sessions.keys()]
    await Promise.all(ids.map((id) => this.close(id)))
  }

  transportOf(sessionId: string): RemoteTerminalTransport | undefined {
    return this.sessions.get(sessionId)?.transport
  }

  has(sessionId: string): boolean {
    return this.sessions.has(sessionId)
  }

  private createSession(
    id: string,
    hostId: string,
    transport: RemoteTerminalTransport,
  ): ManagedSession {
    const session: ManagedSession = {
      id,
      hostId,
      transport,
      attached: false,
      exited: false,
      backlog: '',
      write: () => undefined,
      close: () => undefined,
    }
    this.sessions.set(id, session)
    this.byHost.set(hostId, id)
    return session
  }

  private push(session: ManagedSession, data: string): void {
    if (session.exited || !data) return
    if (session.attached) {
      this.emitData(session.id, data)
      return
    }
    session.backlog += data
    if (session.backlog.length > BACKLOG_LIMIT) {
      session.backlog = session.backlog.slice(-BACKLOG_LIMIT)
    }
  }

  private finish(session: ManagedSession, code: number | null, reason?: string): void {
    if (session.exited) return
    session.exited = true
    this.sessions.delete(session.id)
    if (this.byHost.get(session.hostId) === session.id) this.byHost.delete(session.hostId)
    if (session.attached) {
      if (session.backlog) this.emitData(session.id, session.backlog)
      session.backlog = ''
      this.emitExit(session.id, code, reason)
      return
    }
    const backlog = session.backlog
    session.backlog = ''
    this.finished.set(session.id, {
      sessionId: session.id,
      backlog,
      code,
      ...(reason ? { reason } : {}),
    })
    const timer = setTimeout(() => this.finished.delete(session.id), FINISHED_TTL_MS)
    timer.unref?.()
  }

  private emitData(sessionId: string, data: string): void {
    this.options.emit({ kind: 'data', sessionId, data })
  }

  private emitExit(sessionId: string, code: number | null, reason?: string): void {
    this.options.emit({
      kind: 'exit',
      sessionId,
      code,
      ...(reason ? { reason } : {}),
    })
  }
}

function newSessionId(): string {
  return randomBytes(12).toString('hex')
}

function stripQuotes(value: string): string {
  const trimmed = value.trim()
  if (trimmed.length >= 2) {
    const first = trimmed[0]
    const last = trimmed[trimmed.length - 1]
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return trimmed.slice(1, -1)
    }
  }
  return trimmed
}

function isAbsoluteRemotePath(value: string): boolean {
  return /^(?:[A-Za-z]:[\\/]|[\\/])/.test(value)
}

function trimTrailingSeparators(value: string): string {
  if (value.length <= 1) return value
  const trimmed = value.replace(/[\\/]+$/, '')
  // 根目录与 `C:` 这种盘符根保留分隔符。
  if (trimmed === '' || /^[A-Za-z]:$/.test(trimmed)) return `${trimmed}${value.slice(-1)}`
  return trimmed
}

/** 在已知的远端当前目录上拼一个相对路径。目录风格（`\` 还是 `/`）按 cwd 判断。 */
function joinRemotePath(base: string, relative: string): string {
  const windows = /^[A-Za-z]:[\\/]/.test(base) || (base.includes('\\') && !base.includes('/'))
  if (windows) {
    return win32.normalize(win32.join(base.replace(/\//g, '\\'), relative.replace(/\//g, '\\')))
  }
  return posix.normalize(posix.join(base, relative))
}

/** 远端输出给 xterm 显示前统一换行：只补单独的 `\n`，保留已有的 `\r\n` 与 ANSI 转义。 */
function toCrlf(text: string): string {
  return text.replace(/\r?\n/g, '\r\n')
}

/** 终端里一个字符占几列：CJK / emoji 这类宽字符占两列，退格回显要擦两次。 */
function charWidth(ch: string): number {
  const code = ch.codePointAt(0) ?? 0
  if (code < 0x20) return 1
  if (
    (code >= 0x1100 && code <= 0x115f) ||
    (code >= 0x2e80 && code <= 0xa4cf) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe30 && code <= 0xfe4f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0x1f300 && code <= 0x1faff)
  ) {
    return 2
  }
  return 1
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
