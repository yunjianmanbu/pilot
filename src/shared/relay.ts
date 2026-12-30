const MAX_RELAY_URL_LENGTH = 500
// `#k=id:secret`. The id lets one device be revoked without touching the rest;
// the secret is what the relay actually checks.
const ACCESS_CODE_RE = /^[A-Za-z0-9_-]{1,32}:[A-Za-z0-9_-]{16,128}$/

export interface RelayEndpoint {
  /** Canonical `ws(s)://host/path` without the admission fragment. */
  url: string
  /** Admission code from `#k=`, or `''` when the connector is open. */
  access: string
}

/**
 * Split a connection string into its endpoint and admission code.
 *
 * The whole thing is what the connector installer prints in one line:
 * `wss://relay.example.com/c/9f3a…#k=home:7d1c…`. The fragment carries the L1
 * admission code, so it is *not* dropped any more — but only the exact `k=`
 * form is accepted; any other fragment still means "not a relay address".
 *
 * Returns `{ url: '', access: '' }` for an empty value (LAN-only mode) and
 * `null` when the value is not a usable endpoint.
 */
export function parseRelayEndpoint(value: unknown): RelayEndpoint | null {
  if (value === null || value === undefined) return { url: '', access: '' }
  const text = String(value).trim()
  if (!text) return { url: '', access: '' }
  if (text.length > MAX_RELAY_URL_LENGTH) return null

  let url: URL
  try {
    url = new URL(text)
  } catch {
    return null
  }
  if (url.protocol !== 'wss:' && url.protocol !== 'ws:') return null
  if (!url.hostname) return null
  // Real credentials (userinfo) stay rejected: they would end up in logs and
  // error messages, and the relay has no use for them.
  if (url.username || url.password) return null

  const fragment = url.hash.replace(/^#/, '')
  let access = ''
  if (fragment) {
    if (!fragment.startsWith('k=')) return null
    access = fragment.slice(2)
    if (!ACCESS_CODE_RE.test(access)) return null
  }
  url.hash = ''
  return { url: url.toString(), access }
}

/**
 * Normalize a self-hosted Pilot Link relay address, keeping its admission code.
 *
 * Returns:
 *   - `''` for an empty value (LAN-only mode),
 *   - a canonical `ws://` / `wss://` URL, plus `#k=<code>` when one is present,
 *   - `null` when the value is not a usable relay endpoint.
 */
export function normalizeRelayUrl(value: unknown): string | null {
  const endpoint = parseRelayEndpoint(value)
  if (!endpoint) return null
  if (!endpoint.url) return ''
  return endpoint.access ? `${endpoint.url}#k=${endpoint.access}` : endpoint.url
}

/** Endpoint and code of a stored connection string. */
export function splitRelayUrl(value: unknown): RelayEndpoint {
  return parseRelayEndpoint(value) ?? { url: '', access: '' }
}

/**
 * What may be shown in the UI and copied into a screenshot: the endpoint only.
 * The admission code stays in settings.
 */
export function maskRelayUrl(value: unknown): string {
  return splitRelayUrl(value).url
}

/**
 * 官方公共中继：内置在可选列表里，用户不必先自建一台服务器就能跨网络配对。
 *
 * 它和其他自建中继跑的是同一份 `pilot-connector/server.mjs`，同样只按房间转发
 * 端到端加密的密文帧，不保存会话、拿不到 API Key；区别只是运维由项目方承担。
 * 地址写死在这里（而不是让用户手填一个域名），是因为「官方」必须有一个唯一的
 * 可信来源：设置里存的仍是普通 `wss://` 字符串，随时可以换回自建或局域网。
 */
export const OFFICIAL_RELAY_URL = 'wss://pilot.medpilot.cc/connector'

/** 中继公开的容量快照地址，只回答「还能开多少条通道」。 */
export function relayCapacityUrl(relayUrl: unknown): string | null {
  const { url } = splitRelayUrl(relayUrl)
  if (!url) return null
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return null
  }
  // `ws://` → `http://`、`wss://` → `https://`：容量是普通 HTTP 请求，不是 WS 帧。
  parsed.protocol = parsed.protocol === 'wss:' ? 'https:' : 'http:'
  // 中继的 WS 路径（`/connector`、`/c/<id>`）与容量端点无关，nginx 把
  // `/capacity` 挂在站点根上，所以这里只保留 origin。
  parsed.pathname = '/capacity'
  parsed.search = ''
  parsed.hash = ''
  return parsed.toString()
}

/** 某个已保存的中继地址是不是官方中继（忽略准入码）。 */
export function isOfficialRelay(relayUrl: unknown): boolean {
  return splitRelayUrl(relayUrl).url === OFFICIAL_RELAY_URL
}

/** 中继 `/capacity` 的一次快照。`free` 是「还能再开多少条通道」。 */
export interface RelayCapacity {
  free: number
  total: number
  used: number
  /** 探测时刻（ISO），界面用它显示「x 秒前」。 */
  checkedAt: string
}

/**
 * 校验中继返回的容量快照。
 *
 * 自建中继可能还没升级、或者服务器把 `/capacity` 交给了站点首页（返回 HTML），
 * 这些都应被当成「查不到」而不是「0 位空闲」——后者会让用户以为中继满了。
 * 三个数字必须自洽（`used + free = total`，`total > 0`）才接受。
 */
export function parseRelayCapacity(value: unknown, checkedAt = new Date().toISOString()): RelayCapacity | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as Record<string, unknown>
  if (raw.ok === false) return null
  const total = Number(raw.maxRooms)
  const used = Number(raw.rooms)
  const free = Number(raw.free)
  if (!Number.isFinite(total) || !Number.isFinite(used) || !Number.isFinite(free)) return null
  if (total <= 0 || total > 1_000_000) return null
  if (used < 0 || free < 0) return null
  if (used + free !== total) return null
  return { free, total, used, checkedAt }
}

/**
 * 中继器上三类通道各自的 WebSocket 路径（与 pilot-connector/server.mjs 默认值一致）。
 * 房间通道就是用户在设置里填的 relayUrl（WS_PATH），这里只列出后两条独立通道。
 */
export const DESKTOP_CHANNEL_PATH = '/desktop'
export const TUNNEL_CHANNEL_PATH = '/tunnel'

export type RelayLane = 'relay' | 'desktop' | 'tunnel'

/**
 * 把「房间通道的中继地址」换算成某条独立通道的地址。
 *
 * 远程桌面与内网穿透不再借用手机的房间通道（WS_PATH），各自走 /desktop 与
 * /tunnel；路径本身换掉，查询串与准入码片段都不保留（准入码走握手帧）。
 * 地址解析不了就返回空串，由调用方决定回退。
 */
export function relayLaneUrl(value: unknown, lane: RelayLane): string {
  const { url } = splitRelayUrl(value)
  if (!url) return ''
  if (lane === 'relay') return url
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return ''
  }
  parsed.pathname = lane === 'desktop' ? DESKTOP_CHANNEL_PATH : TUNNEL_CHANNEL_PATH
  parsed.search = ''
  parsed.hash = ''
  return parsed.toString()
}

/** Download locations for the self-hosted connector packages. */
export const RELAY_DOWNLOADS = {
  version: '0.7.2',
  linux: 'https://download.medpilot.cc/pilot/connector/pilot-connector-0.7.2-linux.tar.gz',
  windows: 'https://download.medpilot.cc/pilot/connector/pilot-connector-0.7.2-windows.zip',
  installScript: 'https://download.medpilot.cc/pilot/connector/install.sh',
} as const
