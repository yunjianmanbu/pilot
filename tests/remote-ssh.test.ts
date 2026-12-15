// 远程 SSH 的两层传输：能打 SSH 隧道就走隧道，连接层失败才回落 companion 中继。
//
// 这里用注入的假隧道执行器和假中继连接，覆盖：
// - 隧道成功 → 不再发中继请求；
// - 隧道连接失败（exit 255 / spawn 失败）→ 自动回落中继，并保留失败原因；
// - 远端命令自己的非零退出码不触发回落（否则命令会跑两遍）；
// - 隧道目标为空时直接走中继；
// - 两条路都不通时错误里带上隧道原因；
// - 被控端的隧道探测（环境变量 / 端口探测）。
import { describe, expect, it, vi } from 'vitest'
import {
  isTunnelFailure,
  normalizeRelaySshResult,
  runRemoteSsh,
  runRemoteSshAuto,
  type SshExecResult,
  type SshRelayLink,
} from '../src/main/remote/remote-ssh'
import { probeLocalSshTunnel } from '../src/main/companion/handlers/ssh'

const result = (partial: Partial<SshExecResult> = {}): SshExecResult => ({
  stdout: partial.stdout ?? '',
  stderr: partial.stderr ?? '',
  // exitCode 允许显式传 null（进程被信号杀掉），不能用 ?? 兜底成 0。
  exitCode: 'exitCode' in partial ? partial.exitCode! : 0,
  timedOut: partial.timedOut ?? false,
  truncated: partial.truncated ?? false,
})

function fakeLink(response: unknown = null): {
  link: SshRelayLink
  calls: Array<{ method: string; params: Record<string, unknown> }>
} {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = []
  return {
    calls,
    link: {
      request: async (method, params) => {
        calls.push({ method, params: params ?? {} })
        if (response instanceof Error) throw response
        return response
      },
    },
  }
}

describe('runRemoteSsh：隧道优先、失败回落中继', () => {
  it('隧道成功时走隧道，不再发中继请求', async () => {
    const { link, calls } = fakeLink({ stdout: 'from relay' })
    const execTunnel = vi.fn(async () => result({ stdout: 'from tunnel' }))
    const outcome = await runRemoteSsh({
      link,
      command: 'echo hi',
      tunnelTarget: 'mac',
      execTunnel,
    })
    expect(outcome.transport).toBe('tunnel')
    expect(outcome.result.stdout).toBe('from tunnel')
    expect(outcome.tunnelError).toBeUndefined()
    expect(execTunnel).toHaveBeenCalledOnce()
    expect(calls).toHaveLength(0)
  })

  it('隧道连接失败（exit 255）回落中继并带上原因', async () => {
    const { link, calls } = fakeLink(result({ stdout: 'from relay', exitCode: 0 }))
    const execTunnel = vi.fn(async () =>
      result({ stderr: 'ssh: connect to host mac port 22: Connection refused', exitCode: 255 }),
    )
    const outcome = await runRemoteSsh({
      link,
      command: 'uname -a',
      tunnelTarget: 'mac',
      execTunnel,
    })
    expect(outcome.transport).toBe('relay')
    expect(outcome.result.stdout).toBe('from relay')
    expect(outcome.tunnelError).toContain('Connection refused')
    expect(calls).toEqual([
      { method: 'ssh.exec', params: { command: 'uname -a', timeoutMs: 60_000 } },
    ])
  })

  it('隧道进程起不来（spawn 抛错）同样回落中继', async () => {
    const { link, calls } = fakeLink({ stdout: 'relay ok', exitCode: 0 })
    const execTunnel = vi.fn(async () => {
      throw new Error('spawn ssh ENOENT')
    })
    const outcome = await runRemoteSsh({
      link,
      command: 'pwd',
      tunnelTarget: 'mac',
      execTunnel,
    })
    expect(outcome.transport).toBe('relay')
    expect(outcome.tunnelError).toContain('ENOENT')
    expect(calls).toHaveLength(1)
  })

  it('远端命令自己返回非零退出码不算隧道失败，不回落中继', async () => {
    const { link, calls } = fakeLink({ stdout: 'relay should not run' })
    const execTunnel = vi.fn(async () => result({ stderr: 'no such file', exitCode: 1 }))
    const outcome = await runRemoteSsh({
      link,
      command: 'cat missing.txt',
      tunnelTarget: 'mac',
      execTunnel,
    })
    expect(outcome.transport).toBe('tunnel')
    expect(outcome.result.exitCode).toBe(1)
    expect(calls).toHaveLength(0)
  })

  it('没有隧道目标时直接走中继，不尝试隧道', async () => {
    const { link, calls } = fakeLink({ stdout: 'relay', exitCode: 0 })
    const execTunnel = vi.fn(async () => result({ stdout: 'should not run' }))
    const outcome = await runRemoteSsh({ link, command: 'whoami', execTunnel })
    expect(outcome.transport).toBe('relay')
    expect(execTunnel).not.toHaveBeenCalled()
    expect(calls[0]?.method).toBe('ssh.exec')
  })

  it('隧道与中继都失败时，错误里同时带出两段原因', async () => {
    const { link } = fakeLink(new Error('等待电脑回应超时'))
    await expect(
      runRemoteSsh({
        link,
        command: 'uptime',
        tunnelTarget: 'mac',
        execTunnel: async () => result({ stderr: 'ssh: connect timed out', exitCode: 255 }),
      }),
    ).rejects.toThrow(/ssh: connect timed out.*等待电脑回应超时/)
  })

  it('cwd 会以 POSIX 引号前缀传进隧道命令，同时原样经中继发出', async () => {
    const seen: string[] = []
    const { link, calls } = fakeLink(result({ stdout: 'ok' }))
    await runRemoteSsh({
      link,
      command: 'ls',
      cwd: "/tmp/it's here",
      tunnelTarget: 'mac',
      execTunnel: async (_target, command) => {
        seen.push(command)
        return result({ exitCode: 255, stderr: 'unreachable' })
      },
    })
    expect(seen[0]).toBe(`cd '/tmp/it'\\''s here' && ls`)
    expect(calls[0]?.params['cwd']).toBe("/tmp/it's here")
  })
})

