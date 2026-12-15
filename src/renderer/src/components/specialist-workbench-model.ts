/**
 * 专员工作台的模型层：只回答两件事——「这个专员能用哪些资源」与「一条任务怎么发出去」。
 *
 * 判定规则和工具层的 `agent/tools/resource-gate.ts` 是同一套语义：
 * `all` 不存清单、`selected` 只认清单、专员自己的工位永远可用。
 * 放在这里而不是塞进组件，是因为「范围画错一行」比「任务发错一台机器」便宜得多，
 * 测试要能直接钉住它。
 */
import type {
  RemoteHostView,
  ScheduledTask,
  ScheduledTaskGroup,
  Specialist,
  TodoGroup,
  TodoPriority,
  WorkspaceSummary,
} from '../../../shared/types'
import { describeCron } from '../../../shared/cron'
import { normalizeTodoPriority, sortTodos } from '../../../shared/todos'
import { t } from '../i18n'

/** 工作台资源区的一行：一个这个专员可以派活的工作区。 */
export interface WorkbenchWorkspaceRow {
  path: string
  name: string
  sessionCount: number
  /** 专员自己的工作台目录：范围之外也永远可用（与 resource-gate 同一语义）。 */
  isDesk: boolean
  /** 在范围里，但当前工作区列表里没有（换了机器或被移除）：仍列出来，便于取消或确认。 */
  outsideList: boolean
}

/**
 * 这个专员工作区范围内的工作区，按「工位 → 范围清单」排序。
 *
 * `scope` 三档与实际保存一致：`all` 用当前全部工作区（以后新增的自动在内），
 * `selected` 只认 `workspacePaths`，`roots` 是旧档的主仓库 + 成员仓库。
 */
export function workbenchWorkspaces(
  specialist: Specialist,
  workspaces: WorkspaceSummary[],
  deskPath?: string | null,
): WorkbenchWorkspaceRow[] {
  const rows = new Map<string, WorkbenchWorkspaceRow>()

  const put = (
    path: string,
    name: string | undefined,
    sessionCount: number,
    isDesk = false,
    outsideList = false,
  ): void => {
    if (!path) return
    const existing = rows.get(path)
    if (existing) {
      if (isDesk) existing.isDesk = true
      if (!outsideList) existing.outsideList = false
      if (name && !existing.outsideList) existing.name = name
      return
    }
    rows.set(path, {
      path,
      name: name || path,
      sessionCount,
      isDesk,
      outsideList,
    })
  }

  const known = new Map(workspaces.map((entry) => [entry.path, entry]))
  const putFromList = (path: string, isDesk = false): void => {
    const listed = known.get(path)
    put(path, listed?.name, listed?.sessionCount ?? 0, isDesk, !listed)
  }

  if (deskPath) putFromList(deskPath, true)

  if (specialist.scope === 'selected') {
    for (const path of specialist.workspacePaths ?? []) putFromList(path)
  } else if (specialist.scope === 'roots') {
    putFromList(specialist.primaryRoot)
    for (const path of specialist.memberRoots) putFromList(path)
  } else {
    for (const entry of workspaces) putFromList(entry.path)
  }

  return [...rows.values()]
}

/**
 * 这个专员远程范围内的主机。
 *
 * 返回 `outside` 里的是「清单里有、但当前拿不到对端视图」的 id：远程列表可能
 * 因为通道没接上而为空，这时候不能把它当成「没有授权」直接从界面上抹掉。
 */
export function workbenchRemoteHosts(
  specialist: Specialist,
  hosts: RemoteHostView[],
): { hosts: RemoteHostView[]; outside: string[] } {
  if (specialist.remoteScope !== 'selected') return { hosts, outside: [] }
  const wanted = new Set(specialist.remoteHostIds ?? [])
  return {
    hosts: hosts.filter((entry) => wanted.has(entry.id)),
    outside: (specialist.remoteHostIds ?? []).filter((id) => !hosts.some((entry) => entry.id === id)),
  }
}

/**
 * 工作台里「在手活儿」（待办、定时任务）的归属判据。
 *
 * 不看工作区范围，也不从工作区里捞现成的清单：只看落盘在每一项上的
 * `specialistId`——记在专员常驻会话里的待办、派给它或由它自己建的定时任务才带
 * 这个标记。普通工作区会话里的待办与定时任务因此一条都不会进来：工作台是专员
 * 自己的账本，不是工作区的镜像。
 */
