import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

let userDataDir = ''

vi.mock('electron', () => ({
  app: {
    getPath: () => userDataDir,
    getLocale: () => 'zh-CN',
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

import { CompanionServer } from '../src/main/companion/server'
import type { AccessLevel } from '../src/main/companion/access-level'
import type { StoredPhone } from '../src/main/companion/types'
import { pilotPluginsRoot } from '../src/main/pilot-home'
import { installPlugin } from '../src/main/plugins/studio'
import { stopSharedPluginHosts } from '../src/main/plugins/shared'
import { Store } from '../src/main/store'

/**
 * 语音录入按钮的可见性只在服务端判定一次：插件没装、没启用、没授权，
 * 手机端就不能拿到 available=true，也就不会渲染麦克风。
 *
 * 这一组用例钉住四件事：
 * 1. 什么都没装时是 missing，不是「加载失败」；
 * 2. 装了没启用是 disabled；
 * 3. 启用了但没给 asr:transcribe 是 unauthorized；
 * 4. 三条都满足才是 ready。
 * 另外钉住「听写接口没有插件时不能凭空成功」：chunk 必须抛错而不是安静返回。
 */

const examplePlugin = join(__dirname, '..', '..', 'examples', 'plugins', 'funasr-asr')
const cleanups: string[] = []
const originalHome = process.env['PILOT_HOME']

function useTempHome(base: string): void {
  process.env['PILOT_HOME'] = join(base, 'home', '.pilot')
}

afterEach(async () => {
  if (originalHome === undefined) delete process.env['PILOT_HOME']
  else process.env['PILOT_HOME'] = originalHome
  await stopSharedPluginHosts()
  while (cleanups.length) {
    const dir = cleanups.pop()
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
  }
})

const phone = {
  phoneId: 'p1',
  name: '测试手机',
  platform: 'android',
  role: 'user',
} as unknown as StoredPhone

async function setup(): Promise<{ server: CompanionServer; workspace: string }> {
  const base = await mkdtemp(join(tmpdir(), 'pilot-asr-'))
  cleanups.push(base)
  userDataDir = join(base, 'user-data')
  useTempHome(base)
  const workspace = join(base, 'workspace')
  const store = new Store()
  await store.load()
  const server = new CompanionServer({
    store,
    runner: {} as never,
    dataDir: join(base, 'companion'),
    assetsDir: base,
    deviceName: 'Test Desktop',
    appVersion: '0.1.0-test',
    pluginRoot: workspace,
    billing: { report: () => Promise.reject(new Error('billing is not stubbed')) },
    onStatus: () => undefined,
  })
  return { server, workspace }
}

function request(
  server: CompanionServer,
  method: string,
  params: Record<string, unknown>,
  access: AccessLevel = 'paired',
): Promise<unknown> {
  return (
    server as unknown as {
      handleRequest(
        name: string,
        input: Record<string, unknown>,
        target: StoredPhone,
        level: AccessLevel,
      ): Promise<unknown>
    }
  ).handleRequest(method, params, phone, access)
}

interface StatusReply {
  available: boolean
  installed: boolean
  enabled: boolean
  granted: boolean
  reason: string
  hint: string
  pluginId: string
  permission: string
}

async function status(server: CompanionServer): Promise<StatusReply> {
  return (await request(server, 'asr.status', {})) as StatusReply
}

/** 直接写 grants.json：启用与否、授了哪些权限，是这一组的唯一开关。 */
async function writeGrant(input: { enabled: boolean; permissions: string[] }): Promise<void> {
  const root = pilotPluginsRoot()
  const file = join(root, 'grants.json')
  let grants: Record<string, unknown> = {}
  try {
    grants = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>
  } catch {
    grants = {}
  }
  grants['funasr-asr'] = input
  await writeFile(file, JSON.stringify(grants, null, 2), 'utf8')
}

async function installFromExamples(workspace: string): Promise<void> {
  const source = join(await mkdtemp(join(tmpdir(), 'pilot-asr-src-')), 'funasr-asr')
  cleanups.push(join(source, '..'))
  await cp(examplePlugin, source, { recursive: true })
  await installPlugin({ workspace, sourceDir: source })
}

describe('companion asr domain', () => {
  it('没装插件时按钮不可见，理由是 missing', async () => {
    const { server } = await setup()
    const reply = await status(server)
    expect(reply.available).toBe(false)
    expect(reply.installed).toBe(false)
    expect(reply.reason).toBe('missing')
    expect(reply.pluginId).toBe('funasr-asr')
    expect(reply.permission).toBe('asr:transcribe')
  })

  it('没有插件时听写接口直接报错，不会假装成功', async () => {
    const { server } = await setup()
    await expect(
      request(server, 'asr.chunk', { sessionId: 's1', seq: 1, audio: 'AAAA' }),
    ).rejects.toThrow(/还没有安装语音转写插件/)
  })

  it('装了但没启用时是 disabled', async () => {
    const { server, workspace } = await setup()
    await installFromExamples(workspace)
    await writeGrant({ enabled: false, permissions: [] })
    const reply = await status(server)
    expect(reply.available).toBe(false)
    expect(reply.installed).toBe(true)
    expect(reply.enabled).toBe(false)
    expect(reply.reason).toBe('disabled')
  })

  it('启用了但没给 asr:transcribe 时是 unauthorized', async () => {
    const { server, workspace } = await setup()
    await installFromExamples(workspace)
    await writeGrant({ enabled: true, permissions: [] })
    const reply = await status(server)
    expect(reply.available).toBe(false)
    expect(reply.installed).toBe(true)
    expect(reply.enabled).toBe(true)
    expect(reply.granted).toBe(false)
    expect(reply.reason).toBe('unauthorized')
  })

  it('装好、启用并授权后才是 ready', async () => {
    const { server, workspace } = await setup()
    await installFromExamples(workspace)
    await writeGrant({ enabled: true, permissions: ['asr:transcribe'] })
    const reply = await status(server)
    expect(reply.available).toBe(true)
    expect(reply.installed).toBe(true)
    expect(reply.enabled).toBe(true)
    expect(reply.granted).toBe(true)
    expect(reply.reason).toBe('ready')
  })

  it('音频分片超过字符上限时报错，不能静默截断', async () => {
    // 为什么这条重要：requireString 会把超长字符串 slice 到上限，截掉的音频
    // 在流里留个洞，上游对断开的 PCM 往往回空文本，用户只看到「没识别出文字」。
    // 1.4.4 的 64KB 分片（base64 后 87384 字符）就是这德性丢的整段录音。
    const { server, workspace } = await setup()
    await installFromExamples(workspace)
    const oversized = 'A'.repeat(64 * 1024 + 1)
    await expect(
      request(server, 'asr.chunk', { sessionId: 's1', audio: oversized }),
    ).rejects.toThrow(/这一帧音频太大/)
  })

  it('插件被删掉后即使宿主还记着，也要回到 missing', async () => {
    const { server, workspace } = await setup()
    await installFromExamples(workspace)
    await writeGrant({ enabled: true, permissions: ['asr:transcribe'] })
    expect((await status(server)).reason).toBe('ready')
    // 模拟用户在电脑端把插件目录删了：内存里的 manifest 不能当证据。
    await rm(join(pilotPluginsRoot(), 'funasr-asr'), { recursive: true, force: true })
    const reply = await status(server)
    expect(reply.available).toBe(false)
    expect(reply.reason).toBe('missing')
  })
})
