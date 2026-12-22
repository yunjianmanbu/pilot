import { createHash, createPublicKey } from 'node:crypto'
import { cp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import type {
  PluginCreateInput,
  PluginCreateResult,
  PluginInstallInput,
  PluginInstallResult,
  PluginMarketItem,
  PluginOverview,
  PluginRecordView,
  PluginSignaturePolicy,
  PluginSignatureView,
  PluginTemplateId,
  PluginTemplateView,
  PluginTrustedKeyView,
} from '../../shared/types'
import {
  addTrustedKey,
  assessPluginSignature,
  generateSigningKey,
  keyIdForPublicKey,
  readSignaturePolicy,
  readTrustStore,
  removeTrustedKey,
  signPluginDir,
  writePluginSignature,
  writeSignaturePolicy,
  type PluginSignature,
  type SignaturePolicy,
  type TrustedKey,
} from './integrity'
import {
  APPS_DIR,
  loadWorkspaceEntries,
  MAX_APPS,
  MAX_PLUGINS,
  parsePluginManifest,
  PLUGIN_API_VERSION,
  PLUGIN_MANIFEST_FILE,
  PLUGINS_DIR,
  type PluginManifest,
  type WorkspacePluginKind,
} from './manifest'
import { checkRequirements } from './requirements'
import {
  APP_SPEC_FILE,
  importAppIconImage,
  readAppSpec,
  writeAppIcon,
  writeAppUrl,
} from './app-spec'
import { pilotAppsRoot, pilotAppsStateRoot, pilotGlobalRoot, pilotPluginsRoot } from '../pilot-home'
import { findTemplate, PLUGIN_TEMPLATES, WEB_APP_PAGE, type PluginTemplate } from './templates'
import { pluginToolName } from './runtime'
import {
  BUILTIN_APPS_DIR,
  BUILTIN_PLUGINS_DIR,
  findBuiltinPlugin,
  listBuiltinPluginSources,
  listBuiltinPlugins,
} from './builtin'

/**
 * Plugin market + plugin assistant.
 *
 * The desktop app previously only *ran* plugins (through the phone companion
 * server). This module gives it the other half: a curated market list, a
 * scaffolding assistant that writes a plugin into a directory the user picks,
 * and the file operations (install, sign, trust, enable, remove) that used to
 * require the `pilot plugin …` CLI.
 *
 * Everything is plain filesystem work under `~/.pilot/plugins`, so the same code
 * is usable from a headless test.
 */

const ID_PATTERN = /^[a-z][a-z0-9-]{1,31}$/
const GRANTS_FILE = 'grants.json'
const LOCAL_KEY_SLUG = 'pilot-local'
const LOCAL_KEY_LABEL = 'Pilot 本机签名'
const MAX_INSTALL_FILES = 400
const MAX_INSTALL_BYTES = 8 * 1024 * 1024
/**
 * Never copied into a workspace: VCS, dependencies, keys and runtime state.
 *
 * `.pilot` 也算运行时状态：应用目录允许被当成独立工作区打开
 * （`~/.pilot/apps/<id>`），那时里面会多出 `.pilot/sessions`、回退点、技能，
 * 这些是这台机器上的痕迹，带到别的机器只会变成一份对不上的旧数据。
 */
const SKIP_COPY = new Set(['.git', 'node_modules', '.keys', '.state', '.pilot'])

export interface PluginGrants {
  [id: string]: {
    enabled: boolean
    permissions: string[]
    /** Values the user entered for the manifest's `settings` entries. */
    config?: Record<string, unknown>
  }
}

export interface CreatePluginOptions extends PluginCreateInput {
  /** Workspace path, used only to resolve relative ids and for messages. */
  workspace?: string
}

export interface InstallPluginOptions extends PluginInstallInput {
  workspace: string
}

/** Curated market list. Bundled with the app: no network round trip. */
const MARKET: Omit<PluginMarketItem, 'installed'>[] = [
  {
    id: 'member-points',
    name: '会员积分',
    summary: '门店会员的积分增减与余额查询，自带 HTTP 路由和权限声明。',
    category: 'business',
    publisher: 'Pilot 内置市场',
    version: 1,
    permissions: ['items:read', 'items:write'],
    template: 'http',
    routeCount: 3,
  },
  {
    id: 'inventory-sync',
    name: '库存同步',
    summary: '把仓库库存变更记录成事件流，Agent 可以按条读取后再对齐 ERP。',
    category: 'data',
    publisher: 'Pilot 内置市场',
    version: 1,
    permissions: ['events:read', 'events:write'],
    template: 'webhook',
    routeCount: 2,
  },
  {
    id: 'staff-login',
    name: '员工登录',
    summary: '以 session 提供者身份接管登录，其他插件据此拿到角色和权限。',
    category: 'identity',
    publisher: 'Pilot 内置市场',
    version: 1,
    permissions: [],
    template: 'session',
    routeCount: 2,
  },
  {
    id: 'order-events',
    name: '订单事件',
    summary: '订单创建、支付、退款事件的接收端，先落盘再交给后续流程处理。',
    category: 'ops',
    publisher: 'Pilot 内置市场',
    version: 1,
    permissions: ['events:read', 'events:write'],
    template: 'webhook',
    routeCount: 2,
  },
]

/**
 * 插件的安装根：`~/.pilot/plugins`，所有工作区共用一份。
 *
 * 插件以前装在 `<workspace>/.pilot/plugins`，于是同一个插件在两个项目里是两份
 * 副本、换工作区就「不见了」。现在跟人走；旧位置只在拿不到用户主目录的极端
 * 环境里兜底。
 */
export function pluginsRoot(workspace: string): string {
  const global = pilotPluginsRoot()
  if (global) return global
  return workspace ? resolve(workspace, PLUGINS_DIR) : ''
}

/**
 * 插件的作用域根：授权、信任库、签名策略与运行数据都落在 `~/.pilot/plugins` 下，
 * 与任何一个工作区都无关。返回值可直接传给 `readGrants`/`readTrustStore`。
 */
export function pluginScopeRoot(workspace = ''): string {
  const global = pilotGlobalRoot()
  if (global) return global
  return workspace ? resolve(workspace) : ''
}

/**
 * 应用的安装根：`~/.pilot/apps`（旧位置 `<workspace>/.pilot/apps` 只在拿不到用户
 * 主目录的极旧环境里兜底）。应用跟人走、不跟工作区走，所以这里刻意不看 workspace。
 */
export function appsRoot(workspace = ''): string {
  const global = pilotAppsRoot()
  if (global) return global
  return workspace ? resolve(workspace, APPS_DIR) : ''
}

/**
 * 应用的状态根：授权、信任库、签名策略与运行数据都落在 `~/.pilot/plugins` 下，
 * 与任何一个工作区都无关。返回值可直接传给 `readGrants`/`readTrustStore`。
 */
export function appStateRoot(workspace = ''): string {
  const global = pilotAppsStateRoot()
  if (global) return global
  return workspace ? resolve(workspace) : ''
}

/** 这个目录属于应用还是插件：决定它的授权/信任写到哪个根。 */
function scopeRootFor(workspace: string, dir: string): string {
  const apps = appsRoot(workspace)
  if (apps && (dir === apps || dir.startsWith(apps + sep))) return appStateRoot(workspace)
  return pluginScopeRoot(workspace)
}

export function appDirFor(workspace: string, id: string): string {
  const root = appsRoot(workspace)
  if (!root) throw new Error('拿不到应用目录（用户主目录缺失）')
  const dir = resolve(root, assertPluginId(id))
  if (!dir.startsWith(root + sep)) throw new Error('应用目录越界')
  return dir
}

/**
 * 已安装的插件或应用目录。两处都可能存在，先看应用：调用方（签名、
 * 启停、删除）只关心 id，不关心它当初装在哪一类目录里。
 */
export function installedDirFor(workspace: string, id: string): string {
  const app = appDirFor(workspace, id)
  if (existsSync(app)) return app
  return pluginDirFor(workspace, id)
}

/** 应用的页面摘要；app.json 坏了只让这张卡片少一行，不影响列表。 */
async function appSummary(
  dir: string,
  id: string,
): Promise<PluginRecordView['app']> {
  try {
    const spec = await readAppSpec(dir, id)
    if (!spec) return null
    return {
      title: spec.title,
      description: spec.description,
      type: spec.type,
      url: spec.url,
      icon: spec.icon,
      iconData: spec.iconData,
      actions: spec.actions.map((action) => ({ id: action.id, label: action.label })),
    }
  } catch {
    return null
  }
}

export function assertPluginId(value: string): string {
  const id = String(value ?? '').trim()
  if (!ID_PATTERN.test(id)) {
    throw new Error('id 需为 2-32 位小写字母、数字或短横线，且以字母开头')
  }
  return id
}

/** `~/.pilot/plugins/<id>`, refusing anything that escapes the root. */
export function pluginDirFor(workspace: string, id: string): string {
  const root = pluginsRoot(workspace)
  if (!root) throw new Error('拿不到插件目录（用户主目录缺失）')
  const dir = resolve(root, assertPluginId(id))
  if (!dir.startsWith(root + sep)) throw new Error('插件目录越界')
  return dir
}

async function readGrants(workspace: string): Promise<PluginGrants> {
  try {
    const parsed = JSON.parse(await readFile(join(pluginsRoot(workspace), GRANTS_FILE), 'utf8'))
    const record = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {}
    const grants: PluginGrants = {}
    for (const [id, value] of Object.entries(record)) {
      const entry = value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
      grants[id] = {
        enabled: entry.enabled === true,
        permissions: Array.isArray(entry.permissions)
          ? entry.permissions.filter((item): item is string => typeof item === 'string')
          : [],
        // 配置与授权同在 grants.json：读的时候必须带上，否则改一次开关
        // 就会把用户填过的设置一并抹掉。
        ...(entry.config && typeof entry.config === 'object' && !Array.isArray(entry.config)
          ? { config: entry.config as Record<string, unknown> }
          : {}),
      }
    }
    return grants
  } catch {
    return {}
  }
}

async function writeGrants(workspace: string, grants: PluginGrants): Promise<void> {
  await mkdir(pluginsRoot(workspace), { recursive: true })
  await writeFile(
    join(pluginsRoot(workspace), GRANTS_FILE),
    `${JSON.stringify(grants, null, 2)}\n`,
    'utf8',
  )
}

function toSignatureView(signature: PluginSignature): PluginSignatureView {
  return {
    state: signature.state,
    policy: signature.policy,
    digest: signature.digest,
    keyId: signature.keyId,
    label: signature.label,
    detail: signature.detail,
  }
}

async function readManifestFrom(dir: string): Promise<PluginManifest> {
  let raw: string
  try {
    raw = await readFile(join(dir, PLUGIN_MANIFEST_FILE), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`目录里没有 ${PLUGIN_MANIFEST_FILE}`)
    }
    throw error
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error(`${PLUGIN_MANIFEST_FILE} 不是合法 JSON`)
  }
  return parsePluginManifest(parsed)
}

