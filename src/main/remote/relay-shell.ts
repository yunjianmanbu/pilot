// 经中继的远程命令终端：直连 ssh 不通时，在控制端开一个系统终端窗口，
// 里面的每一条命令经 companion 中继的 `ssh.exec` 交给对端执行。
//
// 为什么不是真的 ssh 会话：中继只转发请求/响应帧，没有交互式字节流，也没有
// TCP 转发（见 `pilot-connector/server.mjs`），所以拿不到一个 pty，也做不了
// ProxyCommand。这里做的是逐行执行的远程 shell：本机终端里由
// `relay-shell-client.mjs` 读一行、发一条 `ssh.exec`、打印对端输出。
//
// 安全边界：
// - 中继终端服务只监听 127.0.0.1 的随机端口，客户端必须带一次性 token 才能发命令；
// - 每条命令仍走已有的 `ssh.exec`（对端按 host-only 方法与访问级别校验）；
// - 终端窗口关掉后服务自动收掉，不留常驻端口。
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WebSocketServer, type WebSocket } from 'ws'
import type { SshTerminalLaunch } from './ssh-terminal'

/** 直连探测的等待上限：TCP 握手没回应就按不可达处理，不再拖长用户等待。 */
export const DIRECT_PROBE_TIMEOUT_MS = 2_500
/** 每条经中继命令的默认超时（对端 `ssh.exec` 自身上限 600s）。 */
export const RELAY_SHELL_TIMEOUT_MS = 120_000
const RELAY_SHELL_MAX_TIMEOUT_MS = 600_000
const CLIENT_FILE = 'relay-shell-client.mjs'
const LAUNCH_FILE = 'relay-shell-launch.cmd'

/** 把目标里的主机名拆出来：`user@[::1]` → `::1`。 */
export function sshHostOf(target: string): string {
  const at = target.lastIndexOf('@')
  const host = at >= 0 ? target.slice(at + 1) : target
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
}

/**
 * 目标是不是 ssh_config 里的别名（`devbox` 这种没有点号的简写）。
 *
 * 这类目标的地址由 ssh 自己从配置里解析，控制端做 TCP 探测只会拿到「解析不到」，
 * 不能据此判定直连不通，所以别名不走中继回退，保持原来的直连行为。
 */
export function looksLikeSshAlias(target: string): boolean {
  const host = sshHostOf(target).toLowerCase()
  if (!host) return true
  if (host === 'localhost') return false
  if (host.includes(':')) return false
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return false
  return !host.includes('.')
}

/** 从控制端直连探测目标的 SSH 端口是否可达；拒绝、超时、解析失败都算不可达。 */
export function probeDirectSsh(
  target: string,
  port = 22,
  timeoutMs = DIRECT_PROBE_TIMEOUT_MS,
): Promise<boolean> {
  const host = sshHostOf(target)
  if (!host || !Number.isFinite(port) || port <= 0) return Promise.resolve(false)
  return new Promise<boolean>((resolve) => {
    let settled = false
    const socket = connect({ host, port })
    const finish = (ok: boolean): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      resolve(ok)
    }
    const timer = setTimeout(() => finish(false), timeoutMs)
    timer.unref?.()
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
  })
}

/** 一条命令经中继在对端执行；返回 `ssh.exec` 的 `{ stdout, stderr, exitCode, timedOut }`。 */
export type RelayShellExec = (
  command: string,
  cwd?: string,
  timeoutMs?: number,
) => Promise<unknown>

export interface RelayShellHub {
  /** 给终端里的客户端连接的回环地址（含路径，不含 token）。 */
  url: string
  /** 一次性令牌，客户端在第一条 `hello` 帧里带上。 */
  token: string
  close(): Promise<void>
}

/**
 * 启动本机回环的中继转发服务：终端里的客户端每发一条 `exec`，
 * 这里就调一次 `exec`（调用方接的是 `link.request('ssh.exec', …)`）并把结果回给它。
 */