export interface WorkbenchOwner {
  specialistId: string
  /** 专员的常驻会话：行上标「专员工位」而不是会话标题。 */
  deskSessionId?: string | null
}

/** 工作台上的一条待办。 */
export interface WorkbenchTodoRow {
  id: string
  text: string
  priority: TodoPriority
  sessionId: string
  sessionTitle: string
  workspacePath: string
  /** 记在专员工位会话上：用户或专员在它自己那条对话里直接记的事。 */
  onDesk: boolean
  /** 仅用于排序：同一优先级里新的在上。 */
  createdAt: string
}

export interface WorkbenchTodoView {
  /** 只取前 `limit` 条，界面窄，不该让一屏滚不完的清单挤掉别的块。 */
  rows: WorkbenchTodoRow[]
  /** 这个专员名下还没发送的待办总数（可能大于 rows.length）。 */
  pending: number
  /** 这些待办落在几个会话上。 */
  sessions: number
  /** 没有摆出来的条数。 */
  hidden: number
}

/**
 * 专员名下的待办，优先级高的在前。
 *
 * 只收 `specialistId` 等于它的条目：工作台不替它去各工作区找待办。
 * 也只取 `pending`：已发送的那条已经变成会话里的一轮对话，再看一遍没有意义。
 */
export function workbenchTodos(
  groups: TodoGroup[],
  owner: WorkbenchOwner,
  limit = 5,
): WorkbenchTodoView {
  const rows: WorkbenchTodoRow[] = []
  const sessions = new Set<string>()

  for (const group of groups) {
    const onDesk = Boolean(owner.deskSessionId && group.sessionId === owner.deskSessionId)
    const owned = group.todos.filter(
      (todo) => todo.status === 'pending' && todo.specialistId === owner.specialistId,
    )
    const pending = sortTodos(owned)
    if (pending.length > 0) sessions.add(group.sessionId)
    for (const todo of pending) {
      rows.push({
        id: todo.id,
        text: todo.text,
        priority: normalizeTodoPriority(todo.priority),
        sessionId: group.sessionId,
        sessionTitle: group.sessionTitle,
        workspacePath: group.workspacePath,
        onDesk,
        createdAt: todo.createdAt,
      })
    }
  }

  // 优先级高的先看，同级新的在上；`sort` 是稳定的，同组内保持 sortTodos 的顺序。
  const weight: Record<TodoPriority, number> = { high: 0, normal: 1, low: 2 }
  rows.sort(
    (a, b) =>
      weight[a.priority] - weight[b.priority] || b.createdAt.localeCompare(a.createdAt),
  )
  return {
    rows: rows.slice(0, limit),
    pending: rows.length,
    sessions: sessions.size,
    hidden: Math.max(0, rows.length - limit),
  }
}

/** 工作台上的一条定时任务。 */
export interface WorkbenchScheduleRow {
  id: string
  content: string
  /** 一句人话：「每天 09:00」「每 60 分钟」「03-05 09:00 执行一次」。 */
  when: string
  sessionId: string
  sessionTitle: string
  workspacePath: string
  /** 记在专员工位会话上：它就是在这个专员的对话里建的。 */
  onDesk: boolean
  enabled: boolean
  lastStatus?: ScheduledTask['lastStatus']
}

export interface WorkbenchScheduleView {
  rows: WorkbenchScheduleRow[]
  total: number
  hidden: number
}

function formatMoment(iso: string | undefined): string {
  if (!iso) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleString(undefined, {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  })
}

/** 规则本身比「下次几点」更好认：每天都跑的写「每天 09:00」，不写某一天的日期。 */
export function scheduleWhenText(task: ScheduledTask): string {
  if (task.kind === 'watch') return t('文件变化时执行')
  if (task.kind === 'cron' && task.cron) return describeCron(task.cron)
  if (task.kind === 'interval') return t('每 {v1} 分钟', { v1: task.intervalMinutes ?? 0 })
  if (task.kind === 'daily') return t('每天 {v1}', { v1: task.timeOfDay ?? '' })
  const at = formatMoment(task.nextRunAt)
  return at ? t('{v1} 执行一次', { v1: at }) : t('一次')
}

/**
 * 专员名下的定时任务：明确派给它的、以及它在自己会话里建的，其余一律不列。
 *
 * 停用的排在启用的后面：工作台上「接下来会自己跑起来的东西」才是重点。
 */
