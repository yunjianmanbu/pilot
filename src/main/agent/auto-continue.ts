import type { RunRecord, RunStatus, StoredMessage } from '../../shared/types'

/** Read provenance without letting a continuation marker create a new execution decision. */
export function continuationFacts(
  message: Pick<StoredMessage, 'control' | 'controlReason'> | null,
  automaticAttempt = 0,
): Pick<RunRecord, 'continuationReason' | 'continuationAttempt'> {
  return {
    ...(message?.control && message.controlReason ? { continuationReason: message.controlReason } : {}),
    ...(message?.control && message.controlReason && automaticAttempt > 0
      ? { continuationAttempt: automaticAttempt }
      : {}),
  }
}

/**
 * 这一轮结束后该不该自动再开一轮。
 *
 * 只认「这一轮确实没跑完」的两种状态：中途失败、撞上单轮步数上限（只读分析除外）。
 * 正常完成（completed）一律不续跑 —— 哪怕会话计划里还留着非 done 项。
 *
 * 为什么删掉「计划还有未完成项」这条：它按「计划条里有没有非 done 项」触发，
 * 而交付汇报写完时计划里往往只差两项待验证，于是系统会在用户已经读到完整结论后
 * 再发一条「继续完成当前计划中尚未完成的条目」，把用户看到的「结束了」覆盖成
 * 新一轮执行，并把同一段结论再讲一遍。计划是给人看的执行清单，不是续跑触发器；
 * 大任务的分批推进由 BatchController 自己负责（batches.owns），不依赖这条路径。
 */
export interface AutoContinueInput {
  /** 这一轮的最终状态。 */
  finalStatus: RunStatus
  /** 只读分析跑不参与步数撞顶后的续跑。 */
  analysisRun: boolean
  /** 模型侧配置错误（错 key、余额不足、模型不可用）：重放不会改变结果。 */
  fatalError: boolean
  /** 这一轮被用户停止/暂停。 */
  aborted: boolean
  /** Provider 报上下文超限：再续一次还是一样的超限。 */
  tokenLimit: boolean
}

export function shouldAutoContinue(input: AutoContinueInput): boolean {
  if (input.aborted || input.fatalError || input.tokenLimit) return false
  if (input.finalStatus === 'failed') return true
  return input.finalStatus === 'max_steps' && !input.analysisRun
}
