import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'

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

import type { Store } from '../src/main/store'
import { CompanionServer } from '../src/main/companion/server'
import { pairRemoteDesktop, pairRemoteDesktopByCode, RemotePilotLink } from '../src/main/remote/remote-client'
import { parseRemoteCodePairing, parseRemotePairingText } from '../src/main/remote/remote-pairing'
import { codePairSecret, uniqueCodeInfo } from '../src/main/companion/unique-code'

/**
 * A 端（界面机）走的是中继上的 phone 角色，所以这里必须有一个真实的
 * pilot-connector 充当盲转发，否则测到的只是一个假协议的自洽。
 */
const CONNECTOR = [
  new URL('../../pilot-connector/server.mjs', import.meta.url),
  new URL('../pilot-connector/server.mjs', import.meta.url),
]
  .map((url) => fileURLToPath(url))
  .find((file) => existsSync(file))

const WORKSPACE = {
  path: 'C:\\work\\demo',
  name: 'demo',
  addedAt: '2026-01-01T00:00:00.000Z',
  lastOpenedAt: '2026-01-01T00:00:00.000Z',
  sessionCount: 1,
  hasMemory: false,
}

const SESSION = {
  id: 'sessremote01',
  title: '远程会话',
  workspacePath: WORKSPACE.path,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-02T00:00:00.000Z',
  running: false,
  paused: false,
  canContinue: false,
  messageCount: 0,
}

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.()
})

async function removeDataDir(dir: string): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
      return
    } catch (error) {
      if (attempt === 4) throw error
      await new Promise((resolve) => setTimeout(resolve, 100 * (attempt + 1)))
    }
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createNetServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close(() => resolve(port))
    })
  })
}

async function waitForHealth(url: string): Promise<void> {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    try {
      const response = await fetch(url)
      if (response.ok) return
    } catch {
      // 还没开始监听
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error('connector did not become healthy')
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return
  child.kill('SIGTERM')
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      resolve()
    }, 3_000)
    child.once('exit', () => {
      clearTimeout(timer)
      resolve()
    })
  })
}

async function startConnector(): Promise<{ url: string; stop: () => Promise<void> }> {
  const port = await freePort()
  const child: ChildProcess = spawn(process.execPath, [CONNECTOR as string], {
    env: {
      ...process.env,
      PORT: String(port),
      BIND: '127.0.0.1',
      WS_PATH: '/connector',
    },
    stdio: 'ignore',
  })
  const stop = (): Promise<void> => stopChild(child)
  cleanups.push(stop)
  await waitForHealth(`http://127.0.0.1:${port}/healthz`)
  return { url: `ws://127.0.0.1:${port}/connector`, stop }
}

async function createHostServer(relayUrl: string): Promise<CompanionServer> {
  const dataDir = await mkdtemp(join(tmpdir(), 'pilot-remote-'))
  const store = {
    settingsView: () => ({ model: 'deepseek-chat', theme: 'dark', relayUrl: '' }),
    workspaces: () => [WORKSPACE],
    phoneRoots: () => [WORKSPACE.path],
    sessions: () => [SESSION],
    activeWorkspace: () => WORKSPACE.path,
  } as unknown as Store
  const server = new CompanionServer({
    store,
    runner: {} as never,
    dataDir,
    assetsDir: fileURLToPath(new URL('../companion', import.meta.url)),
    deviceName: 'Host Desktop',
    appVersion: '0.1.0-test',
    billing: { report: () => Promise.reject(new Error('billing is not stubbed in this test')) },
    relayUrl,
    appUrl: '',
    onStatus: () => undefined,
    // 这些用例关心的是传输与解析，配对审批本身另有覆盖（companion-server.test.ts）。
    onEvent: (event) => {
      if (event.type !== 'companion.pair_request') return
      server.resolvePairing(event.request.requestId, true)
    },
  })
  await server.init()
  cleanups.push(async () => {
    await server.stop()
    await removeDataDir(dataDir)
  })
  await server.setEnabled(true)
  return server
}

function payloadOf(url: string): string {
  const at = url.indexOf('#p=')
  expect(at).toBeGreaterThan(-1)
  return url.slice(at + 3)
}

