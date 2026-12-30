import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  builtinInstallUpToDate,
  installBuiltinPlugin,
  pluginOverview,
  pluginScopeRoot,
  syncBuiltinPlugins,
} from '../src/main/plugins/studio'
import { listBuiltinPlugins } from '../src/main/plugins/builtin'
import { setDevOnlyPluginsEnabled } from '../src/main/plugins/dev-only-gate'
import { loadPluginManifests } from '../src/main/plugins/manifest'
import { PluginHost } from '../src/main/plugins/runtime'
import { pluginHostOptions } from '../src/main/plugins/shared'
import { pilotPluginsRoot } from '../src/main/pilot-home'

/**
 * The bundled plugins are shipped directories, not templates: these tests
 * assert the manifests parse, the files copy, tools actually run, settings
 * reach `grants.json` and a `schedule` trigger fires. A scaffold-only check
 * would pass on a bundle that cannot do any of that.
 */

/**
 * `<repo>/pilot/pilot/builtin-plugins`: the bundle directory itself, the same
 * shape the packaged app gets at `resources/builtin-plugins`.
 */
const bundleRoot = join(__dirname, '..', 'builtin-plugins')
const roots = [bundleRoot]
/** 应用单独打包：`<repo>/pilot/pilot/builtin-apps`。 */
const appBundleRoot = join(__dirname, '..', 'builtin-apps')
const appRoots = [appBundleRoot]

const cleanups: string[] = []
const hosts: PluginHost[] = []

afterEach(async () => {
  while (hosts.length) await hosts.pop()?.stopAll()
  // 插件是全局的（`~/.pilot/plugins`）：用例之间必须从空目录开始，否则第二个
  // 用例会撞上第一个装好的插件（报「已经安装过」）。`tests/setup-pilot-home.ts`
  // 已把 `~/.pilot` 指向本次测试文件专属的临时目录，删这里不会碰真实数据。
  const installed = pilotPluginsRoot()
  if (installed) {
    await rm(installed, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }).catch(
      () => undefined,
    )
  }
  while (cleanups.length) {
    const dir = cleanups.pop()
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
  }
})

async function tempWorkspace(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'pilot-builtin-plugins-'))
  cleanups.push(dir)
  return dir
}

function makeHost(options: ConstructorParameters<typeof PluginHost>[0]): PluginHost {
  // 插件跟人走：宿主根是 `~/.pilot` 的父目录，不是用例传进来的工作区。
  const { root, ...rest } = options
  const host = new PluginHost({ ...pluginHostOptions(root ?? ''), ...rest })
  hosts.push(host)
  return host
}

describe('bundled plugin catalog', () => {
  it('lists the shipped plugins with their tools, settings and triggers', async () => {
    const items = await listBuiltinPlugins({ roots })
    const byId = new Map(items.map((item) => [item.id, item]))
    // 插件只放客户端扩展；账本那种独立业务在应用包里，不混进这一条。
    expect([...byId.keys()].sort()).toEqual([
      'healthcheck',
      'port-forward',
      'remote-desktop',
      'snippet',
      'worklog',
    ])
    for (const item of items) {
      expect(item.error).toBeNull()
      expect(item.version).toBeGreaterThan(0)
      // 远程桌面与内网穿透插件只给宿主路由（抓屏 / 输入、穿透通道），没有 agent 工具。
      if (item.id === 'remote-desktop' || item.id === 'port-forward') expect(item.tools).toEqual([])
      else expect(item.tools.length).toBeGreaterThan(0)
      expect(item.settings.length).toBeGreaterThan(0)
      expect(item.installed).toBe(false)
    }

    const worklog = byId.get('worklog')
    expect(worklog?.tools).toEqual(['log', 'recent'])
    // Triggers travel as structured data so the renderer can localise them.
    expect(worklog?.triggers).toEqual([{ event: 'schedule', everyMinutes: null, timeOfDay: '18:00' }])
    expect(worklog?.permissions).toContain('entries:write')

    expect(byId.get('healthcheck')?.triggers).toEqual([
      { event: 'schedule', everyMinutes: 30, timeOfDay: null },
    ])
  })

  it('keeps mini apps in their own bundle so a plugin page never mixes them', async () => {
    const items = await listBuiltinPlugins({ roots: appRoots, bundle: 'builtin-apps' })
    const byId = new Map(items.map((item) => [item.id, item]))
    expect([...byId.keys()].sort()).toEqual(['ledger', 'pilot-gateway'])

    // 账本应用：agent 工具名就是它对用户说话的方式，改名会破坏已有对话记录。
    const ledger = byId.get('ledger')
    expect(ledger?.kind).toBe('app')
    expect(ledger?.tools).toEqual(['balance', 'consume', 'recharge', 'report'])
    expect(ledger?.permissions).toEqual(['ledger:read', 'ledger:write', 'host:notify'])
    // 这里是 label（不是 key）：插件面板直接把它们当文案渲染。
    expect(ledger?.settings).toEqual(['金额符号', '余额不足时提醒'])

    // 网关额度：令牌是 password 类型设置，永远不回渲染进程；只有这一条路由需要写权限。
    const gatewayApp = byId.get('pilot-gateway')
    expect(gatewayApp?.kind).toBe('app')
    expect(gatewayApp?.permissions).toEqual(['gateway:read', 'gateway:write'])
    expect(gatewayApp?.settings).toEqual(['网关地址', '设备令牌', '设备名'])
  })

  it('marks a plugin installed once it is in the workspace', async () => {
    const workspace = await tempWorkspace()
    await installBuiltinPlugin(workspace, 'snippet', { roots })
    const items = await listBuiltinPlugins({
      roots,
      installedIds: (await loadPluginManifests(pluginScopeRoot(workspace))).map(
        (entry) => entry.id,
      ),
    })
    expect(items.find((item) => item.id === 'snippet')?.installed).toBe(true)
    expect(items.find((item) => item.id === 'worklog')?.installed).toBe(false)
  })
})