/** Read one stored config value without letting `undefined` leak into a view. */
function configValue(
  config: Record<string, unknown> | undefined,
  key: string,
): string | number | boolean | undefined {
  const raw = config?.[key]
  if (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean') return raw
  return undefined
}

function toTemplateView(template: PluginTemplate): PluginTemplateView {
  const spec = template.appSpec ?? {}
  const icon = typeof spec.icon === 'string' ? spec.icon : ''
  const description = typeof spec.description === 'string' ? spec.description : ''
  return {
    id: template.id,
    name: template.name,
    summary: template.summary,
    kind: template.kind,
    permissions: [...template.permissions],
    providesSession: template.provides === 'session',
    routeCount: template.routes.length,
    icon: icon,
    description: description,
  }
}

function templateViews(): PluginTemplateView[] {
  // 只给插件页列插件模板：应用的模板（kind=app）出现在这里，用户就会在
  // 插件页生成一个带 app.json 的目录，两个概念又混回去了。应用模板走
  // `appTemplates`，应用页的「新建应用」按场景选。
  return PLUGIN_TEMPLATES.filter((template) => template.kind === 'plugin').map(toTemplateView)
}

/** 应用页的模板选择器：全部 `kind: 'app'` 的模板（场景清单与选型见 `docs/mini-app-templates.md`）。 */
function appTemplateViews(): PluginTemplateView[] {
  return PLUGIN_TEMPLATES.filter((template) => template.kind === 'app').map(toTemplateView)
}

/**
 * 把用户选的应用模板收敛到一个真的存在、且 kind=app 的 id。
 *
 * 三条回退规则，都是为了不让一个越界的 id 直接变成异常：
 * - 选了插件模板（http/session/webhook）→ 回退到基础记录本；
 * - 未知 id → 同上；
 * - 网页应用（appType=web）→ 强制回退：场景模板都带 home/actions，
 *   它们描述的是小程序界面，写进网页应用的 app.json 只会让人困惑。
 */
function appTemplateId(raw: PluginTemplateId | undefined, appType: 'mini' | 'web' | undefined): PluginTemplateId {
  if (appType === 'web') return 'app'
  const found = PLUGIN_TEMPLATES.find((template) => template.id === raw && template.kind === 'app')
  return found ? found.id : 'app'
}

/** Everything the Plugins panel needs, in one round trip. */
export async function pluginOverview(
  workspace: string,
  options: { builtinRoots?: string[]; builtinAppRoots?: string[] } = {},
): Promise<PluginOverview> {
  // 插件与应用都跟人走：作用域根固定是用户主目录（`~/.pilot` 的父目录），
  // 不再看工作区——否则 `resolve('')` 会落到进程 cwd，把当时那个目录里的
  // `.pilot` 当成本次的作用域。
  const root = pluginScopeRoot(workspace)
  if (!root) throw new Error('拿不到用户主目录，无法列出已安装的插件与应用')
  const appRoot = appStateRoot(root)
  const grants = await readGrants(root)
  const store = await readTrustStore(root)
  const policy = await readSignaturePolicy(root)
  // 应用与插件无关：它的开关、权限、信任库都在 `~/.pilot/plugins` 下。
  const sharedScope = appRoot === root
  const appGrants = sharedScope ? grants : await readGrants(appRoot)
  const appStore = sharedScope ? store : await readTrustStore(appRoot)
  const appPolicy = sharedScope ? policy : await readSignaturePolicy(appRoot)
  const loaded = await loadWorkspaceEntries(root, { appsRoot: appsRoot(root) })

  const plugins: PluginRecordView[] = []
  const apps: PluginRecordView[] = []
  const invalid: { id: string; error: string }[] = []
  for (const entry of loaded) {
    if (!entry.manifest) {
      invalid.push({ id: entry.id, error: entry.error ?? '无法读取 plugin.json' })
      continue
    }
    const manifest = entry.manifest
    const isApp = entry.kind === 'app'
    const entryGrants = isApp ? appGrants : grants
    const signature = await assessPluginSignature(
      entry.dir,
      manifest,
      isApp ? appStore : store,
      isApp ? appPolicy : policy,
    )
    const record: PluginRecordView = {
      id: manifest.id,
      name: manifest.name,
      version: manifest.version,
      description: manifest.description,
      kind: entry.kind,
      app: entry.kind === 'app' ? await appSummary(entry.dir, manifest.id) : null,
      dir: entry.dir,
      entry: manifest.entry,
      permissions: manifest.permissions,
      roles: manifest.roles,
      routes: manifest.routes,
      tools: manifest.tools.map((tool) => ({
        name: pluginToolName(manifest.id, tool.name),
        description: tool.description,
        risk: tool.risk,
        route: tool.route,
        method: tool.method,
      })),
      settings: manifest.settings.map((setting) => ({
        key: setting.key,
        label: setting.label,
        type: setting.type,
        required: setting.required,
        placeholder: setting.placeholder,
        description: setting.description,
        // A password never travels back to the renderer: its presence is
        // shown as "已保存" and an empty submit keeps the stored value.
        value:
          setting.type === 'password'
            ? (configValue(entryGrants[manifest.id]?.config, setting.key) === undefined ? null : '')
            : (configValue(entryGrants[manifest.id]?.config, setting.key) ?? null),
      })),
      triggers: manifest.triggers,
      providesSession: manifest.provides === 'session',
      enabled: entryGrants[manifest.id]?.enabled === true,
      granted: entryGrants[manifest.id]?.permissions ?? [],
      signature: toSignatureView(signature),
      error: null,
    }
    if (entry.kind === 'app') apps.push(record)
    else plugins.push(record)
  }
  plugins.sort((left, right) => left.id.localeCompare(right.id))
  apps.sort((left, right) => left.id.localeCompare(right.id))

  const trustedKeys: PluginTrustedKeyView[] = [...store.keys, ...appStore.keys]
    .filter(
      (key, index, all) => all.findIndex((item) => item.keyId === key.keyId) === index,
    )
    .map((key) => ({
      keyId: key.keyId,
      label: key.label,
      addedAt: key.addedAt,
      publicKey: key.publicKey,
      pluginIds: [...plugins, ...apps]
        .filter((plugin) => plugin.signature?.keyId === key.keyId)
        .map((plugin) => plugin.id),
    }))

  const builtin = await listBuiltinPlugins({
    installedIds: plugins.map((plugin) => plugin.id),
    ...(options.builtinRoots ? { roots: options.builtinRoots } : {}),
  }).catch(() => [])
  const builtinApps = await listBuiltinPlugins({
    installedIds: apps.map((plugin) => plugin.id),
    bundle: BUILTIN_APPS_DIR,
    ...(options.builtinAppRoots ? { roots: options.builtinAppRoots } : {}),
  }).catch(() => [])
  // 已安装的副本是不是旧代码：卡片据此显示「更新」，用户不必卸载重装。
  for (const item of builtin) {
    if (item.installed) item.outdated = !(await builtinInstallUpToDate(item.sourceDir, pluginDirFor(root, item.id)))
  }
  for (const item of builtinApps) {
    if (item.installed) item.outdated = !(await builtinInstallUpToDate(item.sourceDir, appDirFor(root, item.id)))
  }
  return {
    workspace: root,
    pluginsDir: pluginsRoot(root),
    appsDir: appsRoot(root),
    plugins,
    apps,
    invalid,
    market: MARKET.map((item) => ({
      ...item,
      installed: plugins.some((plugin) => plugin.id === item.id),
    })),
    // Read lazily and defensively: a broken bundle must not blank the page.
    builtin,
    builtinApps,
    trustedKeys,
    policy,
    templates: templateViews(),
    // 应用页的模板选择器：与插件模板分开，两页各自只看自己那套。
    appTemplates: appTemplateViews(),
    maxPlugins: MAX_PLUGINS,
  }
}

function manifestFor(
  template: PluginTemplate,
  input: { id: string; name: string; description: string },
): Record<string, unknown> {
  const namespaces = [...new Set(template.permissions.map((item) => item.split(':')[0]))]
  return {
    id: input.id,
    name: input.name,
    version: 1,
    api: PLUGIN_API_VERSION,
    runtime: 'node',
    entry: 'index.mjs',
    description: input.description,
    provides: template.provides,
    permissions: template.permissions,
    roles: [
      { id: 'owner', permissions: namespaces.map((name) => `${name}:*`) },
      { id: 'member', permissions: [] },
    ],
    routes: template.routes,
    ...(template.settings && template.settings.length ? { settings: template.settings } : {}),
    limits: { timeoutMs: 5000, rateLimitPerMinute: 60, maxBodyBytes: 65536 },
  }
}

function readmeFor(
  manifest: Record<string, unknown>,
  template: PluginTemplate,
  appType: 'mini' | 'web' = 'mini',
): string {
  const id = String(manifest.id)
  if (template.kind === 'app' && appType === 'web') {
    return [
      `# ${String(manifest.name)}`,
      '',
      String(manifest.description || template.about),
      '',
      '## 这个目录是什么',
      '',
      '一个网页应用：一套独立的业务逻辑 + 它自己的 HTML 页面。它不向客户端加工具或路由，',
      '装完启用了就在客户端「应用」页点「打开」，在电脑浏览器或内置浏览器里使用。',
      '',
      template.about,
      '',
      '## 文件',
      '',
      '- `plugin.json`：清单（id、权限、路由、限额），与插件格式相同',
      '- `app.json`：`type: "web"`，`web.entry` 指向入口 HTML',
      '- `web/index.html`：页面本体，可以换成你已有的前端页面',
      '- `index.mjs`：业务逻辑入口，按行收发 JSON-RPC，不进入宿主进程',
      '- `.keys/`：签名私钥，**不要提交**（`.gitignore` 已忽略）',
      '',
      '## 页面怎么调业务逻辑',
      '',
      '页面里的相对地址 `./call` 就是业务接口，POST JSON：',
      '',
      '```js',
      "await fetch('./call', {",
      "  method: 'POST',",
      "  headers: { 'content-type': 'application/json', 'x-pilot-app-token': window.PILOT_APP.token },",
      "  body: JSON.stringify({ route: 'home', method: 'POST', body: {} }),",
      '})',
      '```',
      '',
      '`route` 必须在 `plugin.json` 的 `routes` 里声明过，权限不够会被拒。',
      '',
      '## 开发',
      '',
      '```bash',
      `pilot plugin verify ${id}    # 校验签名与文件一致性`,
      `pilot plugin sign ${id}      # 改动后重新签名`,
      '```',
      '',
      '安装：把它整个目录放进 `~/.pilot/apps/<id>/`，或在客户端「应用」页导入目录。',
      '',
    ].join('\n')
  }
  if (template.kind === 'app') {
    return [
      `# ${String(manifest.name)}`,
      '',
      String(manifest.description || template.about),
      '',
      '## 这个目录是什么',
      '',
      '一个应用：一套独立的业务逻辑 + 它自己的一份页面定义。它不向客户端加工具或路由，',
      '装完启用了就在手机的「应用」页出现。',
      '',
      template.about,
      '',
      '## 文件',
      '',
      '- `plugin.json`：清单（id、权限、路由、限额），与插件格式相同',
      '- `app.json`：页面定义（首页取哪个路由、有哪几个按钮、每个按钮填什么字段）',
      '- `index.mjs`：业务逻辑入口，按行收发 JSON-RPC，不进入宿主进程',
      '- `.keys/`：签名私钥，**不要提交**（`.gitignore` 已忽略）',
      '',
      '## 改它',
      '',
      '1. 改 `app.json` 里的字段与按钮文案（最多 8 个动作、10 个字段）',
      '2. 改 `index.mjs` 里对应的路由，把数据写进 `stateDir` 下的文件',
      '3. 回客户端应用页启用它，手机端刷新就能看到',
      '',
      '## 开发',
      '',
      '```bash',
      `pilot plugin verify ${id}    # 校验签名与文件一致性`,
      `pilot plugin sign ${id}      # 改动后重新签名`,
      '```',
      '',
      '安装：把它整个目录放进 `~/.pilot/apps/<id>/`，或在客户端「应用」页导入目录。',
      '',
    ].join('\n')
  }
  return [
    `# ${String(manifest.name)}`,
    '',
    String(manifest.description || template.about),
    '',
    '## 这个插件做什么',
    '',
    template.about,
    '',
    '## 文件',
    '',
    '- `plugin.json`：清单（id、权限、路由、限额）',
    '- `index.mjs`：入口，按行收发 JSON-RPC，不进入宿主进程',
    '- `.keys/`：签名私钥，**不要提交**（`.gitignore` 已忽略）',
    '',
    '## 开发',
    '',
    '```bash',
    `pilot plugin verify ${id}    # 校验签名与文件一致性`,
    `pilot plugin sign ${id}      # 改动后重新签名`,
    '```',
    '',
    '安装：把整个目录导入 Pilot 的插件市场面板，或复制到',
    '`<workspace>/.pilot/plugins/<id>/` 后勾选启用。',
    '',
  ].join('\n')
}

/** Writes the scaffold. The caller has already checked the directory is empty. */
async function writeScaffold(
  dir: string,
  input: {
    id: string
    name: string
    description: string
    template: PluginTemplateId
    /** 仅当 template.kind === 'app' 时有效：小程序或网页应用。 */
    appType?: 'mini' | 'web'
  },
): Promise<string[]> {
  const template = findTemplate(input.template)
  const manifest = manifestFor(template, input)
  const files: { name: string; data: string }[] = [
    { name: PLUGIN_MANIFEST_FILE, data: `${JSON.stringify(manifest, null, 2)}\n` },
  ]
  // 应用多一份页面定义：没有 app.json 就只是一份普通插件，手机端不会列出它。
  if (template.appSpec) {
    const isWeb = input.appType === 'web'
    const spec = {
      ...template.appSpec,
      ...(isWeb
        ? { type: 'web', web: { entry: 'index.html' } }
        : { type: 'mini' }),
      id: input.id,
      title: input.name,
      ...(input.description ? { description: input.description } : {}),
    }
    files.push({ name: APP_SPEC_FILE, data: `${JSON.stringify(spec, null, 2)}\n` })
    // 网页应用自带页面；小程序没有 web 目录，页面由 app.json 描述。
    if (isWeb) files.push({ name: 'web/index.html', data: WEB_APP_PAGE })
  }
  files.push(
    { name: 'index.mjs', data: template.entry },
    { name: 'README.md', data: readmeFor(manifest, template, input.appType) },
    { name: '.gitignore', data: ['.keys/', 'node_modules/', '.state/', ''].join('\n') },
  )
  for (const file of files) {
    const target = join(dir, file.name)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, file.data, 'utf8')
  }
  return files.map((file) => file.name)
}

