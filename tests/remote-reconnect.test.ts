import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocket, WebSocketServer } from 'ws'

vi.mock('electron', () => ({
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: () => {
      throw new Error('not available in tests')
    },
    decryptString: () => {
      throw new Error('not available in tests')
    },
  },
}))

import { seal } from '../src/main/companion/helpers'
import { RemotePilotLink } from '../src/main/remote/remote-client'
import { RemoteService } from '../src/main/remote/remote-service'
import type { Store } from '../src/main/store'
import type { PersistedRemoteHost } from '../src/main/store-schema'

/**
 * 一个最小的「中继 + 被控端」替身。
 *
 * 真实用例（`remote-link.test.ts`）要起 connector 进程和完整 CompanionServer，
 * 适合验证协议本身；这里要验证的是「断了之后会不会自己回来」和「假死多久
 * 能被发现」，需要一个能随时掐线、且能决定回不回心跳的对象。
 */
interface FakeRelay {
  url: string
  /** 收到过几次 `hello`：自动重连成功时这个数会从 1 变成 2。 */
  helloCount: number
  /** 是否回 `pong`。关掉用来模拟链路假死。 */
  answerPing: boolean
  /** 掐掉当前所有连接，模拟中继踢人或网络瞬断。 */
  dropAll: () => void
  close: () => Promise<void>
}

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.()
})

async function startRelay(listenPort = 0): Promise<FakeRelay> {
  const server = new WebSocketServer({ host: '127.0.0.1', port: listenPort })
  await new Promise<void>((resolve) => server.once('listening', () => resolve()))
  const port = (server.address() as AddressInfo).port
  const sockets = new Set<WebSocket>()
  const relay: FakeRelay = {
    url: `ws://127.0.0.1:${port}/connector`,
    helloCount: 0,
    answerPing: true,
    dropAll: () => {
      for (const socket of sockets) socket.terminate()
    },
    close: async () => {
      for (const socket of sockets) socket.terminate()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('message', (raw) => {
      let frame: Record<string, unknown>
      try {
        frame = JSON.parse(String(raw)) as Record<string, unknown>
      } catch {
        return
      }
      if (frame['type'] === 'relay.hello') {
        socket.send(JSON.stringify({ type: 'relay.ready', role: 'phone', protocol: 1 }))
        return
      }
      if (frame['type'] !== 'relay.frame') return
      const data = frame['data'] as Record<string, unknown> | null
      if (!data || typeof data !== 'object') return
      if (data['type'] === 'hello') {
        relay.helloCount += 1
        socket.send(JSON.stringify({ type: 'hello.challenge', challenge: 'fake-challenge' }))
        return
      }
      if (data['type'] === 'hello.proof') {
        socket.send(JSON.stringify({ type: 'welcome' }))
        return
      }
      if (data['type'] === 'ping') {
        if (relay.answerPing) socket.send(JSON.stringify({ type: 'pong', t: Date.now() }))
        return
      }
      // 其余请求（system.load 等）故意不回：用例只关心连接本身。
    })
  })
  return relay
}

function credentials(relayUrl: string) {
  return {
    relayUrl,
    access: 'access-token',
    room: 'room-01',
    roomKey: 'k'.repeat(43),
    deviceId: 'device0123456',
    deviceName: '构建机',
    phoneId: 'phone-01',
    token: 't'.repeat(64),
    pcToPhone: 'a'.repeat(43),
    phoneToPc: 'b'.repeat(43),
  }
}

function remoteHost(relayUrl: string): PersistedRemoteHost {
  return {
    id: 'h1',
    deviceId: 'device0123456',
    deviceName: '构建机',
    relayUrl,
    access: 'access-token',
    room: 'room-01',
    roomKey: 'k'.repeat(43),
    phoneId: 'phone-01',
    tokenSealed: seal('t'.repeat(64)),
    keysSealed: seal(
      JSON.stringify({ pcToPhone: 'a'.repeat(43), phoneToPc: 'b'.repeat(43) }),
    ),
    addedAt: '2026-01-01T00:00:00.000Z',
    kind: 'desktop',
  }
}

function fakeStore(hosts: PersistedRemoteHost[]): Store {
  return {
    remoteHosts: () => hosts,
    addRemoteHost: async (record: PersistedRemoteHost) => {
      const at = hosts.findIndex((host) => host.id === record.id)
      if (at >= 0) hosts[at] = record
      else hosts.push(record)
    },
  } as unknown as Store
}

