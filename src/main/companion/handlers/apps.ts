// 手机端的「应用」域：列出可用的一个应用，代它调用所属插件的路由。
//
// 为什么不给每条业务再开一个 companion 方法：应用的数量是不确定的，而
// 插件已经声明了自己的路由与权限。手机端只需要两个动作——「有哪些应用」
// 和「调某个应用的一个接口」，业务细节全在插件里。这样加一个应用不用改
// 手机端协议，也不会多出第二个鉴权入口。
//
// 鉴权在这里做三件事，缺一不可：
// 1. 插件必须是用户在电脑端启用过的；
// 2. 路由必须是 plugin.json 里声明过的那一条（不能凭 id 拼任意路径）；
// 3. 声明的 permission 必须落在该插件被授予的权限集里。
// 手机是已配对设备，等价于一个有身份但没有额外权限的会话，所以权限来源
// 只有「电脑端授权过的那些」，手机上无法自行提权。
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { AccessLevel } from '../access-level'
import { asRecord, requireString } from '../helpers'
import type { CompanionServer } from '../server'
import type { StoredPhone } from '../types'
import { listAppDirs, readAppSpec, type AppSpec, type AppSpecType } from '../../plugins/app-spec'
import { loadWorkspaceEntries, PLUGINS_DIR } from '../../plugins/manifest'
import { permissionAllows, type PluginSession, type PluginStatus } from '../../plugins/runtime'
import { pilotAppsRoot, pilotAppsStateRoot } from '../../pilot-home'
import { appDirFor } from '../../plugins/studio'
import { appChatPrompt } from '../../../shared/app-chat'

/** 手机端能看到的单个应用。 */
interface AppListEntry {
  id: string
  title: string
  description: string
  version: number
  enabled: boolean
  /** `mini` = 小程序（手机端自己画页面）；`web` = 网页应用（只在电脑浏览器里打开）。 */
  type: AppSpecType
  /** logo：短文字或图片文件名；手机端没拿到图片时用这段文字画方块。 */
  icon: string
  /** icon 是图片文件时的 data URL（≤ 64 KB 原文件），文字 logo 为空串。 */
  iconData: string
  /**
   * 绑定的链接地址（http/https）：手机端应用入口直接打开它。
   * 空串 = 没绑定，按 type 决定是画小程序页面还是开电脑端的网页应用。
   */
  url: string
  actions: string[]
}

/**
 * 手机端只用得到应用，而应用跟人走、不跟工作区走：代码在 `~/.pilot/apps`，
 * 启用开关与授权在 `~/.pilot/plugins`。这里刻意不看当前工作区——换一个
 * 工作区不该让手机上的应用列表变样。
 */
function appsRootDir(): string {
  return pilotAppsRoot()
}

/** 授权与启用开关的根：宿主拼 `<root>/.pilot/plugins/grants.json`。 */
function appsStateRootDir(): string {
  return pilotAppsStateRoot()
}

const GRANTS_FILE = 'grants.json'

/**
 * 共享宿主的 manifests 与 grants 只在第一次用时读盘，之后一直留在内存里。
 * 手机端列应用时读的正是这份内存快照，所以电脑端通过脚本、CLI 或批量工具
 * 直接写进 `.pilot/apps` 的应用，手机端会一直看不到，直到重启客户端。
 *
 * 每次请求前比一次磁盘：应用 id 集合或启用开关变了才让宿主重读，没变就
 * 保持现状——重读会评估签名、重建定时器、停掉已停用的进程，不该每请求一次。
 */
async function ensureFreshApps(
  pluginHost: NonNullable<ReturnType<CompanionServer['appPluginHost']>>,
): Promise<void> {
  const apps = appsRootDir()
  if (!apps) return
  const status = await pluginHost.status()
  const known = status.plugins.filter((plugin) => plugin.kind === 'app')
  const installed = (
    await loadWorkspaceEntries('', { appsRoot: apps, pluginsBase: '' })
  ).filter((entry) => entry.kind === 'app' && entry.manifest)
  const knownById = new Map(known.map((plugin) => [plugin.id, plugin]))
  const flags = await readEnabledFlags(appsStateRootDir())
  let same = installed.length === known.length
  for (const entry of installed) {
    if (!same) break
    const plugin = knownById.get(entry.id)
    if (!plugin || (flags.get(entry.id) === true) !== plugin.enabled) same = false
  }
  if (!same) await pluginHost.reload()
}

