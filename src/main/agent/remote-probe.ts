// 远程派单前的只读探测：对端版本、会话模型是否真能调、有几个工作区。
//
// 以前 `remote_pilot` 直接把 `chat.send` 发出去，对端没配模型 key 时活发不进去，
// 用户只看到「派了但没发出去」。派前先问一次 `host.probe`，结果按主机缓存 60 秒，
// 避免每次派单都去问一遍。旧对端不认识这个方法时请求会报错，这里当作「探测失败」
// 返回 null：派单照常，不因为探测把路挡死。
//
// 解析是纯函数，测试不用起网络。
// 本文件里的纯函数没有副作用；缓存的状态只放在 `RemoteProbeCache` 实例里。

/** 同一台主机的探测结果缓存多久（毫秒）。 */
export const REMOTE_PROBE_TTL_MS = 60_000

/** 一次成功探测读到的信息。字段都可能缺失：对端回了什么就记什么。 */
export interface RemoteHostProbe {
  /** 对端版本号，例如 `2.4.1-dev.202612161732`。 */
  appVersion: string
  /** 会话模型是否配好（`null` 表示对端没给出这一项）。 */
  modelConfigured: boolean | null
  /** 会话模型名，仅用于展示。 */
  modelName: string
  /** 对端工作区数（`null` 表示对端没给出这一项）。 */
  workspaces: number | null
  /** 对端工作区名字（对端没报时为空数组）：能看出哪台有哪个仓库。 */
  workspaceNames: string[]
}

/** 工作区名字最多带多少个：目录只用于辨认，不追求列完。 */
export const MAX_PROBE_WORKSPACE_NAMES = 16

/**
 * `host.probe` 的回包 → 探测结果。
 *
 * 老版本对端的回包既没有 `appVersion` 也没有 `modelConfigured`（例如中继只回了
 * `{ ok: true }`），这两种信息都没有就按探测失败返回 null，调用方据此降级为
 * 「未知，不拦」。
 */
export function parseHostProbe(raw: unknown): RemoteHostProbe | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const value = raw as Record<string, unknown>
  const appVersion = typeof value['appVersion'] === 'string' ? value['appVersion'].trim() : ''
  const configured = value['modelConfigured']
  const modelConfigured = configured === true ? true : configured === false ? false : null
  if (appVersion === '' && modelConfigured === null) return null
  const modelName = typeof value['modelName'] === 'string' ? value['modelName'].trim() : ''
  const count = value['workspaces']
  const workspaces =
    typeof count === 'number' && Number.isFinite(count) && count >= 0 ? Math.floor(count) : null
  const namesRaw = value['workspaceNames']
  const workspaceNames = Array.isArray(namesRaw)
    ? namesRaw
        .filter((item): item is string => typeof item === 'string')
        .map((item) => item.trim())
        .filter(Boolean)
        .slice(0, MAX_PROBE_WORKSPACE_NAMES)
    : []
  return { appVersion, modelConfigured, modelName, workspaces, workspaceNames }
}

/** 一句人能看懂的探测摘要，例如「对端版本 2.4.1，3 个工作区，会话模型 deepseek-chat」。 */
export function describeHostProbe(probe: RemoteHostProbe): string {
  const parts: string[] = []
  if (probe.appVersion) parts.push(`对端版本 ${probe.appVersion}`)
  if (probe.workspaces !== null) {
    const names =
      probe.workspaceNames.length > 0 ? `（${probe.workspaceNames.join('、')}）` : ''
    parts.push(`${probe.workspaces} 个工作区${names}`)
  } else if (probe.workspaceNames.length > 0) {
    parts.push(`工作区 ${probe.workspaceNames.join('、')}`)
  }
  if (probe.modelConfigured === true) parts.push(`会话模型 ${probe.modelName || '(已配置)'}`)
  return parts.join('，')
}

/** 转发一次远程通道请求的最小形状：就是 `RemotePilotHost.request` 的子集。 */
export type RemoteProbeRequest = (
  hostId: string,
  method: string,
  params?: Record<string, unknown>,
) => Promise<unknown>

interface ProbeEntry {
  at: number
  probe: RemoteHostProbe | null
}

/**
 * 按主机缓存探测结果：60 秒内同一台主机只问一次。
 *
 * 失败也缓存（记为 null）：旧对端不支持 `host.probe` 时每次都去问只会让派单
 * 多等一轮往返。`now` 由调用方注入，测试里不必等真实时钟。
 */
export class RemoteProbeCache {
  private readonly entries = new Map<string, ProbeEntry>()

  constructor(private readonly ttlMs: number = REMOTE_PROBE_TTL_MS) {}

  async probe(
    request: RemoteProbeRequest,
    hostId: string,
    now: number = Date.now(),
  ): Promise<RemoteHostProbe | null> {
    const hit = this.entries.get(hostId)
    if (hit && Math.abs(now - hit.at) < this.ttlMs) return hit.probe
    let probe: RemoteHostProbe | null = null
    try {
      probe = parseHostProbe(await request(hostId, 'host.probe', {}))
    } catch {
      // 旧对端没有这个方法、或这一轮网络不通：不阻断派单，按「未知」处理。
      probe = null
    }
    this.entries.set(hostId, { at: now, probe })
    return probe
  }

  clear(): void {
    this.entries.clear()
  }
}
