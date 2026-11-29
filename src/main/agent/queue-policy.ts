/**
 * 排队任务什么时候能跟着上一轮收尾自动开始。
 *
 * 排队语义只有一句「当前任务结束后自动开始」，所以它能开始的前提是：这一轮
 * 真的结束了，而且用户没有把它拦住。拦住的情形必须分开记，因为它们之后的
 * 恢复入口不同：
 *
 * - 暂停（pause）：run 记为 paused，用户点「继续」接着做；队列原地等，
 *   继续那一轮结束后才轮到队首。
 * - 停止（cancel）：run 记为 cancelled，没有「继续」；队列原地等，用户发
 *   新消息或点队列里的「执行」再按序开始。
 * - 自动继续（auto-continue）：这一轮失败、步数用完或计划还没做完，已经排上
 *   了续跑（含 stop hook 的 CONTINUE）；队列同样原地等，续跑到头（做完了、
 *   或达到次数上限）才轮到队首。上一条指令没做完就先跑排队任务，等于把用户
 *   真正想完成的那件事挤掉，所以这条由系统判定，不看队列是否非空。
 *
 * 以前收尾只看 finalStatus，暂停恰好落在收尾窗口里（模型刚答完、还没写盘）
 * 时 finalStatus 会是 completed，队列就被推了上来；用户随后点「继续」只能
 * 收到「任务还在运行」，看起来就是排队任务插队执行。
 */
export interface QueueGateInput {
  /** 这一轮的最终状态：completed / paused / cancelled / failed / max_steps … */
  finalStatus: string
  /** 收尾时已经安排了自动继续（失败重试、计划未完、stop hook）。 */
  continued: boolean
  /** 用户在运行中点了「暂停」。 */
  pausedByUser: boolean
  /** 用户在运行中点了「停止」。 */
  stoppedByUser: boolean
}

export function shouldPromoteQueue(gate: QueueGateInput): boolean {
  // 自动继续先跑：两条续跑同时启动会让队列和重试争同一个会话。
  if (gate.continued) return false
  // 用户主动停下的一轮，队列必须原地等，否则「继续」永远抢不到 run。
  if (gate.pausedByUser || gate.stoppedByUser) return false
  return gate.finalStatus !== 'paused'
}

/**
 * 想插进当前 run 的消息，是否必须先排队。
 *
 * 暂停/停止之后这一轮只剩收尾：steering 队列不会再被模型消费，消息会跟着旧
 * run 一起消失，而用户已经看到它写进了对话。这种时候一律降级成排队任务。
 */
export function insertMustQueue(
  live: { paused: boolean; stoppedByUser: boolean } | undefined,
): boolean {
  if (!live) return false
  return live.paused || live.stoppedByUser
}

/**
 * 能不能把队首任务拉起来跑。
 *
 * `shouldPromoteQueue` 判断的是「这一轮收尾该不该叫队列」，这里判断的是「叫了
 * 之后此刻真能开始吗」。两者必须分开：收尾那一刻 active 还没清掉，正在续跑的
 * 一轮也占着 active——只检查 paused 会让队列和续跑争同一个会话，看起来就是
 * 「用户点继续，排队任务先跑了」。
 */
export interface QueuePromotionState {
  /** 这个会话已经有 run 在跑（包括用户点「继续」拉起的那一轮）。 */
  active: boolean
  /** 队列里现有条数。 */
  queued: number
  /** 会话停在「等用户继续」的状态。 */
  paused: boolean
  /**
   * 已经排上了自动继续，但那一轮还没真正占住 run（5 秒延迟里，或者正在
   * 拉起）。延迟窗口里 active 还是空的，只靠 active 拦不住队列。
   */
  autoContinuePending?: boolean
}

export function canPromoteQueuedTask(state: QueuePromotionState): boolean {
  // 续跑/新任务正在进行：队列原地等，绝不能同时开第二条 run。
  if (state.active) return false
  // 自动继续排上了但还没起来：队列也得等，否则排队任务会在这 5 秒里抢先占住
  // 会话，续跑反而被挤掉（用户看到的是「上一条指令就这么没了」）。
  if (state.autoContinuePending) return false
  // 用户按过暂停：显式意图优先于队列，入口在队列面板的「执行」按钮。
  if (state.paused) return false
  return state.queued > 0
}
