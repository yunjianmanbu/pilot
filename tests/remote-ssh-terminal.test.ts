// 「打开 SSH 终端」：把被控端的 `ssh.tunnel` 回答变成一条在本机系统终端里
// 执行的 ssh 命令。这里覆盖三块：
// - 被控端回答的归一化与目标校验（回环地址拒绝、危险字符拒绝）；
// - 三个平台的启动命令拼装（Windows 新控制台窗口、macOS 终端、Linux x-terminal-emulator）；
// - RemoteService.openSshTerminal 的整条调用路径（注入假连接与假终端）。
import { describe, expect, it, vi } from 'vitest'
import {
  buildSshFix,
  buildSshTunnelUnavailableMessage,
  normalizeTunnelProbe,
  resolveSshTerminalTarget,
} from '../src/main/remote/ssh-terminal'
import {
  RemoteService,
  type RemoteTerminalDeps,
} from '../src/main/remote/remote-service'
import type { RemoteTerminalEvent } from '../src/shared/types'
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

const TEST_PUBLIC_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKeyMaterial pilot-test'

interface OpenedDirect {
  target: string
  port?: number
  onData: (chunk: string) => void
  onExit: (code: number | null) => void
}

function serviceWithLink(
  probe: unknown,
  deviceInfo?: unknown,
  deps: RemoteTerminalDeps = {},
): {
  service: RemoteService
  directOpener: ReturnType<typeof vi.fn>
  opened: OpenedDirect[]
  written: string[]
  closedHandle: ReturnType<typeof vi.fn>
  request: ReturnType<typeof vi.fn>
  events: RemoteTerminalEvent[]
} {
  const opened: OpenedDirect[] = []
  const written: string[] = []
  const closedHandle = vi.fn()
  const directOpener = vi.fn(async (options: OpenedDirect) => {
    opened.push(options)
    return {
      write: (data: string) => {
        written.push(data)
      },
      close: closedHandle,
    }
  })
  const events: RemoteTerminalEvent[] = []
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
    // 默认按「局域网直连可达」处理：不真的做 TCP 探测、不真起 ssh 子进程。
    // 公钥固定成一份测试值，避免单测去读或生成真实的 ~/.ssh 密钥。
    {
      isAlias: () => false,
      probe: async () => true,
      publicKey: () => TEST_PUBLIC_KEY,
      directOpener,
      onEvent: (event) => events.push(event),
      ...deps,
    },
  )
  const request = vi.fn(async (method: string) => {
    if (method === 'ssh.tunnel') return probe
    if (method === 'device.info') {
      if (deviceInfo instanceof Error) throw deviceInfo
      return deviceInfo ?? { platform: 'darwin' }
    }
    if (method === 'ssh.authorizeKey') return { ok: true }
    if (method === 'ssh.openSettings') return { ok: true }
    if (method === 'ssh.exec') return { stdout: 'ran', stderr: '', exitCode: 0 }
    throw new Error(`不支持的请求：${method}`)
  })
  const link = { request, close: async () => {} }
  ;(service as unknown as { links: Map<string, unknown> }).links.set('h1', {
    link,
    state: 'online',
  })
  return { service, directOpener, opened, written, closedHandle, request, events }
}

