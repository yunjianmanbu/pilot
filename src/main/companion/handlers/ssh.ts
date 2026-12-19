// 远程 SSH：让配对的控制端（另一台 Pilot / 手机）在这台电脑上执行一条 shell 命令。
//
// 这条路不依赖本机开启 sshd：命令由 Pilot 进程直接起子进程执行，结果按
// `{ stdout, stderr, exitCode, timedOut }` 原样回给控制端。控制端的工具层
// (`remote_ssh`) 会先弹审批框，授权之后才发到这里。
//
// 安全边界：
// - 客户机用户（`client`）不能执行；
// - 仅用于登记的临时凭据（`purpose: 'enroll'`）不能执行（路由层已先拦一次）；
// - 输出有字节上限，超时强制杀掉整棵进程树，避免一条失控命令拖死宿主。
import { spawn } from 'node:child_process'
import { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { connect } from 'node:net'
import { networkInterfaces, userInfo } from 'node:os'
import type { AccessLevel } from '../access-level'
import type { CompanionServer } from '../server'
import type { StoredPhone } from '../types'

const DEFAULT_TIMEOUT_MS = 60_000
const MAX_TIMEOUT_MS = 600_000
const MAX_COMMAND_CHARS = 16_000
const MAX_OUTPUT_BYTES = 256 * 1024
const MAX_PUBLIC_KEY_CHARS = 2048

export interface ShellExecOptions {
  cwd?: string
  timeoutMs?: number
  maxBytes?: number
}

export interface ShellExecResult {
  stdout: string
  stderr: string
  exitCode: number | null
  timedOut: boolean
  truncated: boolean
}

/** 按平台起一个 shell 跑一条命令；Windows 用 cmd.exe，其余用 /bin/sh。 */
export function runShellCommand(
  command: string,
  options: ShellExecOptions = {},
): Promise<ShellExecResult> {
  const file = process.platform === 'win32' ? process.env.ComSpec || 'cmd.exe' : '/bin/sh'
  const args = process.platform === 'win32' ? ['/d', '/s', '/c', command] : ['-c', command]
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const maxBytes = options.maxBytes ?? MAX_OUTPUT_BYTES
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn(file, args, {
        cwd: options.cwd || undefined,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)))
      return
    }
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let keptOut = 0
    let keptErr = 0
    let truncated = false
    let timedOut = false
    const keep = (chunks: Buffer[], already: number, chunk: Buffer): number => {
      const remain = maxBytes - already
      if (remain <= 0) {
        truncated = true
        return already
      }
      if (chunk.length > remain) {
        chunks.push(chunk.subarray(0, remain))
        truncated = true
        return maxBytes
      }
      chunks.push(chunk)
      return already + chunk.length
    }
    child.stdout?.on('data', (chunk: Buffer) => {
      keptOut = keep(stdoutChunks, keptOut, chunk)
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      keptErr = keep(stderrChunks, keptErr, chunk)
    })
    const timer = setTimeout(() => {
      timedOut = true
      killTree(child.pid)
    }, Math.max(1_000, timeoutMs))
    timer.unref?.()
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        exitCode: typeof code === 'number' ? code : null,
        timedOut,
        truncated,
      })
    })
  })
}

/** 超时清理：Windows 上只 kill cmd.exe 会留下子进程，用 taskkill 连树一起停。 */
function killTree(pid: number | undefined): void {
  if (!pid) return
  if (process.platform === 'win32') {
    try {
      spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
    } catch {
      // ignore
    }
    return
  }
  try {
    process.kill(pid, 'SIGKILL')
  } catch {
    // ignore
  }
}

export interface TunnelProbeResult {
  /** 这台电脑现在能不能作为 SSH 隧道目标。 */
  available: boolean
  /** 可用的 SSH 目标（`user@host` 或 `ssh` 配置里的 Host 名）。 */
  target?: string
  port?: number
  /** 不可用的原因。 */
  reason?: string
  /**
   * 这台电脑的操作系统（Node 平台名）。
   *
   * 控制端只凭 `available: false` 知道「对方没开 SSH」，不知道对方是 Mac、
   * Windows 还是 Linux；带上这一位后它能给出对应该系统的开启步骤，
   * 而不是把技术性的探测原因原样丢给用户。
   */
  platform?: NodeJS.Platform
  /**
   * 这个版本的对端支持 `ssh.openSettings`：控制端可以让它自己把系统设置页
   * 打开到 SSH 授权处。旧版对端没有这一位，界面就不显示「打开设置页」按钮。
   */
  canOpenSettings?: boolean
}

