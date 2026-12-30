import { readdir, readFile, stat } from 'node:fs/promises'
import { isAbsolute, join, normalize } from 'node:path'
import type { PluginRequirementKind } from '../../shared/types'
import { isDevOnlyPlugin } from '../../shared/dev-only-plugins'
import { devOnlyPluginsEnabled } from './dev-only-gate'

export type { PluginRequirementKind } from '../../shared/types'

/**
 * External plugin manifests.
 *
 * A plugin is a directory under `<workspace>/.pilot/plugins/<id>/` holding a
 * `plugin.json` plus a Node entry file. The host never imports plugin code into
 * the Electron main process: the entry file runs in its own child process and
 * talks to the host over newline-delimited JSON-RPC (see `runtime.ts`). That is
 * the same isolation boundary the MCP and dynamic-tool subsystems already use.
 */
export const PLUGIN_API_VERSION = 1
export const PLUGINS_DIR = join('.pilot', 'plugins')
/**
 * 应用的安装目录名，与插件分开。
 *
 * 插件是「扩展客户端自身能力」的东西（工具、路由、定时器），应用是一套
 * 独立业务，它的页面定义写在 `app.json` 里、由手机端渲染。两者的执行层相同
 * （都是 PluginHost 起的子进程，共用权限、限流与签名），但目录、面板和授权
 * 入口分开，用户不会把「给客户端加个工具」和「上线一套业务」混成一件事。
 *
 * 实际落地位置是 `~/.pilot/apps`（跟人走，见 `pilot-home.ts` 的 `pilotAppsRoot()`）；
 * 这个相对路径只在拿不到用户主目录的极旧环境里作为工作区内的兜底。
 */
export const APPS_DIR = join('.pilot', 'apps')
export const PLUGIN_MANIFEST_FILE = 'plugin.json'
export const PLUGIN_HTTP_PREFIX = '/api/plugins'

export const MAX_PLUGINS = 16
/**
 * 应用的上限与插件分开算：应用是独立业务、跟人走，装在 `~/.pilot/apps`，
 * 不该因为「一个工作区最多 16 个插件」而被截断——内置 16 个应用一装就满，
 * 第 17 个新应用会直接从列表里消失（按字母排序被 slice 掉），看起来就是
 * 「应用全不见了」。插件仍受 MAX_PLUGINS 保护。
 */
export const MAX_APPS = 64
export const MAX_ROUTES_PER_PLUGIN = 24
export const MAX_MANIFEST_BYTES = 64 * 1024
export const MAX_ROLES_PER_PLUGIN = 8
export const MAX_PERMISSIONS_PER_PLUGIN = 32
export const MAX_TOOLS_PER_PLUGIN = 16
export const MAX_SETTINGS_PER_PLUGIN = 16
export const MAX_TRIGGERS_PER_PLUGIN = 4
export const MAX_REQUIREMENTS_PER_PLUGIN = 8

export const DEFAULT_PLUGIN_TIMEOUT_MS = 5_000
export const DEFAULT_RATE_LIMIT_PER_MINUTE = 60
export const DEFAULT_MAX_BODY_BYTES = 64 * 1024

const ID_PATTERN = /^[a-z][a-z0-9-]{1,31}$/
const ROLE_PATTERN = /^[a-z][a-z0-9-]{0,31}$/
/** `users:read`, `users:*`, `auth:session-read`. */
const PERMISSION_PATTERN = /^[a-z][a-z0-9-]{0,31}:[a-z0-9*][a-z0-9*-]{0,31}$/
/** One path segment: `login`, `set-role`. Deeper nesting is a v2 concern. */
const ROUTE_PATH_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/
/** Tool names are lowercase slugs; the host prefixes them with the plugin id. */
const TOOL_NAME_PATTERN = /^[a-z][a-z0-9-]{1,31}$/
/** Setting keys double as JSON object keys in `.pilot/plugins/grants.json`. */
const SETTING_KEY_PATTERN = /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/
/**
 * 依赖声明的目标。三类探针都由宿主执行，插件代码不参与，所以必须把目标
 * 限在这几种字面量上：命令名、镜像引用、`host:port`。
 */
