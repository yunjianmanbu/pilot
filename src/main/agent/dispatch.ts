// 派单匹配：把一句任务描述对到最合适的那一个专员。
//
// 匹配部分（matchSpecialistForTask / normalizeDispatchText / dispatchScore）是纯函数，
// 不读 store、不碰磁盘，所以能在测试里直接喂一组候选。
// 这个文件里唯一会动状态的是 deliverTask：它把「给谁」「什么时候」换成一次
// 立即发送或一条定时任务，但给谁打分、时间怎么校验仍交给下面两个纯函数与
// schedule_task 的桥，不在这里另写一套规则。
//
// 匹配只认三样东西：专员记录里的业务词（`keywords`）、专员的 `name`，以及
// 「这个专员有没有常驻会话」——没有会话的专员接不了活，再像也不派。
//
// 打平就不派：两个专员同样匹配时替用户选一个，比让当前会话自己干更容易错。

import type { Specialist } from '../../shared/types'
import type { ScheduleTaskRequest, ScheduleTaskResult } from './tools'

/** 派单候选：只要匹配与会话落点需要的那几个字段，测试构造起来不用造整条记录。 */
export interface DispatchCandidate {
  id: string
  name: string
  keywords?: string[]
  /** 常驻会话；空串表示还没绑定，接不了活。 */
  sessionId: string
}

export interface DispatchMatch {
  specialist: DispatchCandidate
  score: number
  /** 命中的词，用来向用户解释「为什么派给他」。 */
  hits: string[]
}

/** 命中一个业务词的底分；词越长越具体，再给 1-4 分。 */
const KEYWORD_BASE = 4
/** 直接叫出专员名字是最强信号，压过任何单个业务词。 */
const NAME_SCORE = 6
/** 低于这个分就当作「没有匹配」，交回当前会话自己干。 */
const MIN_SCORE = 4

