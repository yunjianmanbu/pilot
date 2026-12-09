import { mkdtemp, rm } from 'node:fs/promises'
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
import { installBuiltinPlugin, setAppUrl, setPluginEnabled } from '../src/main/plugins/studio'
import { stopSharedPluginHosts } from '../src/main/plugins/shared'
import { Store } from '../src/main/store'

/**
 * 手机端操作应用只走三个动作：列出、取页面描述、调一个接口。
 * 这三件事的安全边界都在服务端：插件必须启用、路由必须声明过、
 * 权限必须在电脑端授过。任何一条被绕过，手机就等于拿到了插件宿主。
 */

const bundleRoot = join(__dirname, '..', 'builtin-apps')
const cleanups: string[] = []
const originalHome = process.env['PILOT_HOME']

/**
 * 应用现在跟人走（`~/.pilot/apps`），授权也在 `~/.pilot/plugins`。
 * 测试必须把「人」重定向到临时目录，否则会读到跑测试这台机器上真实的
 * 应用与授权，结果随着谁的机器而变。
 */
function useTempHome(base: string): void {
  process.env['PILOT_HOME'] = join(base, 'home', '.pilot')
}

afterEach(async () => {
  if (originalHome === undefined) delete process.env['PILOT_HOME']
  else process.env['PILOT_HOME'] = originalHome
  // 插件宿主是进程级共享的，进程不关掉会一直留着 Node 子进程。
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
  const base = await mkdtemp(join(tmpdir(), 'pilot-apps-'))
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
    // pluginRoot 指向装了插件的那个工作区，否则手机端看到的是一片空白。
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
        phone: StoredPhone,
        level: AccessLevel,
      ): Promise<unknown>
    }
  ).handleRequest(method, params, phone, access)
}

async function installLedger(
  server: CompanionServer,
  workspace: string,
  permissions: string[] = ['ledger:read', 'ledger:write', 'host:notify'],
): Promise<void> {
  await installBuiltinPlugin(workspace, 'ledger', { roots: [bundleRoot], kind: 'app' })
  const host = server.appPluginHost()
  expect(host).toBeTruthy()
  // 这条路径绕过了 IPC，所以像 IPC 那样手动让常驻宿主重读磁盘。
  await host!.reload()
  await host!.setGrant('ledger', { enabled: true, permissions })
  await host!.activate('ledger')
}