export async function startRelayShellHub(
  exec: RelayShellExec,
  options: { onIdle?: () => void } = {},
): Promise<RelayShellHub> {
  const token = randomBytes(24).toString('hex')
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await new Promise<void>((resolve, reject) => {
    wss.once('listening', () => resolve())
    wss.once('error', (error) => reject(error))
  })
  const address = wss.address()
  const port = typeof address === 'object' && address ? address.port : 0
  if (!port) {
    await new Promise<void>((resolve) => wss.close(() => resolve()))
    throw new Error('经中继的终端服务启动失败：拿不到本机端口')
  }

  let openClients = 0
  let idleTimer: ReturnType<typeof setTimeout> | null = null
  wss.on('connection', (socket: WebSocket) => {
    openClients += 1
    if (idleTimer) {
      clearTimeout(idleTimer)
      idleTimer = null
    }
    let authed = false
    socket.on('close', () => {
      // 终端窗口关掉（最后一个客户端断开）后收掉回环服务；留 1 秒让瞬时重连不被误杀。
      openClients = Math.max(0, openClients - 1)
      if (openClients > 0) return
      idleTimer = setTimeout(() => options.onIdle?.(), 1_000)
      idleTimer.unref?.()
    })
    const send = (payload: unknown): void => {
      try {
        socket.send(JSON.stringify(payload))
      } catch {
        // 终端已经关掉，丢弃这条回包即可。
      }
    }
    socket.on('message', (data) => {
      let message: Record<string, unknown>
      try {
        message = JSON.parse(String(data)) as Record<string, unknown>
      } catch {
        return
      }
      if (message['type'] === 'hello') {
        authed = String(message['token'] ?? '') === token
        send(authed ? { type: 'ready' } : { type: 'denied' })
        if (!authed) socket.close()
        return
      }
      if (!authed || message['type'] !== 'exec') return
      const id = message['id']
      const command = typeof message['command'] === 'string' ? message['command'].trim() : ''
      if (!command) return
      const cwd =
        typeof message['cwd'] === 'string' && message['cwd'].trim() ? message['cwd'].trim() : undefined
      const rawTimeout = Number(message['timeoutMs'])
      const timeoutMs =
        Number.isFinite(rawTimeout) && rawTimeout > 0
          ? Math.min(Math.floor(rawTimeout), RELAY_SHELL_MAX_TIMEOUT_MS)
          : RELAY_SHELL_TIMEOUT_MS
      void exec(command, cwd, timeoutMs).then(
        (result) => send({ type: 'result', id, ok: true, result }),
        (error: unknown) =>
          send({
            type: 'result',
            id,
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          }),
      )
    })
  })

  return {
    url: `ws://127.0.0.1:${port}/relay-shell`,
    token,
    close: () =>
      new Promise<void>((resolve) => {
        for (const client of wss.clients) {
          try {
            client.terminate()
          } catch {
            // ignore
          }
        }
        wss.close(() => resolve())
      }),
  }
}

function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/**
 * 生成「打开一个新终端窗口运行中继终端客户端」的命令。
 *
 * - Windows：写一个 `.cmd` 包装（先设 `ELECTRON_RUN_AS_NODE=1` 再跑脚本），
 *   `cmd /c start "" cmd /k call <cmd>` 把它放进新控制台窗口；
 * - macOS：AppleScript 让「终端」执行 `ELECTRON_RUN_AS_NODE=1 <exe> <script> <url> <token>`；
 * - Linux：`x-terminal-emulator -e env ELECTRON_RUN_AS_NODE=1 …`。
 */
export function buildRelayShellLaunch(options: {
  platform?: NodeJS.Platform
  nodeExecutable: string
  scriptPath: string
  wrapperPath?: string
  url: string
  token: string
  cwd?: string
}): SshTerminalLaunch {
  const platform = options.platform ?? process.platform
  const extra = options.cwd ? [options.cwd] : []
  if (platform === 'win32') {
    return {
      command: 'cmd.exe',
      args: ['/c', 'start', '', 'cmd.exe', '/k', 'call', options.wrapperPath ?? options.scriptPath],
    }
  }
  if (platform === 'darwin') {
    const line = [
      `ELECTRON_RUN_AS_NODE=1`,
      shQuote(options.nodeExecutable),
      shQuote(options.scriptPath),
      shQuote(options.url),
      shQuote(options.token),
      ...extra.map(shQuote),
    ].join(' ')
    return {
      command: 'osascript',
      args: [
        '-e',
        `tell application "Terminal" to do script "${line.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`,
        '-e',
        'tell application "Terminal" to activate',
      ],
    }
  }
  return {
    command: 'x-terminal-emulator',
    args: [
      '-e',
      'env',
      'ELECTRON_RUN_AS_NODE=1',
      options.nodeExecutable,
      options.scriptPath,
      options.url,
      options.token,
      ...extra,
    ],
  }
}