describe('RemoteService.openSshTerminal：局域网直连优先', () => {
  it('探测可达时开直连会话：本机 ssh -tt 子进程，不进中继', async () => {
    const { service, opened, request } = serviceWithLink({
      available: true,
      target: 'user@192.168.0.112',
      port: 2222,
    })
    const result = await service.openSshTerminal('h1')
    expect(result.transport).toBe('direct')
    expect(result.target).toBe('user@192.168.0.112')
    expect(result.port).toBe(2222)
    expect(result.sessionId).toBeTruthy()
    expect(opened).toHaveLength(1)
    expect(opened[0]!.target).toBe('user@192.168.0.112')
    expect(opened[0]!.port).toBe(2222)
    expect(request.mock.calls.map((call) => call[0])).toEqual(['ssh.tunnel', 'ssh.authorizeKey'])
  })

  it('直连前先把本机公钥推给对端，用户只需输一次密码', async () => {
    const { service, request } = serviceWithLink({ available: true, target: 'user@192.168.0.112' })
    await service.openSshTerminal('h1')
    const authorize = request.mock.calls.find((call) => call[0] === 'ssh.authorizeKey')
    expect(authorize?.[1]).toEqual({ publicKey: TEST_PUBLIC_KEY })
  })

  it('旧对端不支持 ssh.authorizeKey 时仍照常开直连终端', async () => {
    const { service, request, opened } = serviceWithLink({
      available: true,
      target: 'user@192.168.0.112',
    })
    request.mockImplementation(async (method: string) => {
      if (method === 'ssh.tunnel') return { available: true, target: 'user@192.168.0.112' }
      if (method === 'ssh.authorizeKey') throw new Error('不支持该操作')
      throw new Error('不支持该操作')
    })
    const result = await service.openSshTerminal('h1')
    expect(result.transport).toBe('direct')
    expect(opened).toHaveLength(1)
  })

  it('attach 之前到达的输出先攒着，attach 时一次补发；之后实时推送', async () => {
    const { service, opened, events } = serviceWithLink({
      available: true,
      target: 'user@192.168.0.112',
      port: 22,
    })
    const result = await service.openSshTerminal('h1')
    opened[0]!.onData('Welcome\r\n')
    expect(events).toEqual([])
    service.attachTerminal(result.sessionId)
    expect(events).toEqual([{ kind: 'data', sessionId: result.sessionId, data: 'Welcome\r\n' }])
    opened[0]!.onData('$ ')
    expect(events[events.length - 1]).toEqual({
      kind: 'data',
      sessionId: result.sessionId,
      data: '$ ',
    })
  })

  it('writeTerminal 把按键写进 ssh 子进程，closeTerminal 收掉它并推 exit', async () => {
    const { service, opened, written, closedHandle, events } = serviceWithLink({
      available: true,
      target: 'user@192.168.0.112',
      port: 22,
    })
    const result = await service.openSshTerminal('h1')
    service.attachTerminal(result.sessionId)
    service.writeTerminal(result.sessionId, 'ls\r')
    expect(written).toEqual(['ls\r'])
    await service.closeTerminal(result.sessionId)
    expect(closedHandle).toHaveBeenCalledTimes(1)
    expect(events[events.length - 1]).toMatchObject({
      kind: 'exit',
      sessionId: result.sessionId,
    })
    expect(opened).toHaveLength(1)
  })

  it('ssh 配置别名不做 TCP 探测，直接当可达交给 ssh 自己连', async () => {
    let probes = 0
    const { service, opened } = serviceWithLink(
      { available: true, target: 'devbox' },
      undefined,
      {
        isAlias: () => true,
        probe: async () => {
          probes += 1
          return false
        },
      },
    )
    const result = await service.openSshTerminal('h1')
    expect(result.transport).toBe('direct')
    expect(probes).toBe(0)
    expect(opened[0]!.target).toBe('devbox')
  })

  it('还没连接时提示先点连接', async () => {
    const service = new RemoteService({} as Store)
    await expect(service.openSshTerminal('h1')).rejects.toThrow('还没有连接')
  })

  it('查询对端 SSH 目标失败时给出可读原因', async () => {
    const { service, request } = serviceWithLink({ available: true, target: 'u@10.0.0.2' })
    request.mockImplementation(async (method: string) => {
      if (method === 'ssh.tunnel') throw new Error('请求超时')
      return { ok: true }
    })
    await expect(service.openSshTerminal('h1')).rejects.toThrow(
      '向对方查询 SSH 目标失败：请求超时',
    )
  })
})