async function assertEmptyTarget(dir: string): Promise<void> {
  if (!existsSync(dir)) return
  const info = await stat(dir)
  if (!info.isDirectory()) throw new Error('选中的路径不是目录')
  const entries = await readdir(dir)
  if (entries.includes(PLUGIN_MANIFEST_FILE)) {
    throw new Error('该目录里已经有 plugin.json，请换一个空目录，或先移走旧插件')
  }
  if (entries.length > 0) {
    throw new Error('该目录不是空目录，请选择一个空目录，避免覆盖已有文件')
  }
}

interface LocalKey {
  privateKeyFile: string
  publicKeyFile: string
  privateKey: string
  publicKey: string
  keyId: string
}

/**
 * Writes an ed25519 key pair through the shared integrity helper, so the
 * `keyId` is derived exactly the way `pilot plugin keygen` derives it.
 */
async function writeKeyPair(keyDir: string, slug: string): Promise<LocalKey> {
  const pair = generateSigningKey()
  await mkdir(keyDir, { recursive: true })
  const privateKeyFile = join(keyDir, `${slug}.private.pem`)
  const publicKeyFile = join(keyDir, `${slug}.public.pem`)
  await writeFile(privateKeyFile, pair.privateKey, { encoding: 'utf8', mode: 0o600 })
  await writeFile(publicKeyFile, pair.publicKey, 'utf8')
  return {
    privateKeyFile,
    publicKeyFile,
    privateKey: pair.privateKey,
    publicKey: pair.publicKey,
    keyId: pair.keyId,
  }
}

