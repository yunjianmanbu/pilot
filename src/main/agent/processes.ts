import { spawn, type ChildProcess } from 'node:child_process'
import { createServer } from 'node:net'
import { basename } from 'node:path'
import type { RunningProcessOutput, RunningProcessSummary, ToolResult } from '../../shared/types'
import { planCommand, formatSpawnFailure, type CommandScope } from '../workspace'
import { killWindowsTree } from '../workspace/process-tree'
import { resolveShimLaunch, whereAll } from '../workspace/windows-shim'

/**
 * Long-lived processes the agent starts while working on a project (dev
 * servers, watchers, an Electron shell). Every process is:
 * - started through the same deny list / cwd scope as run_command,
 * - capped for the whole Pilot process rather than per run,
 * - observed through a bounded output ring buffer, never an unbounded pipe.
 *
 * 生命周期跟 Pilot 绑定，不跟一轮对话绑定。以前是 per-run 管理器，run 一结束
 * （包括暂停、报错、用户点停止）就在 finally 里 stopAll，于是「会话结束了，
 * 程序也莫名其妙没了」，甚至模型刚跑起来的 dev server 在它写第一行结论时就
 * 被自己关掉。现在关闭只有三个来源：模型自己调 stop_process、用户点界面上的
 * 关闭、Pilot 退出（`stopAll`）。
 *
 * 条目仍然记着启动它的 sessionId：工具只能读/关本会话的进程，界面上也只显示
 * 本会话的进程，避免两个会话互相误关。
 */
const MAX_PROCESSES = 8
/** 上限对测试可见：改上限时不必再回来改断言里的那个数字。 */
export const PROCESS_LIMIT = MAX_PROCESSES
/** 已退出条目保留上限：界面只显示运行中的条目，这里只为防止 Map 无限增长。 */
const MAX_RETAINED = 64
const MAX_OUTPUT_CHARS = 64_000
const MAX_START_WAIT_MS = 20_000
const DEFAULT_GRACE_MS = 700

export interface ProcessStartOptions {
  command: string
  args?: string[]
  cwd?: string
  label?: string
  readyPattern?: string
  readyUrl?: string
  port?: number
  waitMs?: number
  env?: Record<string, string>
}

interface Entry {
  id: string
  label: string
  command: string
  args: string[]
  cwd: string
  child: ChildProcess
  pid: number | null
  startedAt: number
  output: string
  running: boolean
  exitCode: number | null
  error: string | null
  ready: boolean
  readyDetail: string | null
  /** 启动它的会话；工具与界面都按它做归属过滤。 */
  sessionId: string
  runId: string
}

interface LaunchSpec {
  file: string
  args: string[]
  windowsVerbatimArguments?: boolean
}

function clampInteger(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(max, Math.max(min, Math.round(parsed)))
}

function safeArgument(value: unknown): string {
  const text = String(value)
  if (text.length > 2_000) throw new Error('Process argument is too long (max 2000 characters)')
  if (/[\0\r\n]/.test(text)) throw new Error('Process arguments may not contain control characters')
  return text
}

/**
 * Extra environment variables for a started process. This is what makes it
 * possible to launch a second Pilot instance (`PILOT_USER_DATA_DIR`) or point
 * an app at a test database. Values are plain strings: no NUL, newline or
 * carriage return, so a value cannot smuggle a second argument through a
 * .cmd shim. Pilot's own API key is removed after the merge and can never be
 * forwarded, no matter what the caller passes.
 */
export function parseProcessEnv(raw: unknown): Record<string, string> {
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('env must be an object of string values')
  }
  const entries = Object.entries(raw as Record<string, unknown>)
  if (entries.length > 64) throw new Error('env may contain at most 64 variables')
  const result: Record<string, string> = {}
  for (const [key, value] of entries) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      throw new Error(`Invalid environment variable name: ${key}`)
    }
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
      throw new Error(`Environment variable ${key} must be a string`)
    }
    const text = String(value)
    if (/[\0\r\n]/.test(text)) {
      throw new Error(`Environment variable ${key} may not contain control characters`)
    }
    if (text.length > 8_000) throw new Error(`Environment variable ${key} is too long (max 8000 characters)`)
    result[key] = text
  }
  return result
}

/**
 * Windows package-manager launchers are `.cmd` shims, which Node cannot spawn
 * with shell:false. The shim resolution itself lives in workspace/windows-shim
 * so run_command and start_process use one implementation.
 */
