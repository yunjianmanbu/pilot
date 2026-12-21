/**
 * 远程执行机自报的资源，以及「这机器还能不能再接活」的判定。
 *
 * 放在 shared 是因为同一个判断有两个消费者：主进程挑机器（`agent/remote-dispatch.ts`）
 * 与界面显示「忙 / 空闲」（侧栏的远程主机组）。两边阈值只能有一份——界面说
 * 「空闲」而调度却按「忙」降权，用户永远不知道该信哪个。
 *
 * 这里全是纯函数，不碰 IO，`now` 只为测试注入。
 */
import type { RemoteHostLoad } from './types'
import { describeLoadProfile } from './host-profile'

/** 对方同时跑着的会话到达这个数：派过去只是排队。 */
export const REMOTE_BUSY_ACTIVE_RUNS = 3

/** 对方排着的消息到达这个数：已经有活在等。 */
export const REMOTE_BUSY_QUEUED_MESSAGES = 2

/** 比忙更重的一档：派过去基本就是丢掉一个下午。 */
export const REMOTE_OVERLOADED_ACTIVE_RUNS = 6

export const REMOTE_OVERLOADED_QUEUED_MESSAGES = 5

/** CPU 占用到这个百分比算满载；超过 95% 算超载。 */
export const REMOTE_HOT_CPU_PERCENT = 85

export const REMOTE_CRITICAL_CPU_PERCENT = 95

/** 内存可用低于这个比例算吃紧。 */
export const REMOTE_TIGHT_MEMORY_RATIO = 0.1

/** 工作区磁盘已用超过这个比例算吃紧。 */
export const REMOTE_FULL_DISK_RATIO = 0.95

/**
 * 资源快照的有效期。
 *
 * 远程自报每分钟一次，给到 5 分钟：短暂的中继抖动不应该让一台好好的机器
 * 失去全部权重；更旧的数字已经没有参考意义（上次报「空闲」之后它可能已经
 * 接了三个任务）。
 */
export const REMOTE_LOAD_STALE_MS = 5 * 60_000

/** 一台远程机器当前的力气，供打分与说明使用。 */
export interface HostPressure {
  /** unknown = 没有快照；stale = 有快照但过期，两者都不参与打分。 */
  level: 'free' | 'normal' | 'busy' | 'overloaded' | 'unknown' | 'stale'
  /** 为什么是这个档位，用中文写清楚，可直接进 `why`。 */
  notes: string[]
}

function ratio(used: number | null, total: number | null): number | null {
  if (used === null || total === null || total <= 0) return null
  return used / total
}

