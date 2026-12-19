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
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  isTunnelFailure,
  normalizeRelaySshResult,
  runRemoteSsh,
  runRemoteSshAuto,
  type SshExecResult,
  type SshRelayLink,
} from '../src/main/remote/remote-ssh'
import {
  authorizeSshPublicKey,
  buildOpenSettingsLaunches,
  handleSshRequest,
  openSshSettings,
  probeLocalSshTunnel,
} from '../src/main/companion/handlers/ssh'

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
    expect(out).toEqual({ available: true, target: 'user@host', platform: process.platform })
    expect(probe).not.toHaveBeenCalled()
  })

  it('本地端口在监听时给出对端可直连的私网地址与用户名，而不是 127.0.0.1', async () => {
    const out = await probeLocalSshTunnel({
      env: {},
      probePort: async () => true,
      addresses: () => ['8.8.4.4', '10.0.0.9', '192.168.0.112'],
      username: 'embeddedmeng',
    })
    expect(out).toEqual({
      available: true,
      target: 'embeddedmeng@192.168.0.112',
      port: 22,
      platform: process.platform,
    })
  })

  it('用户名不是 ASCII 或拿不到网卡地址时回退到纯 IP 或 127.0.0.1', async () => {
    const nonAscii = await probeLocalSshTunnel({
      env: {},
      probePort: async () => true,
      addresses: () => ['192.168.0.112'],
      username: '张三',
    })
    expect(nonAscii).toEqual({
      available: true,
      target: '192.168.0.112',
      port: 22,
      platform: process.platform,
    })
    const noAddress = await probeLocalSshTunnel({
      env: {},
      probePort: async () => true,
      addresses: () => [],
      username: 'embeddedmeng',
    })
    expect(noAddress).toEqual({
      available: true,
      target: '127.0.0.1',
      port: 22,
      platform: process.platform,
    })
  })

  it('没有配置且端口不通时返回不可用与原因，不抛错', async () => {
    const out = await probeLocalSshTunnel({
      env: { PILOT_SSH_PORT: '2222' },
      probePort: async () => false,
    })
    expect(out.available).toBe(false)
    expect(out.reason).toContain('127.0.0.1:2222')
    // 不可用时也要报上平台，控制端才能给出对应系统的开启步骤。
    expect(out.platform).toBe(process.platform)
    // 新版对端同时告诉控制端：它可以被远程要求打开系统设置页。
    expect(out.canOpenSettings).toBe(true)
  })
})

describe('openSshSettings：让对方打开系统设置页', () => {
  it('macOS 先试新面板 id，再退到旧面板 id', () => {
    expect(buildOpenSettingsLaunches('darwin').map((l) => l.args[0])).toEqual([
      'x-apple.systempreferences:com.apple.Sharing-Settings.extension',
      'x-apple.systempreferences:com.apple.preference.sharing',
    ])
  })

  it('Windows 用 cmd 的 start 打开「可选功能」设置页', () => {
    const launches = buildOpenSettingsLaunches('win32')
    expect(launches).toHaveLength(1)
    expect(launches[0]?.args).toEqual(['/d', '/c', 'start', '', 'ms-settings:optionalfeatures'])
  })

  it('macOS 新面板 id 打不开时退到旧 id；两条都失败则报失败', async () => {
    const calls: string[] = []
    const first = await openSshSettings({
      platform: 'darwin',
      run: async (_command, args) => {
        calls.push(args[0] ?? '')
        return calls.length === 1 ? 1 : 0
      },
    })
    expect(first).toEqual({ opened: true, platform: 'darwin' })
    expect(calls).toHaveLength(2)

    const failed = await openSshSettings({
      platform: 'darwin',
      run: async () => null,
    })
    expect(failed.opened).toBe(false)
    expect(failed.reason).toContain('没有响应')
  })

  it('Linux 没有统一入口：不开命令，直接给出可执行的替代命令', async () => {
    const run = vi.fn(async () => 0)
    const out = await openSshSettings({ platform: 'linux', run })
    expect(run).not.toHaveBeenCalled()
    expect(out.opened).toBe(false)
    expect(out.hint).toBe('sudo systemctl enable --now ssh')
  })

  it('客户机用户不能让被控端打开设置页', async () => {
    const phone = { id: 'p1', role: 'client', purpose: 'control' } as never
    await expect(
      handleSshRequest({} as never, 'ssh.openSettings', {}, phone, 'client'),
    ).rejects.toThrow('客户机用户')
  })

  it('登记凭据同样被拦', async () => {
    const phone = { id: 'p1', role: 'paired', purpose: 'enroll' } as never
    await expect(
      handleSshRequest({} as never, 'ssh.openSettings', {}, phone, 'paired'),
    ).rejects.toThrow('登记凭据')
  })
})

describe('authorizeSshPublicKey：把控制端公钥写进 authorized_keys', () => {
  const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleKeyBody pilot-agent'

  it('首次写入 ~/.ssh/authorized_keys，重复同一把公钥不再追加', () => {
    const home = mkdtempSync(join(tmpdir(), 'pilot-ssh-key-'))
    try {
      expect(authorizeSshPublicKey(KEY, home)).toEqual({ added: true, keyType: 'ssh-ed25519' })
      const file = join(home, '.ssh', 'authorized_keys')
      expect(readFileSync(file, 'utf8')).toBe(`${KEY}\n`)
      // 只换注释不算新密钥：按 base64 主体去重。
      const sameKeyOtherComment = KEY.replace('pilot-agent', 'another-comment')
      expect(authorizeSshPublicKey(sameKeyOtherComment, home).added).toBe(false)
      expect(readFileSync(file, 'utf8')).toBe(`${KEY}\n`)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('已有内容时另起一行追加，不覆盖原行', () => {
    const home = mkdtempSync(join(tmpdir(), 'pilot-ssh-key-'))
    try {
      const file = join(home, '.ssh', 'authorized_keys')
      mkdirSync(join(home, '.ssh'), { recursive: true })
      writeFileSync(file, 'ssh-rsa AAAAB3NzaExisting old-key', 'utf8')
      authorizeSshPublicKey(KEY, home)
      expect(readFileSync(file, 'utf8')).toBe(`ssh-rsa AAAAB3NzaExisting old-key\n${KEY}\n`)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('格式不对的公钥直接拒绝', () => {
    const home = mkdtempSync(join(tmpdir(), 'pilot-ssh-key-'))
    try {
      for (const bad of ['', 'hello', 'ssh-ed25519', 'bash -c id AAAA', 'ssh-rsa AAAA\nssh-rsa B']) {
        expect(() => authorizeSshPublicKey(bad, home)).toThrow('SSH 公钥格式不正确')
      }
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})