async function resolveLaunch(command: string, argv: string[]): Promise<LaunchSpec> {
  const shim = await resolveShimLaunch(command, argv)
  if (shim) return shim
  const bare = !command.includes('/') && !command.includes('\\')
  if (process.platform === 'win32' && bare) {
    const hits = await whereAll(command)
    const exe = hits.find((hit) => /\.exe$/i.test(hit))
    if (exe) return { file: exe, args: argv }
  }
  return { file: command, args: argv }
}

function validateReadyUrl(raw: string): string {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error('readyUrl must be a valid http(s) URL')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('readyUrl must use http or https')
  }
  const host = url.hostname.toLowerCase()
  if (host !== 'localhost' && host !== '127.0.0.1' && host !== '[::1]' && host !== '::1') {
    throw new Error('readyUrl must point at localhost (Pilot only probes local services)')
  }
  return url.toString()
}

function appendOutput(entry: Entry, chunk: Buffer): void {
  entry.output += chunk.toString('utf8')
  if (entry.output.length > MAX_OUTPUT_CHARS) {
    entry.output = entry.output.slice(-MAX_OUTPUT_CHARS)
  }
}

function tail(text: string, maxChars: number): string {
  const trimmed = text.trim()
  if (!trimmed) return '(no output yet)'
  return trimmed.length > maxChars ? `…\n${trimmed.slice(-maxChars)}` : trimmed
}

function killTree(child: ChildProcess): Promise<void> {
  if (!child.pid) return Promise.resolve()
  if (process.platform === 'win32') {
    // 不用 `taskkill /T /F`：沿父子关系强杀会把用户开着的 Word/Excel 一起关掉。
    // `killWindowsTree` 先单杀根，再按快照把这类 GUI 应用从待杀树里摘出去。
    return killWindowsTree(child.pid)
  }
  try {
    process.kill(-child.pid, 'SIGKILL')
  } catch {
    try {
      child.kill('SIGKILL')
    } catch {
      // Process already gone.
    }
  }
  return Promise.resolve()
}

function probe(url: string): Promise<boolean> {
  return fetch(url, {
    method: 'GET',
    redirect: 'manual',
    signal: AbortSignal.timeout(1_200),
  })
    .then((response) => response.status < 500)
    .catch(() => false)
}

async function delay(ms: number): Promise<void> {
  await new Promise<void>((resolvePromise) => setTimeout(resolvePromise, ms))
}

/**
 * 端口现在能不能绑上。
 *
 * 为什么必须在拉起之前查：`readyUrl` / `port` 的探活就是上面的 `probe` —— 一个
 * HTTP 请求，不核对应答来自刚 spawn 的子进程。2026-12-29 荣耀后台那一轮（会话
 * ddc8c7cf，run 33fbe4b7）：上一会话残留的无头 Edge 占着 9333，新拉起的可见
 * Edge 起不来（输出里 `bind() returned an error` / 每个套接字地址只允许使用一次），
 * start_process 却从旧实例拿到 200 并报 ready；模型随后驱动的始终是那个无头实例，
 * 用户屏幕上一直没有窗口。端口在拉起前就有人在听时新进程注定绑不上，直接拒绝比
 * 误报 ready 有用。
 */
function canBindPort(port: number, host: string): Promise<boolean> {
  return new Promise<boolean>((resolvePromise) => {
    const server = createServer()
    let settled = false
    const settle = (value: boolean): void => {
      if (settled) return
      settled = true
      resolvePromise(value)
    }
    server.on('error', (error: NodeJS.ErrnoException) => {
      // 只有 EADDRINUSE 算「占用」；没有 IPv6、无权限之类环境错误不算。
      settle(error.code !== 'EADDRINUSE')
    })
    server.once('listening', () => {
      server.close(() => settle(true))
    })
    server.listen({ port, host, exclusive: true })
  })
}

/** 127.0.0.1 与 ::1 任一绑不上就算占用（通配监听也会让这两个绑不上）。 */
async function isLocalPortInUse(port: number): Promise<boolean> {
  if (!(await canBindPort(port, '127.0.0.1'))) return true
  return !(await canBindPort(port, '::1'))
}

