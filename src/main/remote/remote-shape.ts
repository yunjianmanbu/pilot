/**
 * 远端回包的形状收窄。
 *
 * `sessions.list` / `workspaces.list` 的通道签名是 `Promise<unknown>`：中继只保证
 * 「这是一个 JSON 对象」。渲染层以前自己猜形状，猜的结果是 `workspaceName` 被
 * 丢掉，界面上远程会话就没有工作区了。收窄放在主进程做一次，界面按类型取值。
 *
 * 这里刻意不重写整条会话：字段与 `SessionSummary` 一一对应，对端就是本程序，
 * 再造一份只会两边漂移。只保证三件事——有 `id`、有 `workspacePath`、有可显示的
 * `workspaceName`（缺了就对端工作区列表 / 路径末段 / 兜底文案补）。
 */
import type {
  RemoteCreatedSession,
  RemoteHostLoad,
  RemoteHostSnapshot,
  RemoteRunningSession,
  RemoteSessionSummary,
  RemoteWorkspaceSnapshot,
  RemoteWorkspaceSummary,
  ResourceUsage,
} from '../../shared/types'
import { hostProfileOf, type HostProfileFields } from '../../shared/host-profile'

const NO_WORKSPACE_NAME = '未命名工作区'

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/** 数字字段：非数字、NaN、负数一律当作「没报到」，不猜成 0。 */
function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/**
 * `system.load` 的回包 → 资源快照。
 *
 * 对端版本旧、或者某一项没采到，都让那一项为 null，而不是补 0：调度拿 0 当
 * 「空闲」会把活推到一台已经满载的机器上。整份回包读不出采样时间时返回 null，
 * 因为「什么时候量的」比数字本身更关键。
 */
export function normalizeHostLoad(raw: unknown): RemoteHostLoad | null {
  const value = record(raw)
  if (!value) return null
  const sampledAt = text(value['sampledAt'])
  if (!sampledAt) return null
  const usage = record(value['resource'])
  const resource: ResourceUsage | null = usage
    ? {
        cpuPercent: num(usage['cpuPercent']),
        memoryUsedBytes: num(usage['memoryUsedBytes']),
        memoryTotalBytes: num(usage['memoryTotalBytes']),
        diskUsedBytes: num(usage['diskUsedBytes']),
        diskTotalBytes: num(usage['diskTotalBytes']),
        measuredAt: text(usage['measuredAt']) || sampledAt,
      }
    : null
  const load: RemoteHostLoad & HostProfileFields = {
    sampledAt,
    activeRuns: num(value['activeRuns']) ?? 0,
    queuedMessages: num(value['queuedMessages']) ?? 0,
    sessions: num(value['sessions']) ?? 0,
    resource,
    // 旧版对端不带环境画像：读不到就是空画像，不补默认平台。
    ...hostProfileOf(value),
  }
  return load
}

/** 路径末段。Windows 与 POSIX 分隔符都认，尾部斜杠先去掉。 */
export function workspaceNameFromPath(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, '')
  const slash = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  return slash >= 0 ? trimmed.slice(slash + 1) : trimmed
}

export function normalizeWorkspace(raw: unknown): RemoteWorkspaceSummary | null {
  const value = (raw ?? {}) as Record<string, unknown>
  const path = text(value['path'])
  if (!path) return null
  const workspace: RemoteWorkspaceSummary = {
    path,
    name: text(value['name']) || workspaceNameFromPath(path),
  }
  const count = value['sessionCount']
  if (typeof count === 'number' && Number.isFinite(count)) workspace.sessionCount = count
  const opened = text(value['lastOpenedAt'])
  if (opened) workspace.lastOpenedAt = opened
  return workspace
}

function normalizeWorkspaceList(raw: unknown): RemoteWorkspaceSummary[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const list: RemoteWorkspaceSummary[] = []
  for (const item of raw) {
    const workspace = normalizeWorkspace(item)
    if (!workspace || seen.has(workspace.path)) continue
    seen.add(workspace.path)
    list.push(workspace)
  }
  return list
}