const COMMAND_TARGET_PATTERN = /^[A-Za-z0-9._][A-Za-z0-9._-]{0,63}$/
const IMAGE_TARGET_PATTERN = /^[a-z0-9][a-z0-9._/-]{0,199}(:[A-Za-z0-9._-]{1,64})?$/
const TCP_TARGET_PATTERN = /^[A-Za-z0-9.-]{1,120}:([1-9]\d{0,4})$/
const SETTING_TYPES = new Set(['text', 'password', 'url', 'number', 'boolean'])
const TRIGGER_EVENTS = new Set(['run.completed', 'session.created', 'schedule'])
const REQUIREMENT_KINDS = new Set(['command', 'dockerImage', 'tcp'])
const ENTRY_PATTERN = /\.(mjs|cjs|js)$/
const METHODS = new Set(['GET', 'POST', 'PUT', 'DELETE'])
const AUTH_MODES = new Set(['public', 'required'])

export type PluginMethod = 'GET' | 'POST' | 'PUT' | 'DELETE'

export class PluginManifestError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PluginManifestError'
  }
}

export interface PluginRoute {
  method: PluginMethod
  path: string
  /** `public` routes are reachable without a session (login, register). */
  auth: 'public' | 'required'
  /** Permission the caller's session must carry. */
  permission: string | null
  description: string
}

export interface PluginRole {
  id: string
  permissions: string[]
}

/**
 * A tool the agent may call from a conversation. It is a thin alias for one
 * declared route, so exposing a tool never widens the HTTP surface: the host
 * still runs the same permission and rate-limit checks before `plugin.tool`.
 */
export interface PluginTool {
  name: string
  description: string
  /** Route path this tool maps to; must exist in `routes`. */
  route: string
  method: PluginMethod
  /** Permission the caller must hold; inherited from the route when omitted. */
  permission: string | null
  /**
   * How the agent schedules this tool. `read` tools stay available in plan
   * mode; `write` and `exec` are withheld there, exactly like builtins. The
   * default is `write` because a plugin tool can change outside state.
   */
  risk: 'read' | 'write' | 'exec'
  inputSchema: Record<string, unknown>
}

export type PluginSettingType = 'text' | 'password' | 'url' | 'number' | 'boolean'

/**
 * One value the user fills in on the plugins page. Values live in
 * `.pilot/plugins/grants.json` under `config` and reach the plugin process as
 * `plugin.activate` params, so a plugin never ships a credential in its tree.
 */
export interface PluginSetting {
  key: string
  label: string
  type: PluginSettingType
  required: boolean
  placeholder: string
  description: string
}

export type PluginTriggerEvent = 'run.completed' | 'session.created' | 'schedule'

/** `schedule` fires `plugin.event`; the other events come from the host. */
export interface PluginTrigger {
  event: PluginTriggerEvent
  /** Only for `schedule`: fire every N minutes (minimum 1). */
  everyMinutes: number | null
  /** Only for `schedule`: fire once a day at local time `HH:mm`. */
  timeOfDay: string | null
}

export interface PluginLimits {
  timeoutMs: number
  rateLimitPerMinute: number
  maxBodyBytes: number
}

export interface PluginManifest {
  id: string
  name: string
  version: number
  api: number
  runtime: 'node'
  entry: string
  description: string
  /**
   * Optional: start this plugin the moment it is enabled and keep its process
   * alive between requests. A tunnel (port-forward) is useless if it only
   * dials out when someone happens to ask for its status.
   */
  resident: boolean
  /** Capabilities the plugin declares it needs; surfaced before enabling it. */
  permissions: string[]
  /** `session` makes this plugin the authentication provider for the others. */
  provides: 'session' | null
  roles: PluginRole[]
  routes: PluginRoute[]
  /** Optional: expose declared routes as agent tools. */
  tools: PluginTool[]
  /** Optional: values the user fills in on the plugins page. */
  settings: PluginSetting[]
  /** Optional: host events / timers that wake this plugin. */
  triggers: PluginTrigger[]
  /**
   * Optional: what must exist on this machine before the plugin is useful
   * (a CLI, a docker image, a listening port). The host probes these right
   * after install and reports the misses instead of letting the user find out
   * on the first request.
   */
  requirements: PluginRequirement[]
  limits: PluginLimits
}

