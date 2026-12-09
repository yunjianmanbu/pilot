import { EventEmitter } from 'node:events'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { UpdateRelease, UpdateState } from '../src/shared/types'
import type { UpdaterOptions } from '../src/main/updater'

const spawnMock = vi.fn()
const quitMock = vi.fn()

vi.mock('node:child_process', () => ({
  spawn: (...args: unknown[]) => spawnMock(...args),
}))

vi.mock('electron', () => ({
  app: { getVersion: () => '0.1.37', isPackaged: true, quit: () => quitMock() },
  net: {
    fetch: async () => {
      throw new Error('the updater must not reach the network during this test')
    },
  },
}))

const { UpdaterService } = await import('../src/main/updater')

function fakeChild(): EventEmitter & { unref: () => void } {
  const child = new EventEmitter() as EventEmitter & { unref: () => void }
  child.unref = () => undefined
  process.nextTick(() => child.emit('spawn'))
  return child
}

/**
 * 「空闲重启」的三条契约，缺一条用户就会踩坑：
 * 1. 有任务在跑时只排队，绝不能退出并杀掉正在跑的那一轮；
 * 2. 任务全部结束后自己装上，用户不需要回来点第二次；
 * 3. 取消之后就真的不装了，否则用户以为取消了、电脑却在后台退出。
 */
describe('updater idle restart', () => {
  let root = ''
  let publish: UpdateState[] = []

  beforeEach(() => {
    root = ''
    publish = []
    spawnMock.mockReset()
    quitMock.mockReset()
    spawnMock.mockImplementation(() => fakeChild())
  })

  afterEach(async () => {
    if (root) await rm(root, { recursive: true, force: true }).catch(() => undefined)
    vi.useRealTimers()
  })

  async function readyService(busy: () => number, extra: Partial<UpdaterOptions> = {}) {
    root = await mkdtemp(join(tmpdir(), 'pilot-updater-idle-'))
    const installer = join(root, 'Pilot-0.1.38-x64-setup.exe')
    const payload = 'installer payload'
    await writeFile(installer, payload)
    const release: UpdateRelease = {
      version: '0.1.38',
      channel: 'stable',
      platform: 'Windows 10 / 11 · x64',
      date: '2026-11-15',
      size: Buffer.byteLength(payload),
      sha256: createHash('sha256').update(payload).digest('hex'),
      notes: '',
      url: 'https://download.medpilot.cc/pilot/Pilot-0.1.38-x64-setup.exe',
    }
    const service = new UpdaterService({
      currentVersion: '0.1.37',
      userDataDir: root,
      isPackaged: true,
      onState: (state) => publish.push(state),
      supported: true,
      busyCount: busy,
      ...extra,
    })
    const state: UpdateState = {
      ...service.stateSnapshot(),
      status: 'ready',
      release,
      progress: 1,
      transferred: release.size,
      total: release.size,
      elevationRequired: false,
      relocatingToUserDir: true,
    }
    ;(service as unknown as { state: UpdateState }).state = state
    ;(service as unknown as { installerPath: string }).installerPath = installer
    ;(service as unknown as { relocatingToUserDir: boolean }).relocatingToUserDir = true
    return { service, installer, release }
  }

  it('queues the install instead of quitting while a task is running', async () => {
    let busy = 2
    const { service } = await readyService(() => busy)

    const state = service.installWhenIdle()

    expect(state.installWhenIdle).toBe(true)
    expect(state.activeRuns).toBe(2)
    // 关键断言：这一轮不能把自己关掉。
    expect(spawnMock).not.toHaveBeenCalled()
    expect(quitMock).not.toHaveBeenCalled()

    service.cancelInstallWhenIdle()
  })

  it('installs by itself once every task finished', async () => {
    vi.useFakeTimers()
    let busy = 1
    const { service } = await readyService(() => busy)

    service.installWhenIdle()
    expect(spawnMock).not.toHaveBeenCalled()

    busy = 0
    await vi.advanceTimersByTimeAsync(2_100)
    // 安装前还要 stat + sha256 校验，按真实 IO 等它完成再断言。
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1), { timeout: 5_000 })
    expect(publish.some((entry) => entry.installWhenIdle === false)).toBe(true)
  })

  it('stops waiting after the queue is cancelled', async () => {
    vi.useFakeTimers()
    let busy = 1
    const { service } = await readyService(() => busy)

    service.installWhenIdle()
    const state = service.cancelInstallWhenIdle()
    expect(state.installWhenIdle).toBe(false)

    busy = 0
    await vi.advanceTimersByTimeAsync(6_000)
    expect(spawnMock).not.toHaveBeenCalled()
    expect(quitMock).not.toHaveBeenCalled()
  })

  it('refuses to queue when nothing has been downloaded yet', async () => {
    const { service } = await readyService(() => 0)
    ;(service as unknown as { state: UpdateState; installerPath: string | null }).state = {
      ...service.stateSnapshot(),
      status: 'available',
    }
    ;(service as unknown as { installerPath: string | null }).installerPath = null

    expect(() => service.installWhenIdle()).toThrow('没有已下载的更新。')
  })
})
