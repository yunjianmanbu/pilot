// 内嵌远程终端的交互改进：直连断开原因、中继行终端的方向键历史、Ctrl+U 清行与 Ctrl+L 清屏。
import { describe, expect, it, vi } from 'vitest'
import { DIRECT_SSH_LOST_REASON, buildDirectSshArgs } from '../src/main/remote/embedded-terminal'
import { RemoteService, type RemoteTerminalDeps } from '../src/main/remote/remote-service'
import type { RemoteTerminalEvent } from '../src/shared/types'
import type { Store } from '../src/main/store'

const TEST_PUBLIC_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKeyMaterial pilot-test'

interface OpenedDirect {
  target: string
  port?: number
  onData: (chunk: string) => void
  onExit: (code: number | null) => void
}

function serviceWithLink(
  probe: unknown,
  deps: RemoteTerminalDeps = {},
): {
  service: RemoteService
  opened: OpenedDirect[]
  request: ReturnType<typeof vi.fn>
  events: RemoteTerminalEvent[]
} {
  const opened: OpenedDirect[] = []
  const events: RemoteTerminalEvent[] = []
  const directOpener = vi.fn(async (options: OpenedDirect) => {
    opened.push(options)
    return { write: () => {}, close: vi.fn() }
  })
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
    if (method === 'device.info') return { platform: 'darwin' }
    if (method === 'ssh.authorizeKey') return { ok: true }
    if (method === 'ssh.exec') return { stdout: 'ran', stderr: '', exitCode: 0 }
    throw new Error(`不支持的请求：${method}`)
  })
  const link = { request, close: async () => {} }
  ;(service as unknown as { links: Map<string, unknown> }).links.set('h1', {
    link,
    state: 'online',
  })
  return { service, opened, request, events }
}

function execCommands(request: ReturnType<typeof vi.fn>): string[] {
  return request.mock.calls
    .filter((call) => call[0] === 'ssh.exec')
    .map((call) => (call[1] as { command: string }).command)
}

describe('直连终端：ssh 参数带保活', () => {
  it('带 ServerAlive 保活与 accept-new 主机密钥策略，非 22 端口才加 -p', () => {
    const args = buildDirectSshArgs('user@192.168.0.112', 2222)
    expect(args).toContain('-tt')
    expect(args.join(' ')).toContain('StrictHostKeyChecking=accept-new')
    expect(args.join(' ')).toContain('ServerAliveInterval=30')
    expect(args.join(' ')).toContain('ServerAliveCountMax=3')
    expect(args.slice(-3)).toEqual(['-p', '2222', 'user@192.168.0.112'])
    expect(buildDirectSshArgs('user@h', 22).slice(-1)).toEqual(['user@h'])
  })
})

describe('直连终端：断开时给出可读原因', () => {
  it('ssh 以 255 退出时 exit 事件带原因，界面不必只显示「连接已断开（exit 255）」', async () => {
    const { service, opened, events } = serviceWithLink({
      available: true,
      target: 'user@192.168.0.112',
      port: 22,
    })
    const result = await service.openSshTerminal('h1')
    expect(result.transport).toBe('direct')
    service.attachTerminal(result.sessionId)
    opened[0]!.onExit(255)
    const exit = events.find((event) => event.kind === 'exit')
    expect(exit).toMatchObject({ kind: 'exit', code: 255, reason: DIRECT_SSH_LOST_REASON })
  })

  it('正常退出（exit 0）不带人为原因', async () => {
    const { service, opened, events } = serviceWithLink({
      available: true,
      target: 'user@192.168.0.112',
      port: 22,
    })
    const result = await service.openSshTerminal('h1')
    service.attachTerminal(result.sessionId)
    opened[0]!.onExit(0)
    const exit = events.find((event) => event.kind === 'exit')
    expect(exit).toEqual({ kind: 'exit', sessionId: result.sessionId, code: 0 })
  })
})

describe('中继行终端：方向键历史与编辑快捷键', () => {
  async function relaySession(): Promise<{
    service: RemoteService
    request: ReturnType<typeof vi.fn>
    events: RemoteTerminalEvent[]
    sessionId: string
  }> {
    const { service, request, events } = serviceWithLink(
      { available: true, target: 'embeddedmeng@192.168.0.105', port: 22 },
      { probe: async () => false },
    )
    const result = await service.openSshTerminal('h1')
    expect(result.transport).toBe('relay')
    service.attachTerminal(result.sessionId)
    return { service, request, events, sessionId: result.sessionId }
  }

  it('上箭头回放上一条命令，不再把 `A` 当成字符写进输入行', async () => {
    const { service, request, sessionId } = await relaySession()
    service.writeTerminal(sessionId, 'pwd\r')
    await vi.waitFor(() => {
      expect(execCommands(request)).toHaveLength(1)
    })
    service.writeTerminal(sessionId, '\x1b[A\r')
    await vi.waitFor(() => {
      expect(execCommands(request)).toHaveLength(2)
    })
    expect(execCommands(request)).toEqual(['pwd', 'pwd'])
  })

  it('下箭头回到末尾时恢复正在编辑的草稿', async () => {
    const { service, request, sessionId } = await relaySession()
    service.writeTerminal(sessionId, 'ls\r')
    await vi.waitFor(() => {
      expect(execCommands(request)).toHaveLength(1)
    })
    service.writeTerminal(sessionId, 'echo\x1b[A\x1b[B ok\r')
    await vi.waitFor(() => {
      expect(execCommands(request)).toHaveLength(2)
    })
    expect(execCommands(request)).toEqual(['ls', 'echo ok'])
  })

  it('Ctrl+U 清掉当前输入行，之后输入的命令不含被清掉的前缀', async () => {
    const { service, request, sessionId } = await relaySession()
    service.writeTerminal(sessionId, 'abc\x15ls\r')
    await vi.waitFor(() => {
      expect(execCommands(request)).toHaveLength(1)
    })
    expect(execCommands(request)).toEqual(['ls'])
  })

  it('Ctrl+L 清屏重画提示符，不触发远端命令', async () => {
    const { service, request, events, sessionId } = await relaySession()
    service.writeTerminal(sessionId, '\x0c')
    await vi.waitFor(() => {
      expect(
        events.some((event) => event.kind === 'data' && event.data.includes('\x1b[2J')),
      ).toBe(true)
    })
    expect(execCommands(request)).toEqual([])
  })
})
