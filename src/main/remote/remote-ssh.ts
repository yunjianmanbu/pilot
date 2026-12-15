// 远程 SSH 的两层传输：能打隧道就走 SSH 隧道，隧道不通自动回落到 companion 中继。
//
// 第一层（隧道）：用系统 `ssh` 客户端直连被控端的 SSH 目标（`ssh [opts] target command`），
// 数据走 SSH 自己的加密通道，不经过中继服务器；被控端在 NAT 后面或本机没有可用
// sshd 时，连接会以 OpenSSH 约定的退出码 255（或 spawn 错误）失败。
//
// 第二层（中继）：隧道失败后把同一条命令通过已经建立的 companion 中继连接发给
// 被控端的 `ssh.exec` handler（见 `companion/handlers/ssh.ts`），由那边的 Pilot 进程
// 直接起子进程执行。这样「打不通隧道」不会变成「功能不可用」，只是换一条路。
//
// 判定隧道失败只看连接层信号（exit 255 / 超时无输出 / 进程起不来），不把远端命令
// 自己的非零退出码当成隧道故障——否则一条 `exit 1` 的命令会被白白发两遍。
import { spawn } from 'node:child_process'

const TUNNEL_CONNECT_TIMEOUT_MS = 8_000
const TUNNEL_MAX_OUTPUT_BYTES = 256 * 1024
/** OpenSSH 约定：ssh 自己出错（连不上、认证失败等）时退出码为 255。 */
const SSH_CONNECTION_FAILED_CODE = 255

export interface SshExecResult {
  stdout: string
  stderr: string
  exitCode: number | null
  timedOut: boolean
  truncated: boolean
}

export type SshTransport = 'tunnel' | 'relay'

export interface SshRunOutcome {
  transport: SshTransport
  result: SshExecResult
  /** 隧道尝试失败的原因；走隧道成功或本来没有隧道目标时缺省。 */
  tunnelError?: string
}

export interface SshRelayLink {
  request(
    method: string,
    params?: Record<string, unknown>,
    options?: { timeoutMs?: number },
  ): Promise<unknown>
}

export type TunnelExecutor = (
  target: string,
  command: string,
  timeoutMs: number,
) => Promise<SshExecResult>

export interface SshRunOptions {
  /** 走中继回落的连接（`RemotePilotLink` 满足这个形状）。 */
  link: SshRelayLink
  command: string
  cwd?: string
  timeoutMs?: number
  /** 被控端的 SSH 目标（`ssh` 的 Host 或 `user@host`）；为空则跳过隧道直接走中继。 */
  tunnelTarget?: string
  /** 测试注入：执行一次隧道命令，默认调用系统 `ssh`。 */
  execTunnel?: TunnelExecutor
}

const DEFAULT_TIMEOUT_MS = 60_000

