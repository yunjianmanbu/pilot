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
import { statSync } from 'node:fs'
import { connect } from 'node:net'
import type { AccessLevel } from '../access-level'
import type { CompanionServer } from '../server'
import type { StoredPhone } from '../types'

const DEFAULT_TIMEOUT_MS = 60_000
const MAX_TIMEOUT_MS = 600_000
const MAX_COMMAND_CHARS = 16_000
const MAX_OUTPUT_BYTES = 256 * 1024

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
}

export interface TunnelProbeOptions {
  env?: Record<string, string | undefined>
  /** 测试注入：探测本地端口是否在监听（默认 TCP 连 127.0.0.1:port）。 */
  probePort?: (port: number, host: string) => Promise<boolean>
  timeoutMs?: number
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
  if (configured) return { available: true, target: configured }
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
  if (ok) return { available: true, target: host, port }
  return {
    available: false,
    reason: `本机没有可用的 SSH 隧道目标：未配置 PILOT_SSH_TUNNEL_TARGET，且 ${host}:${port} 没有 sshd 在监听`,
  }
}

export async function handleSshRequest(
  host: CompanionServer,
  method: string,
  params: Record<string, unknown>,
  phone: StoredPhone,
  access: AccessLevel = 'paired',
): Promise<unknown> {
  if (method !== 'ssh.exec' && method !== 'ssh.tunnel') throw new Error('不支持该操作')
  if (access === 'client' || phone.role === 'client') {
    throw new Error('客户机用户不能在这台电脑上执行 SSH 命令')
  }
  if (phone.purpose === 'enroll') {
    throw new Error('登记凭据不能执行 SSH 命令')
  }
  // 隧道探测只读本机环境，不依赖 host 状态；保留参数是为了与其它 handler 同签名。
  void host
  if (method === 'ssh.tunnel') return probeLocalSshTunnel()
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