export interface TunnelProbeOptions {
  env?: Record<string, string | undefined>
  /** 测试注入：探测本地端口是否在监听（默认 TCP 连 127.0.0.1:port）。 */
  probePort?: (port: number, host: string) => Promise<boolean>
  /** 测试注入：本机可被对端访问的 IPv4 列表（默认读网卡，排除回环与链路本地）。 */
  addresses?: () => string[]
  /** 测试注入：拼 `user@host` 时用的用户名（默认当前系统用户）。 */
  username?: string
  timeoutMs?: number
}

/** 本机非回环 IPv4，排除 169.254.0.0/16（链路本地，路由不可靠）。 */
function localIpv4Addresses(): string[] {
  const out: string[] = []
  try {
    for (const entries of Object.values(networkInterfaces())) {
      for (const entry of entries ?? []) {
        if (entry.family !== 'IPv4' || entry.internal) continue
        if (entry.address.startsWith('169.254.')) continue
        out.push(entry.address)
      }
    }
  } catch {
    // 读不到网卡就当没有，调用方回退到 127.0.0.1。
  }
  return out
}

/** 私有网段优先：局域网里的两台电脑多数落在这些网段。 */
function pickReachableAddress(addresses: string[]): string {
  const rank = (ip: string): number => {
    if (ip.startsWith('192.168.')) return 0
    if (ip.startsWith('10.')) return 1
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return 2
    return 3
  }
  return [...addresses].sort((a, b) => rank(a) - rank(b))[0] ?? ''
}

function defaultUsername(): string {
  try {
    return userInfo().username
  } catch {
    return ''
  }
}

function defaultProbePort(port: number, host: string): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const socket = connect({ port, host })
    let done = false
    const finish = (ok: boolean): void => {
      if (done) return
      done = true
      socket.destroy()
      resolve(ok)
    }
    socket.setTimeout(600)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
  })
}

/**
 * 探测这台电脑能不能被另一台 Pilot 通过 SSH 隧道直连。
 *
 * 优先认 `PILOT_SSH_TUNNEL_TARGET`（用户在环境里显式配好的 `user@host` 或 ssh Host 名）；
 * 没配就看本机 22 端口（或 `PILOT_SSH_PORT`）是否有 sshd 在监听。探测失败不抛错——
 * 调用方据此直接走中继回落，而不是把「没有隧道」当成错误。
 */
export async function probeLocalSshTunnel(
  options: TunnelProbeOptions = {},
): Promise<TunnelProbeResult> {
  const env = options.env ?? process.env
  const configured = (env['PILOT_SSH_TUNNEL_TARGET'] ?? '').trim()
  if (configured) return { available: true, target: configured, platform: process.platform }
  const rawPort = Number(env['PILOT_SSH_PORT'])
  const port = Number.isFinite(rawPort) && rawPort > 0 ? Math.floor(rawPort) : 22
  const host = '127.0.0.1'
  const probe = options.probePort ?? defaultProbePort
  let ok = false
  try {
    ok = await probe(port, host)
  } catch {
    ok = false
  }
  if (ok) {
    // 只回 127.0.0.1 等于没有答案：控制端拿到它会连到它自己，那边也会拒绝。
    // 22 端口确有 sshd 在听时，把本机可被对端直连的地址与当前用户名一起给出去，
    // 这样对端只要开了「远程登录 / OpenSSH 服务器」，控制端点一下就能连上。
    const ip = pickReachableAddress((options.addresses ?? localIpv4Addresses)())
    const rawUser = (options.username ?? defaultUsername()).trim()
    // 控制端的目标白名单只认 ASCII 用户名；带空格/中文的用户名不用，让 ssh 用默认用户名。
    const user = /^[A-Za-z0-9._-]+$/.test(rawUser) ? rawUser : ''
    const target = ip ? (user ? `${user}@${ip}` : ip) : host
    return { available: true, target, port, platform: process.platform }
  }
  return {
    available: false,
    platform: process.platform,
    canOpenSettings: true,
    reason: `本机没有可用的 SSH 隧道目标：未配置 PILOT_SSH_TUNNEL_TARGET，且 ${host}:${port} 没有 sshd 在监听`,
  }
}