/** 宿主会替插件检查的三类本机依赖；不做第四类，每多一类就多一条执行路径。 */
export interface PluginRequirement {
  kind: PluginRequirementKind
  /** 命令名 / 镜像引用 / `host:port`，含义由 `kind` 决定。 */
  target: string
  /** 插件页上显示的短名，缺省用 `target`。 */
  label: string
  /** 不满足时给用户的一条可执行下一步（命令或说明），可为空。 */
  hint: string | null
}

function asRecord(value: unknown, what: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new PluginManifestError(`${what} must be an object`)
  }
  return value as Record<string, unknown>
}

function asString(value: unknown, what: string, max = 200): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new PluginManifestError(`${what} must be a non-empty string`)
  }
  if (value.length > max) throw new PluginManifestError(`${what} is longer than ${max} characters`)
  return value.trim()
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const number = typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : fallback
  return Math.min(max, Math.max(min, number))
}

function parsePermissions(value: unknown, what: string): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new PluginManifestError(`${what} must be an array`)
  if (value.length > MAX_PERMISSIONS_PER_PLUGIN) {
    throw new PluginManifestError(`${what} has more than ${MAX_PERMISSIONS_PER_PLUGIN} entries`)
  }
  const seen = new Set<string>()
  for (const entry of value) {
    const permission = asString(entry, `${what}[]`, 64)
    if (!PERMISSION_PATTERN.test(permission)) {
      throw new PluginManifestError(
        `${what} entry "${permission}" must look like "namespace:action" (for example users:read)`,
      )
    }
    seen.add(permission)
  }
  return [...seen]
}

function parseEntry(value: unknown): string {
  const entry = asString(value, 'entry')
  // Windows drive paths ("C:/evil.mjs") are not absolute on POSIX, so a
  // manifest that escapes via a drive letter would only be caught on Windows.
  if (isAbsolute(entry) || /^[a-zA-Z]:[\\/]/.test(entry)) {
    throw new PluginManifestError('entry must be relative to the plugin directory')
  }
  const normalized = normalize(entry)
  if (normalized.includes('..')) {
    throw new PluginManifestError('entry must not escape the plugin directory')
  }
  if (!ENTRY_PATTERN.test(normalized)) {
    throw new PluginManifestError('entry must be a .js, .mjs or .cjs file')
  }
  return normalized.replace(/\\/g, '/')
}

function parseRoute(value: unknown, index: number): PluginRoute {
  const record = asRecord(value, `routes[${index}]`)
  const method = asString(record.method, `routes[${index}].method`, 8).toUpperCase()
  if (!METHODS.has(method)) {
    throw new PluginManifestError(`routes[${index}].method must be one of GET, POST, PUT, DELETE`)
  }
  const path = asString(record.path, `routes[${index}].path`, 64)
  if (!ROUTE_PATH_PATTERN.test(path)) {
    throw new PluginManifestError(
      `routes[${index}].path must be a single lowercase segment such as "login"`,
    )
  }
  const auth = record.auth === undefined ? 'required' : asString(record.auth, `routes[${index}].auth`, 16)
  if (!AUTH_MODES.has(auth)) {
    throw new PluginManifestError(`routes[${index}].auth must be "public" or "required"`)
  }
  const permission =
    record.permission === undefined || record.permission === null
      ? null
      : asString(record.permission, `routes[${index}].permission`, 64)
  if (permission && !PERMISSION_PATTERN.test(permission)) {
    throw new PluginManifestError(`routes[${index}].permission must look like "namespace:action"`)
  }
  return {
    method: method as PluginMethod,
    path,
    auth: auth as 'public' | 'required',
    permission,
    description: typeof record.description === 'string' ? record.description.slice(0, 200) : '',
  }
}

