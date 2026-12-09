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
import { pairRemoteDesktop, RemotePilotLink } from '../src/main/remote/remote-client'
import { parseRemotePairingText } from '../src/main/remote/remote-pairing'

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

async function startConnector(): Promise<string> {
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
  cleanups.push(async () => {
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
  })
  await waitForHealth(`http://127.0.0.1:${port}/healthz`)
  return `ws://127.0.0.1:${port}/connector`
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

describe.skipIf(!CONNECTOR)('remote pilot link over the relay', () => {
  it('A 端配对后能列出 B 端的会话', async () => {
    const relayUrl = await startConnector()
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

  it('配对令牌错误时握手被拒，A 端拿到可读原因', async () => {
    const relayUrl = await startConnector()
    const host = await createHostServer(relayUrl)
    const pairing = await host.createPairing()
    const target = parseRemotePairingText(pairing.url)
    const credentials = await pairRemoteDesktop(target)

    const link = new RemotePilotLink({ ...credentials, token: 'f'.repeat(64) })
    cleanups.push(() => link.close())
    await expect(link.connect()).rejects.toThrow()
    expect(link.connected).toBe(false)
  }, 40_000)
})