export function workbenchSchedules(
  groups: ScheduledTaskGroup[],
  owner: WorkbenchOwner,
  limit = 5,
): WorkbenchScheduleView {
  const rows: WorkbenchScheduleRow[] = []
  for (const group of groups) {
    const onDesk = Boolean(owner.deskSessionId && group.sessionId === owner.deskSessionId)
    for (const task of group.tasks) {
      // 唯一判据：这项活挂在它名下。落在哪个会话、哪个工作区都不影响归属。
      if (task.specialistId !== owner.specialistId) continue
      rows.push({
        id: task.id,
        content: task.content,
        when: scheduleWhenText(task),
        sessionId: group.sessionId,
        sessionTitle: group.sessionTitle,
        workspacePath: group.workspacePath,
        onDesk,
        enabled: task.enabled,
        ...(task.lastStatus ? { lastStatus: task.lastStatus } : {}),
      })
    }
  }

  const nextRun = new Map<string, number>()
  for (const group of groups) {
    for (const task of group.tasks) {
      const at = Date.parse(task.nextRunAt)
      nextRun.set(task.id, Number.isNaN(at) ? Number.POSITIVE_INFINITY : at)
    }
  }
  rows.sort(
    (a, b) =>
      Number(b.enabled) - Number(a.enabled) ||
      (nextRun.get(a.id) ?? Number.POSITIVE_INFINITY) - (nextRun.get(b.id) ?? Number.POSITIVE_INFINITY),
  )

  return {
    rows: rows.slice(0, limit),
    total: rows.length,
    hidden: Math.max(0, rows.length - limit),
  }
}

/** 一条任务发给谁。三类目标对应三种执行位置，互不混用。 */
export type WorkbenchTarget =
  | { kind: 'desk' }
  | { kind: 'local'; path: string; name: string }
  | { kind: 'remote'; hostId: string; hostName: string; path: string; name: string }

/** 任务在界面上的状态。`sent` 之后由会话自身的 running 字段接管。 */
export type WorkbenchTaskStatus = 'queued' | 'starting' | 'sent' | 'failed'

/** 工作台需要的那四个 API，收窄成一小份，测试可以只假这四条。 */
export interface WorkbenchApi {
  createSession(workspacePath: string): Promise<{ id: string }>
  sendMessage(sessionId: string, content: string): Promise<unknown>
  createRemoteSession(
    hostId: string,
    workspacePath: string,
  ): Promise<{ sessionId: string; workspacePath: string }>
  sendRemoteMessage(hostId: string, sessionId: string, content: string): Promise<unknown>
  /**
   * 记一条已经发出去的派单，对话旁的看板靠它看到工作台这边派了什么。
   *
   * 可选：单测只假那四条时不给它，派单照样能跑（只是不留痕）。
   */
  recordDispatch?(input: {
    specialistId: string
    sessionId: string
    workspacePath: string
    hostId: string
    targetName: string
    content: string
  }): Promise<unknown>
}

export interface WorkbenchDispatchOutcome {
  ok: boolean
  sessionId?: string
  workspacePath?: string
  error?: string
}

/** 目标的一句话描述，用于任务卡与提示。文案走 `t()`，英文词表才扫得到。 */
export function targetLabel(target: WorkbenchTarget): string {
  if (target.kind === 'desk') return t('专员工位')
  if (target.kind === 'local') return t('本机 · {v1}', { v1: target.name })
  return t('{v1} · {v2}', { v1: target.hostName, v2: target.name })
}

/** 任务状态的一句话：界面上的状态列与给专员的汇报共用同一套措辞。 */
export function taskStatusLabel(status: WorkbenchTaskStatus, running?: boolean): string {
  if (status === 'queued') return t('排队中')
  if (status === 'starting') return t('启动中')
  if (status === 'failed') return t('失败')
  if (running === true) return t('运行中')
  if (running === false) return t('已跑完')
  return t('已派发')
}

/** 汇报要用到的那几个字段，就是任务卡上显示的那几栏。 */
export interface WorkbenchReportEntry {
  text: string
  target: WorkbenchTarget
  status: WorkbenchTaskStatus
  running?: boolean
  sessionId?: string
  error?: string
}

/**
 * 给专员的一条控制消息：把它派出去的单报给它，让它汇总、说下一步。
 *
 * 专员只做调度、交互与报告，「具体活」在各自的执行会话里跑（本机或远程 Pilot）。
 * 所以这条消息只描述状态、不夹带执行指令——它会说话，但不该替执行会话动手。
 * 空列表返回空串，调用方据此把按钮拆了，而不是发一条空消息过去。
 */