function parseRoles(value: unknown): PluginRole[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new PluginManifestError('roles must be an array')
  if (value.length > MAX_ROLES_PER_PLUGIN) {
    throw new PluginManifestError(`roles has more than ${MAX_ROLES_PER_PLUGIN} entries`)
  }
  const roles: PluginRole[] = []
  const seen = new Set<string>()
  value.forEach((entry, index) => {
    const record = asRecord(entry, `roles[${index}]`)
    const id = asString(record.id, `roles[${index}].id`, 32)
    if (!ROLE_PATTERN.test(id)) {
      throw new PluginManifestError(`roles[${index}].id must match ${ROLE_PATTERN.source}`)
    }
    if (seen.has(id)) throw new PluginManifestError(`duplicate role "${id}"`)
    seen.add(id)
    roles.push({ id, permissions: parsePermissions(record.permissions, `roles[${index}].permissions`) })
  })
  return roles
}

/**
 * A tool aliases an existing route. Requiring the route to exist is what keeps
 * `tools` a pure exposure switch: a manifest can never declare a tool that
 * reaches plugin code the HTTP surface would refuse.
 */
function parseTools(value: unknown, routes: PluginRoute[]): PluginTool[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new PluginManifestError('tools must be an array')
  if (value.length > MAX_TOOLS_PER_PLUGIN) {
    throw new PluginManifestError(`tools has more than ${MAX_TOOLS_PER_PLUGIN} entries`)
  }
  const byPath = new Map<string, PluginRoute>()
  for (const route of routes) if (route.method !== 'GET') byPath.set(route.path, route)
  const tools: PluginTool[] = []
  const seen = new Set<string>()
  value.forEach((entry, index) => {
    const record = asRecord(entry, `tools[${index}]`)
    const name = asString(record.name, `tools[${index}].name`, 32)
    if (!TOOL_NAME_PATTERN.test(name)) {
      throw new PluginManifestError(
        `tools[${index}].name must be 2-32 chars of lowercase letters, digits and dashes`,
      )
    }
    if (seen.has(name)) throw new PluginManifestError(`duplicate tool "${name}"`)
    seen.add(name)
    const routePath = asString(record.route, `tools[${index}].route`, 64)
    const route = byPath.get(routePath)
    if (!route) {
      throw new PluginManifestError(
        `tools[${index}].route "${routePath}" has no matching POST/PUT/DELETE route`,
      )
    }
    const permission =
      record.permission === undefined || record.permission === null
        ? route.permission
        : asString(record.permission, `tools[${index}].permission`, 64)
    if (permission && !PERMISSION_PATTERN.test(permission)) {
      throw new PluginManifestError(`tools[${index}].permission must look like "namespace:action"`)
    }
    let inputSchema: Record<string, unknown> = { type: 'object', properties: {} }
    if (record.inputSchema !== undefined && record.inputSchema !== null) {
      const schema = asRecord(record.inputSchema, `tools[${index}].inputSchema`)
      // The schema goes into the model prompt on every run, so keep it small.
      if (JSON.stringify(schema).length > 4_000) {
        throw new PluginManifestError(`tools[${index}].inputSchema is larger than 4000 bytes`)
      }
      inputSchema = schema
    }
    const risk = record.risk === undefined ? 'write' : asString(record.risk, `tools[${index}].risk`, 8)
    if (risk !== 'read' && risk !== 'write' && risk !== 'exec') {
      throw new PluginManifestError(`tools[${index}].risk must be one of read, write, exec`)
    }
    tools.push({
      name,
      description:
        typeof record.description === 'string' && record.description.trim()
          ? record.description.trim().slice(0, 300)
          : route.description || `${name} (plugin ${routePath})`,
      route: routePath,
      method: route.method,
      permission,
      risk,
      inputSchema,
    })
  })
  return tools
}

