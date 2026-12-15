// 专员的资源余量：它手上还剩几个能派活的槽位。
//
// 专员是控制面，不亲自执行。它唯一要盯的东西就是「还有多少资源」：
//   - 上限：专员记录里的 `maxParallel`，缺省 `SPECIALIST_PARALLEL_LIMIT` 条；
//   - 在跑：该专员的派单里，落点会话此刻真在跑的那几条；
//   - 排队：还没投出去、只登记了 `pending` 的那几条；
//   - 余量：`max(0, 上限 - 在跑 - 排队)`。余量为 0 时新指令不能硬塞，要告知用户
//     并把指令排进队列。
//
// 这里只有纯函数：会话跑没跑由调用方用 `isRunning` 注入（主进程是
// `store.isRunning`，测试里喂一个集合即可）。数字每次现算，不存盘——一轮 run
// 结束就会变，存下来一定和真实情况对不上。
import type { Specialist, SpecialistCapacity, SpecialistDispatch } from '../../shared/types'
import { MAX_SPECIALIST_PARALLEL } from '../store-schema'

/** 缺省并发槽位：两个执行会话同时跑，第三个起排队。 */
export const SPECIALIST_PARALLEL_LIMIT = 2

/** 一个专员的并发上限：记录里的值优先，缺省与越界都落回默认档。 */
export function specialistParallelLimit(specialist: Pick<Specialist, 'maxParallel'>): number {
  const raw = Number(specialist.maxParallel)
  if (!Number.isFinite(raw) || raw < 1) return SPECIALIST_PARALLEL_LIMIT
  return Math.min(MAX_SPECIALIST_PARALLEL, Math.round(raw))
}

export interface SpecialistCapacityInput {
  specialist: Pick<Specialist, 'maxParallel'>
  /** 该专员的派单记录（含已完成的历史，文件里只按会话现状判断占用）。 */
  dispatches: SpecialistDispatch[]
  /** 落点会话此刻是否在跑；主进程传 `store.isRunning`。 */
  isRunning: (sessionId: string) => boolean
  /** 本机此刻跑着的会话总数：只用于向用户解释「机器也在忙」，不参与判定。 */
  machineActiveRuns?: number
}

/**
 * 算一次余量。
 *
 * 占用按**会话**去重：同一条会话上派了两条任务时，它一次只跑一个，算两个占用
 * 会让专员过早以为满额。`pending` 的记录一律算排队，不计占用——它们还没落到
 * 任何会话上。
 */
export function specialistCapacity(input: SpecialistCapacityInput): SpecialistCapacity {
  const limit = specialistParallelLimit(input.specialist)
  const busySessions = new Set<string>()
  let queued = 0
  for (const dispatch of input.dispatches) {
    if (dispatch.pending) {
      queued += 1
      continue
    }
    if (!dispatch.sessionId) continue
    if (!input.isRunning(dispatch.sessionId)) continue
    busySessions.add(dispatch.sessionId)
  }
  const running = busySessions.size
  return {
    limit,
    running,
    queued,
    free: Math.max(0, limit - running - queued),
    ...(typeof input.machineActiveRuns === 'number'
      ? { machineActiveRuns: input.machineActiveRuns }
      : {}),
  }
}

/** 给用户看的一行余量说明：结论在前，数字在后。 */
export function describeSpecialistCapacity(capacity: SpecialistCapacity): string {
  const machine =
    typeof capacity.machineActiveRuns === 'number'
      ? `；本机此刻跑着 ${capacity.machineActiveRuns} 条会话`
      : ''
  if (capacity.free > 0) {
    return `余量 ${capacity.free}/${capacity.limit}（在跑 ${capacity.running}，排队 ${capacity.queued}）${machine}`
  }
  return `没有余量（上限 ${capacity.limit}，在跑 ${capacity.running}，排队 ${capacity.queued}）${machine}`
}
