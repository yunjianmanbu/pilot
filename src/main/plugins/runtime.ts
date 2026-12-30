import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  loadWorkspaceEntries,
  PLUGIN_API_VERSION,
  PLUGIN_MANIFEST_FILE,
  PLUGINS_DIR,
  PluginManifestError,
  type PluginManifest,
  type PluginRoute,
  type PluginSetting,
  type PluginTool,
  type PluginTrigger,
  type WorkspacePluginKind,
} from './manifest'
import type { RemoteDesktopTiles } from '../../shared/types'
import {
  addTrustedKey,
  assessPluginSignature,
  DEFAULT_SIGNATURE_POLICY,
  readSignaturePolicy,
  readTrustStore,
  removeTrustedKey,
  signatureBlocks,
  type PluginSignature,
  type SignaturePolicy,
  type TrustedKey,
} from './integrity'

/** Anything larger than this from a plugin pipe means the plugin is broken. */
const MAX_STDOUT_BYTES = 2 * 1024 * 1024
const ACTIVATE_TIMEOUT_MS = 15_000
/**
 * 常驻插件（隧道、远程桌面）是进程常活的：它自己退出（崩溃、被外部杀掉、系统回收）
 * 就等于服务中断。宿主按这张表退避着把它拉回来，不必等下一次 reload 或重开会话。
 */
const RESIDENT_RESTART_BACKOFF_MS = [2_000, 5_000, 10_000, 30_000, 60_000]
/** 拉起来后活过这么久才算稳定，之后再次退出时退避表从头算。 */
const RESIDENT_STABLE_MS = 60_000
const GRANTS_FILE = 'grants.json'
/** Env entries matching this are never handed to plugin processes. */
const SECRET_ENV_PATTERN = /(api[_-]?key|secret|token|password|credential)/i

export type PluginState = 'stopped' | 'ready' | 'error'

/** A tool a manifest exposes to the agent, keyed by the host-visible name. */
export interface PluginToolDescriptor {
  pluginId: string
  /** Manifest tool name (`crm-lookup`). */
  name: string
  /** `plugin__<id>__<name>`, unique across every plugin and MCP server. */
  fullName: string
  description: string
  inputSchema: Record<string, unknown>
  permission: string | null
  /** How the agent schedules the tool; mirrors the manifest declaration. */
  risk: 'read' | 'write' | 'exec'
  pluginName: string
}

/** Namespaced so a plugin tool can never shadow a builtin or MCP tool. */
export function pluginToolName(pluginId: string, tool: string): string {
  const raw = `plugin__${pluginId}__${tool}`
  return raw.length <= 64 ? raw : `${raw.slice(0, 55)}_${raw.length}`
}

/** A user-approved capability set for one plugin (`grants.json` entry). */
export interface PluginGrant {
  enabled: boolean
  permissions: string[]
  config?: Record<string, unknown>
}

export type PluginGrants = Record<string, PluginGrant>

/** Identity resolved by the session-provider plugin. */
export interface PluginSession {
  subject: string
  roles: string[]
  permissions: string[]
  expiresAt: string | null
  profile?: Record<string, unknown>
}

export interface PluginCallContext {
  route: { method: string; path: string }
  session: PluginSession | null
  body: unknown
  query: Record<string, string>
  /** Raw bearer token, so a plugin can revoke its own session. */
  token?: string | null
}

export interface PluginCallResult {
  status: number
  body: unknown
}

export interface PluginStatus {
  id: string
  name: string
  version: number
  description: string
  /** `app` = 应用（装在 `.pilot/apps`），`plugin` = 客户端扩展。 */
  kind: WorkspacePluginKind
  enabled: boolean
  granted: string[]
  permissions: string[]
  providesSession: boolean
  routes: PluginRoute[]
  state: PluginState
  lastError: string | null
  calls: number
  /** Signature assessment for this plugin under the workspace policy. */
  signature: PluginSignature | null
}

export interface PluginHostStatus {
  plugins: PluginStatus[]
  /** Directories whose `plugin.json` failed validation. */
  invalid: { id: string; error: string }[]
  /** `off`, `warn` or `required`; see `.pilot/plugins/security.json`. */
  signaturePolicy: SignaturePolicy
}

export class PluginError extends Error {
  constructor(
    message: string,
    readonly status = 500,
  ) {
    super(message)
    this.name = 'PluginError'
  }
}

/** 一次视觉识别请求：一句话要求 + 一到两张 data URL 图片。 */
export interface PluginVisionRequest {
  /** 要模型做什么，例如「把这张检验报告单读成结构化 JSON」。 */
  prompt: string
  /** `data:image/...;base64,` 开头的整串，调用方自己保证长度。 */
  images: string[]
  /** 可选的系统提示；不给就用调用方 prompt 直说。 */
  system?: string
  /** 输出上限，默认 1_500；识别报告单不需要更长。 */
  maxOutputTokens?: number
}

export interface PluginVisionResult {
  /** 模型原样返回的文本；解析成 JSON 是调用方的事。 */
  text: string
  /** 实际使用的模型名，便于插件在界面上写出「由哪个模型识别」。 */
  model: string
}

/** 宿主侧注入的识别实现。拿不到模型时返回 reject，由 capability 转成 403。 */
export type PluginVisionHandler = (request: PluginVisionRequest) => Promise<PluginVisionResult>

/**
 * `host.screen.capture`：远程桌面插件要的整屏画面。
 *
 * 抓屏只能由宿主主进程做（Electron desktopCapturer / 系统权限都在那边），
 * 插件进程只负责把它转发给自己的路由。返回的 `width/height` 是缩略图
 * 像素，`screenWidth/screenHeight` 是逻辑屏幕尺寸，调用方用它换算点击坐标。
 */
export interface PluginScreenRequest {
  maxWidth?: number
  quality?: number
  /** 上一帧的 frameId：内容未变时宿主只回 `unchanged: true`，不重传图像。 */
  sinceId?: string
}

export interface PluginScreenResult {
  dataUrl: string
  width: number
  height: number
  screenWidth: number
  screenHeight: number
  scaleFactor: number
  /** 抓取内容指纹（含尺寸与质量参数），供下一次请求带去 `sinceId`。 */
  frameId?: string
  /** true：内容与上一帧相同，`dataUrl` 为空。 */
  unchanged?: boolean
  /** 分块增量：只含变化了的块，此时 `dataUrl` 为空。 */
  tiles?: RemoteDesktopTiles
  /** true：被控端屏幕此刻锁着（锁屏 / 登录窗口）。控制端据此给锁屏解锁入口与提醒。 */
  locked?: boolean
  /** 锁屏时远程输入送不送得进登录窗口（登录窗口会话代理在接管）；只有 `locked` 为 true 时有意义。 */
  lockedInput?: boolean
}

