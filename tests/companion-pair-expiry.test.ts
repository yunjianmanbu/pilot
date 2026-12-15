import { mkdtemp, readFile, rm } from 'node:fs/promises'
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
import type { ClientConnection, CompanionState, ExpiredPhone, StoredPhone } from '../src/main/companion/types'
import type { RunEvent } from '../src/shared/types'
import { CompanionServer } from '../src/main/companion/server'
import { expireIdlePhone, handleHello } from '../src/main/companion/handlers/handshake'
import { publicPhone } from '../src/main/companion/helpers'

// ID_RE 要求 8-64 位，短 id 会在 handler 里被判成「配对信息不完整」。
const PHONE_ID = 'phone-0001'
const DAY_MS = 24 * 60 * 60 * 1000
const daysAgo = (days: number): string => new Date(Date.now() - days * DAY_MS).toISOString()

function storedPhone(overrides: Partial<StoredPhone> = {}): StoredPhone {
  return {
    phoneId: PHONE_ID,
    name: 'dev',
    platform: 'desktop',
    tokenHash: 'hash',
    tokenSealed: 'sealed',
    pcToPhone: 'key-from-desktop',
    phoneToPc: 'key-from-phone',
    outSeq: 0,
    inSeq: 0,
    pairedAt: daysAgo(30),
    lastSeen: daysAgo(8),
    ...overrides,
  }
}

interface FakeHost {
  state: CompanionState
  options: { deviceName: string }
  sendError: (connection: unknown, code: string, message: string) => void
  sendRaw: (connection: unknown, frame: Record<string, unknown>) => void
  saveNow: () => Promise<void>
  emitStatus: () => void
  notify: (event: RunEvent) => void
}

function fakeHost(
  phones: Record<string, StoredPhone>,
  expiredPhones: Record<string, ExpiredPhone> = {},
): { host: FakeHost; frames: Array<Record<string, unknown>>; notices: RunEvent[] } {
  const state: CompanionState = {
    version: 1,
    enabled: false,
    deviceId: 'desk-1',
    port: 46_831,
    phones,
    expiredPhones,
  }
  const frames: Array<Record<string, unknown>> = []
  const notices: RunEvent[] = []
  return {
    frames,
    notices,
    host: {
      state,
      options: { deviceName: 'Desk' },
      sendError: (_connection, code, message) => {
        frames.push({ type: 'error', code, message })
      },
      sendRaw: (_connection, frame) => {
        frames.push(frame)
      },
      saveNow: async () => undefined,
      emitStatus: () => undefined,
      notify: (event) => {
        notices.push(event)
      },
    },
  }
}

function helloFrame(phoneId = PHONE_ID): Record<string, unknown> {
  return { type: 'hello', role: 'phone', deviceId: 'desk-1', phoneId, protocol: 2 }
}

function fakeConnection(): ClientConnection {
  return {
    authed: false,
    socket: { readyState: 1, send: () => undefined, close: () => undefined },
  } as unknown as ClientConnection
}

describe('pairing records that idle out', () => {
  it('says why the record was dropped instead of a generic rejection', async () => {
    const { host, frames, notices } = fakeHost({ [PHONE_ID]: storedPhone() })

    await handleHello(
      host as unknown as import('../src/main/companion/server').CompanionServer,
      fakeConnection(),
      helloFrame(),
    )

    // 拒绝码要能让两端区分「闲置过期」与「凭据错/从未配对」。
    expect(frames[0]).toMatchObject({ type: 'error', code: 'pair_expired' })
    expect(String(frames[0]?.['message'])).toContain('7 天')
    expect(String(frames[0]?.['message'])).toContain('dev')
    // 记录真的删掉了，墓碑记住「谁、为什么」。
    expect(host.state.phones[PHONE_ID]).toBeUndefined()
    expect(host.state.expiredPhones?.[PHONE_ID]).toMatchObject({ name: 'dev', reason: 'idle' })
    // 删除这件事不能静默：桌面要收到一条提示。
    expect(notices).toHaveLength(1)
    expect(notices[0]).toMatchObject({ type: 'notice', level: 'warn' })
    expect(String((notices[0] as { message: string }).message)).toContain('dev')
  })

  it('keeps explaining the reason on every later attempt', async () => {
    const { host, frames } = fakeHost({}, {
      [PHONE_ID]: { name: 'dev', lastSeen: daysAgo(40), expiredAt: '2026-12-10T02:00:00.000Z', reason: 'idle' },
    })

    await handleHello(
      host as unknown as import('../src/main/companion/server').CompanionServer,
      fakeConnection(),
      helloFrame(),
    )

    expect(frames[0]).toMatchObject({ type: 'error', code: 'pair_expired' })
    expect(String(frames[0]?.['message'])).toContain('2026-12-10')
    expect(String(frames[0]?.['message'])).toContain('dev')
  })

  it('does not pretend an unknown device expired', async () => {
    const { host, frames } = fakeHost({})

    await handleHello(
      host as unknown as import('../src/main/companion/server').CompanionServer,
      fakeConnection(),
      helloFrame('phone-unknown'),
    )

    expect(frames[0]).toMatchObject({ type: 'error', code: 'auth_failed' })
    expect(String(frames[0]?.['message'])).toContain('没有这台设备的配对记录')
  })

  it('leaves a recently used record alone', async () => {
    const recent = storedPhone({ lastSeen: daysAgo(1) })
    const { host, frames } = fakeHost({ [PHONE_ID]: recent })

    await handleHello(
      host as unknown as import('../src/main/companion/server').CompanionServer,
      fakeConnection(),
      helloFrame(),
    )

    expect(host.state.phones[PHONE_ID]).toBe(recent)
    expect(host.state.expiredPhones).toEqual({})
    expect(frames.some((frame) => frame['type'] === 'hello.challenge')).toBe(true)
  })

  it('forgets the tombstone once the same device pairs again', async () => {    const { forgetExpired, rememberExpired } = await import('../src/main/companion/expiry')
    const state: CompanionState = {
      version: 1,
      enabled: false,
      deviceId: 'desk-1',
      port: 46_831,
      phones: {},
      expiredPhones: {},
    }
    rememberExpired(state, PHONE_ID, storedPhone())
    expect(state.expiredPhones?.[PHONE_ID]).toBeTruthy()

    forgetExpired(state, PHONE_ID)
    expect(state.expiredPhones?.[PHONE_ID]).toBeUndefined()
  })
})