function parseSettings(value: unknown): PluginSetting[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new PluginManifestError('settings must be an array')
  if (value.length > MAX_SETTINGS_PER_PLUGIN) {
    throw new PluginManifestError(`settings has more than ${MAX_SETTINGS_PER_PLUGIN} entries`)
  }
  const settings: PluginSetting[] = []
  const seen = new Set<string>()
  value.forEach((entry, index) => {
    const record = asRecord(entry, `settings[${index}]`)
    const key = asString(record.key, `settings[${index}].key`, 64)
    if (!SETTING_KEY_PATTERN.test(key)) {
      throw new PluginManifestError(`settings[${index}].key must be a plain identifier`)
    }
    if (seen.has(key)) throw new PluginManifestError(`duplicate setting "${key}"`)
    seen.add(key)
    const type = record.type === undefined ? 'text' : asString(record.type, `settings[${index}].type`, 16)
    if (!SETTING_TYPES.has(type)) {
      throw new PluginManifestError(
        `settings[${index}].type must be one of text, password, url, number, boolean`,
      )
    }
    settings.push({
      key,
      label:
        typeof record.label === 'string' && record.label.trim()
          ? record.label.trim().slice(0, 80)
          : key,
      type: type as PluginSettingType,
      required: record.required === true,
      placeholder:
        typeof record.placeholder === 'string' ? record.placeholder.slice(0, 120) : '',
      description: typeof record.description === 'string' ? record.description.slice(0, 300) : '',
    })
  })
  return settings
}

function parseRequirements(value: unknown): PluginRequirement[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new PluginManifestError('requires must be an array')
  if (value.length > MAX_REQUIREMENTS_PER_PLUGIN) {
    throw new PluginManifestError(`requires has more than ${MAX_REQUIREMENTS_PER_PLUGIN} entries`)
  }
  const requirements: PluginRequirement[] = []
  value.forEach((entry, index) => {
    const record = asRecord(entry, `requires[${index}]`)
    const kind = asString(record.kind, `requires[${index}].kind`, 16)
    if (!REQUIREMENT_KINDS.has(kind)) {
      throw new PluginManifestError(
        `requires[${index}].kind must be one of command, dockerImage, tcp`,
      )
    }
    const target = asString(record.target, `requires[${index}].target`, 200)
    const pattern =
      kind === 'command'
        ? COMMAND_TARGET_PATTERN
        : kind === 'dockerImage'
          ? IMAGE_TARGET_PATTERN
          : TCP_TARGET_PATTERN
    if (!pattern.test(target)) {
      throw new PluginManifestError(
        kind === 'tcp'
          ? `requires[${index}].target must look like "127.0.0.1:10095"`
          : `requires[${index}].target "${target}" is not a valid ${kind} target`,
      )
    }
    if (kind === 'tcp') {
      const port = Number(target.slice(target.lastIndexOf(':') + 1))
      if (!Number.isFinite(port) || port < 1 || port > 65_535) {
        throw new PluginManifestError(`requires[${index}].target port must be 1-65535`)
      }
    }
    requirements.push({
      kind: kind as PluginRequirementKind,
      target,
      label:
        typeof record.label === 'string' && record.label.trim()
          ? record.label.trim().slice(0, 60)
          : target,
      hint: typeof record.hint === 'string' && record.hint.trim() ? record.hint.trim().slice(0, 300) : null,
    })
  })
  return requirements
}

function parseTriggers(value: unknown): PluginTrigger[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new PluginManifestError('triggers must be an array')
  if (value.length > MAX_TRIGGERS_PER_PLUGIN) {
    throw new PluginManifestError(`triggers has more than ${MAX_TRIGGERS_PER_PLUGIN} entries`)
  }
  const triggers: PluginTrigger[] = []
  value.forEach((entry, index) => {
    const record = asRecord(entry, `triggers[${index}]`)
    const event = asString(record.event, `triggers[${index}].event`, 32)
    if (!TRIGGER_EVENTS.has(event)) {
      throw new PluginManifestError(
        `triggers[${index}].event must be one of run.completed, session.created, schedule`,
      )
    }
    let everyMinutes: number | null = null
    let timeOfDay: string | null = null
    if (event === 'schedule') {
      if (record.everyMinutes !== undefined && record.everyMinutes !== null) {
        everyMinutes = clampInt(record.everyMinutes, 60, 1, 10_080)
      } else if (typeof record.timeOfDay === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(record.timeOfDay)) {
        timeOfDay = record.timeOfDay
      } else {
        throw new PluginManifestError(
          `triggers[${index}] needs everyMinutes (1-10080) or timeOfDay ("HH:mm")`,
        )
      }
    }
    triggers.push({ event: event as PluginTriggerEvent, everyMinutes, timeOfDay })
  })
  return triggers
}