/** Scaffold a plugin or mini app into a directory the user picked. */
export async function createPlugin(input: CreatePluginOptions): Promise<PluginCreateResult> {
  const kind: WorkspacePluginKind = input.kind === 'app' ? 'app' : 'plugin'
  const noun = kind === 'app' ? '应用' : '插件'
  const id = assertPluginId(input.id)
  const name = String(input.name ?? '').trim()
  if (name.length < 2 || name.length > 60) throw new Error(`${noun}名称需为 2-60 个字符`)

  const picked = String(input.targetDir ?? '').trim()
  const workspace = String(input.workspace ?? '').trim()
  // 应用住在全局 `~/.pilot/apps/<id>`，不需要工作区；插件则由用户指定位置。
  if (!picked && kind !== 'app') {
    throw new Error('请先选择插件创建目录')
  }
  const targetDir = picked ? resolve(picked) : appDirFor(workspace, id)
  await assertEmptyTarget(targetDir)
  await mkdir(targetDir, { recursive: true })

  const description = String(input.description ?? '').trim().slice(0, 400)
  // 模板与 kind 绑死：应用只能用 app 模板（`app` 基础记录本或 `app-*` 场景套件），
  // 插件不能用它。传错时回退到默认，而不是报错——用户在界面上没有这个机会。
  const templateId: PluginTemplateId =
    kind === 'app'
      ? appTemplateId(input.template, input.appType)
      : input.template === 'app' || input.template.startsWith('app-')
        ? 'http'
        : input.template
  const files = await writeScaffold(targetDir, {
    id,
    name,
    description,
    template: templateId,
    appType: kind === 'app' && input.appType === 'web' ? 'web' : 'mini',
  })

  if (!input.sign) {
    return {
      dir: targetDir,
      id,
      files,
      signed: false,
      keyId: null,
      publicKey: null,
      privateKeyFile: null,
      publicKeyFile: null,
      signature: null,
    }
  }

  const key = await writeKeyPair(join(targetDir, '.keys'), id)
  const manifest = await readManifestFrom(targetDir)
  // `signPluginDir` only computes the signature; writing plugin.sig is a
  // separate step so a caller can inspect the digest before committing.
  const signatureFile = await signPluginDir(targetDir, manifest, key.privateKey)
  await writePluginSignature(targetDir, signatureFile)
  files.push(`.keys/${id}.private.pem`, `.keys/${id}.public.pem`, 'plugin.sig')
  return {
    dir: targetDir,
    id,
    files,
    signed: true,
    keyId: signatureFile.keyId,
    publicKey: key.publicKey,
    privateKeyFile: key.privateKeyFile,
    publicKeyFile: key.publicKeyFile,
    signature: toSignatureView(
      await assessPluginSignature(targetDir, manifest, { keys: [] }, 'off'),
    ),
  }
}