describe('expiry deadline shown in the device list', () => {
  it('derives the deadline from last activity plus the policy window', () => {
    const view = publicPhone(storedPhone({ lastSeen: '2026-01-01T00:00:00.000Z' }), false)
    expect(view.idleExpiresAt).toBe('2026-01-08T00:00:00.000Z')
  })

  it('falls back to the pairing time when a device has never connected', () => {
    const view = publicPhone(
      storedPhone({ lastSeen: null, pairedAt: '2026-02-01T00:00:00.000Z' }),
      false,
    )
    expect(view.idleExpiresAt).toBe('2026-02-08T00:00:00.000Z')
  })
})

describe('expired pairing tombstones survive a restart', () => {
  const stops: Array<() => Promise<unknown> | unknown> = []
  const dirsToRemove: string[] = []

  async function createServer(dir?: string): Promise<{ server: CompanionServer; dataDir: string }> {
    const dataDir = dir ?? (await mkdtemp(join(tmpdir(), 'pilot-companion-expiry-')))
    const ownsDir = !dir
    const server = new CompanionServer({
      // status() 会通过 relayEndpoint 读一次 relayUrl，缺这个 stub 会直接抛错。
      store: { settingsView: () => ({ relayUrl: '' }) } as unknown as Store,
      runner: {} as never,
      dataDir,
      assetsDir: fileURLToPath(new URL('../companion', import.meta.url)),
      deviceName: 'Test Desktop',
      appVersion: '0.1.0-test',
      billing: { report: () => Promise.reject(new Error('billing is not stubbed in this test')) },
      relayUrl: '',
      appUrl: '',
      onStatus: () => undefined,
    })
    stops.push(() => server.stop())
    if (ownsDir) dirsToRemove.push(dataDir)
    await server.init()
    return { server, dataDir }
  }

  afterEach(async () => {
    for (const stop of stops) await stop()
    stops.length = 0
    for (const dir of dirsToRemove) await rm(dir, { recursive: true, force: true })
    dirsToRemove.length = 0
  })

  it('writes the removed record to disk and reads it back on boot', async () => {
    const first = await createServer()
    const phone = storedPhone()
    first.server.state.phones[PHONE_ID] = phone

    await expireIdlePhone(first.server, phone, PHONE_ID)

    const written = JSON.parse(
      await readFile(join(first.dataDir, 'companion.json'), 'utf8'),
    ) as CompanionState
    expect(written.phones[PHONE_ID]).toBeUndefined()
    expect(written.expiredPhones?.[PHONE_ID]).toMatchObject({ name: 'dev', reason: 'idle' })
    const expiredAt = written.expiredPhones?.[PHONE_ID]?.expiredAt

    const second = await createServer(first.dataDir)
    expect(second.server.state.expiredPhones?.[PHONE_ID]?.expiredAt).toBe(expiredAt)
  })

  it('shows the removed records in the status snapshot', async () => {
    const { server } = await createServer()
    server.state.expiredPhones = {
      [PHONE_ID]: {
        name: 'dev',
        lastSeen: daysAgo(40),
        expiredAt: new Date().toISOString(),
        reason: 'idle',
      },
    }

    const status = server.status()
    expect(status.expiredPhones).toHaveLength(1)
    expect(status.expiredPhones[0]).toMatchObject({ phoneId: PHONE_ID, name: 'dev', reason: 'idle' })
  })
})
