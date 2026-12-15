// 配对记录的闲置过期：判定、移除，以及「为什么被移除」的墓碑。
//
// 记录一删，后续 `hello` 就只剩一句「配对已失效」：用户分不清是「闲置 7 天被
// 自动清掉」「在电脑上手动解除了」还是「这台设备从来没配过」。所以移除时留一条
// 短期墓碑（`CompanionState.expiredPhones`），下次连接命中它就按它把原因和时间
// 说出来；重新配对成功时清掉，避免新记录被旧结论误导。
import { PAIR_EXPIRY_MS } from './constants'
import type { CompanionState, ExpiredPhone, StoredPhone } from './types'

/** 墓碑留 30 天：够覆盖「下次想起来再连」的间隔，又不让状态文件无限长。 */
export const EXPIRED_MEMORY_MS = 30 * 24 * 60 * 60 * 1000
/** 最多记 8 条：再多对排查没有帮助，只会把状态文件撑大。 */
export const EXPIRED_MEMORY_MAX = 8

/** 文案里统一用这个兜底名，避免出现「「」」。 */
const FALLBACK_NAME = '这台设备'

/** 记录是否已闲置超过期限。时间解析不出来时按「没过期」处理，宁可多问一次。 */
export function idleExpired(phone: StoredPhone, now = Date.now()): boolean {
  const last = new Date(phone.lastSeen ?? phone.pairedAt).getTime()
  if (!Number.isFinite(last)) return false
  return now - last > PAIR_EXPIRY_MS
}

export function rememberExpired(
  state: CompanionState,
  phoneId: string,
  phone: StoredPhone,
  expiredAt = new Date().toISOString(),
  now = Date.now(),
): void {
  const table = state.expiredPhones ?? (state.expiredPhones = {})
  table[phoneId] = {
    name: phone.name || FALLBACK_NAME,
    lastSeen: phone.lastSeen ?? null,
    expiredAt,
    reason: 'idle',
  }
  pruneExpired(state, now)
}

/** 重新配对成功、或记录被手动解除时调用：旧的过期结论不该继续挂着。 */
export function forgetExpired(state: CompanionState, phoneId: string): void {
  if (state.expiredPhones) delete state.expiredPhones[phoneId]
}

export function expiredOf(state: CompanionState, phoneId: string): ExpiredPhone | undefined {
  return state.expiredPhones?.[phoneId]
}

/** 发给正在连接的设备：它刚被判为闲置过期。 */
export function idleExpiredMessage(name: string): string {
  return `「${name || FALLBACK_NAME}」已超过 7 天未连接，配对记录已从这台电脑移除；需要时请重新扫码配对。`
}

/** 记录早已删掉、只剩墓碑时发给它：原因和时间都说出来。 */
export function expiredReconnectMessage(record: ExpiredPhone): string {
  const day = record.expiredAt.slice(0, 10)
  return `「${record.name}」的配对记录因超过 7 天未连接，已于 ${day} 从这台电脑移除，请重新扫码配对`
}

/** 电脑桌面上的提示：删记录这件事不能静默发生。 */
export function lostPairNotice(name: string): string {
  return `「${name || FALLBACK_NAME}」超过 7 天没有连接，配对记录已自动移除；需要时在手机上重新扫码配对。`
}

/** 读盘白名单：形状不完整的条目一律丢掉，别让坏状态影响握手。 */
export function readExpiredPhones(raw: unknown): Record<string, ExpiredPhone> {
  if (!raw || typeof raw !== 'object') return {}
  const out: Record<string, ExpiredPhone> = {}
  for (const [phoneId, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== 'object') continue
    const record = value as Record<string, unknown>
    const expiredAt = typeof record['expiredAt'] === 'string' ? record['expiredAt'] : ''
    if (!expiredAt || !Number.isFinite(new Date(expiredAt).getTime())) continue
    const name = typeof record['name'] === 'string' && record['name'] ? record['name'] : FALLBACK_NAME
    const lastSeen = typeof record['lastSeen'] === 'string' ? record['lastSeen'] : null
    out[phoneId] = { name, lastSeen, expiredAt, reason: 'idle' }
  }
  return out
}

/**
 * 给界面看的已移除记录：由近到远，只含「谁、什么时候、为什么」，没有凭据。
 * 设备从列表里消失后，这是唯一能回答「它怎么没了」的地方。
 */
export function expiredList(state: CompanionState): Array<{
  phoneId: string
  name: string
  lastSeen: string | null
  expiredAt: string
  reason: 'idle'
}> {
  const table = state.expiredPhones
  if (!table) return []
  const now = Date.now()
  return Object.entries(table)
    .filter(([, record]) => {
      const at = new Date(record.expiredAt).getTime()
      return Number.isFinite(at) && now - at <= EXPIRED_MEMORY_MS
    })
    .sort((left, right) => right[1].expiredAt.localeCompare(left[1].expiredAt))
    .map(([phoneId, record]) => ({ phoneId, ...record }))
}

function pruneExpired(state: CompanionState, now: number): void {
  const table = state.expiredPhones
  if (!table) return
  const kept = Object.entries(table)
    .filter(([, record]) => {
      const at = new Date(record.expiredAt).getTime()
      return Number.isFinite(at) && now - at <= EXPIRED_MEMORY_MS
    })
    .sort((left, right) => right[1].expiredAt.localeCompare(left[1].expiredAt))
    .slice(0, EXPIRED_MEMORY_MAX)
  state.expiredPhones = Object.fromEntries(kept)
}
