import type { SessionSummary, WorkspaceSummary } from '../../shared/types'
import {
  missingWorkspaceGroups,
  workspaceKey,
} from './session-merge'

/**
 * 侧栏「按工作区分组」的推导。
 *
 * 这段逻辑原来埋在 `Sidebar.tsx` 的 `useMemo` 里，只能靠静态读源码判断对错，
 * 而它出过的两次事故都发生在「哪些会话算这个工作区的」这种判断上：
 *
 * 1. 刷新某个工作区时按路径前缀清旧行，把「子目录恰好也是独立工作区」的兄弟
 *    工作区的会话一起删掉（`E:\code\CMCC` 与 `E:\code\CMCC\xxx-workspace`）；
 * 2. 分组完全由会话派生，一个还没有会话（或会话被删空）的工作区根本不出现，
 *    看起来就是「这个工作区没加载出来」。
 *
 * 抽成纯函数之后，这两条都能直接用数据断言，不用起界面。
 */

export interface SessionGroup {
  key: string
  path: string
  name: string
  sessions: SessionSummary[]
  latest: number
}

export type GroupSort = 'created' | 'updated'

export function projectName(path: string): string {
  const parts = path.trim().replace(/[\\/]+$/, '').split(/[\\/]/)
  return parts[parts.length - 1] || path
}

export function stamp(iso: string): number {
  const value = new Date(iso).getTime()
  return Number.isNaN(value) ? 0 : value
}

/**
 * 会话在侧栏里归属哪个分组。
 *
 * 「每个任务一个文件夹」开启后，会话的 workspacePath 是主工作区下的 TASK-* 子目录；
 * 它属于这次任务的私有目录，不是一个新项目。分组要挂回主工作区，否则每建一个任务
 * 侧栏就多出一行同名 TASK-* 分组，列表很快认不出来。
 */
export function groupPathOf(session: SessionSummary): string {
  return session.parentWorkspacePath || session.workspacePath
}

export interface BuildSessionGroupsInput {
  sessions: SessionSummary[]
  workspaces: WorkspaceSummary[]
  /** 按工作区筛选（路径原样传入，内部归一化）；空串表示全部。 */
  project?: string
  /** 搜索词，已小写或原样皆可（内部统一小写）。 */
  query?: string
  runningOnly?: boolean
  sort?: GroupSort
}

export function buildSessionGroups(input: BuildSessionGroupsInput): SessionGroup[] {
  const {
    sessions,
    workspaces,
    project = '',
    query = '',
    runningOnly = false,
    sort = 'updated',
  } = input
  const needle = query.trim().toLowerCase()
  const projectKey = project ? workspaceKey(project) : ''
  const workspaceByKey = new Map(
    workspaces.map((workspace) => [workspaceKey(workspace.path), workspace]),
  )

  const filtered = sessions.filter((session) => {
    if (projectKey && workspaceKey(groupPathOf(session)) !== projectKey) return false
    if (runningOnly && !session.running) return false
    if (!needle) return true
    const workspace = workspaceByKey.get(workspaceKey(groupPathOf(session)))
    return [session.title, workspace?.name, workspace?.path, session.workspacePath]
      .filter(Boolean)
      .join('\n')
      .toLowerCase()
      .includes(needle)
  })

  const sorted = [...filtered].sort((a, b) =>
    sort === 'created'
      ? stamp(b.createdAt) - stamp(a.createdAt)
      : stamp(b.updatedAt) - stamp(a.updatedAt),
  )

  const map = new Map<string, SessionGroup>()
  for (const session of sorted) {
    const key = workspaceKey(groupPathOf(session))
    let group = map.get(key)
    if (!group) {
      group = {
        key,
        path: groupPathOf(session),
        name: workspaceByKey.get(key)?.name ?? projectName(groupPathOf(session)),
        sessions: [],
        latest: 0,
      }
      map.set(key, group)
    }
    group.sessions.push(session)
    group.latest = Math.max(
      group.latest,
      stamp(sort === 'created' ? session.createdAt : session.updatedAt),
    )
  }

  // 没有会话的工作区也要占一行：它可能刚被添加、或会话全删了。侧栏若完全由
  // 会话派生，这类工作区看着就像「没加载出来」。任务目录不算项目（它们挂在父
  // 工作区的分组里）；「只看运行中」时也不该凭空多出空组。
  if (!runningOnly) {
    for (const workspace of missingWorkspaceGroups(
      new Set(map.keys()),
      workspaces,
      { projectKey, needle },
    )) {
      map.set(workspace.key, { ...workspace, sessions: [], latest: 0 })
    }
  }

  return [...map.values()].sort(
    (a, b) => b.latest - a.latest || a.name.localeCompare(b.name, 'zh-CN'),
  )
}