describe('installing a bundled plugin', () => {
  it('copies, signs and trusts worklog so the workspace can load it', async () => {
    const workspace = await tempWorkspace()
    const result = await installBuiltinPlugin(workspace, 'worklog', { roots })

    expect(result.id).toBe('worklog')
    expect(result.dir).toBe(join(pilotPluginsRoot(), 'worklog'))
    for (const file of ['plugin.json', 'index.mjs']) {
      expect(existsSync(join(result.dir, file))).toBe(true)
    }
    expect(result.signature?.state).toBe('trusted')
    expect(result.trustedKey?.pluginIds).toEqual(['worklog'])

    const installed = await loadPluginManifests(pluginScopeRoot(workspace))
    expect(installed.map((entry) => entry.id)).toEqual(['worklog'])
    expect(installed[0]?.manifest?.tools.map((tool) => tool.name)).toEqual(['log', 'recent'])

    // The overview is what the plugins page renders, so it has to see both the
    // installed card and the now-flagged bundled entry.
    const overview = await pluginOverview(workspace, { builtinRoots: roots })
    expect(overview.plugins.map((entry) => entry.id)).toEqual(['worklog'])
    expect(overview.plugins[0]?.settings.map((setting) => setting.key)).toEqual([
      'tag',
      'digestSize',
      'quiet',
    ])
    expect(overview.plugins[0]?.triggers.map((trigger) => trigger.timeOfDay)).toEqual(['18:00'])
    expect(overview.builtin.find((item) => item.id === 'worklog')?.installed).toBe(true)
  })

  it('refuses a second install of the same plugin', async () => {
    const workspace = await tempWorkspace()
    await installBuiltinPlugin(workspace, 'worklog', { roots })
    await expect(installBuiltinPlugin(workspace, 'worklog', { roots })).rejects.toThrow(
      /安装过/,
    )
  })

  it('refuses an id that is not in the bundle', async () => {
    const workspace = await tempWorkspace()
    await expect(installBuiltinPlugin(workspace, 'nope', { roots })).rejects.toThrow(
      /没有内置插件/,
    )
  })

  it('replaces a stale installed copy on update and keeps its grant', async () => {
    const workspace = await tempWorkspace()
    const first = await installBuiltinPlugin(workspace, 'worklog', { roots })
    expect(first.updated).toBe(false)
    const source = join(bundleRoot, 'worklog')
    expect(await builtinInstallUpToDate(source, first.dir)).toBe(true)

    // 模拟旧版本装下的副本：内容落后于内置包，且用户在 grants.json 里授权过。
    const host = makeHost({ root: workspace })
    await host.setGrant('worklog', {
      enabled: false,
      permissions: ['entries:read', 'entries:write'],
    })
    await writeFile(join(first.dir, 'index.mjs'), '// old copy\n', 'utf8')
    expect(await builtinInstallUpToDate(source, first.dir)).toBe(false)

    const second = await installBuiltinPlugin(workspace, 'worklog', { roots, update: true })
    expect(second.updated).toBe(true)
    expect(second.signature?.state).toBe('trusted')
    expect(await builtinInstallUpToDate(source, first.dir)).toBe(true)
    expect(await readFile(join(first.dir, 'index.mjs'), 'utf8')).toContain('Pilot 工作日志插件')
    const grants = JSON.parse(
      await readFile(join(pilotPluginsRoot(), 'grants.json'), 'utf8'),
    ) as Record<string, { permissions: string[] }>
    expect(grants.worklog?.permissions).toEqual(['entries:read', 'entries:write'])
  })

  it('syncs stale installed copies when the app starts', async () => {
    const workspace = await tempWorkspace()
    const installed = await installBuiltinPlugin(workspace, 'worklog', { roots })
    await writeFile(join(installed.dir, 'index.mjs'), '// old copy\n', 'utf8')

    const synced = await syncBuiltinPlugins(workspace, { roots })
    expect(synced.updated).toEqual(['worklog'])
    expect(synced.checked).toBeGreaterThanOrEqual(1)
    expect(await builtinInstallUpToDate(join(bundleRoot, 'worklog'), installed.dir)).toBe(true)

    // 已经一致时不再重复拷贝，否则每次启动都会重签一遍。
    expect((await syncBuiltinPlugins(workspace, { roots })).updated).toEqual([])
  })
})