async function measure(dir: string): Promise<{ files: number; bytes: number }> {
  let files = 0
  let bytes = 0
  const walk = async (current: string): Promise<void> => {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      if (SKIP_COPY.has(entry.name)) continue
      const path = join(current, entry.name)
      if (entry.isDirectory()) await walk(path)
      else if (entry.isFile()) {
        files += 1
        bytes += (await stat(path)).size
      }
    }
  }
  await walk(dir)
  return { files, bytes }
}

async function publicKeyFromSource(sourceDir: string, keyId: string | null): Promise<string | null> {
  const keyDir = join(sourceDir, '.keys')
  if (!existsSync(keyDir)) return null
  for (const name of await readdir(keyDir)) {
    if (!/\.(pem|pub)$/i.test(name)) continue
    try {
      const pem = await readFile(join(keyDir, name), 'utf8')
      if (!keyId || keyIdForPublicKey(pem) === keyId) return pem
    } catch {
      // Not a usable PEM file; keep looking.
    }
  }
  return null
}

/** Copy a plugin directory into `.pilot/plugins/<id>`, or a mini app into `~/.pilot/apps/<id>`.
 *
 * 判定只看来源目录里有没有 `app.json`：有就是应用（独立业务），没有就是
 * 插件（扩客户端能力）。这样用户导入一个目录时只需选一次，不用先告诉应用
 * 自己装的是哪一类。
 */
