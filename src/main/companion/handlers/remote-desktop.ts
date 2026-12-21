// 「远程桌面」域：控制端（另一台 Pilot 或手机）经已建立的 Pilot 连接，
// 请求被控端抓一帧屏幕或注入一次鼠标键盘。
//
// 被控端的能力来自内置插件 `remote-desktop`（`builtin-plugins/remote-desktop`），
// 它把两条路由转成宿主的 `host.screen.capture` / `host.input`。鉴权口径与 asr.ts
// 一致，缺一不可：
// 1. 插件必须装在 `~/.pilot/plugins` 里（磁盘上有 plugin.json）；
// 2. 必须在电脑端启用过；
// 3. 路由必须是 plugin.json 里声明过的那一条，且它的 permission 已经授予。
import { access, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { AccessLevel } from '../access-level'
import { asRecord } from '../helpers'
import type { CompanionServer } from '../server'
import type { StoredPhone } from '../types'
import { permissionAllows, type PluginSession, type PluginStatus } from '../../plugins/runtime'
import { pilotPluginsRoot } from '../../pilot-home'

export const REMOTE_DESKTOP_PLUGIN_ID = 'remote-desktop'
export const REMOTE_DESKTOP_SCREEN_PERMISSION = 'host:screen'
export const REMOTE_DESKTOP_INPUT_PERMISSION = 'host:input'
const GRANTS_FILE = 'grants.json'

type DesktopHost = NonNullable<ReturnType<CompanionServer['pluginHost']>>
type DesktopHostStatus = Awaited<ReturnType<DesktopHost['status']>>

/** 控制端按这个原因决定入口：「打开远程桌面」按钮只在 ready 时出现。 */
export type RemoteDesktopReason = 'ready' | 'missing' | 'disabled' | 'unauthorized' | 'invalid' | 'no-host'

export interface RemoteDesktopAvailability {
  available: boolean
  installed: boolean
  enabled: boolean
  /** 抓屏与输入两把权限都已授予。 */
  granted: boolean
  reason: RemoteDesktopReason
  /** 一句给控制端记日志/排查用的话；界面文案由控制端自己的 t() 决定。 */
  hint: string
  pluginId: string
  permissions: string[]
}

function availabilityOf(input: {
  installed: boolean
  enabled: boolean
  granted: boolean
  reason: RemoteDesktopReason
  hint: string
}): RemoteDesktopAvailability {
  return {
    available: input.reason === 'ready',
    installed: input.installed,
    enabled: input.enabled,
    granted: input.granted,
    reason: input.reason,
    hint: input.hint,
    pluginId: REMOTE_DESKTOP_PLUGIN_ID,
    permissions: [REMOTE_DESKTOP_SCREEN_PERMISSION, REMOTE_DESKTOP_INPUT_PERMISSION],
  }
}

function pluginOf(status: DesktopHostStatus): PluginStatus | undefined {
  return status.plugins.find((item) => item.id === REMOTE_DESKTOP_PLUGIN_ID && item.kind === 'plugin')
}

/** 磁盘上有没有这个插件；目录被删掉时宿主内存里可能还留着旧条目。 */
async function installedOnDisk(): Promise<boolean> {
  const root = pilotPluginsRoot()
  if (!root) return false
  try {
    await access(join(root, REMOTE_DESKTOP_PLUGIN_ID, 'plugin.json'))
    return true
  } catch {
    return false
  }
}

/** grants.json 里该插件的那一条；读不到返回 null（等于「没有任何授权」）。 */
async function readDiskGrant(): Promise<{ enabled: boolean; permissions: string[] } | null> {
  const root = pilotPluginsRoot()
  if (!root) return null
  try {
    const parsed = JSON.parse(await readFile(join(root, GRANTS_FILE), 'utf8'))
    const grant = asRecord(asRecord(parsed)[REMOTE_DESKTOP_PLUGIN_ID])
    return {
      enabled: grant.enabled === true,
      permissions: Array.isArray(grant.permissions)
        ? grant.permissions.filter((item): item is string => typeof item === 'string')
        : [],
    }
  } catch {
    return null
  }
}

/**
 * 共享宿主的 manifests 与 grants 只在第一次用时读盘。插件刚装、刚启用或刚改
 * 授权时控制端会一直看到旧状态，直到被控端重启。每次 status 前比一次磁盘，
 * 不一致才 reload。与 asr.ts 的 ensureFresh 同一做法。
 */
async function ensureFresh(pluginHost: DesktopHost): Promise<DesktopHostStatus> {
  const status = await pluginHost.status()
  const plugin = pluginOf(status)
  const disk = await readDiskGrant()
  if (!plugin) {
    if (!(await installedOnDisk())) return status
    await pluginHost.reload()
    return pluginHost.status()
  }
  if (!disk) return status
  const samePermissions =
    disk.permissions.length === plugin.granted.length &&
    disk.permissions.every((item) => plugin.granted.includes(item))
  if (disk.enabled !== plugin.enabled || !samePermissions) {
    await pluginHost.reload()
    return pluginHost.status()
  }
  return status
}

async function availability(pluginHost: DesktopHost | null): Promise<RemoteDesktopAvailability> {
  if (!pluginHost) {
    return availabilityOf({
      installed: false,
      enabled: false,
      granted: false,
      reason: 'no-host',
      hint: '电脑端还没准备好插件目录',
    })
  }
  if (!(await installedOnDisk())) {
    return availabilityOf({
      installed: false,
      enabled: false,
      granted: false,
      reason: 'missing',
      hint: `这台电脑没有安装插件 ${REMOTE_DESKTOP_PLUGIN_ID}`,
    })
  }
  const status = await ensureFresh(pluginHost)
  const plugin = pluginOf(status)
  if (!plugin) {
    const invalid = status.invalid.find((item) => item.id === REMOTE_DESKTOP_PLUGIN_ID)
    return availabilityOf({
      installed: true,
      enabled: false,
      granted: false,
      reason: 'invalid',
      hint: invalid
        ? `插件 ${REMOTE_DESKTOP_PLUGIN_ID} 的 plugin.json 无效：${invalid.error}`
        : `插件 ${REMOTE_DESKTOP_PLUGIN_ID} 没能加载`,
    })
  }
  if (!plugin.enabled) {
    return availabilityOf({
      installed: true,
      enabled: false,
      granted: false,
      reason: 'disabled',
      hint: `插件 ${REMOTE_DESKTOP_PLUGIN_ID} 还没在电脑端启用`,
    })
  }
  const missing = [REMOTE_DESKTOP_SCREEN_PERMISSION, REMOTE_DESKTOP_INPUT_PERMISSION].filter(
    (item) => !permissionAllows(plugin.granted, item),
  )
  if (missing.length > 0) {
    return availabilityOf({
      installed: true,
      enabled: true,
      granted: false,
      reason: 'unauthorized',
      hint: `插件 ${REMOTE_DESKTOP_PLUGIN_ID} 没有授予权限 ${missing.join(' / ')}`,
    })
  }
  return availabilityOf({
    installed: true,
    enabled: true,
    granted: true,
    reason: 'ready',
    hint: '远程桌面可用',
  })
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

/** 转发一个已声明的 POST 路由；鉴权失败时抛出，让控制端直接看到原因。 */
async function callDesktop(
  pluginHost: DesktopHost,
  phone: StoredPhone,
  route: 'screen' | 'input',
  body: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const status = await ensureFresh(pluginHost)
  const plugin = pluginOf(status)
  if (!plugin) throw new Error('这台电脑还没有安装远程桌面插件')
  if (!plugin.enabled) throw new Error('远程桌面插件还没在电脑端启用')
  const declared = plugin.routes.find((item) => item.path === route && item.method === 'POST')
  if (!declared) throw new Error(`远程桌面插件没有 ${route} 接口`)
  if (declared.permission && !permissionAllows(plugin.granted, declared.permission)) {
    throw new Error(`远程桌面插件没有授予权限 ${declared.permission}`)
  }
  const limit = pluginHost.bodyLimit(await pluginHost.manifest(REMOTE_DESKTOP_PLUGIN_ID))
  if (Buffer.byteLength(JSON.stringify(body), 'utf8') > limit) throw new Error('这次请求太大了')
  const result = await pluginHost.request(REMOTE_DESKTOP_PLUGIN_ID, {
    route: { method: 'POST', path: route },
    session: phoneSession(phone, plugin.granted),
    body,
    query: {},
    token: null,
  })
  const payload = asRecord(result.body)
  if (result.status >= 400) {
    const message = typeof payload.error === 'string' && payload.error ? payload.error : `远程桌面返回 ${result.status}`
    throw new Error(message)
  }
  return payload
}

function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
  const number = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, Math.round(number)))
}