/** 把 cwd 与命令拼成远端 shell 能直接执行的一行（POSIX 单引号转义）。 */
function withCwd(command: string, cwd?: string): string {
  if (!cwd) return command
  return `cd '${cwd.replace(/'/g, `'\\''`)}' && ${command}`
}

function emptyResult(partial: Partial<SshExecResult> = {}): SshExecResult {
  return {
    stdout: partial.stdout ?? '',
    stderr: partial.stderr ?? '',
    exitCode: partial.exitCode ?? null,
    timedOut: partial.timedOut ?? false,
    truncated: partial.truncated ?? false,
  }
}

/** 默认隧道执行器：直接起系统 `ssh` 客户端，BatchMode 保证不会卡在密码提示上。 */
export const execSshTunnel: TunnelExecutor = (target, command, timeoutMs) =>
  new Promise<SshExecResult>((resolve, reject) => {
    let child
    try {
      child = spawn(
        'ssh',
        [
          '-o',
          'BatchMode=yes',
          '-o',
          `ConnectTimeout=${Math.max(1, Math.ceil(TUNNEL_CONNECT_TIMEOUT_MS / 1000))}`,
          '-o',
          'StrictHostKeyChecking=accept-new',
          target,
          command,
        ],
        { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
      )
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)))
      return
    }
    const out: Buffer[] = []
    const err: Buffer[] = []
    let bytes = 0
    let truncated = false
    let timedOut = false
    const keep = (bucket: Buffer[], chunk: Buffer): void => {
      const remain = TUNNEL_MAX_OUTPUT_BYTES - bytes
      if (remain <= 0) {
        truncated = true
        return
      }
      if (chunk.length > remain) {
        bucket.push(chunk.subarray(0, remain))
        bytes += remain
        truncated = true
        return
      }
      bucket.push(chunk)
      bytes += chunk.length
    }
    child.stdout?.on('data', (chunk: Buffer) => keep(out, chunk))
    child.stderr?.on('data', (chunk: Buffer) => keep(err, chunk))
    const timer = setTimeout(() => {
      timedOut = true
      try {
        child.kill()
      } catch {
        // ignore
      }
    }, Math.max(1_000, timeoutMs))
    timer.unref?.()
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve(
        emptyResult({
          stdout: Buffer.concat(out).toString('utf8'),
          stderr: Buffer.concat(err).toString('utf8'),
          exitCode: typeof code === 'number' ? code : null,
          timedOut,
          truncated,
        }),
      )
    })
  })

/**
 * 这次隧道调用是不是「根本没打通」。
 *
 * 只有连接层失败才算：OpenSSH 退出码 255、进程被信号杀掉（exitCode 为 null 且
 * 没有任何输出），或者超时且一个字节都没收到。远端命令自己返回非零退出码
 * （如 `exit 1`）是正常执行结果，不能再回落到中继重跑一遍。
 */
export function isTunnelFailure(result: SshExecResult): boolean {
  if (result.exitCode === SSH_CONNECTION_FAILED_CODE) return true
  if (result.exitCode === null && !result.stdout && !result.stderr) return true
  if (result.timedOut && !result.stdout && !result.stderr) return true
  return false
}

/** 把中继返回的 unknown 归一化成执行结果，字段缺失时给安全默认值。 */
export function normalizeRelaySshResult(value: unknown): SshExecResult {
  if (!value || typeof value !== 'object') return emptyResult()
  const record = value as Record<string, unknown>
  return {
    stdout: typeof record['stdout'] === 'string' ? record['stdout'] : '',
    stderr: typeof record['stderr'] === 'string' ? record['stderr'] : '',
    exitCode: typeof record['exitCode'] === 'number' ? record['exitCode'] : null,
    timedOut: record['timedOut'] === true,
    truncated: record['truncated'] === true,
  }
}

/**
 * 执行一条远程 SSH 命令：有隧道目标就先打隧道，隧道连接层失败就回落到中继。
 *
 * 返回值里的 `transport` 明确告诉上层这次实际走的是哪条路；`tunnelError` 保留
 * 隧道失败原因，供界面或日志说明「为什么这次走了中继」。
 */
/**
 * 自动流程：先向被控端问一次「你这里能不能当 SSH 隧道目标」（`ssh.tunnel`，走中继，
 * 很轻），能就带着目标进 `runRemoteSsh` 先打隧道，不能或对端版本太旧不支持该方法
 * 就直接走中继回落。调用方不必自己关心探测，只拿最终的 `transport` 结果。
 */
export async function runRemoteSshAuto(options: SshRunOptions): Promise<SshRunOutcome> {
  if ((options.tunnelTarget ?? '').trim()) return runRemoteSsh(options)
  let target: string | undefined
  try {
    const raw = await options.link.request('ssh.tunnel', {}, { timeoutMs: 5_000 })
    if (raw && typeof raw === 'object') {
      const record = raw as Record<string, unknown>
      const value = record['target']
      if (record['available'] === true && typeof value === 'string' && value.trim()) {
        target = value.trim()
      }
    }
  } catch {
    // 对端版本不支持 ssh.tunnel：忽略探测，直接走中继执行。
  }
  return runRemoteSsh(target ? { ...options, tunnelTarget: target } : options)
}

export async function runRemoteSsh(options: SshRunOptions): Promise<SshRunOutcome> {
  const command = options.command.trim()
  if (!command) throw new Error('缺少要执行的命令')
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const target = (options.tunnelTarget ?? '').trim()

  let tunnelError: string | undefined
  if (target) {
    const exec = options.execTunnel ?? execSshTunnel
    try {
      const result = await exec(target, withCwd(command, options.cwd), timeoutMs)
      if (!isTunnelFailure(result)) return { transport: 'tunnel', result }
      tunnelError = result.stderr.trim() || `SSH 隧道连接失败（exit ${result.exitCode ?? 'unknown'}）`
    } catch (error) {
      tunnelError = error instanceof Error ? error.message : String(error)
    }
  }

  try {
    const raw = await options.link.request(
      'ssh.exec',
      {
        command,
        ...(options.cwd ? { cwd: options.cwd } : {}),
        timeoutMs,
      },
      { timeoutMs: timeoutMs + 5_000 },
    )
    const outcome: SshRunOutcome = { transport: 'relay', result: normalizeRelaySshResult(raw) }
    if (tunnelError) outcome.tunnelError = tunnelError
    return outcome
  } catch (error) {
    const relayError = error instanceof Error ? error.message : String(error)
    throw new Error(
      tunnelError
        ? `SSH 隧道不通（${tunnelError}），中继回落也失败：${relayError}`
        : `中继执行失败：${relayError}`,
    )
  }
}