describe('runRemoteSshAuto：先问对端隧道目标，再决定走哪条路', () => {
  it('对端报告有隧道目标且隧道打通时走隧道', async () => {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = []
    const link: SshRelayLink = {
      request: async (method, params) => {
        calls.push({ method, params: params ?? {} })
        if (method === 'ssh.tunnel') return { available: true, target: 'mac' }
        return result({ stdout: 'relay' })
      },
    }
    const execTunnel = vi.fn(async (_target: string, _command: string) => result({ stdout: 'tunnel' }))
    const outcome = await runRemoteSshAuto({ link, command: 'uptime', execTunnel })
    expect(outcome.transport).toBe('tunnel')
    expect(outcome.result.stdout).toBe('tunnel')
    expect(calls.map((call) => call.method)).toEqual(['ssh.tunnel'])
    expect(execTunnel).toHaveBeenCalledWith('mac', 'uptime', 60_000)
  })

  it('对端说没有隧道目标时直接走中继', async () => {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = []
    const link: SshRelayLink = {
      request: async (method, params) => {
        calls.push({ method, params: params ?? {} })
        if (method === 'ssh.tunnel') return { available: false, reason: 'no sshd' }
        return { stdout: 'relay out', exitCode: 0 }
      },
    }
    const execTunnel = vi.fn(async () => result({ stdout: 'should not run' }))
    const outcome = await runRemoteSshAuto({ link, command: 'whoami', execTunnel })
    expect(outcome.transport).toBe('relay')
    expect(execTunnel).not.toHaveBeenCalled()
    expect(calls.map((call) => call.method)).toEqual(['ssh.tunnel', 'ssh.exec'])
  })

  it('对端不支持 ssh.tunnel（探测报错）时直接走中继，不把探测错误抛出去', async () => {
    const calls: string[] = []
    const link: SshRelayLink = {
      request: async (method) => {
        calls.push(method)
        if (method === 'ssh.tunnel') throw new Error('不支持该操作')
        return { stdout: 'relay out', exitCode: 0 }
      },
    }
    const outcome = await runRemoteSshAuto({ link, command: 'whoami' })
    expect(outcome.transport).toBe('relay')
    expect(outcome.tunnelError).toBeUndefined()
    expect(calls).toEqual(['ssh.tunnel', 'ssh.exec'])
  })
})

describe('isTunnelFailure / normalizeRelaySshResult', () => {
  it('exit 255、空输出被信号杀掉、超时且无输出都算隧道失败', () => {
    expect(isTunnelFailure(result({ exitCode: 255 }))).toBe(true)
    expect(isTunnelFailure(result({ exitCode: null }))).toBe(true)
    expect(isTunnelFailure(result({ exitCode: null, timedOut: true }))).toBe(true)
  })

  it('正常退出、远端命令非零退出、超时但有输出都不算隧道失败', () => {
    expect(isTunnelFailure(result({ exitCode: 0 }))).toBe(false)
    expect(isTunnelFailure(result({ exitCode: 1, stderr: 'oops' }))).toBe(false)
    expect(isTunnelFailure(result({ exitCode: null, timedOut: true, stdout: 'partial' }))).toBe(false)
  })

  it('中继返回缺字段时归一化成安全默认值', () => {
    expect(normalizeRelaySshResult(null)).toEqual({
      stdout: '',
      stderr: '',
      exitCode: null,
      timedOut: false,
      truncated: false,
    })
    expect(normalizeRelaySshResult({ stdout: 'x', exitCode: 2, timedOut: true })).toEqual({
      stdout: 'x',
      stderr: '',
      exitCode: 2,
      timedOut: true,
      truncated: false,
    })
  })
})

describe('probeLocalSshTunnel：被控端的隧道探测', () => {
  it('PILOT_SSH_TUNNEL_TARGET 有值时直接可用', async () => {
    const probe = vi.fn(async () => false)
    const out = await probeLocalSshTunnel({
      env: { PILOT_SSH_TUNNEL_TARGET: ' user@host ' },
      probePort: probe,
    })
    expect(out).toEqual({ available: true, target: 'user@host' })
    expect(probe).not.toHaveBeenCalled()
  })

  it('本地端口在监听时返回 127.0.0.1 目标', async () => {
    const out = await probeLocalSshTunnel({
      env: {},
      probePort: async () => true,
    })
    expect(out).toEqual({ available: true, target: '127.0.0.1', port: 22 })
  })

  it('没有配置且端口不通时返回不可用与原因，不抛错', async () => {
    const out = await probeLocalSshTunnel({
      env: { PILOT_SSH_PORT: '2222' },
      probePort: async () => false,
    })
    expect(out.available).toBe(false)
    expect(out.reason).toContain('127.0.0.1:2222')
  })
})
