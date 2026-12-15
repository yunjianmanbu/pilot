// 「打开 SSH 终端」：把被控端的 `ssh.tunnel` 回答变成一条在本机系统终端里
// 执行的 ssh 命令。这里覆盖三块：
// - 被控端回答的归一化与目标校验（回环地址拒绝、危险字符拒绝）；
// - 三个平台的启动命令拼装（Windows 新控制台窗口、macOS 终端、Linux x-terminal-emulator）；
// - RemoteService.openSshTerminal 的整条调用路径（注入假连接与假终端）。
import { describe, expect, it, vi } from 'vitest'
import {
  buildSshTerminalLaunch,
  normalizeTunnelProbe,
  resolveSshTerminalTarget,
} from '../src/main/remote/ssh-terminal'
import { RemoteService } from '../src/main/remote/remote-service'
import type { Store } from '../src/main/store'

describe('normalizeTunnelProbe', () => {
  it('完整回答保留可用目标、端口与原因', () => {
    expect(
      normalizeTunnelProbe({ available: true, target: ' user@192.168.0.112 ', port: 2222 }),
    ).toEqual({ available: true, target: 'user@192.168.0.112', port: 2222 })
    expect(normalizeTunnelProbe({ available: false, reason: '没装 sshd' })).toEqual({
      available: false,
      reason: '没装 sshd',
    })
  })

  it('字段缺失或形状不对时落到不可用', () => {
    expect(normalizeTunnelProbe(null).available).toBe(false)
    expect(normalizeTunnelProbe({}).available).toBe(false)
    expect(normalizeTunnelProbe({ available: true, port: 'abc' })).toEqual({ available: true })
  })
})

describe('resolveSshTerminalTarget', () => {
  it('可用的 user@host 原样返回', () => {
    expect(
      resolveSshTerminalTarget({ available: true, target: 'embeddedmeng@192.168.0.112', port: 22 }),
    ).toBe('embeddedmeng@192.168.0.112')
  })

  it('不可用时用对方给的原因报错', () => {
    expect(() => resolveSshTerminalTarget({ available: false, reason: '没装 sshd' })).toThrow(
      '没装 sshd',
    )
  })

  it('回环地址拒绝：那会连到控制端自己', () => {
    for (const target of ['127.0.0.1', 'localhost', 'user@localhost', '[::1]', 'user@127.0.0.1']) {
      expect(() => resolveSshTerminalTarget({ available: true, target })).toThrow('回环地址')
    }
  })

  it('带空格或 shell 元字符的目标拒绝', () => {
    for (const target of ['host;rm -rf /', 'host && whoami', 'user@host name', '`id`']) {
      expect(() => resolveSshTerminalTarget({ available: true, target })).toThrow('不支持的字符')
    }
  })
})

describe('buildSshTerminalLaunch', () => {
  it('Windows 用 cmd 的 start 新开控制台窗口跑 ssh，退出后保留窗口', () => {
    expect(buildSshTerminalLaunch('user@192.168.0.112', 2222, 'win32')).toEqual({
      command: 'cmd.exe',
      args: ['/c', 'start', '', 'cmd.exe', '/k', 'ssh', '-p', '2222', 'user@192.168.0.112'],
    })
  })

  it('22 端口不额外写 -p，macOS 交给终端应用', () => {
    const mac = buildSshTerminalLaunch('user@192.168.0.112', 22, 'darwin')
    expect(mac.command).toBe('osascript')
    expect(mac.args.join(' ')).toContain('do script "ssh user@192.168.0.112"')
  })

  it('Linux 用 x-terminal-emulator 执行 ssh', () => {
    expect(buildSshTerminalLaunch('user@mac', undefined, 'linux')).toEqual({
      command: 'x-terminal-emulator',
      args: ['-e', 'ssh', 'user@mac'],
    })
  })
})

function serviceWithLink(probe: unknown): {
  service: RemoteService
  openTerminal: ReturnType<typeof vi.fn>
} {
  const openTerminal = vi.fn(async () => {})
  const service = new RemoteService(
    {} as Store,
    () => {},
    undefined,
    undefined,
    openTerminal,
  )
  const link = {
    state: 'online',
    link: {
      connected: true,
      request: vi.fn(async (method: string) => {
        if (method !== 'ssh.tunnel') throw new Error(`unexpected ${method}`)
        if (probe instanceof Error) throw probe
        return probe
      }),
    },
  }
  ;(service as unknown as { links: Map<string, unknown> }).links.set('h1', link)
  return { service, openTerminal }
}

describe('RemoteService.openSshTerminal', () => {
  it('在线且对方有 SSH 目标时，用该目标与端口调用系统终端', async () => {
    const { service, openTerminal } = serviceWithLink({
      available: true,
      target: 'user@192.168.0.112',
      port: 2222,
    })
    const result = await service.openSshTerminal('h1')
    expect(result).toEqual({
      target: 'user@192.168.0.112',
      port: 2222,
      transport: 'system-terminal',
    })
    expect(openTerminal).toHaveBeenCalledWith('user@192.168.0.112', 2222)
  })

  it('对方只探测到 127.0.0.1 时拒绝，不打开终端', async () => {
    const { service, openTerminal } = serviceWithLink({
      available: true,
      target: '127.0.0.1',
      port: 22,
    })
    await expect(service.openSshTerminal('h1')).rejects.toThrow('回环地址')
    expect(openTerminal).not.toHaveBeenCalled()
  })

  it('对方没有 SSH 目标时把原因带出来', async () => {
    const { service, openTerminal } = serviceWithLink({
      available: false,
      reason: '未配置 PILOT_SSH_TUNNEL_TARGET',
    })
    await expect(service.openSshTerminal('h1')).rejects.toThrow('未配置 PILOT_SSH_TUNNEL_TARGET')
    expect(openTerminal).not.toHaveBeenCalled()
  })

  it('还没连接时提示先点连接', async () => {
    const service = new RemoteService({} as Store)
    await expect(service.openSshTerminal('h1')).rejects.toThrow('还没有连接')
  })

  it('查询对端 SSH 目标失败时给出可读原因', async () => {
    const { service, openTerminal } = serviceWithLink(new Error('请求超时'))
    await expect(service.openSshTerminal('h1')).rejects.toThrow('向对方查询 SSH 目标失败：请求超时')
    expect(openTerminal).not.toHaveBeenCalled()
  })
})