/** 只传 readyUrl 时按 URL 自己算端口，http/https 默认端口也算。 */
function readyUrlPort(readyUrl: string | null): number {
  if (!readyUrl) return 0
  const url = new URL(readyUrl)
  if (url.port) return Number(url.port)
  return url.protocol === 'https:' ? 443 : 80
}

function argumentMentionsPort(entry: Entry, port: number): boolean {
  const needle = new RegExp(`(^|[^0-9])${port}([^0-9]|$)`)
  return needle.test(entry.command) || entry.args.some((arg) => needle.test(arg))
}

export class ProcessManager {
  private readonly entries = new Map<string, Entry>()
  private counter = 0
  private disposed = false

  /**
   * `onChange` 在运行集合变化时调用（启动、自然退出、被关闭、退出时清空）。
   * 它是给界面推送进程徽标的旁路，所以异常必须自己吞掉：通知失败不能让
   * 一个已经起来的进程变得「无法记录」。
   */
  constructor(private readonly onChange?: () => void) {}

  private changed(): void {
    try {
      this.onChange?.()
    } catch {
      // 界面没跟上不影响进程本身。
    }
  }

  async start(
    root: string,
    args: Record<string, unknown>,
    scope: CommandScope = {},
    owner: { sessionId?: string; runId?: string } = {},
  ): Promise<ToolResult> {
    if (this.disposed) throw new Error('Pilot is shutting down; no new processes can be started')
    const running = [...this.entries.values()].filter((entry) => entry.running)
    if (running.length >= MAX_PROCESSES) {
      // 只列 id 时调用方无从选择，只能再花一次 list_processes 往返去查哪个该关
      // （运行周报里这条是排第二的重复信号）。按启动时间排好并标出最久的一个，
      // 让一次报错就够做决定。
      const oldest = [...running].sort((a, b) => a.startedAt - b.startedAt)
      const describe = (entry: (typeof oldest)[number]): string => {
        const label = entry.label ? ` (${entry.label})` : ''
        return `${entry.id}${label} · ${Math.max(0, Math.round((Date.now() - entry.startedAt) / 1000))}s`
      }
      const head = oldest[0]
      const hint = head
        ? ` The oldest is ${head.id}${head.label ? ` (${head.label})` : ''}, stopped with stop_process id "${head.id}" if that work is already done.`
        : ''
      throw new Error(
        `Pilot is already running ${running.length} long-lived processes (max ${MAX_PROCESSES}). Close one with stop_process or from the process bar first: ${oldest
          .map(describe)
          .join(', ')}.${hint}`,
      )
    }

    const plan = await planCommand(root, args, scope)
    const argv = (Array.isArray(args['args']) ? args['args'] : []).map(safeArgument)
    const labelInput = typeof args['label'] === 'string' ? args['label'].trim() : ''
    if (labelInput.length > 80) throw new Error('label is too long (max 80 characters)')
    const label = labelInput || `${basename(plan.command)} ${argv.slice(0, 3).join(' ')}`.trim()

    const readyPatternRaw =
      typeof args['readyPattern'] === 'string' ? args['readyPattern'].trim() : ''
    if (readyPatternRaw.length > 200) throw new Error('readyPattern is too long (max 200 characters)')
    let readyPattern: RegExp | null = null
    if (readyPatternRaw) {
      try {
        readyPattern = new RegExp(readyPatternRaw)
      } catch {
        throw new Error('readyPattern is not a valid regular expression')
      }
    }
    const readyUrlRaw = typeof args['readyUrl'] === 'string' ? args['readyUrl'].trim() : ''
    const port = args['port'] === undefined ? null : clampInteger(args['port'], 0, 1, 65_535)
    if (args['port'] !== undefined && (!port || port < 1)) {
      throw new Error('port must be an integer between 1 and 65535')
    }
    const readyUrl = readyUrlRaw
      ? validateReadyUrl(readyUrlRaw)
      : port
        ? `http://127.0.0.1:${port}/`
        : null
    const waitMs = clampInteger(
      args['waitMs'],
      readyPattern || readyUrl ? DEFAULT_GRACE_MS * 6 : DEFAULT_GRACE_MS,
      0,
      MAX_START_WAIT_MS,
    )

    // 探活端口的预检（见 canBindPort）：端口已被占时新进程绑不上，probe 会从
    // 旧监听器拿到应答，start_process 报 ready 而模型操作的是旧实例。
    const probePort = port ?? readyUrlPort(readyUrl)
    if (probePort && (await isLocalPortInUse(probePort))) {
      const holder = running.find((entry) => argumentMentionsPort(entry, probePort))
      const holderHint = holder
        ? ` ${holder.id}${holder.label ? ` (${holder.label})` : ''} in this session was started with that port; stop it with stop_process id "${holder.id}" if that work is done.`
        : ' If a browser or dev server from an earlier session is still running, stop it (or the Pilot instance that owns it) or pick a different port.'
      throw new Error(
        `Port ${probePort} already has a listener before this process was started. The new child could not bind it, and the readiness probe would answer from the old listener — start_process would report ready for the wrong process.${holderHint}`,
      )
    }

    const launch = await resolveLaunch(plan.command, argv)
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...parseProcessEnv(args['env']),
      PILOT_WORKSPACE: plan.base,
    }
    delete env['PILOT_API_KEY']
    const child = spawn(launch.file, launch.args, {
      cwd: plan.cwd,
      env,
      shell: false,
      detached: process.platform !== 'win32',
      windowsHide: true,
      windowsVerbatimArguments: launch.windowsVerbatimArguments === true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    this.counter += 1
    const entry: Entry = {
      id: `proc-${this.counter}`,
      label,
      command: plan.command,
      args: argv,
      cwd: plan.cwd,
      child,
      pid: child.pid ?? null,
      startedAt: Date.now(),
      output: '',
      running: true,
      exitCode: null,
      error: null,
      ready: false,
      readyDetail: null,
      sessionId: owner.sessionId ?? '',
      runId: owner.runId ?? '',
    }
    this.entries.set(entry.id, entry)
    this.prune()
    this.changed()

    child.stdout?.on('data', (chunk: Buffer) => appendOutput(entry, chunk))
    child.stderr?.on('data', (chunk: Buffer) => appendOutput(entry, chunk))
    child.on('error', (error) => {
      entry.running = false
      entry.error = formatSpawnFailure(error.message, (error as NodeJS.ErrnoException).code, '', entry.command)
      this.changed()
    })
    child.on('close', (code) => {
      entry.running = false
      entry.exitCode = code
      this.changed()
    })

    const deadline = Date.now() + waitMs
    let lastProbe = 0
    while (waitMs > 0 && Date.now() < deadline) {
      if (!entry.running) break
      if (readyPattern?.test(entry.output)) {
        entry.ready = true
        entry.readyDetail = `readyPattern matched: ${readyPatternRaw}`
        break
      }
      if (readyUrl && Date.now() - lastProbe >= 400) {
        lastProbe = Date.now()
        if (await probe(readyUrl)) {
          entry.ready = true
          entry.readyDetail = `ready URL responded: ${readyUrl}`
          break
        }
      }
      await delay(200)
    }

    if (!entry.running && entry.exitCode !== 0) {
      const produced = entry.output.trim().length > 0
      return {
        ok: false,
        output: tail(entry.output, 8_000),
        error: entry.error
          ? `Process failed to start: ${entry.error}`
          : produced
            ? `Process exited immediately with code ${entry.exitCode}. Read 'output' for why the command itself failed; one-shot work belongs in run_command, keep start_process for long-running services.`
            : `Process exited immediately with code ${entry.exitCode} and printed nothing. Use a long-running command for start_process; use run_command for one-shot work.`,
        metadata: this.metadata(entry),
      }
    }
    if (entry.error) {
      return {
        ok: false,
        output: tail(entry.output, 8_000),
        error: `Process failed to start: ${entry.error}`,
        metadata: this.metadata(entry),
      }
    }

    const status = entry.ready
      ? `ready (${entry.readyDetail})`
      : entry.running
        ? readyUrl || readyPattern
          ? 'running, but the readiness signal did not appear before the wait expired'
          : 'running'
        : `exited with code ${entry.exitCode ?? 'unknown'}`
    return {
      ok: true,
      output: [
        `Started ${entry.id}${entry.label ? ` (${entry.label})` : ''}`,
        `pid: ${entry.pid ?? 'unknown'} · cwd: ${entry.cwd}`,
        `command: ${plan.command} ${argv.join(' ')}`.trimEnd(),
        `status: ${status}`,
        '',
        tail(entry.output, 8_000),
      ].join('\n'),
      metadata: this.metadata(entry),
    }
  }

  read(args: Record<string, unknown>, sessionId?: string): ToolResult {
    const entry = this.require(args['id'], sessionId)
    const tailLines = clampInteger(args['tailLines'], 120, 1, 1_000)
    const lines = entry.output.replace(/\r\n/g, '\n').split('\n')
    const body = lines.slice(-tailLines).join('\n')
    const status = entry.running
      ? 'running'
      : `exited with code ${entry.exitCode ?? 'unknown'}${entry.error ? ` (${entry.error})` : ''}`
    return {
      ok: true,
      output: [
        `${entry.id}${entry.label ? ` (${entry.label})` : ''} · ${status}${entry.ready ? ' · ready' : ''}`,
        `pid: ${entry.pid ?? 'unknown'} · uptime: ${Math.round((Date.now() - entry.startedAt) / 1000)}s`,
        '',
        tail(body, 12_000),
      ].join('\n'),
      metadata: this.metadata(entry),
    }
  }

  list(sessionId?: string): ToolResult {
    const entries = [...this.entries.values()].filter(
      (entry) => !sessionId || entry.sessionId === sessionId,
    )
    if (entries.length === 0) {
      return {
        ok: true,
        output:
          'No long-lived processes have been started in this session. (They stay alive when a turn ends; Pilot closing is what stops them.)',
      }
    }
    return {
      ok: true,
      output: entries
        .map((entry) => {
          const status = entry.running
            ? 'running'
            : `exited ${entry.exitCode ?? 'unknown'}${entry.error ? ` (${entry.error})` : ''}`
          return `${entry.id} · ${status} · ${entry.command} ${entry.args.join(' ')} · cwd ${entry.cwd}`
        })
        .join('\n'),
    }
  }

  /** 界面用的运行中进程摘要；传 sessionId 就只返回那条会话启动的进程。 */
  summaries(sessionId?: string): RunningProcessSummary[] {
    return [...this.entries.values()]
      .filter((entry) => entry.running)
      .filter((entry) => !sessionId || entry.sessionId === sessionId)
      .map((entry) => ({
        processId: entry.id,
        label: entry.label,
        command: entry.command,
        args: entry.args,
        cwd: entry.cwd,
        pid: entry.pid,
        sessionId: entry.sessionId,
        runId: entry.runId,
        startedAt: new Date(entry.startedAt).toISOString(),
        ready: entry.ready,
        running: entry.running,
        exitCode: entry.exitCode,
      }))
  }

  /**
   * 进程详情面板用的输出尾部。只读，不碰进程状态。
   *
   * 不做会话过滤：进程条本身是 Pilot 级清单（见 `summaries`），界面能列出别的
   * 会话启动的进程，就必须也能点开它看输出，否则那一条只剩「关闭」一个动作。
   * 归属校验留给模型工具那条路径（`read` / `stop`，它们会传 sessionId）。
   */
  outputOf(processId: string, tailLines = 200): RunningProcessOutput {
    const entry = this.require(processId)
    const lines = clampInteger(tailLines, 200, 20, 2_000)
    // 进度条那种输出全是 `\r`，不归一的话整段会挤成一行。
    const normalized = entry.output.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')
    while (normalized.length > 0 && normalized[normalized.length - 1] === '') normalized.pop()
    const shown = normalized.slice(-lines)
    return {
      processId: entry.id,
      output: shown.join('\n'),
      lineCount: shown.length,
      totalLines: normalized.length,
      truncated: shown.length < normalized.length || entry.output.length >= MAX_OUTPUT_CHARS,
      running: entry.running,
      exitCode: entry.exitCode,
      ready: entry.ready,
      readyDetail: entry.readyDetail,
      startedAt: new Date(entry.startedAt).toISOString(),
      capturedAt: new Date().toISOString(),
    }
  }

  /** 用户在界面上点关闭：与模型自己调 stop_process 走同一条终止路径。 */
  stopById(processId: string, sessionId?: string): Promise<ToolResult> {
    return this.stop({ id: processId }, sessionId)
  }

  async stop(args: Record<string, unknown>, sessionId?: string): Promise<ToolResult> {
    const entry = this.require(args['id'], sessionId)
    if (!entry.running) {
      return {
        ok: true,
        output: `${entry.id} already exited with code ${entry.exitCode ?? 'unknown'}.\n\n${tail(entry.output, 6_000)}`,
        metadata: this.metadata(entry),
      }
    }
    await killTree(entry.child)
    const deadline = Date.now() + 3_500
    while (entry.running && Date.now() < deadline) await delay(100)
    this.changed()
    if (entry.running) {
      // taskkill is asynchronous; report the truth rather than claiming success.
      return {
        ok: false,
        output: tail(entry.output, 6_000),
        error: `${entry.id} is still running after the stop request (pid ${entry.pid ?? 'unknown'}).`,
        metadata: this.metadata(entry),
      }
    }
    return {
      ok: true,
      output: `Stopped ${entry.id} (exit code ${entry.exitCode ?? 'unknown'}).\n\n${tail(entry.output, 6_000)}`,
      metadata: this.metadata(entry),
    }
  }

  /**
   * 会话结束（会话被删除、所属工作区被移除、超出上限被裁剪）时回收它启动的
   * 进程。不标记 `disposed`：那是 Pilot 退出才有的终止态，回收之后还能继续起
   * 新进程。返回实际结束的进程数，供日志与提示使用。
   */
  async stopSession(sessionId: string): Promise<number> {
    const targets = [...this.entries.values()].filter(
      (entry) => entry.sessionId === sessionId && entry.running,
    )
    if (targets.length === 0) return 0
    await Promise.all(targets.map((entry) => killTree(entry.child)))
    const deadline = Date.now() + 3_500
    while (targets.some((entry) => entry.running) && Date.now() < deadline) {
      await delay(100)
    }
    this.changed()
    return targets.filter((entry) => !entry.running).length
  }

  async stopAll(): Promise<void> {
    this.disposed = true
    const running = [...this.entries.values()].filter((entry) => entry.running)
    await Promise.all(running.map((entry) => killTree(entry.child)))
    const deadline = Date.now() + 3_500
    while (running.some((entry) => entry.running) && Date.now() < deadline) {
      await delay(100)
    }
    // 没杀干净的条目不能一并丢掉：`process.on('exit')` 里的 killNow 是它们最后
    // 一次被终止的机会，账本先清了，兜底就无从下手。
    const survivors = running.filter((entry) => entry.running)
    this.entries.clear()
    for (const entry of survivors) this.entries.set(entry.id, entry)
    this.changed()
  }

  /**
   * 最后一道兜底：`process.on('exit')` 里只能同步干活，所以这里直接对每个还活着的
   * 根进程调 `child.kill()`（Windows 上是 TerminateProcess）。走 `before-quit` 的
   * 路径已经在 `stopAll` 里做了带等待的整树终止；这里处理的是「Pilot 被
   * `app.exit()` 或未捕获异常带走」那种来不及等的场景：子树可能残留，但由 Pilot
   * 直接启动的那个进程不会活成孤儿。
   */
  killNow(): void {
    this.disposed = true
    for (const entry of this.entries.values()) {
      if (!entry.running || !entry.child.pid) continue
      try {
        entry.child.kill('SIGKILL')
      } catch {
        // 已经退出或句柄已关，同步路径上没有补救余地。
      }
    }
  }

  private prune(): void {
    if (this.entries.size <= MAX_RETAINED) return
    for (const [id, entry] of [...this.entries]) {
      if (this.entries.size <= MAX_RETAINED) break
      if (!entry.running) this.entries.delete(id)
    }
  }

  private require(id: unknown, sessionId?: string): Entry {
    const key = typeof id === 'string' ? id.trim() : ''
    const entry = key ? this.entries.get(key) : undefined
    if (entry && (!sessionId || entry.sessionId === sessionId)) return entry
    const known =
      [...this.entries.values()]
        .filter((candidate) => !sessionId || candidate.sessionId === sessionId)
        .map((candidate) => candidate.id)
        .join(', ') || 'none'
    if (entry) {
      throw new Error(
        `Process ${key} was started by another session; only that session can read or close it.`,
      )
    }
    throw new Error(`Unknown process id "${key || '(missing)'}". Known ids: ${known}`)
  }

  private metadata(entry: Entry): Record<string, unknown> {
    return {
      processId: entry.id,
      pid: entry.pid,
      running: entry.running,
      ready: entry.ready,
      exitCode: entry.exitCode,
      command: entry.command,
      args: entry.args,
      cwd: entry.cwd,
      sessionId: entry.sessionId,
      runId: entry.runId,
    }
  }
}