describe('apps domain', () => {
  it('lists a bundled mini app with its page spec, and says why when there is none', async () => {
    const { server, workspace } = await setup()

    // 还没装任何插件：available 为 true（有工作区），但列表是空的。
    const empty = (await request(server, 'apps.list', {})) as {
      apps: unknown[]
      available: boolean
      hint: string
    }
    expect(empty.available).toBe(true)
    expect(empty.apps).toEqual([])

    await installLedger(server, workspace)
    const listed = (await request(server, 'apps.list', {})) as {
      apps: Array<{ id: string; title: string; enabled: boolean; actions: string[] }>
      available: boolean
    }
    expect(listed.available).toBe(true)
    expect(listed.apps).toHaveLength(1)
    expect(listed.apps[0]?.id).toBe('ledger')
    expect(listed.apps[0]?.title).toBe('储值台账')
    expect(listed.apps[0]?.enabled).toBe(true)
    // actions 是按钮文案（手机端直接渲染），不是路由名。
    expect(listed.apps[0]?.actions).toEqual(['记消费', '充值 / 加次', '开卡', '服务项目', '调账'])

    // 页面描述本身：首页路由与字段都要能送到手机端。
    const spec = (await request(server, 'apps.get', { pluginId: 'ledger' })) as {
      app: { id: string; home: { route: string }; actions: Array<{ id: string; fields: unknown[] }> }
      enabled: boolean
    }
    expect(spec.enabled).toBe(true)
    expect(spec.app.id).toBe('ledger')
    expect(spec.app.home.route).toBe('home')
    expect(spec.app.actions[0]?.fields.length).toBeGreaterThan(0)
  })

  it('sees an app installed straight on disk, without the host being reloaded', async () => {
    const { server, workspace } = await setup()
    const host = server.appPluginHost()
    expect(host).toBeTruthy()
    // 先把宿主读起来：这就是客户端已经在用的状态，内存里还没有新应用。
    await host!.status()

    // 绕开 IPC 直接写盘，等价于脚本 / CLI 批量安装：没有人替它 reload。
    await installBuiltinPlugin(workspace, 'ledger', { roots: [bundleRoot], kind: 'app' })
    const listed = (await request(server, 'apps.list', {})) as {
      apps: Array<{ id: string; enabled: boolean }>
    }
    expect(listed.apps.map((app) => app.id)).toContain('ledger')

    // 同一个问题也适用于启用开关：grants 写在磁盘上，宿主内存不会自己变。
    await setPluginEnabled(workspace, 'ledger', true)
    const enabled = (await request(server, 'apps.list', {})) as {
      apps: Array<{ id: string; enabled: boolean }>
    }
    expect(enabled.apps.find((app) => app.id === 'ledger')?.enabled).toBe(true)
  })

  // 绑定链接是「把一个应用变成网关 / H5 入口」的唯一开关：电脑端写一行
  // app.json，手机端下一次 apps.list 就该拿到这个地址。
  it('sends the bound url to the phone, and clears it again when unbound', async () => {
    const { server, workspace } = await setup()
    await installLedger(server, workspace)
    const host = server.appPluginHost()
    await setAppUrl(workspace, 'ledger', 'https://gw.example.com/ledger')
    await host!.reload()

    const listed = (await request(server, 'apps.list', {})) as {
      apps: Array<{ id: string; type: string; url: string }>
    }
    const bound = listed.apps.find((app) => app.id === 'ledger')
    expect(bound?.url).toBe('https://gw.example.com/ledger')
    // 绑了链接就是网页应用：手机端只开预览，不再画小程序页面。
    expect(bound?.type).toBe('web')
    // apps.get 也给同一个地址：从详情页进也一样。
    const spec = (await request(server, 'apps.get', { pluginId: 'ledger' })) as {
      app: { type: string; url: string }
    }
    expect(spec.app.url).toBe('https://gw.example.com/ledger')

    // 解除绑定：同一个应用回到小程序形态，地址不能残留在响应里。
    await setAppUrl(workspace, 'ledger', '')
    await host!.reload()
    const cleared = (await request(server, 'apps.list', {})) as {
      apps: Array<{ id: string; type: string; url: string }>
    }
    const back = cleared.apps.find((app) => app.id === 'ledger')
    expect(back?.url).toBe('')
    expect(back?.type).toBe('mini')
  })

  // 非 http(s) 地址在写入口就被拒：app.json 可能来自别处，内置浏览器不该执行它。
  it('refuses to bind anything but an http(s) address', async () => {
    const { server, workspace } = await setup()
    await installLedger(server, workspace)
    await expect(setAppUrl(workspace, 'ledger', 'javascript:alert(1)')).rejects.toThrow()
    await expect(setAppUrl(workspace, 'ledger', 'file:///C:/Windows/win.ini')).rejects.toThrow()
  })

  it('lists apps even when no workspace is open: apps do not belong to a workspace', async () => {
    const base = await mkdtemp(join(tmpdir(), 'pilot-apps-'))
    cleanups.push(base)
    userDataDir = join(base, 'user-data')
    useTempHome(base)
    const store = new Store()
    await store.load()
    const server = new CompanionServer({
      store,
      runner: {} as never,
      dataDir: join(base, 'companion'),
      assetsDir: base,
      deviceName: 'Test Desktop',
      appVersion: '0.1.0-test',
      billing: { report: () => Promise.reject(new Error('billing is not stubbed')) },
      onStatus: () => undefined,
    })

    const result = (await request(server, 'apps.list', {})) as {
      apps: unknown[]
      available: boolean
      hint: string
    }
    expect(result.available).toBe(true)
    expect(result.apps).toEqual([])
    expect(result.hint).toBe('')
  })

  it('refuses to call a mini app that is not enabled on the desktop', async () => {
    const { server, workspace } = await setup()
    await installBuiltinPlugin(workspace, 'ledger', { roots: [bundleRoot], kind: 'app' })
    const host = server.appPluginHost()
    // 装了但没授权：这是用户的默认状态，手机端不能自己打开开关。
    await host!.setGrant('ledger', { enabled: false, permissions: [] })

    await expect(request(server, 'apps.call', { pluginId: 'ledger', route: 'home' })).rejects.toThrow(
      /还没在电脑端启用/,
    )
  })

  it('refuses a route that the manifest never declared', async () => {
    const { server, workspace } = await setup()
    await installLedger(server, workspace)

    await expect(
      request(server, 'apps.call', { pluginId: 'ledger', route: 'grants', method: 'POST' }),
    ).rejects.toThrow(/没有接口/)
  })

  it('refuses a write when the phone-side plugin grant is read-only', async () => {
    const { server, workspace } = await setup()
    await installLedger(server, workspace)
    // 电脑端把写权限收回（插件仍在跑）：手机端随即只能读。
    await server.appPluginHost()!.setGrant('ledger', {
      enabled: true,
      permissions: ['ledger:read', 'host:notify'],
    })
    // 读接口照常可用。
    const home = (await request(server, 'apps.call', { pluginId: 'ledger', route: 'home' })) as {
      summary: unknown[]
    }
    expect(home.summary.length).toBeGreaterThan(0)

    // 写接口被拒：手机端不能凭配对身份越过电脑端授的权限。
    await expect(
      request(server, 'apps.call', {
        pluginId: 'ledger',
        route: 'consume',
        body: { cardId: 'card-1', cents: 100, requestId: 'x' },
      }),
    ).rejects.toThrow(/没有授予权限 ledger:write/)
  })

  it('rejects an oversized body before it reaches the plugin', async () => {
    const { server, workspace } = await setup()
    await installLedger(server, workspace)

    await expect(
      request(server, 'apps.call', {
        pluginId: 'ledger',
        route: 'consume',
        body: { note: 'x'.repeat(300 * 1024) },
      }),
    ).rejects.toThrow(/太大/)
  })

  it('runs a real write through the domain and returns the plugin payload', async () => {
    const { server, workspace } = await setup()
    await installLedger(server, workspace)

    const opened = (await request(server, 'apps.call', {
      pluginId: 'ledger',
      route: 'card',
      body: { name: '王女士', cardType: 'value', initialCents: 50_000, requestId: 'open-1' },
    })) as { card: { id: string; cents: number } }
    expect(opened.card.cents).toBe(50_000)

    const consumed = (await request(server, 'apps.call', {
      pluginId: 'ledger',
      route: 'consume',
      body: { cardId: opened.card.id, cents: 3_500, requestId: 'c-1' },
    })) as { balance: { cents: number }; duplicated: boolean }
    expect(consumed.duplicated).toBe(false)
    expect(consumed.balance.cents).toBe(46_500)
  })
})
