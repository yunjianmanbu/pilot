import type { SessionSummary } from '../../shared/types'
import { belongsToWorkspace } from './session-merge'

/**
 * 切换工作区时如何更新侧栏的会话清单。
 *
 * 以前这里直接 `setSessions(data.sessions)`（整份 bootstrap），于是切换工作区
 * 等于把整个列表换了一遍：其它分组的位置、滚动高度、正在看的那一行全部重排，
 * 用户看到的就是「切个工作区，列表刷新了，还跳回顶部」。
 *
 * 现在只替换目标工作区那一段，并把这一段放回它原来的位置：
 * - 其它工作区的会话原样保留（内容与顺序都不动）；
 * - 目标工作区原有的行被新清单替换，但落点沿用旧位置，列表高度与顺序稳定；
 * - 新工作区（列表里还没有它）追加到末尾。
 *
 * 「目标工作区的行」包括它下面 TASK-* 任务目录的会话（`parentWorkspacePath`）：
 * `listSessions` 会把它们一起返回，只按 `workspacePath` 全等过滤的话，旧行留不下来、
 * 新行又加进来，同一会话就在侧栏出现两行。
 *
 * 顺序稳定是「不回顶」的前提：DOM 行顺序不变时浏览器不会把 scrollTop 夹小。
 */
export function mergeWorkspaceSessions(
  previous: SessionSummary[],
  workspacePath: string,
  next: SessionSummary[],
): SessionSummary[] {
  const belongs = (entry: SessionSummary): boolean =>
    belongsToWorkspace(entry, workspacePath)
  const firstIndex = previous.findIndex(belongs)
  if (firstIndex === -1) {
    // 这个工作区之前没有会话：不重排已有分组，直接接在后面。
    return [...previous, ...next]
  }
  const kept = previous.filter((entry) => !belongs(entry))
  // 落点要按「删完之后」的下标算：原来前面的行里可能也有属于这个工作区的。
  const before = previous.slice(0, firstIndex).filter((entry) => !belongs(entry)).length
  return [...kept.slice(0, before), ...next, ...kept.slice(before)]
}

/**
 * 会话清单是否只是「同一个工作区内已有行的更新」。
 *
 * 只有行被增删、或分组之间发生交错时才需要担心滚动被夹紧；纯字段更新不会
 * 改变高度，可以跳过滚动恢复，避免无谓的 layout 抖动。
 */
export function sameWorkspaceLayout(previous: SessionSummary[], next: SessionSummary[]): boolean {
  if (previous.length !== next.length) return false
  for (let index = 0; index < previous.length; index += 1) {
    if (previous[index]?.id !== next[index]?.id) return false
  }
  return true
}