export type PluginScreenHandler = (request: PluginScreenRequest) => Promise<PluginScreenResult>

/** `host.input`：一次鼠标/键盘注入，坐标与被控端逻辑屏幕一致。 */
export type PluginInputAction = 'move' | 'click' | 'key' | 'type' | 'wheel'

export interface PluginInputEvent {
  action: PluginInputAction
  x?: number
  y?: number
  button?: 'left' | 'right'
  key?: string
  text?: string
  /** wheel：滚动量，正数表示向下/向右滚动（与浏览器 WheelEvent 的 deltaY/deltaX 同向）。 */
  deltaX?: number
  deltaY?: number
}

export type PluginInputHandler = (event: PluginInputEvent) => Promise<{ ok: boolean }>

export interface PluginHostOptions {
  /** Workspace root holding `.pilot/plugins`. */
  root: string
  /** Per-plugin writable state directory. Defaults to `<root>/.pilot/plugins/.state`. */
  stateRoot?: string
  /**
   * 应用目录（绝对路径）。应用跟人走、不跟工作区走，所以它不在 root 下；
   * 空串或未给表示这个宿主不装载应用（工作区宿主只跑插件，应用由全局宿主负责）。
   */
  appsRoot?: string
  /** 插件目录的相对路径，默认 `.pilot/plugins`；空串表示不装载插件。 */
  pluginsBase?: string
  /** Overrides the manifest `limits.timeoutMs`. */
  timeoutMs?: number
  /** Extra environment for plugin processes. */
  env?: NodeJS.ProcessEnv
  /** Node executable used to start plugin entries. Defaults to this process. */
  nodePath?: string
  /** Overrides `.pilot/plugins/security.json` for embedded hosts and tests. */
  signaturePolicy?: SignaturePolicy
  /**
   * Receives `host.notify` messages from plugin processes. The desktop and the
   * companion server wire this to their own notice broadcast.
   */
  notify?: (message: string) => void
  /** Receives `plugin.notify` events a plugin pushes out of its own accord. */
  onPluginEvent?: (pluginId: string, event: string, payload: unknown) => void
  /**
   * `host.ai.vision`：用宿主已配置的模型识别图片。应用不是模型持有者，
   * 由主进程把这个函数注进来，runtime 只管校验和转发。
   */
  vision?: PluginVisionHandler
  /** `host.screen.capture`：抓屏实现，由主进程注入（见 plugins/host-desktop.ts）。 */
  screen?: PluginScreenHandler
  /** `host.input`：输入注入实现，同样由主进程注入。 */
  input?: PluginInputHandler
}

