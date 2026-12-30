// 进程级共享的插件宿主。
//
// 以前每个「使用方」都自己 new 一个 PluginHost：智能体每一轮对话建一个、
// 手机关掉再连又建一个。于是同一个插件会被启动多次（重复的 Node 子进程，
// 还会并发写同一份 kv.json），而且定时触发器随宿主一起释放——桥一析构，
// `schedule` 触发器就悄悄失效，用户在插件页配好的定时任务永远不触发。
//
// 现在按 root（+ 可选的 stateRoot）共享同一个宿主：
// - 进程只起一份，工具调用与 HTTP 转发看到的是同一份运行状态；
// - 宿主不随一次对话结束而停止，`schedule` 定时器因此能一直跑；
// - 每个使用方通过 attachPluginHooks 挂自己的通知出口，用完 detach，
//   不会因为一个人退出而让另一个人的通知消失。
//
// 生命周期只在应用退出时收尾（stopSharedPluginHosts）。
import {
  PluginHost,
  type PluginHostOptions,
  type PluginInputHandler,
  type PluginScreenHandler,
  type PluginVisionHandler,
} from './runtime'
import type { ToolCatalogInputPlugin } from '../../shared/tools-catalog'
import { pilotAppsRoot, pilotHomeDir } from '../pilot-home'
import { dirname, resolve } from 'node:path'

/**
 * 应用宿主的选项：应用跟人走，与工作区无关。
 *
 * root 取 `~/.pilot` 的父目录（用户主目录），于是授权、信任库、签名策略与
 * 运行状态落成 `~/.pilot/plugins/grants.json`、`~/.pilot/plugins/.state`——
 * 与工作区同一套布局，只是根不在工作区里；应用代码本身在 `~/.pilot/apps`。
 * `pluginsBase: ''` 表示这个宿主只装应用，不扫 `~/.pilot/plugins/<id>` 里的插件。
 */
/**
 * 应用识别能力（`host.ai.vision`）的进程级实现。
 *
 * 由主进程在注册 IPC 时用 `setAppVisionProvider` 注入：那里才有 store 和用户
 * 配置的模型。没注入时能力仍然存在，但调用会收到 403 —— 界面能据此提示
 * 「先去设置里配模型」，而不是让插件猜自己为什么识别不了。
 */
let appVision: PluginVisionHandler | null = null

export function setAppVisionProvider(provider: PluginVisionHandler | null): void {
  appVision = provider
}

/**
 * 远程桌面插件的两个宿主能力（`host.screen.capture` / `host.input`）。
 *
 * 与 `host.ai.vision` 同一个注入方式：实现只有主进程里有（Electron 的
 * desktopCapturer、系统级输入注入），插件子进程拿不到，所以由主进程
 * 注册 IPC 时调 setter 挂上来。providers 在每次调用时转一手，宿主先建
 * 后注入也能生效。
 */
let hostScreen: PluginScreenHandler | null = null
let hostInput: PluginInputHandler | null = null

export function setHostScreenProvider(provider: PluginScreenHandler | null): void {
  hostScreen = provider
}

export function setHostInputProvider(provider: PluginInputHandler | null): void {
  hostInput = provider
}

export function appHostOptions(
  input: { home?: string; env?: NodeJS.ProcessEnv } = {},
): PluginHostOptions {
  const home = pilotHomeDir(input)
  return {
    root: home ? dirname(home) : '',
    appsRoot: pilotAppsRoot(home),
    pluginsBase: '',
    // 每次调用都转一次而不是把函数存下来：provider 可能在后注册，
    // 宿主却是在第一次使用时建的，缓存住就永远是 null。
    vision: (request) =>
      appVision
        ? appVision(request)
        : Promise.reject(new Error('还没有配置可用的模型，请到设置 → 模型里添加。')),
  }
}

/** 拿不到用户主目录时不建应用宿主（返回 null），调用方按「没有应用」处理。 */
export function sharedAppHost(
  input: { home?: string; env?: NodeJS.ProcessEnv } = {},
): PluginHost | null {
  const options = appHostOptions(input)
  if (!options.root || !options.appsRoot) return null
  return sharedPluginHost(options)
}

/**
 * 插件宿主的选项：插件也跟人走，与工作区无关。
 *
 * root 取 `~/.pilot` 的父目录（用户主目录），于是插件代码、授权、信任库与
 * 运行状态落成 `~/.pilot/plugins/<id>`、`~/.pilot/plugins/grants.json`、
 * `~/.pilot/plugins/.state`——与工作区同一套布局，只是根不在工作区里。
 * 拿不到用户主目录时退回调用方给的工作区（极旧环境），再拿不到就是空。
 */
export function pluginHostOptions(
  workspacePath = '',
  input: { home?: string; env?: NodeJS.ProcessEnv } = {},
): PluginHostOptions {
  const home = pilotHomeDir(input)
  const root = home ? dirname(home) : workspacePath ? resolve(workspacePath) : ''
  return {
    root,
    screen: (request) =>
      hostScreen
        ? hostScreen(request)
        : Promise.reject(new Error('这台电脑的宿主没有提供抓屏能力，请升级 Pilot')),
    input: (event) =>
      hostInput
        ? hostInput(event)
        : Promise.reject(new Error('这台电脑的宿主没有提供输入注入能力，请升级 Pilot')),
  }
}

