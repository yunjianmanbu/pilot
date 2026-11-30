import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { UpdateState } from '../src/shared/types'

let userDataDir = ''

/**
 * 手机连上开发版电脑后触发更新，整条链路必须是本机的：
 * 网络在这里被 mock 成「一碰就抛错」，所以任何一步真去联网都会红。
 */
vi.mock('electron', () => ({
  app: {
    getVersion: () => '1.5.3-dev.202611301025',
    isPackaged: true,
    quit: () => undefined,
    getPath: () => userDataDir,
    getLocale: () => 'zh-CN',
  },
  net: {
    fetch: async () => {
      throw new Error('开发版的更新不该请求任何服务器')
    },
  },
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
const { UpdaterService } = await import('../src/main/updater')
const { Store } = await import('../src/main/store')

const cleanups: string[] = []

afterEach(async () => {
  while (cleanups.length) {
    const dir = cleanups.pop()
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

interface DevHost {
  server: InstanceType<typeof CompanionServer>
  updater: InstanceType<typeof UpdaterService>
  userDataDir: string
  localDir: string
  installer: string
  bytes: Buffer
}

/**
 * 一台「已经出过包」的开发版电脑：本机更新目录里有一个安装包和清单，
 * 更新器按 dev 通道构造，手机面板通过 CompanionServer 的 update.* 转发到它。
 */
async function devHost(): Promise<DevHost> {
  const base = await mkdtemp(join(tmpdir(), 'pilot-dev-companion-'))
  cleanups.push(base)
  userDataDir = join(base, 'user-data')
  await mkdir(userDataDir, { recursive: true })

  const localDir = join(base, 'dev-updates')
  await mkdir(localDir, { recursive: true })
  const bytes = Buffer.from('dev-installer-bytes-from-local-build')
  const installer = 'Pilot-Dev-1.5.3-dev.202611302000-x64-setup.exe'
  await writeFile(join(localDir, installer), bytes)
  await writeFile(
    join(localDir, 'latest.json'),
    JSON.stringify({
      version: '1.5.3-dev.202611302000',
      file: installer,
      size: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      notes: '本机出包：面板换行修复',
      channel: 'dev',
    }),
    'utf8',
  )

  const updater = new UpdaterService({
    currentVersion: '1.5.3-dev.202611301025',
    userDataDir,
    isPackaged: true,
    channel: 'dev',
    devUpdateDir: localDir,
    // 这条链路测的是「手机从电脑的 dev 本机目录取包」，与宿主平台无关；
    // 不声明 supported 的话，Linux CI 上构造阶段就会被平台门控判成 disabled。
    supported: true,
    onState: () => undefined,
  })

  const store = new Store()
  await store.load()

  const server = new CompanionServer({
    store,
    runner: {} as never,
    dataDir: join(base, 'companion'),
    assetsDir: base,
    deviceName: 'Dev Desktop',
    appVersion: '1.5.3-dev.202611301025',
    billing: { report: () => Promise.reject(new Error('billing is not stubbed')) },
    onStatus: () => undefined,
    update: {
      state: () => updater.stateSnapshot(),
      check: () => updater.check(),
      download: () => updater.download(),
      install: () => updater.install(),
    },
  })

  return { server, updater, userDataDir, localDir, installer, bytes }
}

/** 手机端发一条请求；`level` 就是按下这道门的那张凭据的访问级别。 */
function phoneRequest(
  server: InstanceType<typeof CompanionServer>,
  method: string,
  level = 'paired',
): Promise<unknown> {
  return (
    server as unknown as {
      handleRequest(
        name: string,
        params: Record<string, unknown>,
        phone: unknown,
        level: string,
      ): Promise<unknown>
    }
  ).handleRequest(method, {}, {}, level)
}

async function waitForStatus(
  updater: InstanceType<typeof UpdaterService>,
  status: UpdateState['status'],
  timeoutMs = 10_000,
): Promise<UpdateState> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const state = updater.stateSnapshot()
    if (state.status === status) return state
    if (Date.now() > deadline) {
      throw new Error(`等不到状态 ${status}，当前是 ${state.status}：${state.message}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

describe('手机连开发版电脑时的本地增量更新', () => {
  it('checks, fetches and verifies the local build for a paired phone', async () => {
    const host = await devHost()

    const checked = (await phoneRequest(host.server, 'update.check')) as { state: UpdateState }
    expect(checked.state.status).toBe('available')
    // 手机端靠 channel 决定文案（「取用电脑本机构建」而不是「下载更新」）。
    expect(checked.state.channel).toBe('dev')
    expect(checked.state.release?.version).toBe('1.5.3-dev.202611302000')
    // 来源是 file:// 地址：没有任何服务器参与。
    expect(checked.state.release?.url.startsWith('file:')).toBe(true)
    expect(checked.state.message).toContain('本机目录里有新构建')
    expect(checked.state.message).toContain('无需联网')

    // 手机点「取用电脑本机构建」：处理器立刻返回 downloading，复制在后台完成。
    const started = (await phoneRequest(host.server, 'update.download')) as { state: UpdateState }
    expect(started.state.status).toBe('downloading')

    const ready = await waitForStatus(host.updater, 'ready')
    expect(ready.message).toContain('SHA-256')
    expect(ready.release?.version).toBe('1.5.3-dev.202611302000')

    // 真正落盘的是 userData/updates 里那份副本，字节与源文件一致。
    const copied = await readFile(join(host.userDataDir, 'updates', host.installer))
    expect(copied.equals(host.bytes)).toBe(true)
    expect(createHash('sha256').update(copied).digest('hex')).toBe(
      ready.release?.sha256.toLowerCase(),
    )
  })

  it('keeps a repaired local manifest visible to the phone instead of failing silently', async () => {
    const host = await devHost()

    // 清单被写坏：手机端必须看到原因（否则用户以为更新器坏了），且状态是 error。
    await writeFile(join(host.localDir, 'latest.json'), '{ this is not json', 'utf8')
    const broken = (await phoneRequest(host.server, 'update.check')) as { state: UpdateState }
    expect(broken.state.status).toBe('error')
    expect(broken.state.message).toContain('本机更新目录')

    // 修好清单之后，同一条手机请求立刻恢复：不需要重启电脑端。
    const bytes = Buffer.from('dev-installer-bytes-from-local-build')
    const installer = 'Pilot-Dev-1.5.3-dev.202611302000-x64-setup.exe'
    await writeFile(
      join(host.localDir, 'latest.json'),
      JSON.stringify({
        version: '1.5.3-dev.202611302000',
        file: installer,
        size: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        notes: '本机出包：面板换行修复',
        channel: 'dev',
      }),
      'utf8',
    )
    const fixed = (await phoneRequest(host.server, 'update.check')) as { state: UpdateState }
    expect(fixed.state.status).toBe('available')
    expect(fixed.state.release?.version).toBe('1.5.3-dev.202611302000')
  })

  it('keeps the local build unreachable for a browser guest', async () => {
    const host = await devHost()
    // 扫码配对的本机手机能触发（另一块屏幕），但浏览器访客不能被远程喂一个安装包。
    await expect(phoneRequest(host.server, 'update.check', 'client')).rejects.toThrow(
      '该功能只能在这台电脑上使用',
    )
    expect(host.updater.stateSnapshot().status).toBe('idle')
  })
})