async function waitFor(check: () => boolean, timeoutMs: number, label: string): Promise<void> {
  const started = Date.now()
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error(`等待超时：${label}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

describe('远程链路断线恢复', () => {
  it('连续多个心跳没有回执时判定假死，并通知上层', async () => {
    const relay = await startRelay()
    cleanups.push(() => relay.close())
    relay.answerPing = false
    const lost: string[] = []
    const link = new RemotePilotLink(credentials(relay.url), {
      heartbeatMs: 40,
      heartbeatMissLimit: 2,
      onLost: (reason) => lost.push(reason),
    })
    cleanups.push(() => link.close())

    await link.connect()
    expect(link.connected).toBe(true)

    await waitFor(() => lost.length > 0, 3_000, '判定链路假死')
    expect(lost[0]).toContain('心跳')
    expect(link.connected).toBe(false)
  })

  it('心跳有回执时不误判，主动关闭也不上报断线', async () => {
    const relay = await startRelay()
    cleanups.push(() => relay.close())
    const lost: string[] = []
    const link = new RemotePilotLink(credentials(relay.url), {
      heartbeatMs: 30,
      heartbeatMissLimit: 2,
      onLost: (reason) => lost.push(reason),
    })
    cleanups.push(() => link.close())

    await link.connect()
    // 跑过 7 个心跳周期：若把正常的 pong 也当失败，这里一定会先断开。
    await new Promise((resolve) => setTimeout(resolve, 220))
    expect(lost).toEqual([])
    expect(link.connected).toBe(true)

    await link.close()
    await new Promise((resolve) => setTimeout(resolve, 90))
    expect(lost).toEqual([])
  })

  it('对端不回资源请求但链路健康时保持在线，不重连', async () => {
    const relay = await startRelay()
    cleanups.push(() => relay.close())
    const store = fakeStore([remoteHost(relay.url)])
    // 对端跑满会话时 system.load 会排在长任务后面直到超时，而 socket 与心跳都是好的。
    // 这种「忙」不该被当成断线，否则界面会每分钟「连接已断开，正在重连」一次。
    const service = new RemoteService(store, () => {}, {
      loadTimeoutMs: 40,
      loadRetryMs: 40,
      loadPollMs: 40,
      loadMissesToRebuild: 1_000,
    })
    cleanups.push(() => service.closeAll())

    await service.connect('h1')
    expect(service.list()[0]?.state).toBe('online')

    // 跑过好几轮没有回应：状态必须仍是 online，而且一次都没重新握手。
    await new Promise((resolve) => setTimeout(resolve, 400))
    const view = service.list()[0]
    expect(view?.state).toBe('online')
    expect(view?.loadError).toContain('没有回应')
    expect(relay.helloCount).toBe(1)
  }, 20_000)

  it('socket 还连着却连续多轮没有任何回应时，按半开连接重建', async () => {
    const relay = await startRelay()
    cleanups.push(() => relay.close())
    const store = fakeStore([remoteHost(relay.url)])
    const service = new RemoteService(store, () => {}, {
      loadTimeoutMs: 30,
      loadRetryMs: 30,
      loadPollMs: 40,
      loadMissesToRebuild: 3,
    })
    cleanups.push(() => service.closeAll())

    await service.connect('h1')
    expect(service.list()[0]?.state).toBe('online')

    // 半开连接的兜底：连续多轮没有任何回应，才重建并重新握手。
    await waitFor(() => relay.helloCount >= 2, 8_000, '半开连接兜底后重新握手')
  }, 20_000)

  it('中继断开后自动重连，不需要用户重新点连接', async () => {
    const relay = await startRelay()
    cleanups.push(() => relay.close())
    const store = fakeStore([remoteHost(relay.url)])
    const service = new RemoteService(store)
    cleanups.push(() => service.closeAll())

    await service.connect('h1')
    expect(service.list()[0]?.state).toBe('online')
    expect(relay.helloCount).toBe(1)

    relay.dropAll()
    // 第一次重试间隔 1 秒：状态先退到「连接中」，再一次握手后回到在线。
    await waitFor(() => relay.helloCount >= 2, 8_000, '自动重连的第二次握手')
    await waitFor(() => service.list()[0]?.state === 'online', 8_000, '重连后恢复在线')
  }, 20_000)

  it('启动时自动连上登记表里的主机，不需要手动点连接', async () => {
    const relay = await startRelay()
    cleanups.push(() => relay.close())
    const store = fakeStore([remoteHost(relay.url)])
    const service = new RemoteService(store, () => {}, {
      loadTimeoutMs: 40,
      loadRetryMs: 40,
      loadPollMs: 40,
      loadMissesToRebuild: 1_000,
    })
    cleanups.push(() => service.closeAll())

    await service.autoConnectAll()
    await waitFor(() => service.list()[0]?.state === 'online', 8_000, '启动自动上线')
    expect(relay.helloCount).toBe(1)
  }, 20_000)

  it('中继暂时不可用时保持重试，中继恢复后自动回到在线', async () => {
    // 先占一个空闲端口再放掉：第一次 autoConnectAll 会打到一个没人听的端口。
    const probe = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    await new Promise<void>((resolve) => probe.once('listening', () => resolve()))
    const port = (probe.address() as AddressInfo).port
    await new Promise<void>((resolve) => probe.close(() => resolve()))

    const store = fakeStore([remoteHost(`ws://127.0.0.1:${port}/connector`)])
    const service = new RemoteService(store, () => {}, {
      loadTimeoutMs: 40,
      loadRetryMs: 40,
      loadPollMs: 40,
      loadMissesToRebuild: 1_000,
    })
    cleanups.push(() => service.closeAll())

    await service.autoConnectAll()
    expect(service.list()[0]?.state).toBe('error')

    // 中继回来：第一次重试间隔 1 秒，不需要再调用 connect()，自己回到在线。
    const relay = await startRelay(port)
    cleanups.push(() => relay.close())
    await waitFor(() => service.list()[0]?.state === 'online', 10_000, '重试后恢复在线')
    expect(relay.helloCount).toBeGreaterThanOrEqual(1)
  }, 25_000)
})