/** 插件宿主：全局一份；`workspacePath` 只在拿不到用户主目录时兜底。 */
export function sharedUserPluginHost(workspacePath = ''): PluginHost | null {
  const options = pluginHostOptions(workspacePath)
  if (!options.root) return null
  return sharedPluginHost(options)
}

/** 插件向宿主推送消息的两个出口。 */
export interface PluginHostHooks {
  /** `host.notify`：插件想让人看到的一句话。 */
  notify?: (message: string) => void
  /** `host.emit`：插件主动广播的事件。 */
  onPluginEvent?: (pluginId: string, event: string, payload: unknown) => void
}

interface SharedHost {
  host: PluginHost
  hooks: Set<PluginHostHooks>
}

const hosts = new Map<string, SharedHost>()

function keyOf(options: PluginHostOptions): string {
  // stateRoot 决定插件私有的 kv 落点，不同的落点就是不同的运行环境；
  // appsRoot/pluginsBase 决定宿主装的是应用还是插件，也必须进键——
  // 否则「只跑应用」与「只跑插件」会串用同一个宿主。
  return [
    options.root,
    options.stateRoot ?? '',
    options.appsRoot ?? '',
    options.pluginsBase ?? '',
  ].join('\u0000')
}

/**
 * The one host for this workspace. The first caller's options decide the
 * process-level settings (root, timeout, env); later callers reuse them, which
 * is what keeps a single plugin process per workspace.
 */
export function sharedPluginHost(options: PluginHostOptions): PluginHost {
  const key = keyOf(options)
  const existing = hosts.get(key)
  if (existing) return existing.host
  const entry: SharedHost = { host: null as unknown as PluginHost, hooks: new Set() }
  // Hooks are resolved per message, so a plugin started before a UI attached
  // still reaches whoever is listening by the time it notifies.
  entry.host = new PluginHost({
    ...options,
    notify: (message) => {
      for (const hook of entry.hooks) hook.notify?.(message)
    },
    onPluginEvent: (pluginId, event, payload) => {
      for (const hook of entry.hooks) hook.onPluginEvent?.(pluginId, event, payload)
    },
  })
  hosts.set(key, entry)
  return entry.host
}

/**
 * Attach one caller's notification sinks. Returns a detach function; the
 * returned host keeps running after detach, so timers survive a finished run.
 */
export function attachPluginHooks(
  options: PluginHostOptions,
  hooks: PluginHostHooks,
): () => void {
  const entry = hosts.get(keyOf(options))
  if (!entry) return () => undefined
  entry.hooks.add(hooks)
  return () => {
    entry.hooks.delete(hooks)
  }
}

/** Re-read manifests and grants once per run without spawning anything. */
export async function reloadSharedPluginHosts(): Promise<void> {
  await Promise.all([...hosts.values()].map((entry) => entry.host.reload().catch(() => undefined)))
}

/**
 * 启动时预热用户插件宿主：`reload()` 会装上 `schedule` 定时器，并把清单里标了
 * `resident: true` 的常驻插件直接拉起（内网穿透插件靠它一启动就连中继，
 * 不用等第一次有人来问状态）。拿不到宿主根时什么都不做。
 */
export async function warmSharedUserPluginHost(workspacePath = ''): Promise<void> {
  const host = sharedUserPluginHost(workspacePath)
  if (!host) return
  await host.reload().catch(() => undefined)
}

/**
 * Tools the agent would be offered right now, in catalog shape.
 *
 * Reads manifests and grants only (`toolDescriptors` never spawns), so the
 * tool panel can list plugin tools without starting a plugin process just to
 * draw a row. The shape matches `ToolCatalogInputPlugin` on purpose: the panel
 * wants to say "接口巡检 · 每 30 分钟" and not just a bare tool name.
 */
export async function pluginCatalogTools(
  workspacePath: string,
): Promise<ToolCatalogInputPlugin[]> {
  const host = sharedUserPluginHost(workspacePath)
  const appHost = sharedAppHost()
  const [descriptors, appDescriptors] = await Promise.all([
    host ? host.toolDescriptors().catch(() => []) : Promise.resolve([]),
    appHost ? appHost.toolDescriptors().catch(() => []) : Promise.resolve([]),
  ])
  const taken = new Set(descriptors.map((descriptor) => descriptor.pluginId))
  return [
    ...descriptors,
    ...appDescriptors.filter((descriptor) => !taken.has(descriptor.pluginId)),
  ].map((descriptor) => ({
    id: descriptor.pluginId,
    name: descriptor.pluginName,
    tool: descriptor.name,
    fullName: descriptor.fullName,
    description: descriptor.description,
    risk: descriptor.risk,
  }))
}
/** Stop every plugin process. Call on application exit only. */
export async function stopSharedPluginHosts(): Promise<void> {
  const entries = [...hosts.values()]
  hosts.clear()
  await Promise.all(entries.map((entry) => entry.host.stopAll().catch(() => undefined)))
}

/** Test helper: forget the registry without stopping (stop first in real code). */
export async function resetSharedPluginHosts(): Promise<void> {
  await stopSharedPluginHosts()
}