interface PendingCall {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

interface PluginRuntime {
  manifest: PluginManifest
  dir: string
  child: ChildProcessWithoutNullStreams | null
  pending: Map<number, PendingCall>
  buffer: string
  ready: boolean
  calls: number[]
  totalCalls: number
  lastError: string | null
  /** 拉起时入口文件的 size+mtime；常驻插件靠它判断磁盘上的代码是否已换过。 */
  entryStamp: string
  /** 进程拿到的那份 grant.config 的指纹；保存配置后靠它判断要不要重启换新配置。 */
  activatedConfig: string
  /** 最近一次激活成功的时刻，用来判断这次崩溃算不算「起来了又马上挂」。 */
  readyAt: number
}

/** grant.config 的稳定指纹：键排序后序列化，键的顺序不同不算变化。 */
function configSignature(config: Record<string, unknown> | undefined): string {
  const entries = Object.entries(config ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return JSON.stringify(entries)
}

/** 入口文件的 size+mtimeMs 快照；读不到时返回空串（调用方按「不变」处理）。 */
async function entryStampOf(entry: string): Promise<string> {
  try {
    const info = await stat(entry)
    return `${info.size}:${Math.round(info.mtimeMs)}`
  } catch {
    return ''
  }
}

/**
 * True when `held` satisfies `required`. Supports exact matches, a namespace
 * wildcard (`users:*` covers `users:read`) and the global wildcard `*`.
 */
export function permissionAllows(held: readonly string[], required: string): boolean {
  for (const granted of held) {
    if (granted === '*' || granted === required) return true
    if (granted.endsWith(':*') && required.startsWith(granted.slice(0, -1))) return true
  }
  return false
}

function parseSession(raw: unknown): PluginSession | null {
  if (!raw || typeof raw !== 'object') return null
  const record = raw as Record<string, unknown>
  const subject = typeof record.subject === 'string' ? record.subject.trim() : ''
  if (!subject) return null
  const strings = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string').slice(0, 64) : []
  return {
    subject,
    roles: strings(record.roles),
    permissions: strings(record.permissions),
    expiresAt: typeof record.expiresAt === 'string' ? record.expiresAt : null,
    profile:
      record.profile && typeof record.profile === 'object' && !Array.isArray(record.profile)
        ? (record.profile as Record<string, unknown>)
        : undefined,
  }
}

function normalizeResult(raw: unknown): PluginCallResult {
  if (!raw || typeof raw !== 'object') {
    throw new PluginError('plugin returned no result object', 502)
  }
  const record = raw as Record<string, unknown>
  const status = typeof record.status === 'number' ? Math.trunc(record.status) : 200
  if (status < 100 || status > 599) {
    throw new PluginError(`plugin returned an invalid status ${status}`, 502)
  }
  return { status, body: record.body ?? null }
}

/**
 * Runs external plugins out of process and routes host calls to them.
 *
 * Transport is one JSON object per line over stdin/stdout. The host sends
 * `plugin.activate`, `plugin.session` (session provider only) and
 * `plugin.request`. A plugin answers `{ id, result }` or `{ id, error }`.
 */
export class PluginHost {
  private manifests = new Map<string, PluginManifest>()
  /** id 对应的实际安装目录：插件在 `.pilot/plugins`，应用在 `.pilot/apps`。 */
  private dirs = new Map<string, string>()
  private kinds = new Map<string, WorkspacePluginKind>()
  private invalid: { id: string; error: string }[] = []
  private runtimes = new Map<string, PluginRuntime>()
  /**
   * 正在握手的激活请求。常驻插件在启用时后台拉起，几乎同时又会有人来问
   * 状态 / 调路由，不同步就是对同一个 id 起两个进程，后写的那个把前一个挤出
   * 注册表，`ensureReady` 就会看到「did not start」。
   */
  private starting = new Map<string, Promise<PluginStatus>>()
  private grants: PluginGrants = {}
  private signatures = new Map<string, PluginSignature>()
  private policy: SignaturePolicy = DEFAULT_SIGNATURE_POLICY
  private loaded = false
  private sequence = 0
  /** One timer set per plugin: rebuilt whenever grants or manifests change. */
  private schedules = new Map<string, NodeJS.Timeout[]>()
  /** 常驻插件崩溃后的自动拉起计时器，以及当前处在退避表的第几格。 */
  private restarts = new Map<string, NodeJS.Timeout>()
  private restartAttempts = new Map<string, number>()
  /** Pending KV writes per plugin, so two rapid `host.store.set` calls serialize. */
  private storeWrites = new Map<string, Promise<void>>()

  constructor(private readonly options: PluginHostOptions) {}

  root(): string {
    return this.options.root
  }

  private stateRoot(): string {
    return this.options.stateRoot ?? join(this.root(), PLUGINS_DIR, '.state')
  }

  /** Re-read plugin and app directories and grants. Call after installing one. */
  async reload(): Promise<void> {
    const discovered = await loadWorkspaceEntries(this.root(), {
      ...(this.options.appsRoot !== undefined ? { appsRoot: this.options.appsRoot } : {}),
      ...(this.options.pluginsBase !== undefined ? { pluginsBase: this.options.pluginsBase } : {}),
    })
    this.manifests.clear()
    this.dirs.clear()
    this.kinds.clear()
    this.invalid = []
    for (const entry of discovered) {
      if (entry.manifest) {
        this.manifests.set(entry.id, entry.manifest)
        this.dirs.set(entry.id, entry.dir)
        this.kinds.set(entry.id, entry.kind)
      } else {
        this.invalid.push({ id: entry.id, error: entry.error ?? 'invalid manifest' })
      }
    }
    this.grants = await this.readGrants()
    this.policy = this.options.signaturePolicy ?? (await readSignaturePolicy(this.root()))
    this.signatures.clear()
    const trust = await readTrustStore(this.root())
    for (const manifest of this.manifests.values()) {
      const dir = this.dirOf(manifest.id)
      this.signatures.set(
        manifest.id,
        await assessPluginSignature(dir, manifest, trust, this.policy),
      )
    }
    this.loaded = true
    // 共享宿主是常驻的，不主动回收就永远不退出：目录被删、清单变非法或被
    // 用户停用的插件，重新读盘时把它的进程一并停掉。
    for (const id of [...this.runtimes.keys()]) {
      if (!this.manifests.has(id) || !this.grantFor(id).enabled) await this.deactivate(id)
    }
    for (const id of [...this.restarts.keys()]) {
      if (!this.manifests.has(id) || !this.grantFor(id).enabled) this.cancelRestart(id)
    }
    this.restartSchedules()
    this.startResident()
  }

  /** Trust anchors this workspace accepts, plus the active policy. */
  async trustSummary(): Promise<{ policy: SignaturePolicy; keys: TrustedKey[] }> {
    await this.ensureLoaded()
    const store = await readTrustStore(this.root())
    return { policy: this.policy, keys: store.keys }
  }

  /**
   * Trust a vendor key by pasting its public key. Self-signed on purpose: the
   * decision is local, and `pilot plugin trust` is the CLI for it.
   */
  async trustKey(publicKeyPem: string, label?: string): Promise<TrustedKey> {
    const key = await addTrustedKey(this.root(), publicKeyPem, label)
    await this.reload()
    return key
  }

  async revokeKey(keyId: string): Promise<boolean> {
    const removed = await removeTrustedKey(this.root(), keyId)
    if (removed) await this.reload()
    return removed
  }

  signatureOf(id: string): PluginSignature | null {
    return this.signatures.get(id) ?? null
  }

  private async ensureLoaded(): Promise<void> {
    if (!this.loaded) await this.reload()
  }

  private async readGrants(): Promise<PluginGrants> {
    const file = join(this.root(), PLUGINS_DIR, GRANTS_FILE)
    try {
      const parsed = JSON.parse(await readFile(file, 'utf8')) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
      const grants: PluginGrants = {}
      for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (!value || typeof value !== 'object') continue
        const record = value as Record<string, unknown>
        grants[id] = {
          enabled: record.enabled === true,
          permissions: Array.isArray(record.permissions)
            ? record.permissions.filter((item): item is string => typeof item === 'string')
            : [],
          config:
            record.config && typeof record.config === 'object' && !Array.isArray(record.config)
              ? (record.config as Record<string, unknown>)
              : undefined,
        }
      }
      return grants
    } catch {
      return {}
    }
  }

  /** Persist one grant. This is the user-approval step for a plugin. */
  async setGrant(id: string, grant: PluginGrant): Promise<void> {
    await this.ensureLoaded()
    this.grants[id] = grant
    const dir = join(this.root(), PLUGINS_DIR)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, GRANTS_FILE), `${JSON.stringify(this.grants, null, 2)}\n`, 'utf8')
    if (!grant.enabled) await this.deactivate(id)
    this.restartSchedules()
    if (grant.enabled) this.startResident()
  }

  /** Current grant for `id` (enabled flag, permissions and config values). */
  async grant(id: string): Promise<PluginGrant> {
    await this.ensureLoaded()
    return this.grantFor(id)
  }

  /**
   * Store user-entered config for a plugin. Values land in `grants.json` beside
   * the permissions, so re-running `plugin.activate` is enough for the plugin to
   * see them; a running process is restarted to pick them up.
   */
  async setConfig(id: string, config: Record<string, unknown>): Promise<PluginGrant> {
    await this.ensureLoaded()
    const manifest = await this.manifest(id)
    const next: Record<string, unknown> = {}
    for (const setting of manifest.settings) {
      const raw = config[setting.key]
      if (raw === undefined || raw === '' || raw === null) continue
      if (setting.type === 'boolean') next[setting.key] = raw === true || raw === 'true'
      else if (setting.type === 'number') {
        const numeric = Number(raw)
        if (Number.isFinite(numeric)) next[setting.key] = numeric
      } else {
        next[setting.key] = String(raw).slice(0, 4_096)
      }
    }
    const current = this.grantFor(id)
    // 先停掉旧进程再写授权：setGrant 里的 startResident 看到旧进程还在跑，
    // 就不会用新配置拉起它，结果保存后还得手动停用/启用一次才生效。
    const running = Boolean(this.runtimes.get(id))
    if (running) await this.deactivate(id)
    await this.setGrant(id, { ...current, config: next })
    // Restart so the new values reach the plugin process now, not next reboot.
    // （setGrant 已经为常驻插件后台拉起，这里的 activate 会并到同一个启动上。）
    if (running) await this.activate(id)
    return this.grantFor(id)
  }

  /** The manifest for `id`, or a 404/400 `PluginError`. */
  async manifest(id: string): Promise<PluginManifest> {
    await this.ensureLoaded()
    const manifest = this.manifests.get(id)
    if (manifest) return manifest
    const broken = this.invalid.find((entry) => entry.id === id)
    if (broken) throw new PluginError(`plugin ${id} is invalid: ${broken.error}`, 400)
    throw new PluginError(`unknown plugin ${id}`, 404)
  }

  private grantFor(id: string): PluginGrant {
    return this.grants[id] ?? { enabled: false, permissions: [] }
  }

  async status(): Promise<PluginHostStatus> {
    await this.ensureLoaded()
    const plugins: PluginStatus[] = []
    for (const manifest of this.manifests.values()) {
      const runtime = this.runtimes.get(manifest.id)
      const grant = this.grantFor(manifest.id)
      plugins.push({
        id: manifest.id,
        name: manifest.name,
        version: manifest.version,
        description: manifest.description,
        kind: this.kinds.get(manifest.id) ?? 'plugin',
        enabled: grant.enabled,
        granted: grant.permissions,
        permissions: manifest.permissions,
        providesSession: manifest.provides === 'session',
        routes: manifest.routes,
        state: runtime ? (runtime.lastError ? 'error' : runtime.ready ? 'ready' : 'stopped') : 'stopped',
        lastError: runtime?.lastError ?? null,
        calls: runtime?.totalCalls ?? 0,
        signature: this.signatures.get(manifest.id) ?? null,
      })
    }
    return { plugins, invalid: [...this.invalid], signaturePolicy: this.policy }
  }

  /** Manifest limits win over the host default. */
  bodyLimit(manifest: PluginManifest): number {
    return manifest.limits.maxBodyBytes
  }

  private timeoutFor(manifest: PluginManifest): number {
    return this.options.timeoutMs ?? manifest.limits.timeoutMs
  }

  private childEnv(manifest: PluginManifest, stateDir: string): NodeJS.ProcessEnv {
    const base: NodeJS.ProcessEnv = {}
    for (const [key, value] of Object.entries(process.env)) {
      if (SECRET_ENV_PATTERN.test(key)) continue
      base[key] = value
    }
    return {
      ...base,
      // electron.exe 默认按 GUI 应用启动，不读 stdin，插件协议的握手（行式
      // JSON）就永远等不到回应。实测：不带这一项，子进程 8 秒内读不到一行
      // stdin；带上之后立刻回包。用真正的 node 时这个变量会被忽略。
      ELECTRON_RUN_AS_NODE: '1',
      ...this.options.env,
      PILOT_PLUGIN_ID: manifest.id,
      PILOT_PLUGIN_API: String(PLUGIN_API_VERSION),
      PILOT_PLUGIN_STATE_DIR: stateDir,
      PILOT_WORKSPACE_ROOT: this.root(),
    }
  }

  /** Start the plugin process and complete its activation handshake. */
  async activate(id: string): Promise<PluginStatus> {
    const pending = this.starting.get(id)
    if (pending) return pending
    const task = this.startPlugin(id)
    this.starting.set(id, task)
    try {
      return await task
    } finally {
      if (this.starting.get(id) === task) this.starting.delete(id)
    }
  }

  private async startPlugin(id: string): Promise<PluginStatus> {
    const manifest = await this.manifest(id)
    const existing = this.runtimes.get(id)
    if (existing?.ready) return this.statusOf(manifest)
    const signature = this.signatures.get(id)
    if (signatureBlocks(signature)) {
      // Policy `required` refuses unsigned, untrusted and tampered plugins before
      // any plugin code runs, so a modified deployment cannot quietly start.
      throw new PluginError(`plugin ${id} is ${signature?.state}: ${signature?.detail}`, 403)
    }
    const grant = this.grantFor(id)
    if (!grant.enabled) {
      throw new PluginError(
        `plugin ${id} is not enabled; set enabled:true in ${join(PLUGINS_DIR, GRANTS_FILE)}`,
        403,
      )
    }
    const missing = manifest.permissions.filter(
      (permission) => !permissionAllows(grant.permissions, permission),
    )
    if (missing.length) {
      throw new PluginError(
        `plugin ${id} asks for permissions that were not granted: ${missing.join(', ')}`,
        403,
      )
    }
    const dir = this.dirOf(manifest.id)
    const stateDir = join(this.stateRoot(), manifest.id)
    await mkdir(stateDir, { recursive: true })
    const entry = join(dir, manifest.entry)
    const entryStamp = await entryStampOf(entry)
    const child = spawn(this.options.nodePath ?? process.execPath, [entry], {
      cwd: dir,
      env: this.childEnv(manifest, stateDir),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    const runtime: PluginRuntime = {
      manifest,
      dir,
      child,
      pending: new Map(),
      buffer: '',
      ready: false,
      calls: [],
      totalCalls: 0,
      lastError: null,
      entryStamp,
      activatedConfig: configSignature(grant.config),
      readyAt: 0,
    }
    this.runtimes.set(id, runtime)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => this.onStdout(runtime, chunk))
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', () => {
      // Plugin stderr is diagnostic only; the last error surfaces in status().
    })
    child.on('error', (error) => {
      this.fail(runtime, error.message)
      this.scheduleRestart(manifest, runtime)
    })
    child.on('exit', (code, signal) => {
      const reason = signal ? `signal ${signal}` : `code ${String(code)}`
      this.fail(runtime, `plugin process exited (${reason})`)
      this.scheduleRestart(manifest, runtime)
    })
    try {
      await this.invoke(runtime, 'plugin.activate', {
        api: PLUGIN_API_VERSION,
        plugin: {
          id: manifest.id,
          name: manifest.name,
          version: manifest.version,
          roles: manifest.roles,
          routes: manifest.routes,
          permissions: manifest.permissions,
          tools: manifest.tools,
          settings: manifest.settings,
          triggers: manifest.triggers,
        },
        config: grant.config ?? {},
        workspaceRoot: this.root(),
        stateDir,
      }, ACTIVATE_TIMEOUT_MS)
      runtime.ready = true
      runtime.readyAt = Date.now()
    } catch (error) {
      this.fail(runtime, error instanceof Error ? error.message : String(error))
      throw error instanceof PluginError ? error : new PluginError(String(error), 502)
    }
    return this.statusOf(manifest)
  }

  private statusOf(manifest: PluginManifest): PluginStatus {
    const runtime = this.runtimes.get(manifest.id)
    const grant = this.grantFor(manifest.id)
    return {
      id: manifest.id,
      name: manifest.name,
      version: manifest.version,
      description: manifest.description,
      kind: this.kinds.get(manifest.id) ?? 'plugin',
      enabled: grant.enabled,
      granted: grant.permissions,
      permissions: manifest.permissions,
      providesSession: manifest.provides === 'session',
      routes: manifest.routes,
      state: runtime?.ready ? 'ready' : 'stopped',
      lastError: runtime?.lastError ?? null,
      calls: runtime?.totalCalls ?? 0,
      signature: this.signatures.get(manifest.id) ?? null,
    }
  }

  /** 该 id 的安装目录；未知 id 按插件目录拼接（保持旧行为）。 */
  private dirOf(id: string): string {
    return this.dirs.get(id) ?? join(this.root(), PLUGINS_DIR, id)
  }

  async deactivate(id: string): Promise<void> {
    this.cancelRestart(id)
    const runtime = this.runtimes.get(id)
    if (!runtime) return
    this.runtimes.delete(id)
    this.shutdown(runtime, 'plugin deactivated')
  }

  async stopAll(): Promise<void> {
    for (const id of [...this.restarts.keys()]) this.cancelRestart(id)
    const runtimes = [...this.runtimes.values()]
    this.runtimes.clear()
    for (const runtime of runtimes) this.shutdown(runtime, 'host stopping')
  }

  /**
   * 常驻插件进程退出后按退避表重新拉起。只在它仍属于当前注册表、仍被启用时拉：
   * 主动停用、宿主关闭、重新加载时的重启都会先把 runtime 从注册表里摘掉，这里自然跳过。
   */
  private scheduleRestart(manifest: PluginManifest, runtime: PluginRuntime): void {
    if (!manifest.resident) return
    if (this.runtimes.get(manifest.id) !== runtime) return
    if (!this.grantFor(manifest.id).enabled) return
    if (this.restarts.has(manifest.id)) return
    const stable = runtime.readyAt > 0 && Date.now() - runtime.readyAt >= RESIDENT_STABLE_MS
    const attempt = stable ? 0 : (this.restartAttempts.get(manifest.id) ?? 0)
    const delay = RESIDENT_RESTART_BACKOFF_MS[Math.min(attempt, RESIDENT_RESTART_BACKOFF_MS.length - 1)]
    this.restartAttempts.set(manifest.id, attempt + 1)
    const timer = setTimeout(() => {
      this.restarts.delete(manifest.id)
      if (this.runtimes.get(manifest.id) !== runtime) return
      if (!this.manifests.has(manifest.id) || !this.grantFor(manifest.id).enabled) return
      if (this.runtimes.get(manifest.id)?.ready) return
      void this.activate(manifest.id).catch(() => undefined)
    }, delay)
    timer.unref?.()
    this.restarts.set(manifest.id, timer)
  }

  private cancelRestart(id: string): void {
    const timer = this.restarts.get(id)
    if (timer) clearTimeout(timer)
    this.restarts.delete(id)
    this.restartAttempts.delete(id)
  }

  private shutdown(runtime: PluginRuntime, reason: string): void {
    runtime.ready = false
    for (const [id, pending] of runtime.pending) {
      clearTimeout(pending.timer)
      runtime.pending.delete(id)
      pending.reject(new PluginError(reason, 503))
    }
    const child = runtime.child
    runtime.child = null
    if (!child) return
    try {
      child.stdin.end()
    } catch {
      // already closed
    }
    try {
      child.kill()
    } catch {
      // already gone
    }
  }

  private fail(runtime: PluginRuntime, message: string): void {
    if (runtime.lastError === message && !runtime.child) return
    runtime.lastError = message
    runtime.ready = false
    for (const [id, pending] of runtime.pending) {
      clearTimeout(pending.timer)
      runtime.pending.delete(id)
      pending.reject(new PluginError(`plugin ${runtime.manifest.id}: ${message}`, 502))
    }
    const child = runtime.child
    runtime.child = null
    if (child) {
      try {
        child.kill()
      } catch {
        // already gone
      }
    }
  }

  private onStdout(runtime: PluginRuntime, chunk: string): void {
    runtime.buffer += chunk
    if (runtime.buffer.length > MAX_STDOUT_BYTES) {
      this.fail(runtime, 'plugin wrote more than 2 MB without a newline')
      return
    }
    let index = runtime.buffer.indexOf('\n')
    while (index >= 0) {
      const line = runtime.buffer.slice(0, index).trim()
      runtime.buffer = runtime.buffer.slice(index + 1)
      if (line) this.onMessage(runtime, line)
      index = runtime.buffer.indexOf('\n')
    }
  }

  private onMessage(runtime: PluginRuntime, line: string): void {
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      this.fail(runtime, 'plugin wrote a line that is not JSON')
      return
    }
    if (!parsed || typeof parsed !== 'object') return
    const record = parsed as Record<string, unknown>
    // A plugin-originated request is answered here; it must be recognised before
    // the pending lookup because its id comes from the plugin's own counter.
    if (record.method === 'host.call') {
      this.handleHostCall(runtime, record)
      return
    }
    const id = typeof record.id === 'number' ? record.id : Number(record.id)
    const pending = runtime.pending.get(id)
    if (!pending) return
    runtime.pending.delete(id)
    clearTimeout(pending.timer)
    const error = record.error as { message?: unknown; code?: unknown } | undefined
    if (error) {
      const message = typeof error.message === 'string' ? error.message : 'plugin call failed'
      const status = typeof error.code === 'number' && error.code >= 400 ? error.code : 502
      pending.reject(new PluginError(message, status))
      return
    }
    pending.resolve(record.result)
  }

  private invoke(
    runtime: PluginRuntime,
    method: string,
    params: unknown,
    timeoutMs: number,
  ): Promise<unknown> {
    const child = runtime.child
    if (!child || !child.stdin.writable) {
      return Promise.reject(new PluginError(`plugin ${runtime.manifest.id} is not running`, 503))
    }
    const id = ++this.sequence
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        runtime.pending.delete(id)
        this.fail(runtime, `${method} timed out after ${timeoutMs} ms`)
        reject(new PluginError(`plugin ${runtime.manifest.id} timed out on ${method}`, 504))
      }, timeoutMs)
      timer.unref?.()
      runtime.pending.set(id, { resolve, reject, timer })
      try {
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
      } catch (error) {
        runtime.pending.delete(id)
        clearTimeout(timer)
        reject(new PluginError(error instanceof Error ? error.message : String(error), 502))
      }
    })
  }

  private async ensureReady(id: string): Promise<PluginRuntime> {
    const existing = this.runtimes.get(id)
    if (existing?.ready) return existing
    await this.activate(id)
    const started = this.runtimes.get(id)
    if (!started?.ready) throw new PluginError(`plugin ${id} did not start`, 502)
    return started
  }

  /** Route one HTTP call into a plugin, enforcing its manifest rate limit. */
  async request(id: string, context: PluginCallContext): Promise<PluginCallResult> {
    const runtime = await this.ensureReady(id)
    const manifest = runtime.manifest
    const windowStart = Date.now() - 60_000
    runtime.calls = runtime.calls.filter((stamp) => stamp > windowStart)
    if (runtime.calls.length >= manifest.limits.rateLimitPerMinute) {
      throw new PluginError(`plugin ${id} exceeded ${manifest.limits.rateLimitPerMinute} calls/min`, 429)
    }
    runtime.calls.push(Date.now())
    runtime.totalCalls += 1
    const result = await this.invoke(
      runtime,
      'plugin.request',
      {
        route: context.route,
        method: context.route.method,
        session: context.session,
        token: context.token ?? null,
        body: context.body ?? null,
        query: context.query,
      },
      this.timeoutFor(manifest),
    )
    return normalizeResult(result)
  }

  /**
   * Every tool an enabled plugin offers. Tools are the only plugin capability
   * the agent sees, and each one still maps to a declared route, so disabling
   * the plugin removes the tool and the HTTP surface in one step.
   */
  async toolDescriptors(): Promise<PluginToolDescriptor[]> {
    await this.ensureLoaded()
    const out: PluginToolDescriptor[] = []
    for (const manifest of this.manifests.values()) {
      if (!manifest.tools.length) continue
      if (!this.grantFor(manifest.id).enabled) continue
      for (const tool of manifest.tools) {
        out.push({
          pluginId: manifest.id,
          pluginName: manifest.name,
          name: tool.name,
          fullName: pluginToolName(manifest.id, tool.name),
          description: tool.description,
          inputSchema: tool.inputSchema,
          permission: tool.permission,
          risk: tool.risk,
        })
      }
    }
    return out
  }

  /**
   * Run one manifest tool. Same transport, limits and rate window as an HTTP
   * call; the difference is that the caller is the agent, not a browser, so
   * there is no session to evaluate permissions against and the plugin gets the
   * tool name instead of a route so it can branch without parsing paths.
   */
  async toolCall(id: string, toolName: string, args: Record<string, unknown>): Promise<PluginCallResult> {
    const manifest = await this.manifest(id)
    const tool = manifest.tools.find((entry) => entry.name === toolName)
    if (!tool) throw new PluginError(`plugin ${id} has no tool ${toolName}`, 404)
    const runtime = await this.ensureReady(id)
    const windowStart = Date.now() - 60_000
    runtime.calls = runtime.calls.filter((stamp) => stamp > windowStart)
    if (runtime.calls.length >= manifest.limits.rateLimitPerMinute) {
      throw new PluginError(`plugin ${id} exceeded ${manifest.limits.rateLimitPerMinute} calls/min`, 429)
    }
    runtime.calls.push(Date.now())
    runtime.totalCalls += 1
    const result = await this.invoke(
      runtime,
      'plugin.request',
      {
        route: { method: tool.method, path: tool.route },
        method: tool.method,
        tool: tool.name,
        session: null,
        token: null,
        body: args,
        query: {},
      },
      this.timeoutFor(manifest),
    )
    return normalizeResult(result)
  }

  /**
   * Push a host event to every running plugin that subscribed to it. Events do
   * not start a stopped plugin: the trigger is a notification, not a spawn.
   */
  async emit(event: PluginTrigger['event'], data: unknown): Promise<void> {
    await this.ensureLoaded()
    const at = new Date().toISOString()
    const deliveries: Promise<unknown>[] = []
    for (const manifest of this.manifests.values()) {
      if (!this.grantFor(manifest.id).enabled) continue
      if (!manifest.triggers.some((trigger) => trigger.event === event)) continue
      const runtime = this.runtimes.get(manifest.id)
      if (!runtime?.ready) continue
      deliveries.push(
        this.invoke(runtime, 'plugin.event', { event, at, data: data ?? null }, this.timeoutFor(manifest)).catch(
          (error: unknown) => {
            runtime.lastError = error instanceof Error ? error.message : String(error)
          },
        ),
      )
    }
    await Promise.all(deliveries)
  }

  /** Ids whose `schedule` triggers currently have a live timer. */
  scheduledIds(): string[] {
    return [...this.schedules.keys()].sort()
  }

  /**
   * Fire every `schedule` trigger of one plugin right now.
   *
   * The timers are only a clock: the work is `fireSchedule`, so a manual run
   * takes exactly the same path as 18:00 does. Used by the plugins page and by
   * tests that must not wait half an hour for `everyMinutes`.
   */
  async runSchedule(id: string): Promise<number> {
    const manifest = await this.manifest(id)
    const scheduled = manifest.triggers.filter((trigger) => trigger.event === 'schedule')
    for (const trigger of scheduled) await this.fireSchedule(id, trigger, { manual: true })
    return scheduled.length
  }

  /**
   * Start enabled `resident: true` plugins right away.
   *
   * Everything else is lazy (first request / first tool call wakes it), which is
   * wrong for a tunnel: the plugin process owns the outbound connection, so it
   * has to be running before anyone asks for its status. Failures stay in the
   * runtime's state/lastError, so a broken plugin cannot make reload() throw.
   */
  private startResident(): void {
    for (const manifest of this.manifests.values()) {
      if (!manifest.resident) continue
      if (!this.grantFor(manifest.id).enabled) continue
      if (this.runtimes.get(manifest.id)?.ready) {
        void this.restartIfStale(manifest, this.runtimes.get(manifest.id)!).catch(() => undefined)
        continue
      }
      void this.activate(manifest.id).catch(() => undefined)
    }
  }

  /**
   * 常驻插件是进程常活的：`reload()` 只重读清单和授权，不会让它换代码，
   * 也不会把新的 `config` 递进去。这里补上两样判断，命中任何一样就停掉旧进程再拉起：
   * - 入口文件被覆盖（内置插件同步、升级）→ 新代码生效；
   * - `grants.json` 里的配置变了（插件页点保存走 reload）→ 新配置生效，
   *   不必再手动停用/启用一次。
   */
  private async restartIfStale(manifest: PluginManifest, runtime: PluginRuntime): Promise<void> {
    const configChanged = runtime.activatedConfig !== configSignature(this.grantFor(manifest.id).config)
    let entryChanged = false
    if (runtime.entryStamp) {
      const stamp = await entryStampOf(join(runtime.dir, manifest.entry))
      entryChanged = Boolean(stamp) && stamp !== runtime.entryStamp
    }
    if (!configChanged && !entryChanged) return
    if (this.runtimes.get(manifest.id) !== runtime) return
    await this.deactivate(manifest.id)
    await this.activate(manifest.id)
  }

  /** (Re)build the timer set behind `schedule` triggers. Idempotent. */
  restartSchedules(): void {
    for (const timers of this.schedules.values()) for (const timer of timers) clearInterval(timer)
    this.schedules.clear()
    for (const manifest of this.manifests.values()) {
      if (!this.grantFor(manifest.id).enabled) continue
      const scheduled = manifest.triggers.filter((trigger) => trigger.event === 'schedule')
      if (!scheduled.length) continue
      const timers: NodeJS.Timeout[] = []
      for (const trigger of scheduled) {
        if (trigger.everyMinutes) {
          const timer = setInterval(
            () => void this.fireSchedule(manifest.id, trigger, {}),
            trigger.everyMinutes * 60_000,
          )
          timer.unref?.()
          timers.push(timer)
          continue
        }
        if (!trigger.timeOfDay) continue
        // A minute-granularity clock is enough and avoids one timer per plugin.
        let lastFired = ''
        const timer = setInterval(() => {
          const now = new Date()
          const stamp = `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}`
          const clock = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`
          if (clock !== trigger.timeOfDay || lastFired === stamp) return
          lastFired = stamp
          void this.fireSchedule(manifest.id, trigger, { at: clock })
        }, 30_000)
        timer.unref?.()
        timers.push(timer)
      }
      if (timers.length) this.schedules.set(manifest.id, timers)
    }
  }

  /** @background-isolated 见 tests/background-isolation.test.ts：异常在 try/catch 内收口并记入 lastError。 */
  private async fireSchedule(
    id: string,
    trigger: PluginTrigger,
    data: Record<string, unknown>,
  ): Promise<void> {
    try {
      const runtime = await this.ensureReady(id)
      await this.invoke(
        runtime,
        'plugin.event',
        { event: 'schedule', at: new Date().toISOString(), data },
        this.timeoutFor(runtime.manifest),
      )
    } catch (error) {
      const runtime = this.runtimes.get(id)
      if (runtime) runtime.lastError = error instanceof Error ? error.message : String(error)
    }
  }

  /**
   * Answer a `host.call` the plugin sent on stdout. Only an explicit allowlist
   * of capabilities is reachable, and each one is gated by a granted permission
   * (except the plugin-private store), so a plugin cannot widen its own grants.
   */
  private handleHostCall(runtime: PluginRuntime, record: Record<string, unknown>): void {
    const params = (record.params ?? {}) as Record<string, unknown>
    const capability = typeof params.capability === 'string' ? params.capability : ''
    const payload = (params.payload ?? {}) as Record<string, unknown>
    const reply = (body: Record<string, unknown>): void => {
      const child = runtime.child
      if (!child || !child.stdin.writable) return
      try {
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: record.id ?? null, ...body })}\n`)
      } catch {
        // The plugin died while we were answering it.
      }
    }
    const deny = (message: string): void => reply({ error: { code: 403, message } })
    const grant = this.grantFor(runtime.manifest.id)
    const allowed = (permission: string): boolean => permissionAllows(grant.permissions, permission)

    if (capability.startsWith('host.store.')) {
      const action = capability.slice('host.store.'.length)
      void this.hostStore(runtime.manifest.id, action, payload)
        .then((result) => reply({ result }))
        .catch((error: unknown) =>
          reply({ error: { code: 400, message: error instanceof Error ? error.message : String(error) } }),
        )
      return
    }
    if (capability === 'host.notify') {
      if (!allowed('host:notify')) return deny('host.notify needs the host:notify permission')
      const message = typeof payload.message === 'string' ? payload.message.trim().slice(0, 500) : ''
      if (!message) return deny('host.notify needs a message')
      this.options.notify?.(`[${runtime.manifest.name}] ${message}`)
      reply({ result: { ok: true } })
      return
    }
    if (capability === 'host.ai.vision') {
      // 识别会消耗用户自己的模型额度，所以必须显式授权，不能像 host.store
      // 那样当作应用私有能力直接放行。
      if (!allowed('host:ai')) return deny('host.ai.vision needs the host:ai permission')
      const vision = this.options.vision
      if (!vision) return deny('host.ai.vision is unavailable: this host has no model injected')
      const prompt = typeof payload.prompt === 'string' ? payload.prompt.trim().slice(0, 8_000) : ''
      if (!prompt) return deny('host.ai.vision needs a prompt')
      const raw = Array.isArray(payload.images) ? payload.images : []
      const images: string[] = []
      let chars = 0
      for (const entry of raw.slice(0, 2)) {
        if (typeof entry !== 'string') return deny('host.ai.vision images must be data URLs')
        const url = entry.trim()
        if (!/^data:image\/(?:png|jpeg|jpg|webp);base64,/i.test(url)) {
          return deny('host.ai.vision accepts only png/jpeg/webp data URLs')
        }
        chars += url.length
        images.push(url)
      }
      if (images.length === 0) return deny('host.ai.vision needs at least one image')
      // 与 attachments.ts 同一个总量口径：一张满额图约 120 KB，两张是上限。
      if (chars > 240_000) return deny('host.ai.vision images are too large; crop and retry')
      const system = typeof payload.system === 'string' ? payload.system.slice(0, 2_000) : undefined
      const maxOutputTokens =
        typeof payload.maxOutputTokens === 'number' && Number.isFinite(payload.maxOutputTokens)
          ? Math.min(4_000, Math.max(64, Math.round(payload.maxOutputTokens)))
          : 1_500
      void vision({ prompt, images, ...(system ? { system } : {}), maxOutputTokens })
        .then((result) => reply({ result }))
        .catch((error: unknown) =>
          reply({ error: { code: 502, message: error instanceof Error ? error.message : String(error) } }),
        )
      return
    }
    if (capability === 'host.emit') {
      const event = typeof payload.event === 'string' ? payload.event.slice(0, 64) : ''
      if (!event) return deny('host.emit needs an event name')
      this.options.onPluginEvent?.(runtime.manifest.id, event, payload.data ?? null)
      reply({ result: { ok: true } })
      return
    }
    if (capability === 'host.screen.capture') {
      // 抓屏等于把这台电脑的屏幕交给插件，必须显式授权。
      if (!allowed('host:screen')) return deny('host.screen.capture needs the host:screen permission')
      const capture = this.options.screen
      if (!capture) return deny('host.screen.capture is unavailable: this host has no screen injected')
      const rawWidth = typeof payload.maxWidth === 'number' && Number.isFinite(payload.maxWidth) ? payload.maxWidth : 1280
      const rawQuality = typeof payload.quality === 'number' && Number.isFinite(payload.quality) ? payload.quality : 55
      const request: PluginScreenRequest = {
        maxWidth: Math.min(2_560, Math.max(320, Math.round(rawWidth))),
        quality: Math.min(90, Math.max(20, Math.round(rawQuality))),
      }
      if (typeof payload.sinceId === 'string' && payload.sinceId) request.sinceId = payload.sinceId.slice(0, 64)
      void capture(request)
        .then((result) => reply({ result }))
        .catch((error: unknown) =>
          reply({ error: { code: 502, message: error instanceof Error ? error.message : String(error) } }),
        )
      return
    }
    if (capability === 'host.input') {
      // 注入鼠标键盘等于替用户操作这台电脑，单独一把权限，不和抓屏混用。
      if (!allowed('host:input')) return deny('host.input needs the host:input permission')
      const inject = this.options.input
      if (!inject) return deny('host.input is unavailable: this host has no input injected')
      const action = typeof payload.action === 'string' ? payload.action : ''
      if (
        action !== 'move' &&
        action !== 'click' &&
        action !== 'key' &&
        action !== 'type' &&
        action !== 'wheel'
      ) {
        return deny('host.input action must be move, click, key, type or wheel')
      }
      const coordinate = (value: unknown): number | undefined =>
        typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : undefined
      const scroll = (value: unknown): number | undefined => {
        if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
        return Math.max(-1200, Math.min(1200, Math.round(value)))
      }
      const x = coordinate(payload.x)
      const y = coordinate(payload.y)
      const deltaX = scroll(payload.deltaX)
      const deltaY = scroll(payload.deltaY)
      const event: PluginInputEvent = {
        action: action as PluginInputAction,
        ...(x !== undefined ? { x } : {}),
        ...(y !== undefined ? { y } : {}),
        ...(payload.button === 'right' ? { button: 'right' as const } : {}),
        ...(typeof payload.key === 'string' ? { key: payload.key.slice(0, 64) } : {}),
        ...(typeof payload.text === 'string' ? { text: payload.text.slice(0, 500) } : {}),
        ...(deltaX !== undefined ? { deltaX } : {}),
        ...(deltaY !== undefined ? { deltaY } : {}),
      }
      void inject(event)
        .then((result) => reply({ result }))
        .catch((error: unknown) =>
          reply({ error: { code: 502, message: error instanceof Error ? error.message : String(error) } }),
        )
      return
    }
    deny(
      `unsupported capability "${capability}"; this build supports host.store.get, host.store.set, host.store.delete, host.store.keys, host.notify, host.emit, host.ai.vision, host.screen.capture and host.input`,
    )
  }

  /**
   * Plugin-private key/value store under `<stateRoot>/<id>/kv.json`. Small on
   * purpose: a plugin that needs more than this should keep its own files.
   */
  private async hostStore(
    pluginId: string,
    action: string,
    payload: Record<string, unknown>,
  ): Promise<unknown> {
    const dir = join(this.stateRoot(), pluginId)
    const file = join(dir, 'kv.json')
    const key = typeof payload.key === 'string' ? payload.key : ''
    if (action !== 'keys' && (!key || key.length > 128)) {
      throw new Error('host.store needs a key of 1-128 chars')
    }
    const previous = this.storeWrites.get(pluginId) ?? Promise.resolve()
    let output: unknown = null
    const next = previous.then(async () => {
      let data: Record<string, unknown> = {}
      try {
        const parsed: unknown = JSON.parse(await readFile(file, 'utf8'))
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          data = parsed as Record<string, unknown>
        }
      } catch {
        data = {}
      }
      if (action === 'get') {
        output = data[key] ?? null
        return
      }
      if (action === 'keys') {
        output = Object.keys(data).slice(0, 200)
        return
      }
      if (action === 'delete') {
        delete data[key]
        output = { ok: true }
      } else if (action === 'set') {
        const value = payload.value ?? null
        const size = JSON.stringify(value)?.length ?? 0
        if (size > 64 * 1024) throw new Error('host.store value is larger than 64 KB')
        if (!(key in data) && Object.keys(data).length >= 1_000) {
          throw new Error('host.store holds at most 1000 keys')
        }
        data[key] = value
        output = { ok: true }
      } else {
        throw new Error(`unsupported host.store action "${action}"`)
      }
      await mkdir(dir, { recursive: true })
      await writeFile(file, `${JSON.stringify(data)}\n`, 'utf8')
    })
    this.storeWrites.set(pluginId, next.catch(() => undefined))
    await next
    return output
  }

  /** The enabled plugin that owns session resolution, if any. */
  async sessionProvider(): Promise<PluginManifest | null> {
    await this.ensureLoaded()
    for (const manifest of this.manifests.values()) {
      if (manifest.provides !== 'session') continue
      if (this.grantFor(manifest.id).enabled) return manifest
    }
    return null
  }

  /** Resolve a bearer token into a session through the provider plugin. */
  async session(token: string | null): Promise<PluginSession | null> {
    if (!token) return null
    const provider = await this.sessionProvider()
    if (!provider) return null
    let runtime: PluginRuntime
    try {
      runtime = await this.ensureReady(provider.id)
    } catch {
      return null
    }
    try {
      const raw = await this.invoke(
        runtime,
        'plugin.session',
        { token },
        this.timeoutFor(provider),
      )
      return parseSession(raw)
    } catch {
      return null
    }
  }

  /** True when the manifest file on disk is the one this host validated. */
  async manifestPath(id: string): Promise<string | null> {
    const manifest = await this.manifest(id)
    return join(this.dirOf(manifest.id), PLUGIN_MANIFEST_FILE)
  }
}

/** Re-exported so callers can distinguish manifest problems from runtime ones. */
export { PluginManifestError }
