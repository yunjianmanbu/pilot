import type { MainView } from './ui'

/**
 * 「一轮跑完了，人还没看」的判定。
 *
 * 与手机端 `pilot-link/store/index.js` 的 `unreadSessions` 同一套语义：
 * 跑完的会话在列表里挂一枚「已完成待查看」/「失败待查看」，顶部再给一句
 * 「N 个任务已完成，点开查看」。桌面端不弹框、不打断输入。
 *
 * 抽成纯函数是为了能直接测——这段判定错了，提醒要么永远不出现（用户说
 * 「跑完没感觉」），要么在自己眼皮底下每次冒一条。
 */

/** `run.completed` 事件带的状态（失败走独立的 `run.failed`）。 */
export type RunFinishedStatus =
  | 'completed'
  | 'paused'
  | 'cancelled'
  | 'max_steps'
  | 'token_limit'

/** 要留下的提醒种类；null 表示这一轮不该提醒。 */
export type UnreadSignal = 'completed' | 'failed'

/**
 * 哪几种收尾要留提醒。
 *
 * - `completed`：正常跑完 → 「已完成待查看」。
 * - `max_steps` / `token_limit`：被步数或预算截断，任务其实没做完，人得回来看
 *   一眼（这类收尾原先只弹一条会消失的 toast，用户离开一会儿就彻底没感知）。
 * - `paused`：停在断点上，侧栏本来就有常驻的「暂停」徽标，不重复标。
 * - `cancelled`：用户自己停的，不需要被叫回来看。
 */
export function unreadSignalForRunStatus(
  status: RunFinishedStatus,
): UnreadSignal | null {
  if (status === 'completed') return 'completed'
  if (status === 'max_steps' || status === 'token_limit') return 'failed'
  return null
}

export interface MarkUnreadContext {
  /** 刚跑完的会话。 */
  sessionId: string
  /** 当前打开的会话（可能没有）。 */
  activeSessionId: string | null
  /** 当前主区显示的页面：只有停在对话页时，用户才算「看得到」这轮结果。 */
  view: MainView
  /** 窗口此刻是否在前台：最小化或在别的应用后面都算不在看。 */
  focused: boolean
}

/**
 * 用户此刻是不是真能看到这一轮的结果。
 *
 * 三个条件缺一不可：窗口在前台、主区停在对话页、打开的正是这个会话。
 * 之前只比「活动会话」——于是用户在演进页 / 待办页时，后台跑完的会话被当成
 * 「他看见了」而不留提醒，这正是「跑完没感知」的一种来源。
 */
export function shouldMarkUnread(context: MarkUnreadContext): boolean {
  const { sessionId, activeSessionId, view, focused } = context
  if (!focused) return true
  if (view !== 'chat') return true
  return activeSessionId !== sessionId
}
