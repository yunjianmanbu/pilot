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

/**
 * 会话类别：专员工位会话，还是普通工作区会话。
 *
 * 侧栏要靠它把「专员」和「干活的会话」分开看：专员一多，普通会话就被顶到
 * 下面去了。判定不给这里做——归属只有主进程知道，调用方传 id 进来。
 */
export type SessionKindFilter = 'all' | 'specialist' | 'normal'

/** 侧栏类别 tab 的固定顺序；方向键回绕、按钮排列都读这一份。 */
export const SESSION_KIND_TABS: readonly SessionKindFilter[] = ['all', 'specialist', 'normal']

/**
 * 类别 tab 的方向键落点。
 *
 * 三档视图在侧栏是 tab（`role="tablist"`），既然声明了 tab 语义就得支持左右
 * 方向键在组内移动并同时选中。返回 `null` 表示这个按键不归它管，调用方应当
 * 放行给浏览器默认行为（比如 Tab 键跳出整组）。
 */
export function nextSessionKind(
  current: SessionKindFilter,
  key: string,
): SessionKindFilter | null {
  if (key !== 'ArrowLeft' && key !== 'ArrowRight') return null
  const at = SESSION_KIND_TABS.indexOf(current)
  const from = at < 0 ? 0 : at
  const step = key === 'ArrowRight' ? 1 : SESSION_KIND_TABS.length - 1
  return SESSION_KIND_TABS[(from + step) % SESSION_KIND_TABS.length] ?? null
}

/**
 * 上下键移动时用的会话顺序：屏幕上从上到下的真实顺序。
 *
 * 侧栏是「工作区分组 + 组内会话」，DOM 顺序与 `groups` 一致；折叠起来的组在
 * 屏幕上根本看不见，所以不进这条顺序——否则按一下方向键会跳到看不见的会话上。
 */
export function keyboardSessionOrder(
  groups: SessionGroup[],
  collapsedKeys: ReadonlySet<string>,
  forceExpanded: boolean,
): string[] {
  const ids: string[] = []
  for (const group of groups) {
    if (!forceExpanded && collapsedKeys.has(group.key)) continue
    for (const session of group.sessions) ids.push(session.id)
  }
  return ids
}

/**
 * 上下键的落点。
 *
 * 返回 `null` 有两种含义，调用方处理方式相同（什么都不做、放行这次按键）：
 * 当前已经是第一条（按上）或最后一条（按下），或者这个按键不归这里管。
 * 还没有选中会话时落到第一条：列表很长时按上键直接跳到最底部最容易让人迷路。
 */
export function nextSessionId(
  order: readonly string[],
  currentId: string | null,
  key: string,
): string | null {
  if (key !== 'ArrowUp' && key !== 'ArrowDown') return null
  if (order.length === 0) return null
  const at = currentId ? order.indexOf(currentId) : -1
  if (at < 0) return order[0] ?? null
  const next = at + (key === 'ArrowDown' ? 1 : -1)
  return order[next] ?? null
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
  /** 按会话类别筛选；`all` 与不传等价。 */
  kind?: SessionKindFilter
  /** 专员工位会话 id；与 `kind` 配合，缺省视为没有专员会话。 */
  specialistSessionIds?: ReadonlySet<string>
}

export function buildSessionGroups(input: BuildSessionGroupsInput): SessionGroup[] {
  const {
    sessions,
    workspaces,
    project = '',
    query = '',
    runningOnly = false,
    sort = 'updated',
    kind = 'all',
    specialistSessionIds,
  } = input
  const needle = query.trim().toLowerCase()
  const projectKey = project ? workspaceKey(project) : ''
  const workspaceByKey = new Map(
    workspaces.map((workspace) => [workspaceKey(workspace.path), workspace]),
  )

  const filtered = sessions.filter((session) => {
    if (kind !== 'all') {
      const isSpecialist = specialistSessionIds?.has(session.id) ?? false
      if (kind === 'specialist' && !isSpecialist) return false
      if (kind === 'normal' && isSpecialist) return false
    }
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
  // 只看专员时不补空组：那些空组全是普通工作区，补进来就成了「专员筛选里列出
  // 一堆没有专员会话的项目」，用户会以为筛选没生效。
  if (!runningOnly && kind !== 'specialist') {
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