/** 把对端自报的资源翻译成「能不能再派活」。纯函数，`now` 只为测试注入。 */
export function hostPressure(
  load: RemoteHostLoad | undefined,
  now: number = Date.now(),
): HostPressure {
  if (!load) return { level: 'unknown', notes: ['对方还没上报资源'] }
  const sampled = Date.parse(load.sampledAt)
  if (!Number.isFinite(sampled) || now - sampled > REMOTE_LOAD_STALE_MS) {
    return { level: 'stale', notes: ['资源上报已过期'] }
  }

  const notes: string[] = []
  const cpu = load.resource?.cpuPercent ?? null
  const memoryRatio = ratio(
    load.resource?.memoryUsedBytes ?? null,
    load.resource?.memoryTotalBytes ?? null,
  )
  const diskRatio = ratio(
    load.resource?.diskUsedBytes ?? null,
    load.resource?.diskTotalBytes ?? null,
  )

  let level: HostPressure['level'] = 'normal'
  const overloaded =
    load.activeRuns >= REMOTE_OVERLOADED_ACTIVE_RUNS ||
    load.queuedMessages >= REMOTE_OVERLOADED_QUEUED_MESSAGES ||
    (cpu !== null && cpu >= REMOTE_CRITICAL_CPU_PERCENT)
  const busy =
    load.activeRuns >= REMOTE_BUSY_ACTIVE_RUNS ||
    load.queuedMessages >= REMOTE_BUSY_QUEUED_MESSAGES ||
    (cpu !== null && cpu >= REMOTE_HOT_CPU_PERCENT) ||
    (memoryRatio !== null && memoryRatio >= 1 - REMOTE_TIGHT_MEMORY_RATIO) ||
    (diskRatio !== null && diskRatio >= REMOTE_FULL_DISK_RATIO)

  if (overloaded) level = 'overloaded'
  else if (busy) level = 'busy'
  else if (load.activeRuns === 0 && load.queuedMessages === 0) level = 'free'

  if (level === 'free') notes.push('空闲')
  if (level === 'busy' || level === 'overloaded') {
    notes.push(`对方也在忙（运行 ${load.activeRuns} 个会话、排队 ${load.queuedMessages} 条）`)
  }
  if (cpu !== null && cpu >= REMOTE_HOT_CPU_PERCENT) notes.push(`CPU ${Math.round(cpu)}%`)
  if (memoryRatio !== null && memoryRatio >= 1 - REMOTE_TIGHT_MEMORY_RATIO) {
    notes.push('内存吃紧')
  }
  if (diskRatio !== null && diskRatio >= REMOTE_FULL_DISK_RATIO) notes.push('磁盘快满')
  return { level, notes }
}

/** 字节数 → 「6.2 GB」；取不到时返回 null，不用 0 冒充。 */
export function gb(bytes: number | null | undefined): string | null {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return null
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`
}

/**
 * 这份资源快照能不能拿来做调度判断：没上报或已过期都不算可信。
 *
 * 与 `hostPressure` 同一口径——它说不参与打分的那两档（unknown / stale），
 * 这里就返回 false，派单回执据此提醒「数字可能已过时」。
 */
export function hostLoadTrusted(
  load: RemoteHostLoad | undefined,
  now: number = Date.now(),
): boolean {
  const level = hostPressure(load, now).level
  return level !== 'unknown' && level !== 'stale'
}

/** 给模型/日志看的一行资源描述。没上报、过期、有数字三种情况各说各的。 */
export function describeHostLoad(
  load: RemoteHostLoad | undefined,
  now: number = Date.now(),
): string {
  const pressure = hostPressure(load, now)
  if (!load) return '资源：还没上报'
  const sampled = Date.parse(load.sampledAt)
  const age = Number.isFinite(sampled) ? Math.max(0, Math.round((now - sampled) / 1000)) : null
  const ageText =
    age === null ? '时间未知' : age < 90 ? `${age} 秒前上报` : `${Math.round(age / 60)} 分钟前上报`
  if (pressure.level === 'stale') return `资源：${ageText}（已过期，不参与挑机器）`

  const parts = [
    `运行 ${load.activeRuns} 个会话、排队 ${load.queuedMessages} 条（共 ${load.sessions} 条）`,
  ]
  const cpu = load.resource?.cpuPercent ?? null
  if (cpu !== null) parts.push(`CPU ${Math.round(cpu)}%`)
  const used = load.resource?.memoryUsedBytes ?? null
  const total = load.resource?.memoryTotalBytes ?? null
  const free = used !== null && total !== null ? gb(total - used) : null
  if (free) parts.push(`内存可用 ${free}`)
  const diskFree =
    load.resource?.diskUsedBytes !== null &&
    load.resource?.diskUsedBytes !== undefined &&
    load.resource?.diskTotalBytes !== null &&
    load.resource?.diskTotalBytes !== undefined
      ? gb(load.resource.diskTotalBytes - load.resource.diskUsedBytes)
      : null
  if (diskFree) parts.push(`磁盘可用 ${diskFree}`)
  const profile = describeLoadProfile(load)
  return `资源：${parts.join('；')}；${ageText}${profile ? `；环境：${profile}` : ''}`
}