/**
 * Validate a raw `plugin.json`. Throws `PluginManifestError` naming the
 * offending field, so the settings panel can show it verbatim.
 */
export function parsePluginManifest(raw: unknown, expectedId?: string): PluginManifest {
  const record = asRecord(raw, 'plugin.json')
  const id = asString(record.id, 'id', 32)
  if (!ID_PATTERN.test(id)) {
    throw new PluginManifestError('id must be 2-32 chars of lowercase letters, digits and dashes')
  }
  if (expectedId && id !== expectedId) {
    throw new PluginManifestError(`id "${id}" does not match the directory name "${expectedId}"`)
  }
  const api = clampInt(record.api, 0, 0, 999)
  if (api !== PLUGIN_API_VERSION) {
    throw new PluginManifestError(
      `api must be ${PLUGIN_API_VERSION}; this build cannot load api ${String(record.api)}`,
    )
  }
  const runtime = record.runtime === undefined ? 'node' : asString(record.runtime, 'runtime', 16)
  if (runtime !== 'node') {
    throw new PluginManifestError('runtime must be "node"; other runtimes are not supported yet')
  }
  const provides =
    record.provides === undefined || record.provides === null
      ? null
      : asString(record.provides, 'provides', 16)
  if (provides !== null && provides !== 'session') {
    throw new PluginManifestError('provides must be "session" when set')
  }
  const routes = record.routes === undefined ? [] : record.routes
  if (!Array.isArray(routes)) throw new PluginManifestError('routes must be an array')
  if (routes.length > MAX_ROUTES_PER_PLUGIN) {
    throw new PluginManifestError(`routes has more than ${MAX_ROUTES_PER_PLUGIN} entries`)
  }
  const parsedRoutes = routes.map((route, index) => parseRoute(route, index))
  const keys = new Set<string>()
  for (const route of parsedRoutes) {
    const key = `${route.method} ${route.path}`
    if (keys.has(key)) throw new PluginManifestError(`duplicate route "${key}"`)
    keys.add(key)
  }
  const limits = record.limits === undefined ? {} : asRecord(record.limits, 'limits')
  if (record.resident !== undefined && typeof record.resident !== 'boolean') {
    throw new PluginManifestError('resident must be true or false')
  }
  const tools = parseTools(record.tools, parsedRoutes)
  return {
    id,
    name: typeof record.name === 'string' && record.name.trim() ? record.name.trim().slice(0, 80) : id,
    version: clampInt(record.version, 1, 1, 1_000_000),
    api,
    runtime: 'node',
    entry: parseEntry(record.entry),
    description: typeof record.description === 'string' ? record.description.slice(0, 400) : '',
    resident: record.resident === true,
    permissions: parsePermissions(record.permissions, 'permissions'),
    provides,
    roles: parseRoles(record.roles),
    routes: parsedRoutes,
    tools,
    settings: parseSettings(record.settings),
    triggers: parseTriggers(record.triggers),
    requirements: parseRequirements(record.requires),
    limits: {
      timeoutMs: clampInt(limits.timeoutMs, DEFAULT_PLUGIN_TIMEOUT_MS, 200, 60_000),
      rateLimitPerMinute: clampInt(
        limits.rateLimitPerMinute,
        DEFAULT_RATE_LIMIT_PER_MINUTE,
        1,
        6_000,
      ),
      maxBodyBytes: clampInt(limits.maxBodyBytes, DEFAULT_MAX_BODY_BYTES, 1024, 1024 * 1024),
    },
  }
}

/** 工作区里的两类可执行扩展：插件（扩客户端）与应用（独立业务）。 */
export type WorkspacePluginKind = 'plugin' | 'app'