/** 写进终端里运行的中继终端客户端脚本（Node 22 自带全局 WebSocket，不依赖 node_modules）。 */
export const RELAY_SHELL_CLIENT = `// Pilot 经中继的远程命令终端客户端：由控制端主进程生成，在系统终端窗口里运行。
// 每输入一行命令就发给本机回环服务，由主进程经 companion 中继到对端执行（ssh.exec）。
import { createInterface } from 'node:readline'

const args = process.argv.slice(2)
const url = args[0] || ''
const token = args[1] || ''
let cwd = args[2] || ''
if (!url || !token) {
  console.error('用法：node relay-shell-client.mjs <url> <token> [cwd]')
  process.exit(2)
}

let seq = 0
let pending = null
let settled = false
const WebSocketImpl = globalThis.WebSocket
if (typeof WebSocketImpl !== 'function') {
  console.error('当前运行环境不支持 WebSocket，无法使用经中继的远程终端')
  process.exit(2)
}
const ws = new WebSocketImpl(url)
const rl = createInterface({ input: process.stdin, output: process.stdout })
const prompt = () => (cwd ? cwd + ' relay$ ' : 'relay$ ')

function printResult(message) {
  if (!message.ok) {
    console.error('[失败] ' + (message.error || '执行失败'))
    return
  }
  const result = message.result || {}
  if (typeof result.stdout === 'string' && result.stdout) process.stdout.write(result.stdout)
  if (typeof result.stderr === 'string' && result.stderr) process.stderr.write(result.stderr)
  if (result.timedOut) console.error('[命令超时，已在对方电脑上终止]')
  else if (typeof result.exitCode === 'number' && result.exitCode !== 0) {
    console.error('[exit ' + result.exitCode + ']')
  }
}

function send(message) {
  ws.send(JSON.stringify(message))
}

function ask(id, command, cwdForCommand, after) {
  pending = { after }
  send({ type: 'exec', id, command, cwd: cwdForCommand || undefined })
}

rl.on('line', (line) => {
  const text = line.trim()
  if (!text) {
    rl.setPrompt(prompt())
    rl.prompt()
    return
  }
  if (text === 'exit' || text === 'quit') {
    ws.close()
    return
  }
  if (pending) return
  rl.pause()
  if (text === 'cd' || text.startsWith('cd ')) {
    const target = text.slice(2).trim().replace(/^["']|["']$/g, '')
    if (!target || target === '~') {
      cwd = ''
      rl.resume()
      rl.setPrompt(prompt())
      rl.prompt()
      return
    }
    if (/^(\\/|[A-Za-z]:)/.test(target)) {
      cwd = target
      rl.resume()
      rl.setPrompt(prompt())
      rl.prompt()
      return
    }
    if (cwd) {
      const parts = cwd.split('/').filter(Boolean)
      for (const piece of target.split('/')) {
        if (!piece || piece === '.') continue
        if (piece === '..') parts.pop()
        else parts.push(piece)
      }
      cwd = parts.join('/')
      rl.resume()
      rl.setPrompt(prompt())
      rl.prompt()
      return
    }
    // 还不知道对端的当前目录：让对端自己算一次绝对路径。
    const id = ++seq
    ask(id, 'cd ' + target + ' && pwd', '', (message) => {
      const out = message.ok && message.result && typeof message.result.stdout === 'string'
        ? message.result.stdout.trim()
        : ''
      if (out) cwd = out.split(/\\r?\\n/)[0]
      else printResult(message)
    })
    return
  }
  const id = ++seq
  ask(id, text, cwd, (message) => printResult(message))
})

ws.addEventListener('open', () => send({ type: 'hello', token }))
ws.addEventListener('message', (event) => {
  let message
  try {
    message = JSON.parse(String(event.data))
  } catch {
    return
  }
  if (message.type === 'ready') {
    console.log('直连 SSH 不通，已改走中继打开远程终端（对方电脑上的 shell，逐行执行）。输入命令回车执行，exit 退出。')
    rl.setPrompt(prompt())
    rl.prompt()
    return
  }
  if (message.type === 'denied') {
    console.error('中继终端认证失败')
    process.exit(1)
  }
  if (message.type === 'result') {
    const current = pending
    if (!current) return
    pending = null
    try {
      current.after(message)
    } finally {
      rl.resume()
      rl.setPrompt(prompt())
      rl.prompt()
    }
  }
})
ws.addEventListener('close', () => {
  if (!settled) {
    settled = true
    console.log('')
    console.log('[中继终端已断开]')
    process.exit(0)
  }
})
ws.addEventListener('error', () => {
  if (!settled) {
    settled = true
    console.error('[中继连接出错，无法打开远程终端]')
    process.exit(1)
  }
})
rl.on('close', () => {
  try {
    ws.close()
  } catch {
    // ignore
  }
  if (!settled) {
    settled = true
    process.exit(0)
  }
})
`

