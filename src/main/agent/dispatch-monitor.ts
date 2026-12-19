// 派单监控：执行会话跑完以后，把结果自动送回专员，专员不用守着等。
//
// 为什么单独一层：专员是控制面，派完一条单它的 run 就结束了。没有这一层时，
// 结果只能靠用户回来问，或者靠专员自己反复去查会话——前者会漏，后者把「等结果」
// 变成了轮询。监控挂在 runner 的收尾上：一条执行会话结束，它就把结果作为一条
// 消息投回专员的常驻会话（`queue` 投递，不打断专员手上正在做的事），并在派单
// 记录上留下 `reportedAt`，同一份结果不会汇报第二次。
//
// 本文件只放判据与文案（纯函数）：谁需要回报、回报写成什么。真正发消息与落盘
// 留在 runner / store，这样单测可以直接喂一组记录断言。
import type { RemoteDispatchOutcome, SpecialistDispatch } from '../../shared/types'

/** 回执里保留多少字的执行结果：够专员看懂结论，又不至于把整段执行过程塞进对话。 */
export const DISPATCH_REPORT_ANSWER_CHARS = 1200
/** 任务正文在回执里保留多少字。 */
export const DISPATCH_REPORT_TASK_CHARS = 200

/** 这一轮的结论（与远程派单结算同一组值）；暂停/排队留给后续那一轮。 */
export type DispatchReportOutcome = RemoteDispatchOutcome

export interface DispatchReportInput {
  dispatch: SpecialistDispatch
  outcome: DispatchReportOutcome
  /** 执行会话最后一条回答；空串表示这一轮没有产出文字。 */
  answer: string
  /** 落点会话现在的标题，空串时退回派单记录里的 targetName。 */
  sessionTitle: string
  /** 失败原因，只在 outcome=failed 时有值。 */
  error?: string
}

/**
 * 这条会话跑完以后，哪些派单需要回报。
 *
 * 三个条件缺一不可：落点就是刚跑完的这条会话（别人的单不该由它汇报）、
 * 不是还在排队的记录（排队项根本没有落点会话）、还没回报过（防重复）。
 *
 * 带 hostId 的远程派单由 remote-dispatch-monitor 汇报：那边的 sessionId 是另一台
 * 电脑上的，万一与本机某条会话撞号，不能让它把远程的活算到本机这条会话头上。
 */
export function reportableDispatches(
  dispatches: readonly SpecialistDispatch[],
  sessionId: string,
): SpecialistDispatch[] {
  const id = sessionId.trim()
  if (!id) return []
  return dispatches.filter(
    (entry) =>
      entry.sessionId === id &&
      entry.pending !== true &&
      !entry.reportedAt &&
      !(entry.hostId ?? '').trim(),
  )
}

/** 截断并压掉多余空白，保留原文的换行。 */
export function clipReportText(text: string, limit: number): string {
  const cleaned = text.replace(/\r\n/g, '\n').trim()
  if (cleaned.length <= limit) return cleaned
  return `${cleaned.slice(0, limit - 1)}…`
}

/**
 * 回报给专员的那条消息。
 *
 * 写成「已经结束 + 结果是什么 + 不要再派一次」：只报「跑完了」不够，专员会为
 * 了拿结论再派一遍；不写「不要重派」，它会把这条消息当成新任务重新调度。
 */
export function dispatchReportMessage(input: DispatchReportInput): string {
  const { dispatch, outcome, answer, sessionTitle, error } = input
  const title = sessionTitle.trim() || dispatch.targetName.trim() || dispatch.sessionId
  const task = clipReportText(dispatch.content, DISPATCH_REPORT_TASK_CHARS)
  const result = clipReportText(answer, DISPATCH_REPORT_ANSWER_CHARS)
  const lines = [
    `[dispatch result] The worker session "${title}" you dispatched to has finished (${outcome}).`,
    `Task: ${task}`,
    `Session: ${dispatch.sessionId}${
      dispatch.hostId ? ` · remote host ${dispatch.targetName || dispatch.hostId}` : ''
    }${dispatch.workspacePath ? ` · workspace ${dispatch.workspacePath}` : ''}`,
    `Result: ${result || '(this round produced no written answer)'}`,
  ]
  if (outcome === 'failed' && error && error.trim()) {
    lines.push(`Error: ${clipReportText(error, DISPATCH_REPORT_TASK_CHARS)}`)
  }
  lines.push(
    'This task is finished — do not dispatch it again, do not poll that session, and do not redo the work in this conversation.',
    reportTail(outcome),
  )
  return lines.join('\n')
}

/** 回执末尾给专员的一句下一步指引：任何终态都要说清「这单已经结束，别再等」。 */
function reportTail(outcome: DispatchReportOutcome): string {
  if (outcome === 'failed') {
    return 'Tell the user what failed in plain language, then decide the next step from your goals (a narrower retry is fine once, with a reason).'
  }
  if (outcome === 'completed') {
    return 'Report this outcome to the user in one short paragraph (the number or artifact it produced), then pick the next step from your goals.'
  }
  if (outcome === 'stopped') {
    return 'The task was stopped before it finished. Tell the user it was stopped, then decide from your goals whether to dispatch it again (a narrower retry is fine once, with a reason).'
  }
  if (outcome === 'lost') {
    return 'The remote session is gone, so its result cannot be recovered. Tell the user, then decide from your goals whether to dispatch it again.'
  }
  return 'No result arrived before the timeout. Tell the user, then decide from your goals whether to check the remote host or dispatch it again.'
}