/** 打开系统设置页的启动命令（同一平台可能有多条候选，按顺序尝试）。 */
export interface SettingsLaunch {
  command: string
  args: string[]
}

export interface OpenSettingsResult {
  /** 已把「打开设置页」的请求交给本机系统。仍需这台电脑前的人把开关拨开。 */
  opened: boolean
  platform: NodeJS.Platform
  /** 没能自动打开时的原因。 */
  reason?: string
  /** 无法自动打开时给用户的替代命令（例如 Linux 的 sudo systemctl enable --now ssh）。 */
  hint?: string
}

export interface OpenSettingsOptions {
  platform?: NodeJS.Platform
  /** 测试注入：执行一次启动命令并返回退出码（起不来时返回 null）。 */
  run?: (command: string, args: string[]) => Promise<number | null>
}

/**
 * 「授权 SSH 服务」的系统设置页入口。
 *
 * 只是把对方那台电脑的系统设置窗口带到前台：macOS 的「远程登录」要管理员或触控 ID，
 * Windows 的 OpenSSH 服务器要以管理员身份添加 — 都不能、也不该由控制端代劳。
 */
export function buildOpenSettingsLaunches(platform: NodeJS.Platform): SettingsLaunch[] {
  if (platform === 'darwin') {
    return [
      // macOS 13+：系统设置里的「共享」扩展面板。
      {
        command: 'open',
        args: ['x-apple.systempreferences:com.apple.Sharing-Settings.extension'],
      },
      // 更早的系统仍可能只认旧面板 id。
      { command: 'open', args: ['x-apple.systempreferences:com.apple.preference.sharing'] },
    ]
  }
  if (platform === 'win32') {
    // 「设置 → 系统 → 可选功能」：添加 OpenSSH 服务器的入口在这一页。
    return [
      {
        command: process.env.ComSpec || 'cmd.exe',
        args: ['/d', '/c', 'start', '', 'ms-settings:optionalfeatures'],
      },
    ]
  }
  return []
}

export function runSettingsLaunch(command: string, args: string[]): Promise<number | null> {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(command, args, { windowsHide: true, stdio: 'ignore' })
    } catch {
      resolve(null)
      return
    }
    let done = false
    const finish = (code: number | null): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve(code)
    }
    // 设置窗口由系统外壳接管，`open` / `start` 一般立刻返回；吊住时按失败处理，
    // 不把控制端这次请求挂到超时。
    const timer = setTimeout(() => finish(null), 4_000)
    timer.unref?.()
    child.once('error', () => finish(null))
    child.once('close', (code) => finish(typeof code === 'number' ? code : null))
  })
}

/** 在本机（被控端）打开系统设置里的 SSH 授权页。 */
export async function openSshSettings(
  options: OpenSettingsOptions = {},
): Promise<OpenSettingsResult> {
  const platform = options.platform ?? process.platform
  const run = options.run ?? runSettingsLaunch
  const tried: Array<number | null> = []
  for (const launch of buildOpenSettingsLaunches(platform)) {
    const code = await run(launch.command, launch.args)
    if (code === 0) return { opened: true, platform }
    tried.push(code)
  }
  if (platform === 'linux') {
    return {
      opened: false,
      platform,
      reason: '这个系统没有统一的设置页入口',
      hint: 'sudo systemctl enable --now ssh',
    }
  }
  return {
    opened: false,
    platform,
    reason:
      tried.length === 0
        ? '这个系统没有可直接打开的 SSH 设置页'
        : '系统没有响应打开设置页的请求',
  }
}