export interface DiscoveredPlugin {
  id: string
  dir: string
  manifest: PluginManifest | null
  /** Manifest problem, shown instead of the plugin so a bad file never loads. */
  error: string | null
  /** `app` 来自 `.pilot/apps/<id>`，`plugin` 来自 `.pilot/plugins/<id>`。 */
  kind: WorkspacePluginKind
}

/**
 * Scan one extension directory for plugin manifests. A missing directory means
 * "nothing installed there", which is not an error.
 */
export async function loadPluginManifests(
  root: string,
  options: { base?: string; kind?: WorkspacePluginKind } = {},
): Promise<DiscoveredPlugin[]> {
  return scanPluginDir(join(root, options.base ?? PLUGINS_DIR), options.kind ?? 'plugin')
}

/** 扫一个绝对的扩展目录（`plugin.json` 逐个读），目录不存在等于「没装」。 */
async function scanPluginDir(
  base: string,
  kind: WorkspacePluginKind,
): Promise<DiscoveredPlugin[]> {
  let entries
  try {
    entries = await readdir(base, { withFileTypes: true })
  } catch {
    return []
  }
  const includeDevOnly = kind === 'app' || devOnlyPluginsEnabled()
  const dirs = entries
    .filter((entry) => entry.isDirectory() && ID_PATTERN.test(entry.name))
    .filter((entry) => includeDevOnly || !isDevOnlyPlugin(entry.name))
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, kind === 'app' ? MAX_APPS : MAX_PLUGINS)
  const plugins: DiscoveredPlugin[] = []
  for (const dir of dirs) {
    const absolute = join(base, dir.name)
    const file = join(absolute, PLUGIN_MANIFEST_FILE)
    try {
      const info = await stat(file)
      if (info.size > MAX_MANIFEST_BYTES) {
        throw new PluginManifestError(`${PLUGIN_MANIFEST_FILE} is larger than ${MAX_MANIFEST_BYTES} bytes`)
      }
      const text = await readFile(file, 'utf8')
      plugins.push({
        id: dir.name,
        dir: absolute,
        manifest: parsePluginManifest(JSON.parse(text), dir.name),
        error: null,
        kind,
      })
    } catch (error) {
      const message =
        error instanceof Error && error.name === 'SyntaxError'
          ? `${PLUGIN_MANIFEST_FILE} is not valid JSON`
          : error instanceof Error
            ? error.message
            : String(error)
      plugins.push({ id: dir.name, dir: absolute, manifest: null, error: message, kind })
    }
  }
  return plugins
}

/**
 * 一次读出插件与应用。插件优先：两处出现同一个 id 时，插件生效、应用那
 * 一条标成非法——否则同一份授权会同时驱动两个目录，用户很难看出到底跑
 * 的是哪一份代码。
 *
 * 插件在 `<工作区>/.pilot/plugins`；应用跟人走、不跟工作区走，装在
 * `~/.pilot/apps`，由调用方通过 `options.appsRoot` 显式给出。**默认不扫应用**：
 * 只想知道工作区插件的调用方（测试、插件页）不该顺带读进用户全局的 16 个应用。
 */
export async function loadWorkspaceEntries(
  root: string,
  options: { appsRoot?: string; pluginsBase?: string } = {},
): Promise<DiscoveredPlugin[]> {
  const plugins =
    options.pluginsBase === ''
      ? []
      : await loadPluginManifests(root, options.pluginsBase ? { base: options.pluginsBase } : {})
  const appsDir = String(options.appsRoot ?? '')
  const apps = appsDir ? await scanPluginDir(appsDir, 'app') : []
  const taken = new Set(plugins.map((entry) => entry.id))
  const merged: DiscoveredPlugin[] = [...plugins]
  for (const entry of apps) {
    if (taken.has(entry.id)) {
      merged.push({
        ...entry,
        manifest: null,
        error: `应用 id "${entry.id}" 已被同名插件占用，请改名后再启用`,
      })
      continue
    }
    merged.push(entry)
  }
  return merged
}