export async function installPlugin(options: InstallPluginOptions): Promise<PluginInstallResult> {
  const workspace = resolve(options.workspace)
  const sourceDir = resolve(String(options.sourceDir ?? '').trim())
  if (!sourceDir) throw new Error('请先选择要导入的插件目录')
  if (!existsSync(sourceDir)) throw new Error('选择的插件目录不存在')
  const manifest = await readManifestFrom(sourceDir)
  if (!existsSync(join(sourceDir, manifest.entry))) {
    throw new Error(`清单里的入口文件不存在：${manifest.entry}`)
  }
  const kind: WorkspacePluginKind = existsSync(join(sourceDir, APP_SPEC_FILE)) ? 'app' : 'plugin'

  // 冲突检查看两类目录：同一个 id 不允许既是插件又是应用。两类目录都是全局的。
  const all = await loadWorkspaceEntries(pluginScopeRoot(workspace), {
    appsRoot: appsRoot(workspace),
  })
  const clash = all.some((entry) => entry.id === manifest.id)
  if (clash && !options.force) {
    throw new Error(`已经安装过 ${manifest.id}；重新导入时请选择覆盖`)
  }
  // 应用是全局的独立业务，上限远高于插件；两者共用一个 16 会让第 17 个应用建不出来。
  const limit = kind === 'app' ? MAX_APPS : MAX_PLUGINS
  const sameKind = all.filter((entry) => entry.kind === kind).length
  if (!clash && sameKind >= limit) {
    throw new Error(
      kind === 'app'
        ? `最多 ${limit} 个应用，请先卸不用的应用`
        : `一个工作区最多 ${limit} 个插件，请先卸载不用的插件`,
    )
  }

  const { files, bytes } = await measure(sourceDir)
  if (files > MAX_INSTALL_FILES) throw new Error(`插件文件过多（${files} > ${MAX_INSTALL_FILES}）`)
  if (bytes > MAX_INSTALL_BYTES) throw new Error('插件体积超过 8 MB，请先清理构建产物')

  const dest = kind === 'app' ? appDirFor(workspace, manifest.id) : pluginDirFor(workspace, manifest.id)
  if (existsSync(dest)) await rm(dest, { recursive: true, force: true })
  await mkdir(dest, { recursive: true })
  await cp(sourceDir, dest, {
    recursive: true,
    filter: (source) => {
      const name = source.split(/[\\/]/).pop() ?? ''
      return !SKIP_COPY.has(name)
    },
  })

  // 插件与应用都跟人走：签名策略与信任库读全局那一套。
  const scope = kind === 'app' ? appStateRoot(workspace) : pluginScopeRoot(workspace)
  const policy = await readSignaturePolicy(scope)
  let store = await readTrustStore(scope)
  let signature = await assessPluginSignature(dest, manifest, store, policy)

  let trustedKey: PluginTrustedKeyView | null = null
  if (options.trust) {
    const pem =
      String(options.publicKey ?? '').trim() ||
      (await publicKeyFromSource(sourceDir, signature.keyId))
    if (!pem) {
      throw new Error('插件目录里没有可用公钥，请先粘贴供应商的公钥再信任')
    }
    const key = await addTrustedKey(scope, pem, options.label || `${manifest.name}（导入）`)
    trustedKey = {
      keyId: key.keyId,
      label: key.label,
      addedAt: key.addedAt,
      publicKey: key.publicKey,
      pluginIds: [manifest.id],
    }
    store = await readTrustStore(scope)
    signature = await assessPluginSignature(dest, manifest, store, policy)
  }

  return {
    id: manifest.id,
    dir: dest,
    signature: toSignatureView(signature),
    trustedKey,
    requires: await checkRequirements(manifest.requirements),
  }
}

/** Install one curated market entry: scaffold + sign + trust with a local key. */
export async function installMarketPlugin(
  workspace: string,
  id: string,
): Promise<PluginInstallResult> {
  const root = pluginScopeRoot(workspace)
  const item = MARKET.find((entry) => entry.id === id)
  if (!item) throw new Error(`市场里没有 ${id}`)
  const existing = await loadWorkspaceEntries(root)
  if (existing.some((entry) => entry.id === item.id)) {
    throw new Error(`已经安装过 ${item.id}`)
  }
  if (existing.filter((entry) => entry.kind === 'plugin').length >= MAX_PLUGINS) {
    throw new Error(`最多 ${MAX_PLUGINS} 个插件，请先卸载不用的插件`)
  }
  const dest = pluginDirFor(root, item.id)
  await mkdir(dest, { recursive: true })
  await writeScaffold(dest, {
    id: item.id,
    name: item.name,
    description: item.summary,
    template: item.template,
  })
  const signed = await signInstalledPlugin(root, item.id)
  const manifest = await readManifestFrom(dest)
  return {
    id: item.id,
    dir: dest,
    signature: toSignatureView(signed.signature),
    requires: await checkRequirements(manifest.requirements),
    trustedKey: {
      keyId: signed.key.keyId,
      label: signed.key.label,
      addedAt: signed.key.addedAt,
      publicKey: signed.key.publicKey,
      pluginIds: [item.id],
    },
  }
}

/**
 * Install one plugin that ships with the app (`builtin-plugins/<id>`) or one
 * mini app (`builtin-apps/<id>`).
 *
 * Same trust model as an import the user picked by hand: the directory is
 * copied into `~/.pilot/plugins`, signed with the global key and that key
 * is trusted. The difference is only where the bytes came from, so a bundled
 * plugin cannot arrive pre-approved without the user clicking install.
 */