/**
 * 把控制端的一条 SSH 公钥追加到本机 `~/.ssh/authorized_keys`。
 *
 * 让控制端在本机 sshd 开着时能直接 `ssh user@host` 免密进终端（含系统终端窗口）。
 * 只接受标准的 OpenSSH 公钥行，按 base64 主体去重（注释不同不算新密钥），
 * 重复调用幂等；文件名与权限按 sshd 的要求落成 700 目录 / 600 文件。
 */
export function authorizeSshPublicKey(
  publicKey: string,
  home: string = homedir(),
): { added: boolean; keyType: string } {
  const key = (publicKey ?? '').trim()
  if (!key || key.length > MAX_PUBLIC_KEY_CHARS || /[\r\n]/.test(key)) {
    throw new Error('SSH 公钥格式不正确')
  }
  const parts = key.split(/\s+/)
  const keyType = parts[0] ?? ''
  const body = parts[1] ?? ''
  if (
    !/^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp256|ecdsa-sha2-nistp384|ecdsa-sha2-nistp521)$/.test(
      keyType,
    ) ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(body)
  ) {
    throw new Error('SSH 公钥格式不正确')
  }
  const sshDir = join(home, '.ssh')
  const file = join(sshDir, 'authorized_keys')
  mkdirSync(sshDir, { recursive: true, mode: 0o700 })
  let current = ''
  try {
    current = readFileSync(file, 'utf8')
  } catch {
    // 文件不存在：从空串开始
  }
  const already = current
    .split(/\r?\n/)
    .some((line) => line.trim().split(/\s+/)[1] === body)
  if (already) return { added: false, keyType }
  const next = current && !current.endsWith('\n') ? `${current}\n${key}\n` : `${current}${key}\n`
  writeFileSync(file, next, { encoding: 'utf8', mode: 0o600 })
  for (const call of [() => chmodSync(sshDir, 0o700), () => chmodSync(file, 0o600)]) {
    try {
      call()
    } catch {
      // 权限位改不动不阻断授权本身
    }
  }
  return { added: true, keyType }
}

export async function handleSshRequest(
  host: CompanionServer,
  method: string,
  params: Record<string, unknown>,
  phone: StoredPhone,
  access: AccessLevel = 'paired',
): Promise<unknown> {
  if (
    method !== 'ssh.exec' &&
    method !== 'ssh.tunnel' &&
    method !== 'ssh.openSettings' &&
    method !== 'ssh.authorizeKey'
  ) {
    throw new Error('不支持该操作')
  }
  if (access === 'client' || phone.role === 'client') {
    throw new Error('客户机用户不能在这台电脑上执行 SSH 命令')
  }
  if (phone.purpose === 'enroll') {
    throw new Error('登记凭据不能执行 SSH 命令')
  }
  // 隧道探测只读本机环境，不依赖 host 状态；保留参数是为了与其它 handler 同签名。
  void host
  if (method === 'ssh.tunnel') return probeLocalSshTunnel()
  if (method === 'ssh.openSettings') return openSshSettings()
  if (method === 'ssh.authorizeKey') {
    const publicKey = typeof params['publicKey'] === 'string' ? params['publicKey'] : ''
    return authorizeSshPublicKey(publicKey)
  }
  const rawCommand = typeof params['command'] === 'string' ? params['command'] : ''
  const command = rawCommand.trim()
  if (!command) throw new Error('缺少要执行的命令')
  if (command.length > MAX_COMMAND_CHARS) throw new Error('命令太长')
  let cwd: string | undefined
  const rawCwd = typeof params['cwd'] === 'string' ? params['cwd'].trim() : ''
  if (rawCwd) {
    try {
      if (!statSync(rawCwd).isDirectory()) throw new Error('not a dir')
    } catch {
      throw new Error(`工作目录不存在：${rawCwd}`)
    }
    cwd = rawCwd
  }
  const rawTimeout = Number(params['timeoutMs'])
  const timeoutMs =
    Number.isFinite(rawTimeout) && rawTimeout > 0
      ? Math.min(Math.max(Math.floor(rawTimeout), 1_000), MAX_TIMEOUT_MS)
      : DEFAULT_TIMEOUT_MS
  const result = await runShellCommand(command, { ...(cwd ? { cwd } : {}), timeoutMs })
  return result
}