describe('parseRemotePairingText', () => {
  const payload = {
    v: 1,
    r: 'wss://relay.example.com/c/9f3a',
    d: 'device0123456',
    k: 'lookup0123456789abcdef',
    s: 'secret0123456789abcdef',
    p: Buffer.from(new Uint8Array(64).fill(7)).toString('base64url'),
    n: '家里的台式',
    x: 'room0123456789abcdef',
    h: 'roomkey0123456789abcdef',
    a: 'home:0123456789abcdef',
  }
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')

  it('完整链接、#p= 片段、裸载荷三种写法等价', () => {
    const fromLink = parseRemotePairingText(`pilot://pair#p=${encoded}`)
    const fromFragment = parseRemotePairingText(encoded)
    const fromBare = parseRemotePairingText(`#p=${encoded}`)
    for (const target of [fromLink, fromFragment, fromBare]) {
      expect(target).toMatchObject({
        relayUrl: payload.r,
        room: payload.x,
        roomKey: payload.h,
        access: payload.a,
        deviceId: payload.d,
        deviceName: payload.n,
        lookup: payload.k,
        secret: payload.s,
      })
    }
  })

  it('中继模式下缺房间信息时在联网之前就说清楚', () => {
    // `l` 存在＝对方配了中继（`pairing.ts:109-114` 三者同分支写），此时缺
    // `x`/`h` 一定会连不上房间，必须在解析阶段就报错。
    const broken = Buffer.from(
      JSON.stringify({ ...payload, l: 'ws://192.168.1.9:47820/ws', x: '', h: '' }),
      'utf8',
    ).toString('base64url')
    expect(() => parseRemotePairingText(broken)).toThrow('中继房间')
  })

  it('纯局域网接入码（没有 l、没有房间）可以直接解析', () => {
    // 两台桌面端在同一局域网、都没配中继时是这个形状：`r` 就是被控端自己
    // 的 `/ws`，也是「客户端当被控端」的主路径。
    const lanOnly = Buffer.from(
      JSON.stringify({ ...payload, r: 'ws://192.168.1.9:47820/ws', x: undefined, h: undefined, a: undefined }),
      'utf8',
    ).toString('base64url')
    const target = parseRemotePairingText(lanOnly)
    expect(target.relayUrl).toBe('ws://192.168.1.9:47820/ws')
    expect(target.room).toBe('')
    expect(target.roomKey).toBe('')
  })

  it('电脑公钥长度不对时拒绝', () => {
    const broken = Buffer.from(
      JSON.stringify({ ...payload, p: Buffer.from(new Uint8Array(32)).toString('base64url') }),
      'utf8',
    ).toString('base64url')
    expect(() => parseRemotePairingText(broken)).toThrow('电脑公钥')
  })

  it('随便一段文本不会被当成接入码', () => {
    expect(() => parseRemotePairingText('hello world')).toThrow()
    expect(() => parseRemotePairingText('')).toThrow('请粘贴')
  })
})