export async function installBuiltinPlugin(
  workspace: string,
  id: string,
  options: { roots?: string[]; kind?: WorkspacePluginKind; update?: boolean } = {},
): Promise<PluginInstallResult> {
  const root = pluginScopeRoot(workspace)
  const kind = options.kind ?? 'plugin'
  const source = await findBuiltinPlugin(id, options.roots, kind === 'app' ? BUILTIN_APPS_DIR : BUILTIN_PLUGINS_DIR)
  if (!source) throw new Error(kind === 'app' ? `客户端里没有内置应用 ${id}` : `应用里没有内置插件 ${id}`)
  const manifest = source.manifest

  const existing = await loadWorkspaceEntries(root, { appsRoot: appsRoot(root) })
  const already = existing.some((entry) => entry.id === manifest.id)
  // 已安装的内置副本（例如旧版本装的）必须能被新版本包覆盖，否则升级应用后
  // 插件进程仍在跑旧代码：授予、签名与信任库都保留，只重拷贝并重签。
  if (already && !options.update) {
    throw new Error(`已经安装过 ${manifest.id}`)
  }
  const limit = kind === 'app' ? MAX_APPS : MAX_PLUGINS
  if (!already && existing.filter((entry) => entry.kind === kind).length >= limit) {
    throw new Error(
      kind === 'app'
        ? `最多 ${limit} 个应用，请先卸不用的应用`
        : `一个工作区最多 ${limit} 个插件，请先卸载不用的插件`,
    )
  }

  const { files, bytes } = await measure(source.dir)
  if (files > MAX_INSTALL_FILES) throw new Error(`插件文件过多（${files} > ${MAX_INSTALL_FILES}）`)
  if (bytes > MAX_INSTALL_BYTES) throw new Error('体积超过 8 MB，请先清理构建产物')

  const dest = kind === 'app' ? appDirFor(root, manifest.id) : pluginDirFor(root, manifest.id)
  if (existsSync(dest)) await rm(dest, { recursive: true, force: true })
  await mkdir(dest, { recursive: true })
  await cp(source.dir, dest, {
    recursive: true,
    filter: (path) => {
      const name = path.split(/[\\/]/).pop() ?? ''
      return !SKIP_COPY.has(name)
    },
  })

  const signed = await signInstalledPlugin(root, manifest.id)
  return {
    id: manifest.id,
    dir: dest,
    updated: already,
    signature: toSignatureView(signed.signature),
    requires: await checkRequirements(manifest.requirements),
    trustedKey: {
      keyId: signed.key.keyId,
      label: signed.key.label,
      addedAt: signed.key.addedAt,
      publicKey: signed.key.publicKey,
      pluginIds: [manifest.id],
    },
  }
}

/** 目录里所有文件（跳过 SKIP_COPY 与签名文件）的相对路径 → 内容 sha256。 */
async function dirContentsDigest(dir: string): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  const walk = async (current: string, prefix: string): Promise<void> => {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      if (SKIP_COPY.has(entry.name) || entry.name === 'plugin.sig') continue
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      const full = join(current, entry.name)
      if (entry.isDirectory()) await walk(full, rel)
      else if (entry.isFile()) {
        out.set(rel, createHash('sha256').update(await readFile(full)).digest('hex'))
      }
    }
  }
  await walk(dir, '')
  return out
}

/**
 * 已安装的那份是否与内置源目录一致。只比源目录里的文件：已安装目录里多出来的
 * 运行时生成物（如日志）不算差异，也不会因为它把每次启动都变成重装。
 */
export async function builtinInstallUpToDate(sourceDir: string, destDir: string): Promise<boolean> {
  if (!existsSync(destDir)) return false
  const source = await dirContentsDigest(sourceDir)
  let dest: Map<string, string>
  try {
    dest = await dirContentsDigest(destDir)
  } catch {
    return false
  }
  for (const [rel, hash] of source) {
    if (dest.get(rel) !== hash) return false
  }
  return true
}

export interface BuiltinPluginSyncResult {
  /** 这次被覆盖成新版本的内置插件 / 应用 id。 */
  updated: string[]
  /** 已安装且实际比对过的内置条目数。 */
  checked: number
  /** 目录正被插件进程占用（Windows EBUSY）而没刷成的 id；下次启动再试。 */
  failed: string[]
}

/**
 * 让已安装的内置插件 / 应用跟着应用版本走。
 *
 * 内置包只在点击安装时拷一份到 `~/.pilot/plugins`（或 `~/.pilot/apps`），应用
 * 升级后那份副本还是旧的：新版本内置插件里新增的能力（例如远程桌面新增 wheel
 * 输入）不会生效，而用户也无从得知要重装。启动时逐个比对内容，不一致就重新
 * 复制并用本机密钥重签；授权（grants）与信任库不动。
 */
export async function syncBuiltinPlugins(
  workspace: string,
  options: { roots?: string[]; appRoots?: string[] } = {},
): Promise<BuiltinPluginSyncResult> {
  const root = pluginScopeRoot(workspace)
  const existing = await loadWorkspaceEntries(root, { appsRoot: appsRoot(root) })
  const installed = new Set(existing.map((entry) => entry.id))
  const updated: string[] = []
  const failed: string[] = []
  let checked = 0
  const bundles: { kind: WorkspacePluginKind; bundle: string; roots: string[] | undefined }[] = [
    { kind: 'plugin', bundle: BUILTIN_PLUGINS_DIR, roots: options.roots },
    { kind: 'app', bundle: BUILTIN_APPS_DIR, roots: options.appRoots },
  ]
  for (const { kind, bundle, roots } of bundles) {
    const { entries } = await listBuiltinPluginSources(roots, bundle)
    for (const entry of entries) {
      const manifest = entry.manifest
      if (!manifest || entry.error || !installed.has(manifest.id)) continue
      checked += 1
      const dest = kind === 'app' ? appDirFor(root, manifest.id) : pluginDirFor(root, manifest.id)
      if (await builtinInstallUpToDate(entry.dir, dest)) continue
      try {
        await installBuiltinPlugin(workspace, manifest.id, { roots, kind, update: true })
        updated.push(manifest.id)
      } catch {
        // 一个条目被占住（运行中的插件进程锁着目录）不该让其余条目一起放弃。
        failed.push(manifest.id)
      }
    }
  }
  return { updated, checked, failed }
}

/** Sign an installed plugin with this workspace's own key and trust that key. */
export async function signInstalledPlugin(
  workspace: string,
  id: string,
): Promise<{ signature: PluginSignature; publicKey: string; key: TrustedKey }> {
  const dir = installedDirFor(workspace, id)
  const manifest = await readManifestFrom(dir)
  // 插件与应用的密钥、信任库都落全局（`~/.pilot/keys`、
  // `~/.pilot/plugins/trusted-keys.json`），与工作区无关。
  const scope = scopeRootFor(workspace, dir)
  const keyDir = join(scope, '.pilot', 'keys')
  const privateKeyFile = join(keyDir, `${LOCAL_KEY_SLUG}.private.pem`)
  let privateKey: string
  let publicKey: string
  if (existsSync(privateKeyFile)) {
    privateKey = await readFile(privateKeyFile, 'utf8')
    publicKey = createPublicKey(privateKey).export({ type: 'spki', format: 'pem' }).toString()
  } else {
    const pair = await writeKeyPair(keyDir, LOCAL_KEY_SLUG)
    privateKey = pair.privateKey
    publicKey = pair.publicKey
  }
  await writePluginSignature(dir, await signPluginDir(dir, manifest, privateKey))
  const key = await addTrustedKey(scope, publicKey, LOCAL_KEY_LABEL)
  const store = await readTrustStore(scope)
  const policy = await readSignaturePolicy(scope)
  const signature = await assessPluginSignature(dir, manifest, store, policy)
  return { signature, publicKey, key }
}