/** 去掉空白与标点再比：用户写成「支付，对账」与「支付对账」应该是同一件事。 */
export function normalizeDispatchText(text: string): string {
  return text.toLowerCase().replace(/[\s,，。；;:：、!！?？()（）[\]【】"'“”‘’]/g, '')
}

/** 单词打分：命中的词越多分越高，同时报告命中了哪些词。 */
export function dispatchScore(
  text: string,
  candidate: DispatchCandidate,
): { score: number; hits: string[] } {
  const hay = normalizeDispatchText(text)
  let score = 0
  const hits: string[] = []
  for (const raw of candidate.keywords ?? []) {
    const word = normalizeDispatchText(raw)
    // 单字词几乎必然误中（「改」「看」），要求至少两个字。
    if (word.length < 2 || !hay.includes(word)) continue
    score += KEYWORD_BASE + Math.min(word.length, 4)
    hits.push(raw)
  }
  const name = normalizeDispatchText(candidate.name)
  if (name.length >= 2 && hay.includes(name)) {
    score += NAME_SCORE
    hits.push(candidate.name)
  }
  return { score, hits }
}

/**
 * 选出唯一最匹配的专员。
 *
 * 返回 undefined 的三种情况都是「别替用户决定」：一个都没命中、全员没有常驻
 * 会话、最高分并列。调用方据此留在当前会话执行。
 */
export function matchSpecialistForTask(
  text: string,
  candidates: readonly DispatchCandidate[],
): DispatchMatch | undefined {
  const usable = candidates.filter((candidate) => candidate.sessionId !== '')
  const scored = usable
    .map((candidate) => ({ specialist: candidate, ...dispatchScore(text, candidate) }))
    .filter((entry) => entry.score >= MIN_SCORE)
    .sort((a, b) => b.score - a.score)
  const first = scored[0]
  if (!first) return undefined
  const second = scored[1]
  if (second && second.score === first.score) return undefined
  return first
}

/** 把一条完整专员记录缩成派单候选，省得每个调用方各写一遍映射。 */
export function toDispatchCandidate(specialist: Specialist): DispatchCandidate {
  return {
    id: specialist.id,
    name: specialist.name,
    ...(specialist.keywords ? { keywords: specialist.keywords } : {}),
    sessionId: specialist.sessionId,
  }
}

/** 一次派发请求：谁、哪条会话、什么内容、什么时候。 */
export interface DeliverTaskRequest {
  /** 目标专员 id 或名字；省略就按内容自动匹配，匹配不到留在当前会话。 */
  specialistId?: string
  /** 发起这次任务的会话：立即执行与「没匹配到就自己干」都落在它上面。 */
  sessionId: string
  content: string
  /** 本地 "YYYY-MM-DDTHH:mm" 或 ISO 串；给了就建成一次性的定时任务。 */
  at?: string
}

export interface DeliverTaskResult {
  /** now = 已经发进某条会话；scheduled = 已排进定时任务，到点才发。 */
  mode: 'now' | 'scheduled'
  /** 任务真正落到的会话。 */
  sessionId: string
  /** 是否交给了某位专员；false 表示留在发起会话自己干。 */
  assigned: boolean
  specialistId?: string
  specialistName?: string
  taskId?: string
  /** scheduled 时的下一次触发时间（ISO）。 */
  nextRunAt?: string
  /** 没有可派的专员，已交回发起会话。 */
  fallback?: 'current-session'
}

/** 交付时依赖的两件事，由调用方（runner）注入，测试里可以整套替换。 */
export interface DeliverDeps {
  /**
   * 与 schedule_task 同一个桥：时间格式、最小间隔、专员是否存在、专员有没有
   * 常驻会话，全部由它校验，这里不复制第二套规则。
   *
   * 不叫 `schedule`：那个名字在 `src/main/background.ts` 指「把一条工作排进副线
   * 队列」，必须带 whenIdle/timeoutMs；这里只是工具的桥，两者同名会让源码契约
   * 检查（tests/background-isolation.test.ts）把这条调用误判成漏了那两项。
   */
  scheduleTask(request: ScheduleTaskRequest): Promise<ScheduleTaskResult>
  /** 立刻把内容送进某条会话；真实实现是 runner.sendMessage(id, content, 'queue')。 */
  sendToSession(sessionId: string, content: string): Promise<void>
}

/** 与 runner 里队列的内容上限一致，超出的部分截掉而不是整条拒绝。 */
export const MAX_DELIVERED_CONTENT = 4_000

/**
 * 交付一条任务：有 `at` 就排成一次性定时任务，没有就立刻执行。
 *
 * 「立刻」的落点规则：命中专员就发进它的常驻会话；没命中就在发起会话自己干
 * （`fallback: 'current-session'`），不替用户选人、也不停下来问。
 */
export async function deliverTask(
  request: DeliverTaskRequest,
  deps: DeliverDeps,
): Promise<DeliverTaskResult> {
  const sessionId = request.sessionId.trim()
  if (!sessionId) {
    throw new Error('缺少会话 id：任务要挂在一条会话上，到点才知道往哪里发')
  }
  const content = request.content.replace(/\s+/g, ' ').trim().slice(0, MAX_DELIVERED_CONTENT)
  if (!content) throw new Error('任务内容不能为空')
  const specialistId = request.specialistId?.trim() ?? ''
  const at = request.at?.trim() ?? ''

  if (at) {
    // add 分支负责全部校验：runAt 能否解析、专员存不存在、专员有没有会话。
    const result = await deps.scheduleTask({
      action: 'add',
      input: {
        kind: 'once',
        content,
        runAt: at,
        ...(specialistId ? { specialistId } : {}),
      },
    })
    const task = result.task
    if (!task) throw new Error('定时任务创建失败：store 没有返回任务')
    return {
      mode: 'scheduled',
      sessionId: task.sessionId,
      assigned: result.dispatched?.assigned === true,
      ...(task.specialistId ? { specialistId: task.specialistId } : {}),
      ...(result.dispatched?.specialistName
        ? { specialistName: result.dispatched.specialistName }
        : {}),
      taskId: task.id,
      nextRunAt: task.nextRunAt,
    }
  }

  const result = await deps.scheduleTask({
    action: 'dispatch',
    content,
    ...(specialistId ? { specialistId } : {}),
  })
  const dispatched = result.dispatched
  if (dispatched?.assigned) {
    // dispatch 动作内部已经调用 hooks.sendToSession 把消息发进目标会话了；
    // 这里再发一次就是同一个任务跑两遍，所以只回执落点。
    return {
      mode: 'now',
      sessionId: dispatched.sessionId,
      assigned: true,
      ...(dispatched.specialistId ? { specialistId: dispatched.specialistId } : {}),
      ...(dispatched.specialistName ? { specialistName: dispatched.specialistName } : {}),
    }
  }
  // 没匹配到专员：桥明确不替用户选人，消息由这里发进发起会话。
  await deps.sendToSession(sessionId, content)
  return { mode: 'now', sessionId, assigned: false, fallback: 'current-session' }
}
