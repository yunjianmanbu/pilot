import type { RemoteSessionSummary } from '../../shared/types'
import { groupPathOf, projectName, stamp } from './sidebar-groups'
import { workspaceKey } from './session-merge'

/**
 * 远程机器内部再按工作区分组。
 *
 * 侧栏本地那一段是「工作区组 → 会话行」，远程那一段此前是「设备组 → 会话行」：
 * 工作区只能塞在会话行里用一行小字说明。对方开着好几个项目时，那一列小字就是
 * 唯一的区分，扫一眼看不出哪些会话属于同一个项目 —— 用户原话是「工作区只作为
 * 了说明，分组不清晰」，因此这里把远程会话收成与本地同形状的分组，组头承担
 * 工作区名，行内那行小字就可以去掉。
 *
 * 与本地 `buildSessionGroups` 刻意不同的一处：远端「没有会话的工作区」不补空组。
 * 本机补空组是因为侧栏就是工作区清单，「加了目录却看不见」是缺陷；远端工作区表
 * 里对方可能开着十几个目录，而这边还没有「在远程机器上新建会话」的落点，
 * 空组只会把侧栏撑长，点开也没有任何动作。
 */
export interface RemoteWorkspaceGroup {
  /** 归一化路径：只在同一台机器内比较，机器之间由外层组键前缀分开。 */
  key: string
  /** 分组用的目录（任务目录已挂回主工作区，见 `groupPathOf`）。 */
  path: string
  /** 组头显示名：远端给的 `workspaceName` 优先，缺了退回目录名。 */
  name: string
  sessions: RemoteSessionSummary[]
  /**
   * 组内最近一次更新时间，用来排序。
   *
   * 用 `updatedAt` 而不是「组内第一条」：远端快照的会话顺序不保证稳定，
   * 而 `updatedAt` 算出来的组序与本地按活跃度排的一致。
   */
  latest: number
}

export function buildRemoteWorkspaceGroups(
  list: RemoteSessionSummary[],
): RemoteWorkspaceGroup[] {
  const map = new Map<string, RemoteWorkspaceGroup>()
  for (const session of list) {
    const path = groupPathOf(session)
    const key = workspaceKey(path) || path
    const updated = stamp(session.updatedAt)
    const existing = map.get(key)
    if (existing) {
      existing.sessions.push(session)
      existing.latest = Math.max(existing.latest, updated)
      continue
    }
    map.set(key, {
      key,
      path,
      // `workspaceName` 在类型上必填，但旧版电脑端可能给空串，那时按目录名兜底。
      name: session.workspaceName?.trim() || projectName(path),
      sessions: [session],
      latest: updated,
    })
  }
  const groups = [...map.values()]
  for (const group of groups) {
    group.sessions.sort((a, b) => stamp(b.updatedAt) - stamp(a.updatedAt))
  }
  // 与 `buildSessionGroups` 同一套顺序：最近有会话的组在前，同一时刻按名字。
  return groups.sort(
    (a, b) => b.latest - a.latest || a.name.localeCompare(b.name, 'zh-CN'),
  )
}