describe('a bundled plugin runs as an agent tool', () => {
  it('logs an entry through toolCall and reads it back', async () => {
    const workspace = await tempWorkspace()
    await installBuiltinPlugin(workspace, 'worklog', { roots })
    const host = makeHost({ root: workspace })
    await host.setGrant('worklog', {
      enabled: true,
      permissions: ['entries:read', 'entries:write', 'host:notify'],
    })

    const tools = await host.toolDescriptors()
    const log = tools.find((tool) => tool.name === 'log')
    expect(log?.pluginId).toBe('worklog')
    expect(log?.fullName).toBe('plugin__worklog__log')
    expect(log?.inputSchema).toBeTruthy()

    const written = await host.toolCall('worklog', 'log', {
      text: '把插件工具接到 agent',
      tag: 'release',
    })
    expect(written.status).toBe(201)
    expect(written.body).toMatchObject({ todayCount: 1 })

    const recent = await host.toolCall('worklog', 'recent', { limit: 5 })
    expect(recent.status).toBe(200)
    expect(JSON.stringify(recent.body)).toContain('把插件工具接到 agent')

    // Calls land in the plugin's own state dir, not the workspace root.
    const stateFile = join(pilotPluginsRoot(), '.state', 'worklog', 'entries.jsonl')
    expect(existsSync(stateFile)).toBe(true)
    expect(await readFile(stateFile, 'utf8')).toContain('release')
  })

  it('hides the tools while the plugin is not enabled', async () => {
    const workspace = await tempWorkspace()
    await installBuiltinPlugin(workspace, 'snippet', { roots })
    const host = makeHost({ root: workspace })
    expect(await host.toolDescriptors()).toEqual([])
    await expect(host.toolCall('snippet', 'search', { query: 'x' })).rejects.toThrow(/enabled/)
  })

  it('stores settings in grants.json and restarts the plugin with them', async () => {
    const workspace = await tempWorkspace()
    await installBuiltinPlugin(workspace, 'worklog', { roots })
    const host = makeHost({ root: workspace })
    await host.setGrant('worklog', {
      enabled: true,
      permissions: ['entries:read', 'entries:write', 'host:notify'],
    })
    await host.activate('worklog')

    const grant = await host.setConfig('worklog', { tag: 'week-46', digestSize: '3', quiet: 'true' })
    expect(grant.config).toEqual({ tag: 'week-46', digestSize: 3, quiet: true })

    const raw = JSON.parse(
      await readFile(join(pilotPluginsRoot(), 'grants.json'), 'utf8'),
    ) as Record<string, { config?: Record<string, unknown> }>
    expect(raw.worklog?.config).toEqual({ tag: 'week-46', digestSize: 3, quiet: true })

    // Restarted, not stale: the running process now reports the new tag.
    const written = await host.toolCall('worklog', 'log', { text: '配置生效检查' })
    expect(written.status).toBe(201)
    const recent = await host.toolCall('worklog', 'recent', { limit: 1 })
    expect(JSON.stringify(recent.body)).toContain('week-46')
  })
})

