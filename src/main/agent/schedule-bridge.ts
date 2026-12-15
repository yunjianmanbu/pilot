import type { ScheduledTask, ScheduledTaskInput } from '../../shared/types'
import type { ScheduleTaskRequest, ScheduleTaskResult } from './tools'
import { matchSpecialistForTask, type DispatchCandidate } from './dispatch'

/** store 里定时任务相关的四个方法；单测用一个内存实现顶替。 */
export interface ScheduleTaskStore {
  scheduledTasks(sessionId: string): ScheduledTask[]
  addScheduledTask(sessionId: string, input: ScheduledTaskInput): Promise<ScheduledTask>
  updateScheduledTask(
    sessionId: string,
    taskId: string,
    input: Partial<ScheduledTaskInput> & { enabled?: boolean },
  ): Promise<ScheduledTask>
  removeScheduledTask(sessionId: string, taskId: string): Promise<void>
  /**
   * 派单匹配用的专员名单。单测的轻量实现可以不给，此时一律留在当前会话；
   * 真实的 Store 直接返回 `specialists()`。
   */
  specialists?(): DispatchCandidate[]
}

/** 把任务立刻送进目标会话的能力，由 runner 提供；不给时 dispatch 动作不可用。 */
export interface ScheduleDispatchHooks {
  sendToSession?(sessionId: string, content: string): Promise<void>
  /**
   * 一条任务真的进了某位专员的会话之后调一次：runner 用它写进派单历史。
   *
   * 只在「已送去」之后调，试错、匹配失败都不留痕，否则看板上会是一堆
   * 从没发生过的派单。写失败不影响派单本身，调用方自己 catch。
   */
  recordDispatch?(input: {
    specialistId: string
    sessionId: string
    targetName: string
    content: string
  }): Promise<void>
}

/**
 * 按完整 id 或唯一前缀找一条定时任务。schedule_task 的 list 只打印 8 位短 id，
 * 模型拿这 8 位就能改自己的任务，不必先回显一整行 UUID。前缀有歧义时返回
 * undefined 而不是猜一个。
 */
export function matchScheduledTask(
  tasks: ScheduledTask[],
  taskId: string,
): ScheduledTask | undefined {
  const key = taskId.trim()
  if (!key) return undefined
  const exact = tasks.find((task) => task.id === key)
  if (exact) return exact
  const prefixed = tasks.filter((task) => task.id.startsWith(key))
  return prefixed.length === 1 ? prefixed[0] : undefined
}

/**
 * 把 schedule_task 的四个动作接到本会话的定时任务上。每条任务都绑定
 * sessionId：到点后它是往这个会话里发一条普通用户消息，因此工作区、模型和
 * 审批策略都与用户手打的完全一致。
 *
 * 与渲染进程的「定时任务」面板共用同一份 store 校验，所以间隔下限、\"HH:mm\" 规范化
 * 这些规则两边不会漂移。
 */
export function createScheduleTaskBridge(
  store: ScheduleTaskStore,
  sessionId: string,
  onChange?: () => void,
  hooks?: ScheduleDispatchHooks,
): (request: ScheduleTaskRequest) => Promise<ScheduleTaskResult> {
  /** 当前可接活的专员；store 没提供这个能力时没有任何候选。 */
  const candidates = (): DispatchCandidate[] => store.specialists?.() ?? []

  /** 显式指定（id 或名字）优先，其次自动匹配；都不命中就留在当前会话。 */
  const resolveTarget = (
    content: string,
    specialistRef?: string,
    autoAssign?: boolean,
  ): { candidate?: DispatchCandidate; hits: string[] } => {
    const pool = candidates()
    const ref = typeof specialistRef === 'string' ? specialistRef.trim() : ''
    if (ref) {
      const found = pool.find((entry) => entry.id === ref || entry.name === ref)
      if (!found) throw new Error(`专员不存在：${ref}`)
      if (!found.sessionId) {
        throw new Error(`专员「${found.name}」还没有常驻会话，先给它建一个再派任务`)
      }
      return { candidate: found, hits: [found.name] }
    }
    if (autoAssign === false) return { hits: [] }
    const match = matchSpecialistForTask(content, pool)
    return match ? { candidate: match.specialist, hits: match.hits } : { hits: [] }
  }

  return async (request) => {
    const list = (): ScheduledTask[] => store.scheduledTasks(sessionId)
    if (request.action === 'list') return { tasks: list() }
    if (request.action === 'add') {
      const input: ScheduledTaskInput = { ...request.input }
      // 没指定专员就按内容匹配一次：命中就把任务直接落到那位专员的会话里，
      // 没命中保持现状（本会话自己干），不因为"没派出去"而报错。
      if (!input.specialistId) {
        const { candidate } = resolveTarget(input.content, undefined, input.autoAssignSpecialist)
        if (candidate) input.specialistId = candidate.id
      }
      const task = await store.addScheduledTask(sessionId, input)
      onChange?.()
      const owner = task.specialistId
        ? candidates().find((entry) => entry.id === task.specialistId)
        : undefined
      return {
        task,
        tasks: list(),
        ...(owner
          ? {
              dispatched: {
                sessionId: task.sessionId,
                specialistId: owner.id,
                specialistName: owner.name,
                assigned: true as const,
              },
            }
          : {}),
      }
    }
    if (request.action === 'dispatch') {
      if (!hooks?.sendToSession) throw new Error('当前上下文不能向其他会话派任务')
      const content = request.content.replace(/\s+/g, ' ').trim().slice(0, 4_000)
      if (!content) throw new Error('派给专员的任务内容不能为空')
      const { candidate } = resolveTarget(content, request.specialistId, request.autoAssign)
      if (!candidate) {
        // 没匹配到：不替用户选人，交回当前会话自己干。调用方据此不要重复发消息。
        return { tasks: list(), dispatched: { sessionId, assigned: false } }
      }
      await hooks.sendToSession(candidate.sessionId, content)
      // 只要真发出去了就留一条记录：用户在工作台旁边的看板能看到这条任务。
      // 记不下来不影响这一次派单，所以只吞掉错误，不让它改变返回值。
      if (hooks.recordDispatch) {
        try {
          await hooks.recordDispatch({
            specialistId: candidate.id,
            sessionId: candidate.sessionId,
            targetName: candidate.name,
            content,
          })
        } catch {
          // 忽略
        }
      }
      return {
        tasks: list(),
        dispatched: {
          sessionId: candidate.sessionId,
          specialistId: candidate.id,
          specialistName: candidate.name,
          assigned: true,
        },
      }
    }
    const match = matchScheduledTask(list(), request.taskId)
    if (!match) throw new Error(`定时任务不存在：${request.taskId}`)
    if (request.action === 'remove') {
      await store.removeScheduledTask(sessionId, match.id)
      onChange?.()
      return { removed: match.id, tasks: list() }
    }
    const task = await store.updateScheduledTask(sessionId, match.id, request.input)
    onChange?.()
    return { task, tasks: list() }
  }
}