/** 磁盘上的启用开关；宿主内存里的那一份只在 reload 时更新。 */
async function readEnabledFlags(root: string): Promise<Map<string, boolean>> {
  const flags = new Map<string, boolean>()
  try {
    const parsed = JSON.parse(await readFile(join(root, PLUGINS_DIR, GRANTS_FILE), 'utf8'))
    const record = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {}
    for (const [id, grant] of Object.entries(record)) flags.set(id, asRecord(grant).enabled === true)
  } catch {
    // 没有 grants.json 就是全部未启用，与宿主读不到文件时的判断一致。
  }
  return flags
}

function phoneSession(phone: StoredPhone, permissions: string[]): PluginSession {
  return {
    subject: `phone:${phone.phoneId}`,
    roles: [],
    permissions,
    expiresAt: null,
    profile: { kind: 'companion', label: phone.name },
  }
}

/**
 * 读一个插件的 app.json。解析失败不当成致命错误：坏文件只让这个应用
 * 不进列表，其余照常可用。
 */
async function specOf(dir: string, id: string): Promise<AppSpec | null> {
  try {
    return await readAppSpec(dir, id)
  } catch {
    return null
  }
}

async function listApps(host: CompanionServer): Promise<{ apps: AppListEntry[]; available: boolean }> {
  const pluginHost = host.appPluginHost()
  const root = appsRootDir()
  if (!pluginHost || !root) return { apps: [], available: false }
  const status = await pluginHost.status()
  // 只列应用目录里的条目：同名插件即使带了 app.json 也不属这个域。
  const byId = new Map(status.plugins.filter((plugin) => plugin.kind === 'app').map((plugin) => [plugin.id, plugin]))
  const dirs = await listAppDirs(root)
  const apps: AppListEntry[] = []
  for (const dir of dirs) {
    const id = dir.split(/[\\/]/).pop() ?? ''
    const plugin = byId.get(id)
    if (!plugin) continue
    const spec = await specOf(dir, id)
    if (!spec) continue
    apps.push({
      id: spec.id,
      title: spec.title,
      description: spec.description || plugin.description,
      version: spec.version,
      enabled: plugin.enabled,
      type: spec.type,
      icon: spec.icon,
      iconData: spec.iconData,
      url: spec.url,
      actions: spec.actions.map((action) => action.label),
    })
  }
  return { apps, available: true }
}

