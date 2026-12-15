import { EventEmitter } from 'node:events'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppLogEntry } from '../src/main/app-log'
import type { UpdateRelease, UpdateState } from '../src/shared/types'
import { INSTALL_EXIT_DELAY_MS, type UpdaterOptions } from '../src/main/updater'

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

const { UpdaterService, installedForAllUsers } = await import('../src/main/updater')

function fakeChild(): EventEmitter & { unref: () => void } {
  const child = new EventEmitter() as EventEmitter & { unref: () => void }
  child.unref = () => undefined
  process.nextTick(() => child.emit('spawn'))
  return child
}

describe('updater install', () => {
  let root = ''

  beforeEach(() => {
    root = ''
    spawnMock.mockReset()
    quitMock.mockReset()
    spawnMock.mockImplementation(() => fakeChild())
  })

  afterEach(async () => {
    if (root) await rm(root, { recursive: true, force: true }).catch(() => undefined)
  })

  async function readyService(relocating: boolean, extra: Partial<UpdaterOptions> = {}): Promise<{
    service: InstanceType<typeof UpdaterService>
    installer: string
    release: UpdateRelease
  }> {
    root = await mkdtemp(join(tmpdir(), 'pilot-updater-install-'))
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
      onState: () => undefined,
      // The install path is Windows-only in production; the test drives it on
      // every platform so the spawn contract stays covered on Linux CI.
      supported: true,
      ...extra,
    })
    const state: UpdateState = {
      ...service.stateSnapshot(),
      status: 'ready',
      release,
      progress: 1,
      transferred: release.size,
      total: release.size,
      elevationRequired: true,
      relocatingToUserDir: relocating,
    }
    ;(service as unknown as { state: UpdateState }).state = state
    ;(service as unknown as { installerPath: string }).installerPath = installer
    // 构造器会按真实环境推 relocatingToUserDir（本机 node 可能就在 Program Files
    // 下），而安装前预演要读这个私有字段算安装目标目录。测试既然在 state 上伪造
    // 了这个值，就把字段也对齐，否则预演算的是 per-user 目标、断言却按当前目录写。
    ;(service as unknown as { relocatingToUserDir: boolean }).relocatingToUserDir = relocating
    return { service, installer, release }
  }

  it('installs into the per-user folder without waiting for elevation', async () => {
    const { service, installer } = await readyService(true)

    await service.install()

    expect(spawnMock).toHaveBeenCalledTimes(1)
    const [executable, args, options] = spawnMock.mock.calls[0]!
    expect(executable).toBe(installer)
    expect(args).toEqual(['/S', '--updated', '--force-run', '/currentuser'])
    expect(options).toMatchObject({ detached: true, stdio: 'ignore' })

    // A per-user silent install needs no UAC, so Pilot quits on its own.
    // 退出要留出「正在安装」遮罩的显示时间：渲染层收到 installing 后才能画出来。
    // 这里按时间轴断言，而不是只等调用发生——旧实现 300ms 就退，`toHaveBeenCalled`
    // 一样会绿，证明不了遮罩看得见。
    expect(INSTALL_EXIT_DELAY_MS).toBeGreaterThanOrEqual(1_000)
    await new Promise((resolve) => setTimeout(resolve, INSTALL_EXIT_DELAY_MS - 400))
    expect(quitMock).not.toHaveBeenCalled()
    await new Promise((resolve) => setTimeout(resolve, 700))
    expect(quitMock).toHaveBeenCalled()
  })

  it('treats Program Files as a machine-wide install even when writable', () => {
    if (process.platform !== 'win32') return
    const env = {
      ProgramFiles: 'C:\\Program Files',
      ProgramW6432: 'C:\\Program Files',
      'ProgramFiles(x86)': 'C:\\Program Files (x86)',
    }
    expect(installedForAllUsers('C:\\Program Files\\Pilot\\Pilot.exe', env)).toBe(true)
    expect(installedForAllUsers('c:/program files/pilot/pilot.exe', env)).toBe(true)
    expect(installedForAllUsers('C:\\Program Files (x86)\\Pilot\\Pilot.exe', env)).toBe(true)
    expect(installedForAllUsers('D:\\Apps\\Pilot\\Pilot.exe', env)).toBe(false)
  })

  it('keeps the elevation wait when no relocation is planned', async () => {
    const { service } = await readyService(false)

    await service.install()

    const [, args] = spawnMock.mock.calls[0]!
    expect(args).toEqual(['/S', '--updated', '--force-run'])
    await new Promise((resolve) => setTimeout(resolve, 400))
    expect(quitMock).not.toHaveBeenCalled()
  })

  /**
   * 安装前预演要能回答两个问题：「这次安装会停掉几个进程」与「会不会停掉另一份
   * 安装」。后者非空就是 2026-11-30 那次事故（产品版更新杀掉 Programs\PilotDev）
   * 的重演条件，因此必须落进日志，并在事后能从 warn 级别里找到。
   */
  it('records which processes the installer will stop before spawning it', async () => {
    const logged: AppLogEntry[] = []
    // 安装目标目录就是当前可执行文件所在目录；构造一个「同前缀的隔壁目录」来
    // 复现当年 `Programs\Pilot` 前缀命中 `Programs\PilotDev` 的形状。
    const base = dirname(process.execPath)
    const sibling = join(`${base}Dev`, 'PilotDev.exe')
    const { service } = await readyService(false, {
      log: (entry) => logged.push(entry),
      processes: async () => [
        { pid: 100, path: join(base, 'Pilot.exe') },
        { pid: 200, path: sibling },
        { pid: 900, path: join(base, '..', 'explorer.exe') },
      ],
    })

    await service.install()

    expect(spawnMock).toHaveBeenCalledTimes(1)
    const entry = logged.find((item) => item.event === 'install-kill-scope')
    expect(entry).toBeDefined()
    expect(entry?.area).toBe('updater')
    // 另一份安装被捎带时升级为 warn，事后按级别就能筛出来。
    expect(entry?.level).toBe('warn')
    expect(entry?.detail).toMatchObject({
      installDir: base,
      hitProcesses: 2,
      includesSelf: false,
      foreignDirs: [`${base}Dev`],
    })
  })

  it('keeps the info level when only its own directory is affected', async () => {
    const logged: AppLogEntry[] = []
    const base = dirname(process.execPath)
    const { service } = await readyService(false, {
      log: (entry) => logged.push(entry),
      processes: async () => [
        { pid: process.pid, path: process.execPath },
        { pid: 900, path: join(base, '..', 'explorer.exe') },
      ],
    })

    await service.install()

    const entry = logged.find((item) => item.event === 'install-kill-scope')
    expect(entry?.level).toBe('info')
    expect(entry?.detail).toMatchObject({ hitProcesses: 1, includesSelf: true, foreignDirs: [] })
  })

  it('stays quiet when the process table cannot be read', async () => {
    const logged: AppLogEntry[] = []
    const { service } = await readyService(false, {
      log: (entry) => logged.push(entry),
      processes: async () => {
        throw new Error('PowerShell unavailable')
      },
    })

    // 探测失败不能拦住更新：仍然照原样拉起安装器。
    await service.install()

    expect(spawnMock).toHaveBeenCalledTimes(1)
    expect(logged).toEqual([])
  })
})
