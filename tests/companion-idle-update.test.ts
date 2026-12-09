import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { UpdateState } from '../src/shared/types'

let userDataDir = ''

vi.mock('electron', () => ({
  app: {
    getVersion: () => '1.9.0',
    isPackaged: true,
    quit: () => undefined,
    getPath: () => userDataDir,
    getLocale: () => 'zh-CN',
  },
  net: { fetch: async () => Promise.reject(new Error('no network in tests')) },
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

const { CompanionServer } = await import('../src/main/companion/server')
const { Store } = await import('../src/main/store')

const cleanups: string[] = []

afterEach(async () => {
  while (cleanups.length) {
    const dir = cleanups.pop()
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

/** 一份「已下载好、等着装」的状态，字段取得最小但真实。 */
function readyState(patch: Partial<UpdateState> = {}): UpdateState {
  return {
    status: 'ready',
    currentVersion: '1.9.0',
    channel: 'stable',
    release: {
      version: '1.9.1',
      channel: 'stable',
      platform: 'Windows 10 / 11 · x64',
      date: '2026-12-03',
      size: 1024,
      sha256: 'a'.repeat(64),
      notes: '',
      url: 'https://download.medpilot.cc/pilot/Pilot-1.9.1-x64-setup.exe',
    },
    progress: 1,
    transferred: 1024,
    total: 1024,
    message: '',
    checkedAt: null,
    canInstall: true,
    ...patch,
  } as UpdateState
}

interface Host {
  server: InstanceType<typeof CompanionServer>
  calls: string[]
}

/**
 * 手机端「空闲重启」的协议契约：电脑有任务时必须排队而不是报错，
 * 因为手机用户看不到电脑上还有没有任务，报错只会让他反复试探。
 */
async function host(options: {
  busy: () => number
  withIdle?: boolean
}): Promise<Host> {
  const base = await mkdtemp(join(tmpdir(), 'pilot-companion-idle-'))
  cleanups.push(base)
  userDataDir = join(base, 'user-data')
  const { mkdir } = await import('node:fs/promises')
  await mkdir(userDataDir, { recursive: true })

  const store = new Store()
  await store.load()

  const calls: string[] = []
  let state = readyState({ activeRuns: options.busy() })
  const baseUpdate = {
    state: () => state,
    check: async () => state,
    download: async () => state,
    install: async () => {
      calls.push('install')
    },
  }
  const update = options.withIdle === false
    ? baseUpdate
    : {
        ...baseUpdate,
        installWhenIdle: () => {
          calls.push('installWhenIdle')
          state = readyState({ activeRuns: options.busy(), installWhenIdle: true })
          return state
        },
        cancelInstallWhenIdle: () => {
          calls.push('cancelInstallWhenIdle')
          state = readyState({ activeRuns: options.busy(), installWhenIdle: false })
          return state
        },
      }

  const server = new CompanionServer({
    store,
    runner: { activeRunCount: options.busy } as never,
    dataDir: join(base, 'companion'),
    assetsDir: base,
    deviceName: 'Test Desktop',
    appVersion: '1.9.0',
    billing: { report: () => Promise.reject(new Error('billing is not stubbed')) },
    onStatus: () => undefined,
    update,
  })

  return { server, calls }
}

function phoneRequest(
  host: Host,
  method: string,
  level = 'paired',
): Promise<unknown> {
  return (
    host.server as unknown as {
      handleRequest(
        name: string,
        params: Record<string, unknown>,
        phone: unknown,
        level: string,
      ): Promise<unknown>
    }
  ).handleRequest(method, {}, {}, level)
}

describe('phone-triggered idle restart', () => {
  it('queues instead of failing when the computer is busy', async () => {
    const target = await host({ busy: () => 1 })

    const result = (await phoneRequest(target, 'update.install')) as {
      ok: boolean
      state: UpdateState
    }

    expect(result.ok).toBe(false)
    expect(result.state.installWhenIdle).toBe(true)
    expect(target.calls).toEqual(['installWhenIdle'])
  })

  it('installs immediately when nothing is running', async () => {
    const target = await host({ busy: () => 0 })

    const result = (await phoneRequest(target, 'update.install')) as { ok: boolean }

    expect(result.ok).toBe(true)
    expect(target.calls).toEqual(['install'])
  })

  it('exposes queue and cancel as first-class methods', async () => {
    const target = await host({ busy: () => 3 })

    const queued = (await phoneRequest(target, 'update.installIdle')) as { state: UpdateState }
    expect(queued.state.installWhenIdle).toBe(true)

    const cancelled = (await phoneRequest(target, 'update.cancelIdle')) as { state: UpdateState }
    expect(cancelled.state.installWhenIdle).toBe(false)
    expect(target.calls).toEqual(['installWhenIdle', 'cancelInstallWhenIdle'])
  })

  it('tells an old desktop why the button does nothing', async () => {
    const target = await host({ busy: () => 1, withIdle: false })

    await expect(phoneRequest(target, 'update.installIdle')).rejects.toThrow('版本较旧')
    // 旧电脑上有任务时仍然要拦住，而不是静默安装。
    await expect(phoneRequest(target, 'update.install')).rejects.toThrow('任务正在执行')
    expect(target.calls).toEqual([])
  })
})