export async function handleAppsRequest(
  host: CompanionServer,
  method: string,
  params: Record<string, unknown>,
  phone: StoredPhone,
  _access: AccessLevel = 'paired',
): Promise<unknown> {
  // 这几个动作都依赖宿主的 manifests/grants：先确认它与磁盘一致，否则新装的
  // 应用在手机端会显示「没有安装」，点进去也调不通。
  const freshHost = host.appPluginHost()
  if (freshHost) await ensureFreshApps(freshHost)
  switch (method) {
    case 'apps.list': {
      const { apps, available } = await listApps(host)
      return {
        apps,
        available,
        // 拿不到应用目录（找不到用户主目录）时要能说出原因，而不是
        // 显示成「一个应用也没有」。
        hint: available ? '' : '电脑端还没准备好应用目录，先在电脑上打开 Pilot 的「应用」面板。',
      }
    }
    case 'apps.get': {
      const pluginId = requireString(params.pluginId, '应用', 64)
      const pluginHost = host.appPluginHost()
      if (!pluginHost) throw new Error('电脑端还没准备好应用目录')
      const status = await pluginHost.status()
      const plugin = status.plugins.find((item) => item.id === pluginId && item.kind === 'app')
      if (!plugin) throw new Error(`没有安装应用 ${pluginId}`)
      let dir = ''
      try {
        dir = appDirFor('', pluginId)
      } catch {
        throw new Error(`应用 ${pluginId} 的目录读不出来`)
      }
      const spec = await specOf(dir, pluginId)
      if (!spec) throw new Error(`应用 ${pluginId} 的页面描述读不出来`)
      return { app: spec, enabled: plugin.enabled }
    }
    case 'apps.chat': {
      // 手机端「用 Pilot 改造」：应用目录只有电脑端知道（`~/.pilot/apps/<id>`），
      // 所以由这里算路径、登记成工作区，再交回一段与电脑端一致的开场白。
      // 不接手机传来的任何路径参数——那等于让手机指定任意目录当工作区。
      const pluginId = requireString(params.pluginId, '应用', 64)
      const pluginHost = host.appPluginHost()
      if (!pluginHost) throw new Error('电脑端还没准备好应用目录')
      const status = await pluginHost.status()
      const plugin = status.plugins.find((item) => item.id === pluginId && item.kind === 'app')
      if (!plugin) throw new Error(`没有安装应用 ${pluginId}`)
      let dir = ''
      try {
        dir = appDirFor('', pluginId)
      } catch {
        throw new Error(`应用 ${pluginId} 的目录读不出来`)
      }
      const spec = await specOf(dir, pluginId)
      const title = spec?.title || plugin.name
      // 应用目录自己就是工作区：手机端随后 sessions.create 才有落脚点。
      // activate:false 让电脑端当前打开的目录保持不变，手机改造不该把桌面切走。
      const workspace = await host.options.store.addWorkspace(dir, {
        activate: false,
        name: title,
      })
      host.notify({ type: 'workspace.changed', workspacePath: workspace.path })
      return {
        app: { id: pluginId, title, type: spec?.type ?? null, dir: workspace.path },
        workspacePath: workspace.path,
        prompt: appChatPrompt({
          id: pluginId,
          name: title,
          type: spec?.type ?? null,
          dir: workspace.path,
        }),
      }
    }
    case 'apps.call': {
      const pluginId = requireString(params.pluginId, '应用', 64)
      const routeName = requireString(params.route, '接口', 64)
      const rawMethod = String(params.method ?? 'POST').toUpperCase()
      const body = asRecord(params.body)
      const pluginHost = host.appPluginHost()
      if (!pluginHost) throw new Error('电脑端还没准备好应用目录')
      return callApp(pluginHost, phone, pluginId, rawMethod, routeName, body)
    }
    default:
      throw new Error(`不支持该操作 ${method}`)
  }
}

async function callApp(
  pluginHost: NonNullable<ReturnType<CompanionServer['appPluginHost']>>,
  phone: StoredPhone,
  pluginId: string,
  httpMethod: string,
  routeName: string,
  body: Record<string, unknown>,
): Promise<unknown> {
  const status = await pluginHost.status()
  const plugin: PluginStatus | undefined = status.plugins.find(
    (item) => item.id === pluginId && item.kind === 'app',
  )
  if (!plugin) throw new Error(`没有安装应用 ${pluginId}`)
  if (!plugin.enabled) throw new Error(`应用 ${pluginId} 还没在电脑端启用`)
  const route = plugin.routes.find((item) => item.path === routeName && item.method === httpMethod)
  if (!route) throw new Error(`应用 ${pluginId} 没有接口 ${httpMethod} ${routeName}`)
  if (route.permission && !permissionAllows(plugin.granted, route.permission)) {
    throw new Error(`应用 ${pluginId} 没有授予权限 ${route.permission}`)
  }
  const limit = pluginHost.bodyLimit(await pluginHost.manifest(pluginId))
  const bytes = Buffer.byteLength(JSON.stringify(body), 'utf8')
  if (bytes > limit) throw new Error('提交的内容太大')
  const result = await pluginHost.request(pluginId, {
    route: { method: httpMethod, path: routeName },
    session: phoneSession(phone, plugin.granted),
    body,
    query: {},
    token: null,
  })
  const payload = asRecord(result.body)
  if (result.status >= 400) {
    const message = typeof payload.error === 'string' && payload.error ? payload.error : `应用返回 ${result.status}`
    throw new Error(message)
  }
  return payload
}
