import type { CheckpointGranularity } from '../shared/types'

/**
 * 自动快照的触发策略。
 *
 * 快照本身已经做了增量（只写新内容）与复用，但「第一次扫描整个工作区」这一
 * 步在大工程上仍然是几十秒级：一次全量 walk + hash 与工具调用争同一块磁盘。
 * 因此给用户三个粒度：
 *
 * - `every-write`：每次运行前 + 每次 shell 前，回退最细，代价最高（原行为）。
 * - `per-run`：每轮只拍运行前那一次，长轮次里的多次 shell 不再重复扫描。
 * - `interval`：两次自动快照之间至少隔 N 分钟，间隔内直接跳过。
 *
 * `manual` / `prerestore` 不经过这里：手动创建由用户显式触发，回退前的安全
 * 快照是回退本身可撤销的前提，两者都不能被节流。
 */
export type AutoSnapshotTrigger = 'prompt' | 'shell'

export interface AutoSnapshotPolicy {
  /** 自动快照总开关；关闭后 runner 不再创建任何自动快照。 */
  enabled: boolean
  granularity: CheckpointGranularity
  /** `interval` 粒度下的最小间隔，单位分钟。 */
  intervalMinutes: number
  /** 「Shell 执行前创建回退点」开关；只在 `every-write` 粒度下参与判断。 */
  shellCheckpoint: boolean
}

export type AutoSnapshotVerdict =
  | { take: true }
  | {
      take: false
      reason: 'disabled' | 'shell-off' | 'per-run' | 'throttled'
      /** `throttled` 时距离下次可拍还剩多少毫秒，供提示文案使用。 */
      waitMs?: number
    }

const MIN_INTERVAL_MINUTES = 1
const MAX_INTERVAL_MINUTES = 240
const MINUTE_MS = 60_000

/** 读配置时的容错：未知取值按原行为（每次写操作前）处理。 */
export function normalizeCheckpointGranularity(value: unknown): CheckpointGranularity {
  return value === 'per-run' || value === 'interval' ? value : 'every-write'
}

export function clampIntervalMinutes(value: number): number {
  if (!Number.isFinite(value)) return MIN_INTERVAL_MINUTES
  return Math.min(MAX_INTERVAL_MINUTES, Math.max(MIN_INTERVAL_MINUTES, Math.round(value)))
}

/**
 * 判断这一次触发是否该真的拍快照。
 *
 * 只做纯判定，不读时间、不落状态：`lastAt` 由调用方给，因此同一份输入在任何
 * 时刻都能复现结论（测试与线上走同一条路径）。
 */
export function decideAutoSnapshot(
  policy: AutoSnapshotPolicy,
  trigger: AutoSnapshotTrigger,
  lastAt: number | null,
  now: number,
): AutoSnapshotVerdict {
  if (!policy.enabled) return { take: false, reason: 'disabled' }
  if (trigger === 'shell') {
    // per-run 的语义就是「一轮一次」：运行前已经拍过，shell 前不再拍。
    if (policy.granularity === 'per-run') return { take: false, reason: 'per-run' }
    if (policy.granularity === 'every-write' && !policy.shellCheckpoint) {
      return { take: false, reason: 'shell-off' }
    }
  }
  if (policy.granularity === 'interval' && lastAt !== null) {
    const gap = clampIntervalMinutes(policy.intervalMinutes) * MINUTE_MS
    const elapsed = now - lastAt
    if (elapsed < gap) return { take: false, reason: 'throttled', waitMs: gap - elapsed }
  }
  return { take: true }
}

/**
 * 已占用但还没拍完的触发点。
 *
 * 运行前快照是异步并行的，shell 前快照可能在同一轮里紧跟着到来：如果等磁盘
 * 写完才记账，两个触发点会同时看到「上一次是旧值」而各拍一次，`interval` 就
 * 白配了。所以决定要拍时立刻记账（预约），后续触发点看到的是这一刻。
 */
const reservations = new Map<string, number>()

export function reserveAutoSnapshot(workspaceKey: string, at: number): void {
  reservations.set(workspaceKey, at)
}

export function lastAutoSnapshotAt(workspaceKey: string): number | null {
  return reservations.get(workspaceKey) ?? null
}

/** 仅供测试：清空进程内节流表，模拟一次冷启动。 */
export function clearAutoSnapshotThrottle(): void {
  reservations.clear()
}
