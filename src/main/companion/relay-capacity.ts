import { net } from 'electron'
import {
  OFFICIAL_RELAY_URL,
  parseRelayCapacity,
  relayCapacityUrl,
  type RelayCapacity,
} from '../../shared/relay'

/**
 * 中继的「还能开多少条通道」。
 *
 * 数据来自中继自己的 `GET /capacity`（`pilot-connector/server.mjs`），那是唯一
 * 需要公开的一块运营数据：客户端要拿它显示空闲位数。桌面端不去猜、也不缓存成
 * 分钟级——用户点开「手机连接」时看到的就是此刻的值。
 *
 * 三条硬约束：
 *   - 只用 `net.fetch`（Chromium 网络栈，走系统代理），并带 AbortSignal 超时：
 *     中继挂掉时不能让界面等一个卡死的 TCP 连接；
 *   - 响应体限长，任何非 JSON 一律当「查不到」——自建的旧中继会把 `/capacity`
 *     落到站点首页，那是一个 HTML 文档；
 *   - 结果只在主进程里按地址缓存几秒，连点刷新不会把官方中继打成压力源。
 */

const TIMEOUT_MS = 5000
const MAX_BODY_BYTES = 4096
/** 同一地址的探测结果在这个窗口内复用：界面每 3 秒刷新一次状态，不该每次都发请求。 */
const CACHE_MS = 8000

interface CacheEntry {
  at: number
  value: RelayCapacity | null
}

const cache = new Map<string, CacheEntry>()

/** 清空缓存，供测试与「用户主动重查」使用。 */
export function clearRelayCapacityCache(): void {
  cache.clear()
}

/**
 * 探测一个中继的容量快照。
 *
 * `relayUrl` 为空时探测官方中继；传 `ws(s)://` 或 `http(s)://` 都可以。
 * 查不到（超时、非 2xx、形状不对、被代理拦截）返回 `null`，由界面显示
 * 「容量未知」，不会显示成 0 位空闲。
 */
export async function probeRelayCapacity(relayUrl?: string): Promise<RelayCapacity | null> {
  const target = relayCapacityUrl(relayUrl || OFFICIAL_RELAY_URL)
  if (!target) return null

  const cached = cache.get(target)
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.value

  const value = await fetchCapacity(target)
  cache.set(target, { at: Date.now(), value })
  return value
}

async function fetchCapacity(target: string): Promise<RelayCapacity | null> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
  try {
    const response = await net.fetch(target, {
      signal: controller.signal,
      headers: { accept: 'application/json', 'cache-control': 'no-cache' },
    })
    if (!response.ok) return null
    const announced = Number(response.headers.get('content-length') ?? '')
    if (Number.isFinite(announced) && announced > MAX_BODY_BYTES) return null
    const text = await response.text()
    if (text.length > MAX_BODY_BYTES) return null
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      return null
    }
    return parseRelayCapacity(parsed)
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}
