// 「打开 SSH 终端」：把被控端的 `ssh.tunnel` 回答变成一条在本机系统终端里
// 执行的 ssh 命令。这里覆盖三块：
// - 被控端回答的归一化与目标校验（回环地址拒绝、危险字符拒绝）；
// - 三个平台的启动命令拼装（Windows 新控制台窗口、macOS 终端、Linux x-terminal-emulator）；
// - RemoteService.openSshTerminal 的整条调用路径（注入假连接与假终端）。
import { describe, expect, it, vi } from 'vitest'
import {
  buildSshFix,
  buildSshTerminalLaunch,
  buildSshTunnelUnavailableMessage,
  normalizeTunnelProbe,
  resolveSshTerminalTarget,
} from '../src/main/remote/ssh-terminal'
import { RemoteService, type SshShellRelayDeps } from '../src/main/remote/remote-service'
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

  it('保留认识的平台名，认不出的丢弃', () => {
    expect(normalizeTunnelProbe({ available: false, platform: 'darwin' })).toEqual({
      available: false,
      platform: 'darwin',
    })
    expect(normalizeTunnelProbe({ available: false, platform: 'solaris' })).toEqual({
      available: false,
    })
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

describe('buildSshTunnelUnavailableMessage', () => {
  it('按对方系统给出对应的开启 SSH 步骤', () => {
    expect(
      buildSshTunnelUnavailableMessage({ available: false, platform: 'darwin' }),
    ).toContain('系统设置 → 通用 → 共享 → 远程登录')
    expect(buildSshTunnelUnavailableMessage({ available: false, platform: 'win32' })).toContain(
      'OpenSSH 服务器',
    )
    expect(buildSshTunnelUnavailableMessage({ available: false, platform: 'linux' })).toContain(
      'systemctl enable --now ssh',
    )
  })

  it('平台未知时给出通用做法，并带上对方返回的原因', () => {
    const text = buildSshTunnelUnavailableMessage({ available: false, reason: '没有 sshd' })
    expect(text).toContain('开启 SSH 服务')
    expect(text).toContain('没有 sshd')
    expect(text).toContain('PILOT_SSH_TUNNEL_TARGET')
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

const TEST_PUBLIC_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKeyMaterial pilot-test'

function serviceWithLink(
  probe: unknown,
  deviceInfo?: unknown,
  relay: SshShellRelayDeps = {},
): {
  service: RemoteService
  openTerminal: ReturnType<typeof vi.fn>
  request: ReturnType<typeof vi.fn>
} {
  const openTerminal = vi.fn(async () => {})
  const store = {
    remoteHosts: () => [
      {
        id: 'h1',
        deviceId: 'device-1',
        deviceName: '测试机',
        relayUrl: 'wss://relay.example.com',
        addedAt: '2026-12-01T00:00:00.000Z',
        kind: 'desktop',
      },
    ],
  } as unknown as Store
  const service = new RemoteService(
    store,
    () => {},
    undefined,
    undefined,
    openTerminal,
    // 默认按「直连可达」处理：不真的做 TCP 探测，也不弹中继终端。
    // 公钥固定成一份测试值，避免单测去读或生成真实的 ~/.ssh 密钥。
    {
      isAlias: () => false,
      probe: async () => true,
      publicKey: () => TEST_PUBLIC_KEY,
      ...relay,
    },
  )
  const request = vi.fn(async (method: string, params?: Record<string, unknown>) => {
    if (method === 'ssh.tunnel') {
      if (probe instanceof Error) throw probe
      return probe
    }
    if (method === 'device.info') {
      if (deviceInfo instanceof Error) throw deviceInfo
      return deviceInfo
    }
    if (method === 'ssh.exec') {
      return {
        stdout: `ran:${String(params?.['command'] ?? '')}`,
        stderr: '',
        exitCode: 0,
        timedOut: false,
      }
    }
    if (method === 'ssh.authorizeKey') {
      return { added: true, keyType: 'ssh-ed25519' }
    }
    throw new Error(`unexpected ${method}`)
  })
  const link = { state: 'online', link: { connected: true, request, close: async () => {} } }
  ;(service as unknown as { links: Map<string, unknown> }).links.set('h1', link)
  return { service, openTerminal, request }
}

/** 调一次 openSshTerminal，把抛出的错误文本取出来（没抛就返回空串）。 */
async function failureText(service: RemoteService): Promise<string> {
  try {
    await service.openSshTerminal('h1')
    return ''
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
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

  it('对方没有 SSH 目标时给出可操作的指引并带上原因', async () => {
    const { service, openTerminal } = serviceWithLink({
      available: false,
      reason: '未配置 PILOT_SSH_TUNNEL_TARGET',
    })
    const text = await failureText(service)
    expect(text).toContain('未配置 PILOT_SSH_TUNNEL_TARGET')
    expect(text).toContain('开启 SSH 服务')
    expect(openTerminal).not.toHaveBeenCalled()
  })

  it('对方没开 SSH 时按对方系统给出开启步骤', async () => {
    const { service, openTerminal } = serviceWithLink(
      { available: false, platform: 'darwin', reason: '22 端口没有 sshd' },
      { platform: 'darwin' },
    )
    const text = await failureText(service)
    expect(text).toContain('系统设置 → 通用 → 共享 → 远程登录')
    expect(text).toContain('22 端口没有 sshd')
    expect(openTerminal).not.toHaveBeenCalled()
  })

  it('旧对端不带平台时补问 device.info 取系统；拿不到就给出通用指引', async () => {
    const withInfo = serviceWithLink({ available: false, reason: 'no sshd' }, { platform: 'linux' })
    expect(await failureText(withInfo.service)).toContain('systemctl enable --now ssh')
    expect(withInfo.request.mock.calls.map((call) => call[0])).toEqual([
      'ssh.tunnel',
      'device.info',
    ])

    const noInfo = serviceWithLink(
      { available: false, reason: 'no sshd' },
      new Error('不支持该操作'),
    )
    expect(await failureText(noInfo.service)).toContain('开启 SSH 服务')
  })

  it('对方有可用 SSH 目标时不多问平台', async () => {
    const { service, request } = serviceWithLink({ available: true, target: 'user@192.168.0.112' })
    await service.openSshTerminal('h1')
    expect(request.mock.calls.map((call) => call[0])).toEqual(['ssh.tunnel', 'ssh.authorizeKey'])
  })

  it('旧对端不支持 ssh.authorizeKey 时仍照常打开终端', async () => {
    const { service, request, openTerminal } = serviceWithLink({
      available: true,
      target: 'user@192.168.0.112',
    })
    request.mockImplementation(async (method: string) => {
      if (method === 'ssh.tunnel') return { available: true, target: 'user@192.168.0.112' }
      throw new Error('不支持该操作')
    })
    const result = await service.openSshTerminal('h1')
    expect(result.transport).toBe('system-terminal')
    expect(openTerminal).toHaveBeenCalledWith('user@192.168.0.112', undefined)
  })

  it('直连打开系统终端前先把本机公钥推给对端，用户只需输一次密码', async () => {
    const { service, request } = serviceWithLink({ available: true, target: 'user@192.168.0.112' })
    await service.openSshTerminal('h1')
    const authorize = request.mock.calls.find((call) => call[0] === 'ssh.authorizeKey')
    expect(authorize?.[1]).toEqual({ publicKey: TEST_PUBLIC_KEY })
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

  it('对方没开 SSH 且支持 ssh.openSettings 时，记住「打开设置页」的修复动作', async () => {
    const { service } = serviceWithLink({
      available: false,
      platform: 'darwin',
      canOpenSettings: true,
      reason: '22 端口没有 sshd',
    })
    expect(await failureText(service)).toContain('远程登录')
    expect(service.sshFix('h1')).toEqual({
      kind: 'open-ssh-settings',
      label: '在对方 Mac 上打开「共享」设置页',
      platform: 'darwin',
    })
  })

  it('旧对端不带 canOpenSettings 时不提供修复动作，只留文字指引', async () => {
    const { service } = serviceWithLink(
      { available: false, platform: 'darwin', reason: '22 端口没有 sshd' },
      { platform: 'darwin' },
    )
    await failureText(service)
    expect(service.sshFix('h1')).toBeNull()
  })

  it('之后成功打开会清掉旧的修复动作', async () => {
    const { service, request } = serviceWithLink({
      available: false,
      platform: 'win32',
      canOpenSettings: true,
    })
    await failureText(service)
    expect(service.sshFix('h1')?.platform).toBe('win32')
    request.mockImplementation(async () => ({ available: true, target: 'u@10.0.0.2' }))
    await service.openSshTerminal('h1')
    expect(service.sshFix('h1')).toBeNull()
  })
})

describe('RemoteService.openSshTerminal：直连不通改走中继', () => {
  it('TCP 探测不通时打开中继终端，命令经 ssh.exec 交给对端', async () => {
    const close = vi.fn(async () => {})
    let openCalls = 0
    let capturedExec:
      | ((command: string, cwd?: string, timeoutMs?: number) => Promise<unknown>)
      | null = null
    const { service, openTerminal, request } = serviceWithLink(
      { available: true, target: 'embeddedmeng@192.168.0.105', port: 22 },
      undefined,
      {
        probe: async () => false,
        open: async (exec) => {
          openCalls += 1
          capturedExec = exec
          return { close }
        },
      },
    )

    const result = await service.openSshTerminal('h1')
    expect(result).toEqual({
      target: 'embeddedmeng@192.168.0.105',
      port: 22,
      transport: 'relay-terminal',
    })
    expect(openTerminal).not.toHaveBeenCalled()
    expect(openCalls).toBe(1)
    expect(capturedExec).toBeTruthy()

    const outcome = await capturedExec!('pwd', '/Users/embeddedmeng', 30_000)
    expect(outcome).toEqual({ stdout: 'ran:pwd', stderr: '', exitCode: 0, timedOut: false })
    const execCall = request.mock.calls.find((call) => call[0] === 'ssh.exec')
    expect(execCall?.[1]).toEqual({
      command: 'pwd',
      cwd: '/Users/embeddedmeng',
      timeoutMs: 30_000,
    })
    // 外层请求比命令自身超时多留 5 秒，避免命令还在跑外层先断。
    expect(execCall?.[2]).toEqual({ timeoutMs: 35_000 })

    // 断开连接时收掉这台机器的中继终端。
    await service.disconnect('h1')
    expect(close).toHaveBeenCalled()
  })

  it('直连探测可达时仍走系统终端，不启中继', async () => {
    let openCalls = 0
    const { service, openTerminal, request } = serviceWithLink(
      { available: true, target: 'user@192.168.0.112', port: 22 },
      undefined,
      {
        probe: async () => true,
        open: async () => {
          openCalls += 1
          return { close: async () => {} }
        },
      },
    )
    const result = await service.openSshTerminal('h1')
    expect(result.transport).toBe('system-terminal')
    expect(openTerminal).toHaveBeenCalledWith('user@192.168.0.112', 22)
    expect(openCalls).toBe(0)
    expect(request.mock.calls.map((call) => call[0])).toEqual(['ssh.tunnel', 'ssh.authorizeKey'])
  })

  it('ssh 配置别名不做探测也不回退中继', async () => {
    let openCalls = 0
    let probes = 0
    const { service, openTerminal } = serviceWithLink(
      { available: true, target: 'devbox' },
      undefined,
      {
        isAlias: () => true,
        probe: async () => {
          probes += 1
          return false
        },
        open: async () => {
          openCalls += 1
          return { close: async () => {} }
        },
      },
    )
    const result = await service.openSshTerminal('h1')
    expect(result.transport).toBe('system-terminal')
    expect(openTerminal).toHaveBeenCalledWith('devbox', undefined)
    expect(probes).toBe(0)
    expect(openCalls).toBe(0)
  })

  it('closeAll 一并收掉开着的经中继终端', async () => {
    const close = vi.fn(async () => {})
    const { service, openTerminal } = serviceWithLink(
      { available: true, target: 'u@10.0.0.9', port: 22 },
      undefined,
      {
        probe: async () => false,
        open: async () => ({ close }),
      },
    )
    const result = await service.openSshTerminal('h1')
    expect(result.transport).toBe('relay-terminal')
    expect(openTerminal).not.toHaveBeenCalled()
    await service.closeAll()
    expect(close).toHaveBeenCalled()
  })
})

describe('buildSshFix', () => {
  it('只有不可用 + 支持远程打开设置 + macOS/Windows 才给修复动作', () => {
    expect(buildSshFix({ available: true, canOpenSettings: true, platform: 'darwin' })).toBeNull()
    expect(buildSshFix({ available: false, platform: 'darwin' })).toBeNull()
    expect(buildSshFix({ available: false, canOpenSettings: true, platform: 'linux' })).toBeNull()
    expect(
      buildSshFix({ available: false, canOpenSettings: true, platform: 'win32' }),
    ).toEqual({
      kind: 'open-ssh-settings',
      label: '在对方电脑上打开「可选功能」设置页',
      platform: 'win32',
    })
  })

  it('normalizeTunnelProbe 保留 canOpenSettings 标记', () => {
    expect(
      normalizeTunnelProbe({ available: false, platform: 'darwin', canOpenSettings: true }),
    ).toEqual({ available: false, platform: 'darwin', canOpenSettings: true })
    expect(normalizeTunnelProbe({ available: false, platform: 'darwin' })).toEqual({
      available: false,
      platform: 'darwin',
    })
  })
})

describe('RemoteService.openSshSettings', () => {
  function settingsService(response: unknown, error?: Error): {
    service: RemoteService
    calls: unknown[][]
  } {
    const calls: unknown[][] = []
    const service = new RemoteService({} as Store)
    const request = vi.fn(async (method: string, params: unknown) => {
      calls.push([method, params])
      if (error) throw error
      return response
    })
    ;(service as unknown as { links: Map<string, unknown> }).links.set('h1', {
      state: 'online',
      link: { connected: true, request },
    })
    return { service, calls }
  }

  it('向对端发 ssh.openSettings 并归一化回答', async () => {
    const { service, calls } = settingsService({ opened: true, platform: 'darwin' })
    expect(await service.openSshSettings('h1')).toEqual({ opened: true, platform: 'darwin' })
    expect(calls[0]?.[0]).toBe('ssh.openSettings')
  })

  it('Linux 对端回答失败时带回原因与替代命令', async () => {
    const { service } = settingsService({
      opened: false,
      platform: 'linux',
      reason: '这个系统没有统一的设置页入口',
      hint: 'sudo systemctl enable --now ssh',
    })
    const out = await service.openSshSettings('h1')
    expect(out.opened).toBe(false)
    expect(out.hint).toBe('sudo systemctl enable --now ssh')
  })

  it('旧版对端不认识 ssh.openSettings 时给出可读提示', async () => {
    const { service } = settingsService(null, new Error('不支持该操作'))
    await expect(service.openSshSettings('h1')).rejects.toThrow('版本较旧')
  })

  it('没有连接时提示先连接', async () => {
    const service = new RemoteService({} as Store)
    await expect(service.openSshSettings('h1')).rejects.toThrow('还没有连接')
  })
})