/** Remove a plugin or mini app directory and its grant. */
export async function removePlugin(workspace: string, id: string): Promise<void> {
  const dir = installedDirFor(workspace, id)
  if (!existsSync(dir)) throw new Error(`没有已安装的插件 ${id}`)
  const scope = scopeRootFor(workspace, dir)
  await rm(dir, { recursive: true, force: true })
  const grants = await readGrants(scope)
  if (grants[id]) {
    delete grants[id]
    await writeGrants(scope, grants)
  }
}

/** The user-approval step: enabled flag plus the granted permissions. */
/**
 * 设置一个应用的 logo：`icon` 是 emoji / 短词，或应用目录里的图片文件名；
 * 空串表示恢复默认（名字首字 + 稳定配色）。只动 app.json 的 icon 一个键。
 */
export async function setAppIcon(
  workspace: string,
  id: string,
  icon: string,
): Promise<void> {
  const dir = appDirFor(workspace, id)
  if (!existsSync(dir)) throw new Error(`没有已安装的应用 ${id}`)
  await writeAppIcon(dir, String(icon ?? ''))
}

/** 选一张图片当 logo：复制进应用目录（`icon.<ext>`）并写进 app.json。 */
export async function setAppIconImage(
  workspace: string,
  id: string,
  source: string,
): Promise<string> {
  const dir = appDirFor(workspace, id)
  if (!existsSync(dir)) throw new Error(`没有已安装的应用 ${id}`)
  return importAppIconImage(dir, String(source ?? ''))
}

/**
 * 给应用绑定一个 http(s) 链接：手机端与桌面端的「打开」从此直达该地址。
 * 传空串 = 解除绑定，回到原来的本地页面（小程序按 app.json 渲染）。
 */
export async function setAppUrl(
  workspace: string,
  id: string,
  url: string,
): Promise<void> {
  const dir = appDirFor(workspace, id)
  if (!existsSync(dir)) throw new Error(`没有已安装的应用 ${id}`)
  await writeAppUrl(dir, String(url ?? ''))
}

export async function setPluginEnabled(
  workspace: string,
  id: string,
  enabled: boolean,
): Promise<void> {
  const dir = installedDirFor(workspace, id)
  if (!existsSync(dir)) throw new Error(`没有已安装的插件 ${id}`)
  const scope = scopeRootFor(workspace, dir)
  const manifest = await readManifestFrom(dir)
  if (enabled) {
    const policy = await readSignaturePolicy(scope)
    const store = await readTrustStore(scope)
    const signature = await assessPluginSignature(dir, manifest, store, policy)
    if (policy === 'required' && signature.state !== 'trusted') {
      throw new Error(
        `签名策略是 required，但 ${id} 当前状态是 ${signature.state}；请先信任签名密钥或重新签名`,
      )
    }
  }
  const grants = await readGrants(scope)
  grants[id] = { ...grants[id], enabled, permissions: enabled ? manifest.permissions.slice() : [] }
  await writeGrants(scope, grants)
}

/**
 * Save the values a user typed for the manifest's `settings` entries. Kept in
 * `grants.json` next to the grant, so one file is the whole plugin state.
 *
 * An empty string means "keep what is stored" for password fields (the
 * renderer never receives the secret back) and "clear" for everything else.
 */
export async function setPluginConfig(
  workspace: string,
  id: string,
  config: Record<string, unknown>,
): Promise<void> {
  const dir = installedDirFor(workspace, id)
  if (!existsSync(dir)) throw new Error(`没有已安装的插件 ${id}`)
  const scope = scopeRootFor(workspace, dir)
  const manifest = await readManifestFrom(dir)
  const grants = await readGrants(scope)
  const previous = grants[id]?.config ?? {}
  const next: Record<string, unknown> = {}
  for (const setting of manifest.settings) {
    const raw = config[setting.key]
    if (setting.type === 'boolean') {
      next[setting.key] = raw === true || raw === 'true'
      continue
    }
    const text = raw === undefined || raw === null ? '' : String(raw).slice(0, 4_096)
    if (!text) {
      const kept = previous[setting.key]
      if (setting.type === 'password' && kept !== undefined) next[setting.key] = kept
      continue
    }
    if (setting.type === 'number') {
      const numeric = Number(text)
      if (Number.isFinite(numeric)) next[setting.key] = numeric
      continue
    }
    next[setting.key] = text
  }
  grants[id] = {
    enabled: grants[id]?.enabled === true,
    permissions: grants[id]?.permissions ?? [],
    config: next,
  }
  await writeGrants(scope, grants)
}

export async function setSignaturePolicy(
  workspace: string,
  policy: PluginSignaturePolicy,
): Promise<void> {
  if (policy !== 'off' && policy !== 'warn' && policy !== 'required') {
    throw new Error('签名策略只能是 off、warn 或 required')
  }
  await writeSignaturePolicy(pluginScopeRoot(workspace), policy as SignaturePolicy)
}

export async function trustPublicKey(
  workspace: string,
  publicKey: string,
  label?: string,
): Promise<TrustedKey> {
  const pem = String(publicKey ?? '').trim()
  if (!pem.includes('BEGIN PUBLIC KEY')) {
    throw new Error('请粘贴 PEM 格式的公钥（-----BEGIN PUBLIC KEY----- 开头）')
  }
  return addTrustedKey(pluginScopeRoot(workspace), pem, label?.trim() || undefined)
}

export async function untrustPublicKey(workspace: string, keyId: string): Promise<void> {
  const removed = await removeTrustedKey(pluginScopeRoot(workspace), String(keyId ?? '').trim())
  if (!removed) throw new Error(`信任库里没有 ${keyId}`)
}
