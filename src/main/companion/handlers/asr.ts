// 手机端「语音转写」域。
//
// 为什么单独一个域：手机只知道 companion 方法名，插件装在电脑上
// （`~/.pilot/plugins/funasr-asr`）。这里做三件事——回答「这台电脑能不能听写」、
// 把录音分片转给插件的 stream 路由、收尾时等断句回填。
//
// 鉴权口径与 apps.ts 一致，缺一不可：
// 1. 插件必须装在 `~/.pilot/plugins` 里（磁盘上有 plugin.json）；
// 2. 必须在电脑端启用过；
// 3. 路由必须是 plugin.json 里声明过的那一条，且它的 permission 已经授予。
//
// 「能不能听写」不只是功能查询：手机端据此决定语音录入按钮渲不渲染。
// 没装插件的电脑上这个按钮根本不该出现，所以磁盘上有没有插件必须在
// 这里如实回答，不能拿宿主内存里的旧快照冒充。
import { access, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { AccessLevel } from '../access-level'
import { asRecord, requireString } from '../helpers'
import type { CompanionServer } from '../server'
import type { StoredPhone } from '../types'
import { permissionAllows, type PluginSession, type PluginStatus } from '../../plugins/runtime'
import { pilotPluginsRoot } from '../../pilot-home'

export const ASR_PLUGIN_ID = 'funasr-asr'
export const ASR_PERMISSION = 'asr:transcribe'
const GRANTS_FILE = 'grants.json'
/** 手机每 128ms 一帧（4096 字节 → base64 约 5.5KB）；上限按一秒多的余量给。 */
const MAX_CHUNK_CHARS = 64 * 1024
/** 收尾最多等这么久让 FunASR 断句回填：再久手机端会以为卡死了。 */
const MAX_FINISH_WAIT_MS = 3_000

type AsrHost = NonNullable<ReturnType<CompanionServer['pluginHost']>>
type AsrHostStatus = Awaited<ReturnType<AsrHost['status']>>

/** 手机端按这个原因决定按钮：只有 ready 才渲染，其余一律不显示。 */
export type AsrReason = 'ready' | 'missing' | 'disabled' | 'unauthorized' | 'invalid' | 'no-host'

export interface AsrAvailability {
  available: boolean
  installed: boolean
  enabled: boolean
  granted: boolean
  reason: AsrReason
  /** 一句给手机端记日志/排查用的话；界面文案仍由手机端自己的 t() 决定。 */
  hint: string
  pluginId: string
  permission: string
}

function availabilityOf(input: {
  installed: boolean
  enabled: boolean
  granted: boolean
  reason: AsrReason
  hint: string
}): AsrAvailability {
  return {
    available: input.reason === 'ready',
    installed: input.installed,
    enabled: input.enabled,
    granted: input.granted,
    reason: input.reason,
    hint: input.hint,
    pluginId: ASR_PLUGIN_ID,
    permission: ASR_PERMISSION,
  }
}

function pluginOf(status: AsrHostStatus): PluginStatus | undefined {
  return status.plugins.find((item) => item.id === ASR_PLUGIN_ID && item.kind === 'plugin')
}

/** 磁盘上有没有这个插件；目录被删掉时宿主内存里可能还留着旧条目。 */
async function installedOnDisk(): Promise<boolean> {
  const root = pilotPluginsRoot()
  if (!root) return false
  try {
    await access(join(root, ASR_PLUGIN_ID, 'plugin.json'))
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
    const grant = asRecord(asRecord(parsed)[ASR_PLUGIN_ID])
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
 * 授权时手机端会一直看到旧状态，直到客户端重启。每次 status 前比一次磁盘，
 * 不一致才 reload——重读会评估签名、重建定时器、停掉已停用的进程，不该每帧都做。
 */
async function ensureFresh(pluginHost: AsrHost): Promise<AsrHostStatus> {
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

async function availability(pluginHost: AsrHost | null): Promise<AsrAvailability> {
  if (!pluginHost) {
    return availabilityOf({
      installed: false,
      enabled: false,
      granted: false,
      reason: 'no-host',
      hint: '电脑端还没准备好插件目录',
    })
  }
  // 先看磁盘：插件被删掉后宿主内存里的旧条目不能当成「装过」。
  if (!(await installedOnDisk())) {
    return availabilityOf({
      installed: false,
      enabled: false,
      granted: false,
      reason: 'missing',
      hint: `这台电脑没有安装插件 ${ASR_PLUGIN_ID}`,
    })
  }
  const status = await ensureFresh(pluginHost)
  const plugin = pluginOf(status)
  if (!plugin) {
    const invalid = status.invalid.find((item) => item.id === ASR_PLUGIN_ID)
    return availabilityOf({
      installed: true,
      enabled: false,
      granted: false,
      reason: 'invalid',
      hint: invalid ? `插件 ${ASR_PLUGIN_ID} 的 plugin.json 无效：${invalid.error}` : `插件 ${ASR_PLUGIN_ID} 没能加载`,
    })
  }
  if (!plugin.enabled) {
    return availabilityOf({
      installed: true,
      enabled: false,
      granted: false,
      reason: 'disabled',
      hint: `插件 ${ASR_PLUGIN_ID} 还没在电脑端启用`,
    })
  }
  if (!permissionAllows(plugin.granted, ASR_PERMISSION)) {
    return availabilityOf({
      installed: true,
      enabled: true,
      granted: false,
      reason: 'unauthorized',
      hint: `插件 ${ASR_PLUGIN_ID} 没有授予权限 ${ASR_PERMISSION}`,
    })
  }
  return availabilityOf({
    installed: true,
    enabled: true,
    granted: true,
    reason: 'ready',
    hint: '语音转写可用',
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

/** 转发一个已声明的 POST 路由；鉴权失败时抛出让手机端直接看到原因。 */
async function callAsr(
  pluginHost: AsrHost,
  phone: StoredPhone,
  route: 'stream' | 'finish',
  body: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const status = await ensureFresh(pluginHost)
  const plugin = pluginOf(status)
  if (!plugin) throw new Error('这台电脑还没有安装语音转写插件')
  if (!plugin.enabled) throw new Error('语音转写插件还没在电脑端启用')
  const declared = plugin.routes.find((item) => item.path === route && item.method === 'POST')
  if (!declared) throw new Error(`语音转写插件没有 ${route} 接口`)
  if (declared.permission && !permissionAllows(plugin.granted, declared.permission)) {
    throw new Error(`语音转写插件没有授予权限 ${declared.permission}`)
  }
  const limit = pluginHost.bodyLimit(await pluginHost.manifest(ASR_PLUGIN_ID))
  if (Buffer.byteLength(JSON.stringify(body), 'utf8') > limit) throw new Error('这一帧音频太大了')
  const result = await pluginHost.request(ASR_PLUGIN_ID, {
    route: { method: 'POST', path: route },
    session: phoneSession(phone, plugin.granted),
    body,
    query: {},
    token: null,
  })
  const payload = asRecord(result.body)
  if (result.status >= 400) {
    const message = typeof payload.error === 'string' && payload.error ? payload.error : `语音转写返回 ${result.status}`
    throw new Error(message)
  }
  return payload
}

export async function handleAsrRequest(
  host: CompanionServer,
  method: string,
  params: Record<string, unknown>,
  phone: StoredPhone,
  _access: AccessLevel = 'paired',
): Promise<unknown> {
  const pluginHost = host.pluginHost()
  switch (method) {
    case 'asr.status':
      return availability(pluginHost)
    case 'asr.chunk': {
      if (!pluginHost) throw new Error('电脑端还没准备好插件目录')
      const sessionId = requireString(params.sessionId, '录音会话', 80)
      const raw = typeof params.audio === 'string' ? params.audio : ''
      // 超限必须报错，不能让 requireString 静默截断：截掉的音频会在流里
      // 留一个洞，上游对断开的 PCM 往往直接回空文本，而手机端只看到「没识别
      // 出文字」——1.4.4 之前 64KB 分片就是这么丢掉整段录音的。
      if (raw.length > MAX_CHUNK_CHARS) {
        throw new Error(`这一帧音频太大（${raw.length} 字符，上限 ${MAX_CHUNK_CHARS}）`)
      }
      const audio = requireString(raw, '音频分片', MAX_CHUNK_CHARS)
      // 只放行 base64：手机端可能因为平台差异送来别的编码，早点拒绝比让
      // 插件把乱码送进 FunASR 更好排查。
      if (!/^[A-Za-z0-9+/=]+$/.test(audio)) throw new Error('音频分片的编码不对')
      return callAsr(pluginHost, phone, 'stream', { sessionId, audio })
    }
    case 'asr.finish': {
      if (!pluginHost) throw new Error('电脑端还没准备好插件目录')
      const sessionId = requireString(params.sessionId, '录音会话', 80)
      const rawWait = Number(params.waitMs)
      const waitMs = Number.isFinite(rawWait) ? Math.min(MAX_FINISH_WAIT_MS, Math.max(0, Math.round(rawWait))) : undefined
      return callAsr(pluginHost, phone, 'finish', waitMs === undefined ? { sessionId } : { sessionId, waitMs })
    }
    default:
      throw new Error(`不支持该操作 ${method}`)
  }
}