/** 会话属于哪个工作区：对端已经给了名字就用它，否则查工作区表，再否则用路径末段。 */
function resolveWorkspaceName(
  workspacePath: string,
  declared: string,
  workspaces: RemoteWorkspaceSummary[],
): string {
  if (declared) return declared
  const hit = workspaces.find((workspace) => workspace.path === workspacePath)
  if (hit) return hit.name
  const fromPath = workspaceNameFromPath(workspacePath)
  return fromPath || NO_WORKSPACE_NAME
}

export function normalizeSession(
  raw: unknown,
  workspaces: RemoteWorkspaceSummary[] = [],
): RemoteSessionSummary | null {
  const value = (raw ?? {}) as Record<string, unknown>
  const id = text(value['id'])
  if (!id) return null
  const workspacePath = text(value['workspacePath'])
  return {
    ...(value as unknown as RemoteSessionSummary),
    id,
    workspacePath,
    workspaceName: resolveWorkspaceName(workspacePath, text(value['workspaceName']), workspaces),
  }
}

/** `sessions.list` 的回包 → 侧栏快照。会话按更新时间倒序，与本地一致的排序语义。 */
export function normalizeHostSnapshot(raw: unknown): RemoteHostSnapshot {
  const payload = (raw ?? {}) as Record<string, unknown>
  const workspaces = normalizeWorkspaceList(payload['workspaces'])
  const sessions: RemoteSessionSummary[] = []
  const seen = new Set<string>()
  for (const item of Array.isArray(payload['sessions']) ? payload['sessions'] : []) {
    const session = normalizeSession(item, workspaces)
    if (!session || seen.has(session.id)) continue
    seen.add(session.id)
    sessions.push(session)
  }
  sessions.sort((left, right) => {
    const a = left.updatedAt ?? ''
    const b = right.updatedAt ?? ''
    return a < b ? 1 : a > b ? -1 : 0
  })
  const roots = Array.isArray(payload['roots'])
    ? payload['roots'].filter((root): root is string => typeof root === 'string')
    : []
  return { sessions, workspaces, roots }
}

/** 面板上每台机器最多列出的运行中会话条数。 */
export const RUNNING_SESSIONS_LIMIT = 5

/**
 * `sessions.list` 的回包 → 正在运行的会话。
 *
 * 判据是对端 `SessionSummary.running`（对端 store 按本机正在执行的会话实时给出），
 * 不认识的字段一律当「没在跑」；顺序沿用快照的更新时间倒序，截断到 5 条。
 */
export function normalizeRunningSessions(raw: unknown): RemoteRunningSession[] {
  const snapshot = normalizeHostSnapshot(raw)
  return snapshot.sessions
    .filter((session) => session.running === true)
    .slice(0, RUNNING_SESSIONS_LIMIT)
    .map((session) => ({
      id: session.id,
      title: session.title,
      workspaceName: session.workspaceName,
    }))
}

/** `workspaces.list` 的回包 → 只带工作区的那一份（组头「新建任务」用）。 */
export function normalizeWorkspaceSnapshot(raw: unknown): RemoteWorkspaceSnapshot {
  const payload = (raw ?? {}) as Record<string, unknown>
  const roots = Array.isArray(payload['roots'])
    ? payload['roots'].filter((root): root is string => typeof root === 'string')
    : []
  return { workspaces: normalizeWorkspaceList(payload['workspaces']), roots }
}

/** `sessions.create` 的回包就是一条完整会话：这里只留建会话之后要用的三样。 */
export function normalizeCreatedSession(
  raw: unknown,
  workspaces: RemoteWorkspaceSummary[] = [],
): RemoteCreatedSession {
  const value = (raw ?? {}) as Record<string, unknown>
  const session = (value['session'] ?? raw ?? {}) as Record<string, unknown>
  const sessionId = text(session['id']) || text(value['sessionId'])
  if (!sessionId) throw new Error('远程电脑没有返回新建会话的编号')
  const workspacePath = text(session['workspacePath']) || text(value['workspacePath'])
  return {
    sessionId,
    workspacePath,
    workspaceName: resolveWorkspaceName(workspacePath, text(session['workspaceName']), workspaces),
  }
}