export function buildProgressReport(entries: WorkbenchReportEntry[]): string {
  if (entries.length === 0) return ''
  const lines = entries.map((entry, index) =>
    [
      `${index + 1}.`,
      taskStatusLabel(entry.status, entry.running),
      targetLabel(entry.target),
      entry.text,
      entry.sessionId ? t('会话 {v1}', { v1: entry.sessionId }) : '',
      entry.error ? t('失败：{v1}', { v1: entry.error }) : '',
    ]
      .filter(Boolean)
      .join(' · '),
  )
  return [
    t(
      '汇总下面 {v1} 条任务，每条一行说清「跑到哪、下一步」；你只负责调度与汇报，不要自己动手执行。',
      { v1: entries.length },
    ),
    ...lines,
  ].join('\n')
}

/**
 * 把一条任务发出去。
 *
 * 三种目标走三条不同的通道，但都只做一件事：拿到一条会话，再把文本发进去。
 * 失败一律抛出可读原因——工作台会把这条标红，剩下的任务照常发（并行，不互相拖）。
 *
 * 工位目标也是「新开一条会话」而不是塞进专员那条对话会话：对话会话一旦被长任务
 * 占住，用户就再也插不进一句「先停一下」「你刚才说到哪了」。派单要能随时插话，
 * 就得走独立会话；代价是每条派单各占一条，这正是「同时跑几条」要的并行。
 */
export async function dispatchWorkbenchTask(
  api: WorkbenchApi,
  task: { text: string; target: WorkbenchTarget },
  desk?: { sessionId: string; workspacePath: string } | null,
  specialistId?: string,
): Promise<{ sessionId: string; workspacePath: string }> {
  const text = task.text.trim()
  if (!text) throw new Error('任务内容是空的')

  // 派出去之后留一条记录（谁派的、落到哪条会话）。记不下来不影响这一次派单：
  // 任务已经进会话了，不能因为台账写失败就告诉用户「没派出去」。
  const remember = async (
    sessionId: string,
    workspacePath: string,
    hostId: string,
  ): Promise<void> => {
    if (!api.recordDispatch || !specialistId) return
    try {
      await api.recordDispatch({
        specialistId,
        sessionId,
        workspacePath,
        hostId,
        targetName: targetLabel(task.target),
        content: text,
      })
    } catch {
      // 忽略：台账不是这次派单的前提
    }
  }

  if (task.target.kind === 'desk') {
    // 只要求「有工位目录」；会话本身是每次派单新建的，所以对话会话是否在跑都不影响。
    if (!desk?.workspacePath) throw new Error('这个专员还没有工作台目录，先建一个再派活')
    const session = await api.createSession(desk.workspacePath)
    await api.sendMessage(session.id, text)
    await remember(session.id, desk.workspacePath, '')
    return { sessionId: session.id, workspacePath: desk.workspacePath }
  }

  if (task.target.kind === 'remote') {
    const created = await api.createRemoteSession(task.target.hostId, task.target.path)
    await api.sendRemoteMessage(task.target.hostId, created.sessionId, text)
    await remember(created.sessionId, created.workspacePath, task.target.hostId)
    return { sessionId: created.sessionId, workspacePath: created.workspacePath }
  }

  const session = await api.createSession(task.target.path)
  await api.sendMessage(session.id, text)
  await remember(session.id, task.target.path, '')
  return { sessionId: session.id, workspacePath: task.target.path }
}

/**
 * 同时启动多条任务：`Promise.all` 让它们各自开跑，一条失败不影响其它条。
 *
 * 这里刻意不排队等待前一条跑完——工作台的价值就是「同时铺开几条」。
 * 专员不接这些单：它只负责调度与汇报，执行发生在各条会话自己的机器上，
 * 所以「排队」只可能出现在目标机器一侧，不会把专员的对话堵住。
 */
export async function dispatchWorkbenchTasks(
  api: WorkbenchApi,
  tasks: Array<{ text: string; target: WorkbenchTarget }>,
  desk?: { sessionId: string; workspacePath: string } | null,
  specialistId?: string,
): Promise<WorkbenchDispatchOutcome[]> {
  const results = await Promise.all(
    tasks.map(async (task) => {
      try {
        const sent = await dispatchWorkbenchTask(api, task, desk, specialistId)
        return { ok: true, ...sent }
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    }),
  )
  return results
}