describe('RemoteService.openSshTerminal：直连连不上回退中继', () => {
  it('TCP 探测不通时开经中继的逐行终端，命令经 ssh.exec 交给对端', async () => {
    const { service, request, opened, events } = serviceWithLink(
      { available: true, target: 'embeddedmeng@192.168.0.105', port: 22 },
      undefined,
      { probe: async () => false },
    )
    const result = await service.openSshTerminal('h1')
    expect(result.transport).toBe('relay')
    expect(result.target).toBe('embeddedmeng@192.168.0.105')
    expect(result.port).toBe(22)
    expect(opened).toHaveLength(0)

    service.attachTerminal(result.sessionId)
    service.writeTerminal(result.sessionId, 'pwd\r')
    await vi.waitFor(() => {
      const execCall = request.mock.calls.find((call) => call[0] === 'ssh.exec')
      expect(execCall).toBeTruthy()
    })
    const execCall = request.mock.calls.find((call) => call[0] === 'ssh.exec')
    expect(execCall?.[1]).toMatchObject({ command: 'pwd' })
    expect(execCall?.[2]).toEqual({ timeoutMs: 125_000 })
    await vi.waitFor(() => {
      expect(events.some((event) => event.kind === 'data' && event.data.includes('ran'))).toBe(true)
    })
  })

  it('本机起不来 ssh 子进程（没装 ssh）时回退中继', async () => {
    const { service, request, events } = serviceWithLink(
      { available: true, target: 'user@192.168.0.112', port: 22 },
      undefined,
      {
        directOpener: async () => {
          throw new Error('spawn ssh ENOENT')
        },
      },
    )
    const result = await service.openSshTerminal('h1')
    expect(result.transport).toBe('relay')
    service.attachTerminal(result.sessionId)
    await vi.waitFor(() => {
      expect(events.some((event) => event.kind === 'data')).toBe(true)
    })
    expect(request.mock.calls.some((call) => call[0] === 'ssh.exec')).toBe(false)
  })

  it('对方只探测到 127.0.0.1 时不直连，回退中继终端', async () => {
    const { service, opened } = serviceWithLink({
      available: true,
      target: '127.0.0.1',
      port: 22,
    })
    const result = await service.openSshTerminal('h1')
    expect(result.transport).toBe('relay')
    expect(opened).toHaveLength(0)
  })

  it('对方没开 SSH 也照样开出中继终端，并带回「打开设置页」的修复动作', async () => {
    const { service } = serviceWithLink(
      {
        available: false,
        platform: 'darwin',
        canOpenSettings: true,
        reason: '22 端口没有 sshd',
      },
      { platform: 'darwin' },
    )
    const result = await service.openSshTerminal('h1')
    expect(result.transport).toBe('relay')
    expect(result.fix).toEqual({
      kind: 'open-ssh-settings',
      label: '在对方 Mac 上打开「共享」设置页',
      platform: 'darwin',
    })
    expect(service.sshFix('h1')).toEqual(result.fix)
  })

  it('之后直连成功会清掉旧的修复动作', async () => {
    const { service, request } = serviceWithLink({
      available: false,
      platform: 'win32',
      canOpenSettings: true,
    })
    await service.openSshTerminal('h1')
    expect(service.sshFix('h1')?.platform).toBe('win32')
    request.mockImplementation(async (method: string) => {
      if (method === 'ssh.tunnel') return { available: true, target: 'u@10.0.0.2' }
      return { ok: true }
    })
    const result = await service.openSshTerminal('h1')
    expect(result.transport).toBe('direct')
    expect(service.sshFix('h1')).toBeNull()
  })

  it('断开连接时收掉这台机器的终端', async () => {
    const { service, closedHandle } = serviceWithLink({
      available: true,
      target: 'user@192.168.0.112',
      port: 22,
    })
    await service.openSshTerminal('h1')
    await service.disconnect('h1')
    expect(closedHandle).toHaveBeenCalled()
  })

  it('closeAll 一并收掉开着的终端', async () => {
    const { service, closedHandle } = serviceWithLink({
      available: true,
      target: 'u@10.0.0.9',
      port: 22,
    })
    await service.openSshTerminal('h1')
    await service.closeAll()
    expect(closedHandle).toHaveBeenCalled()
  })

  it('对端没开 SSH 时按对方系统给出开启提示（旧对端补问 device.info）', async () => {
    const { service, request } = serviceWithLink(
      { available: false, reason: 'no sshd' },
      { platform: 'linux' },
    )
    const result = await service.openSshTerminal('h1')
    expect(result.transport).toBe('relay')
    expect(request.mock.calls.map((call) => call[0])).toEqual(['ssh.tunnel', 'device.info'])
    expect(buildSshTunnelUnavailableMessage({ available: false, platform: 'linux', reason: 'no sshd' }))
      .toContain('systemctl enable --now ssh')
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