describe('schedule triggers', () => {
  it('registers a timer only while the plugin is enabled', async () => {
    const workspace = await tempWorkspace()
    await installBuiltinPlugin(workspace, 'healthcheck', { roots })
    const host = makeHost({ root: workspace })
    expect(host.scheduledIds()).toEqual([])

    // Installed but disabled: the manifest has a trigger, the grant says no.
    await host.setGrant('healthcheck', {
      enabled: false,
      permissions: ['checks:read', 'checks:write', 'host:notify'],
    })
    expect(host.scheduledIds()).toEqual([])

    await host.setGrant('healthcheck', {
      enabled: true,
      permissions: ['checks:read', 'checks:write', 'host:notify'],
    })
    expect(host.scheduledIds()).toEqual(['healthcheck'])

    await host.setGrant('healthcheck', { enabled: false, permissions: [] })
    expect(host.scheduledIds()).toEqual([])
  })

  it(
    'runs the daily digest on demand and delivers the notification',
    async () => {
      const workspace = await tempWorkspace()
      await installBuiltinPlugin(workspace, 'worklog', { roots })
      const notes: string[] = []
      const host = makeHost({ root: workspace, notify: (message) => notes.push(message) })
      await host.setGrant('worklog', {
        enabled: true,
        permissions: ['entries:read', 'entries:write', 'host:notify'],
      })

      expect(await host.runSchedule('worklog')).toBe(1)
      expect(notes.join('\n')).toContain('今天还没有工作日志')

      await host.toolCall('worklog', 'log', { text: '补一条今天的日志' })
      notes.length = 0
      await host.runSchedule('worklog')
      expect(notes.join('\n')).toContain('今天记了 1 条')
      expect(notes.join('\n')).toContain('补一条今天的日志')
    },
    20_000,
  )
})

/**
 * 内网穿透（port-forward）与远程桌面（remote-desktop）只在开发版发放：产品化版
 * 内置列表不出现、装不上，同一个 `~/.pilot/plugins` 里开发版装过的副本也不列出。
 * 名单在 `src/shared/dev-only-plugins.json`，打包时 `prepare-builtin-plugins.mjs --product`
 * 还会把这两个目录从安装包里剔掉；这里验的是进程内那一层闸门。
 */
describe('dev-only plugins stay out of the product build', () => {
  const DEV_ONLY = ['port-forward', 'remote-desktop']

  afterEach(() => {
    // 闸门是模块级单例，用例失败也必须恢复，否则后面所有用例都会少两个插件。
    setDevOnlyPluginsEnabled(true)
  })

  it('drops the dev-only plugins from the catalog and refuses to install them', async () => {
    setDevOnlyPluginsEnabled(false)

    const ids = (await listBuiltinPlugins({ roots })).map((item) => item.id)
    for (const id of DEV_ONLY) expect(ids).not.toContain(id)
    expect(ids).toContain('worklog')

    const workspace = await tempWorkspace()
    await expect(installBuiltinPlugin(workspace, 'port-forward', { roots })).rejects.toThrow(
      /没有内置插件/,
    )
    await expect(installBuiltinPlugin(workspace, 'remote-desktop', { roots })).rejects.toThrow(
      /没有内置插件/,
    )
  })

  it('hides a dev-only plugin already installed into the shared plugin directory', async () => {
    const workspace = await tempWorkspace()
    await installBuiltinPlugin(workspace, 'port-forward', { roots })
    await installBuiltinPlugin(workspace, 'remote-desktop', { roots })
    const installed = pluginScopeRoot(workspace)
    expect((await loadPluginManifests(installed)).map((entry) => entry.id)).toEqual(
      expect.arrayContaining(DEV_ONLY),
    )

    setDevOnlyPluginsEnabled(false)

    const visible = (await loadPluginManifests(installed)).map((entry) => entry.id)
    for (const id of DEV_ONLY) expect(visible).not.toContain(id)
  })
})