describe('parseRemoteCodePairing', () => {
  const RELAY = 'wss://relay.example.com/connector#k=home:0123456789abcdef'

  it('规范化唯一码与密码，房间名和密钥都用唯一码、盐另行现算', () => {
    const pairing = parseRemoteCodePairing({
      code: '123 456-789',
      password: 'ab-cd ef',
      relayUrl: RELAY,
    })
    expect(pairing.code).toBe('123456789')
    expect(pairing.password).toBe('ABCDEF')
    expect(pairing.target).toMatchObject({
      relayUrl: 'wss://relay.example.com/connector',
      access: 'home:0123456789abcdef',
      room: '123456789',
      roomKey: '123456789',
      secret: codePairSecret('123456789', 'ABCDEF'),
      hostPublicKey: '',
    })
  })

  it('唯一码或密码长度不对时在联网之前就报错', () => {
    expect(() => parseRemoteCodePairing({ code: '12345678', password: 'ABCDEF', relayUrl: RELAY })).toThrow(
      '9 位数字',
    )
    expect(() => parseRemoteCodePairing({ code: '123456789', password: 'ABC', relayUrl: RELAY })).toThrow(
      '6 位',
    )
  })

  it('中继地址不合格时明确报错，默认走官方中继', () => {
    expect(() =>
      parseRemoteCodePairing({ code: '123456789', password: 'ABCDEF', relayUrl: 'http://x' }),
    ).toThrow('中继地址')
    const fallback = parseRemoteCodePairing({ code: '123456789', password: 'ABCDEF' })
    expect(fallback.target.relayUrl).toMatch(/^wss:\/\//)
  })
})

describe.skipIf(!CONNECTOR)('remote pilot link over the relay', () => {
  it('A 端配对后能列出 B 端的会话', async () => {
    const { url: relayUrl } = await startConnector()
    const host = await createHostServer(relayUrl)
    const pairing = await host.createPairing()
    expect(pairing.mode).toBe('cloud')

    // A 端手上只有这段文本，其余全靠协议自己协商。
    const target = parseRemotePairingText(pairing.url)
    expect(target.relayUrl).toBe(relayUrl)
    expect(target.deviceName).toBe('Host Desktop')

    const credentials = await pairRemoteDesktop(target, { name: '桌面 A' })
    expect(credentials.token).toBeTruthy()
    expect(credentials.pcToPhone).not.toBe(credentials.phoneToPc)

    const link = new RemotePilotLink(credentials)
    cleanups.push(() => link.close())
    await link.connect()

    const listed = (await link.request('sessions.list')) as {
      sessions: Array<{ id: string; title: string }>
      workspaces: Array<{ name: string }>
    }
    expect(listed.sessions).toHaveLength(1)
    expect(listed.sessions[0]).toMatchObject({ id: SESSION.id, title: SESSION.title })
    expect(listed.workspaces[0]).toMatchObject({ name: WORKSPACE.name })
  }, 40_000)

  it('A 端能收到 B 端推送的运行事件（与手机端同源的 event 帧）', async () => {
    const { url: relayUrl } = await startConnector()
    const host = await createHostServer(relayUrl)
    const pairing = await host.createPairing()
    const credentials = await pairRemoteDesktop(parseRemotePairingText(pairing.url))
    const events: Array<{ type: string; text?: string; sessionId?: string }> = []
    const link = new RemotePilotLink(credentials, {
      onAgentEvent: (event) => events.push(event as { type: string; text?: string; sessionId?: string }),
    })
    cleanups.push(() => link.close())
    await link.connect()
    // 先确认链路可用（握手完成、sessions.list 有应答），再让 B 端推送。
    await link.request('sessions.list')
    host.notify({ type: 'message.delta', sessionId: SESSION.id, runId: 'run-x', text: '你好' })
    host.notify({ type: 'run.completed', sessionId: SESSION.id, runId: 'run-x', status: 'completed', steps: 1, usage: {} as never, durationMs: 1 })
    for (let attempt = 0; attempt < 100 && events.length < 2; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    expect(events.map((event) => event.type)).toContain('message.delta')
    expect(events[0]).toMatchObject({ type: 'message.delta', sessionId: SESSION.id, text: '你好' })
    expect(events.map((event) => event.type)).toContain('run.completed')
  }, 40_000)

  it('A 端心跳在真实链路上被回答，不会被误判成断线', async () => {
    const { url: relayUrl } = await startConnector()
    const host = await createHostServer(relayUrl)
    const pairing = await host.createPairing()
    const credentials = await pairRemoteDesktop(parseRemotePairingText(pairing.url))
    const lost: string[] = []
    const link = new RemotePilotLink(credentials, {
      heartbeatMs: 200,
      heartbeatMissLimit: 3,
      onLost: (reason) => lost.push(reason),
    })
    cleanups.push(() => link.close())
    await link.connect()
    // 跑过 7 个心跳周期（约 1.4 秒）：若两侧的 pong 对不上号，这里会先判假死。
    await new Promise((resolve) => setTimeout(resolve, 1_400))
    expect(lost).toEqual([])
    expect(link.connected).toBe(true)
    const listed = (await link.request('sessions.list')) as { sessions: unknown[] }
    expect(listed.sessions).toHaveLength(1)
  }, 40_000)

  it('同局域网时优先走局域网直连，中继挂掉也不断链', async () => {
    const { url: relayUrl, stop } = await startConnector()
    const host = await createHostServer(relayUrl)
    const pairing = await host.createPairing()
    const credentials = await pairRemoteDesktop(parseRemotePairingText(pairing.url))
    expect(credentials.lanHint).toBeTruthy()
    const lost: string[] = []
    const link = new RemotePilotLink(credentials, { onLost: (reason) => lost.push(reason) })
    cleanups.push(() => link.close())
    await link.connect()
    expect(link.transport).toBe('lan')
    await stop()
    await new Promise((resolve) => setTimeout(resolve, 800))
    expect(lost).toEqual([])
    expect(link.connected).toBe(true)
  }, 40_000)

  it('中继进程挂掉时 A 端立刻收到断链通知而不是一直显示已连接', async () => {
    const { url: relayUrl, stop } = await startConnector()
    const host = await createHostServer(relayUrl)
    const pairing = await host.createPairing()
    const credentials = await pairRemoteDesktop(parseRemotePairingText(pairing.url))
    // 本机测试里局域网地址可达，会被优先走通；这里显式去掉，模拟跨网段只能走中继。
    delete credentials.lanHint
    const lost: string[] = []
    const link = new RemotePilotLink(credentials, { onLost: (reason) => lost.push(reason) })
    cleanups.push(() => link.close())
    await link.connect()
    expect(link.connected).toBe(true)

    await stop()
    for (let attempt = 0; attempt < 100 && !lost.length; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    expect(lost.length).toBeGreaterThan(0)
    expect(link.connected).toBe(false)
  }, 40_000)

  it('被控端只在旧房间通道上有房间（旧版 pilot serve）时，控制端换回旧通道仍能配对并连上', async () => {
    const { url: relayUrl } = await startConnector()
    const host = await createHostServer(relayUrl)
    const pairing = await host.createPairing()
    const target = parseRemotePairingText(pairing.url)
    // 新版被控端在 /desktop 与旧房间通道上各开一份同号房间；把 /desktop 上的
    // 那份停掉，剩下的正是旧版被控端（如 pilot serve 0.1.72）的形状。
    expect(stopDesktopLaneRooms(host)).toBeGreaterThan(0)
    // 本机测试里局域网地址可达，去掉它才走中继。
    delete target.lanHint
    const credentials = await pairRemoteDesktop(target)
    const link = new RemotePilotLink(credentials)
    cleanups.push(() => link.close())
    await link.connect()
    expect(link.connected).toBe(true)
    const listed = (await link.request('sessions.list')) as { sessions: unknown[] }
    expect(listed.sessions).toHaveLength(1)
  }, 60_000)

  it('配对令牌错误时握手被拒，A 端拿到可读原因', async () => {
    const { url: relayUrl } = await startConnector()
    const host = await createHostServer(relayUrl)
    const pairing = await host.createPairing()
    const target = parseRemotePairingText(pairing.url)
    const credentials = await pairRemoteDesktop(target)

    const link = new RemotePilotLink({ ...credentials, token: 'f'.repeat(64) })
    cleanups.push(() => link.close())
    await expect(link.connect()).rejects.toThrow()
    expect(link.connected).toBe(false)
  }, 40_000)

  /** 停掉 `/desktop` 通道上的双生房间，只留旧房间通道——旧版被控端的形状。 */
  function stopDesktopLaneRooms(host: CompanionServer): number {
    let dropped = 0
    for (const [key, room] of [...host.relayRooms.entries()]) {
      if (room.lane !== 'desktop') continue
      host.relayRooms.delete(key)
      room.channel.stop()
      dropped += 1
    }
    return dropped
  }

  async function waitHostRoom(host: CompanionServer, room: string): Promise<void> {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (host.relayRooms.get(room)?.channel.connected) return
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    throw new Error('host relay room did not connect')
  }

  it('唯一码直连：只凭 9 位唯一码和当前动态密码就能配对并列出会话', async () => {
    const { url: relayUrl } = await startConnector()
    const host = await createHostServer(relayUrl)
    const info = uniqueCodeInfo(host)
    await waitHostRoom(host, info.code)

    const pairing = parseRemoteCodePairing({
      code: info.code,
      password: info.password.toLowerCase(),
      relayUrl,
    })
    const credentials = await pairRemoteDesktopByCode(pairing.target, pairing.code, pairing.password, {
      name: '桌面 A',
    })
    expect(credentials.token).toBeTruthy()
    expect(credentials.deviceId).toBeTruthy()
    expect(credentials.deviceName).toBe('Host Desktop')

    const link = new RemotePilotLink(credentials)
    cleanups.push(() => link.close())
    await link.connect()
    const listed = (await link.request('sessions.list')) as {
      sessions: Array<{ id: string; title: string }>
    }
    expect(listed.sessions).toHaveLength(1)
    expect(listed.sessions[0]).toMatchObject({ id: SESSION.id, title: SESSION.title })
  }, 40_000)

  it('唯一码正确但动态密码过期或不对时被拒，返回可读原因', async () => {
    const { url: relayUrl } = await startConnector()
    const host = await createHostServer(relayUrl)
    const info = uniqueCodeInfo(host)
    await waitHostRoom(host, info.code)

    const wrong = info.password === 'AAAAAA' ? 'BBBBBB' : 'AAAAAA'
    const pairing = parseRemoteCodePairing({ code: info.code, password: wrong, relayUrl })
    await expect(
      pairRemoteDesktopByCode(pairing.target, pairing.code, pairing.password),
    ).rejects.toThrow('动态密码')
  }, 40_000)
})