export interface OpenRelayShellOptions {
  exec: RelayShellExec
  /** 测试注入：控制端平台与 Electron 可执行文件。 */
  platform?: NodeJS.Platform
  nodeExecutable?: string
  /** 客户端初始工作目录（默认空 = 对端默认目录）。 */
  cwd?: string
}

/** 把客户端脚本（和 Windows 包装）写进临时目录，返回路径。 */
export async function prepareRelayShellFiles(
  url: string,
  token: string,
  nodeExecutable: string = process.execPath,
): Promise<{
  dir: string
  scriptPath: string
  wrapperPath: string
}> {
  const dir = join(tmpdir(), 'pilot-relay-shell')
  await mkdir(dir, { recursive: true })
  const scriptPath = join(dir, CLIENT_FILE)
  const wrapperPath = join(dir, LAUNCH_FILE)
  await writeFile(scriptPath, RELAY_SHELL_CLIENT, 'utf8')
  await writeFile(
    wrapperPath,
    `@echo off\r\nset ELECTRON_RUN_AS_NODE=1\r\n"${nodeExecutable}" "${scriptPath}" "${url}" "${token}"\r\n`,
    'utf8',
  )
  return { dir, scriptPath, wrapperPath }
}

/**
 * 打开一个经中继的远程命令终端，并返回一个关闭函数（进程退出或连接全部断开时调）。
 *
 * 失败时会把刚起的回环服务收掉，不留下监听端口。
 */
export async function openRelayShellTerminal(
  options: OpenRelayShellOptions,
): Promise<{ close: () => Promise<void> }> {
  let closed = false
  let hub: RelayShellHub | null = null
  const close = async (): Promise<void> => {
    if (closed) return
    closed = true
    if (hub) await hub.close()
  }
  hub = await startRelayShellHub(options.exec, { onIdle: () => void close() })
  let launch: SshTerminalLaunch
  try {
    const files = await prepareRelayShellFiles(
      hub.url,
      hub.token,
      options.nodeExecutable ?? process.execPath,
    )
    launch = buildRelayShellLaunch({
      ...(options.platform ? { platform: options.platform } : {}),
      nodeExecutable: options.nodeExecutable ?? process.execPath,
      scriptPath: files.scriptPath,
      wrapperPath: files.wrapperPath,
      url: hub.url,
      token: hub.token,
      ...(options.cwd ? { cwd: options.cwd } : {}),
    })
  } catch (error) {
    await close()
    throw error
  }

  try {
    await new Promise<void>((resolve, reject) => {
      let child
      try {
        child = spawn(launch.command, launch.args, {
          detached: true,
          stdio: 'ignore',
          windowsHide: false,
        })
      } catch (error) {
        reject(new Error(`打开终端失败：${error instanceof Error ? error.message : String(error)}`))
        return
      }
      child.once('error', (error) => reject(new Error(`打开终端失败：${error.message}`)))
      child.once('spawn', () => {
        child.unref()
        resolve()
      })
    })
  } catch (error) {
    await close()
    throw error
  }
  return { close }
}