export async function handleRemoteDesktopRequest(
  host: CompanionServer,
  method: string,
  params: Record<string, unknown>,
  phone: StoredPhone,
  _access: AccessLevel = 'paired',
): Promise<unknown> {
  const pluginHost = host.pluginHost()
  switch (method) {
    case 'remoteDesktop.status':
      return availability(pluginHost)
    case 'remoteDesktop.screen': {
      if (!pluginHost) throw new Error('电脑端还没准备好插件目录')
      const body: Record<string, unknown> = {}
      if (params.maxWidth !== undefined) body['maxWidth'] = clampNumber(params.maxWidth, 1280, 320, 2560)
      if (params.quality !== undefined) body['quality'] = clampNumber(params.quality, 55, 20, 90)
      if (typeof params.sinceId === 'string' && params.sinceId) body['sinceId'] = params.sinceId.slice(0, 64)
      return callDesktop(pluginHost, phone, 'screen', body)
    }
    case 'remoteDesktop.input': {
      if (!pluginHost) throw new Error('电脑端还没准备好插件目录')
      const action = typeof params.action === 'string' ? params.action : ''
      if (action !== 'move' && action !== 'click' && action !== 'key' && action !== 'type' && action !== 'wheel') {
        throw new Error('action 必须是 move / click / key / type / wheel')
      }
      const body: Record<string, unknown> = { action }
      if (typeof params.x === 'number' && Number.isFinite(params.x)) body['x'] = params.x
      if (typeof params.y === 'number' && Number.isFinite(params.y)) body['y'] = params.y
      if (params.button === 'right') body['button'] = 'right'
      if (typeof params.key === 'string' && params.key) body['key'] = params.key.slice(0, 64)
      if (typeof params.text === 'string' && params.text) body['text'] = params.text.slice(0, 500)
      if (action === 'wheel') {
        if (typeof params.deltaX === 'number' && Number.isFinite(params.deltaX)) {
          body['deltaX'] = clampNumber(params.deltaX, 0, -1200, 1200)
        }
        if (typeof params.deltaY === 'number' && Number.isFinite(params.deltaY)) {
          body['deltaY'] = clampNumber(params.deltaY, 0, -1200, 1200)
        }
      }
      return callDesktop(pluginHost, phone, 'input', body)
    }
    default:
      throw new Error(`不支持该操作 ${method}`)
  }
}
