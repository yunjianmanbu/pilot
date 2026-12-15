import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type {
  RemoteHostView,
  RemoteHostSnapshot,
  Specialist,
  SpecialistCapacity,
  WorkspaceSummary,
} from '../../../shared/types'
import { hostPressure } from '../../../shared/remote-load'
import { t } from '../i18n'
import { ArrowUpRightIcon, LayersIcon, PencilIcon, RefreshIcon, UsersIcon, XIcon } from '../icons'
import { capabilityLabel } from './specialist-labels'
import { priorityLabel } from './TodoPrioritySelect'
import {
  buildProgressReport,
  dispatchWorkbenchTasks,
  targetLabel,
  taskStatusLabel,
  workbenchRemoteHosts,
  workbenchSchedules,
  workbenchTodos,
  workbenchWorkspaces,
  type WorkbenchApi,
  type WorkbenchScheduleRow,
  type WorkbenchScheduleView,
  type WorkbenchOwner,
  type WorkbenchTarget,
  type WorkbenchTaskStatus,
  type WorkbenchTodoRow,
  type WorkbenchTodoView,
  type WorkbenchWorkspaceRow,
} from './specialist-workbench-model'

/** 工作台上的一条任务。只活在这一次界面里，不写盘：它就是几张「派出去的单」。 */
interface WorkbenchTask {
  id: string
  text: string
  target: WorkbenchTarget
  status: WorkbenchTaskStatus
  sessionId?: string
  workspacePath?: string
  error?: string
  /** 会话自身的 running，派出去之后由轮询补上。 */
  running?: boolean
}

const api: WorkbenchApi = {
  createSession: (workspacePath) => window.pilot.createSession(workspacePath),
  sendMessage: (sessionId, content) => window.pilot.sendMessage(sessionId, content, 'queue'),
  createRemoteSession: (hostId, workspacePath) =>
    window.pilot.createRemoteSession(hostId, workspacePath),
  sendRemoteMessage: (hostId, sessionId, content) =>
    window.pilot.sendRemoteMessage(hostId, sessionId, content),
  // 派出去的每一单都写进专员的派单历史：对话旁那块看板读的就是这一份。
  recordDispatch: (input) =>
    window.pilot.recordSpecialistDispatch({ ...input, source: 'workbench' }),
}

/** 工作台只需要知道「落在哪个目录、哪条会话」，不拿整份专员记录。 */
type WorkbenchDesk = { sessionId: string; workspacePath: string }

/**
 * 待办与定时任务的兜底刷新间隔。
 *
 * 主进程在待办/定时任务变化时会推 `todos.changed` / `scheduled.changed`，这里主要靠事件；
 * 定时轮询只覆盖「事件发生在本进程之外」（手机端改了待办、对端同步过来）那几种情况，
 * 所以周期比余量那块松，避免一分钟里打十几次 IPC。
 */
const HANDWORK_POLL_MS = 15000

/**
 * 工作台的四个分区。
 *
 * 为什么分页而不是继续纵向堆七块：嵌在会话页右栅里时只有 360px 宽，
 * 七块一路排下去要滚四五屏，用户看不到「还能派几个」和「我交待的事还挂着几件」
 * 这两条最关键的结论。资源区的列表又长，会把真正要天天看的待办压到屏幕外。
 * 分区后一屏就能读到概览，内容各归其位。
 */
/**
 * 四个分区页签。派活（并行任务）不在其中：它常驻在状态带下方——
 * 「随时要发一条」是动作区，藏到页签后面只多一步。
 */
type WorkbenchTab = 'resource' | 'todo' | 'schedule' | 'capability'

/** 派活目标下拉里的一项：key 是它的稳定标识，用来在 select 里对上号。 */
type WorkbenchTargetOption = { key: string; label: string; target: WorkbenchTarget }

/** 同一个目标在资源区和下拉里必须给出同一个 key，否则选中态与 select 值会错位。 */
function targetOptionKey(target: WorkbenchTarget): string {
  if (target.kind === 'desk') return 'desk'
  if (target.kind === 'local') return `local:${target.path}`
  return `remote:${target.hostId}:${target.path}`
}

/**
 * 专员工作台：这个专员的「调度台」。
 *
 * 与详情页的区别是它管的是**资源与在跑的单**：哪些工作区、哪些远程机器现在可用、
 * 各自多忙，以及把几条任务同时铺到这些目标上。对话仍然回到它自己的那条会话
 * （「进入对话」），这里不重复实现聊天。
 */
export function SpecialistWorkbench({
  specialist,
  desk,
  workspaces,
  remoteHosts,
  onClose,
  embedded = false,
  capacity = null,
  onOpenDesk,
  onOpenSession,
  onOpenRemoteSession,
  onNotice,
  onError,
  dispatchBoard,
}: {
  specialist: Specialist
  desk: WorkbenchDesk | null
  workspaces: WorkspaceSummary[]
  remoteHosts: RemoteHostView[]
  /**
   * 关掉工作台。面板里是「回到详情」，右栅里是「收起右栅」：
   * 语义由调用方决定，这里只负责给个出口。不传就不显示那个按钮。
   */
  onClose?: () => void
  /**
   * 嵌在会话页右栅里。
   *
   * 右栅已经有标题与收起按钮，这里就不再重复一遍标题行；
   * 「进入对话」也不需要——用户本来就在这个专员的对话页上。
   */
  embedded?: boolean
  /**
   * 余量（主进程 `pilot:specialist-capacity`）。
   *
   * 只有会话页右栅那个入口有这份数字；面板版（`SpecialistsPanel`）里没有，
   * 所以是可选的 —— 读不到就不显示这个 chip，不编一个 0 出来。
   */
  capacity?: SpecialistCapacity | null
  /** 进它自己的那条对话：由外层负责切工作区/会话。 */
  onOpenDesk: () => void
  onOpenSession: (workspacePath: string, sessionId: string) => void
  onOpenRemoteSession: (hostId: string, sessionId: string) => void
  onNotice?: (message: string) => void
  onError?: (message: string) => void
  /**
   * 派单看板（专员的全部派单记录）。
   *
   * 放到派活分区里，而不是在右栅里与工作台并列堆成第二块：两者说的都是「派出去的单」，
   * 分开发就得分两次滚动、还要对两处数字。没传就不渲染（面板版自带看板）。
   */
  dispatchBoard?: ReactNode
}) {
  const [hosts, setHosts] = useState<RemoteHostView[]>(remoteHosts)
  const [busyHost, setBusyHost] = useState<string | null>(null)
  const [expandedHost, setExpandedHost] = useState<string | null>(null)
  const [remoteSnapshots, setRemoteSnapshots] = useState<Record<string, RemoteHostSnapshot>>({})
  const [target, setTarget] = useState<WorkbenchTarget>({ kind: 'desk' })
  // 默认落在「待办」：它是用户每次进来最想确认的那一条。
  const [tab, setTab] = useState<WorkbenchTab>('todo')
  const [draft, setDraft] = useState('')
  /** 目标清单默认收起：平时只留一行「发到哪」，要换目标才展开。 */
  const [targetPickerOpen, setTargetPickerOpen] = useState(false)
  const [tasks, setTasks] = useState<WorkbenchTask[]>([])
  const [starting, setStarting] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [reporting, setReporting] = useState(false)
  const tasksRef = useRef<WorkbenchTask[]>([])
  const sequence = useRef(0)

  tasksRef.current = tasks

  // 远程主机列表由 App 共享；专员面板打开时又把最新一份传下来。
  useEffect(() => setHosts(remoteHosts), [remoteHosts])

  const rows = useMemo(
    () => workbenchWorkspaces(specialist, workspaces, desk?.workspacePath),
    [specialist, workspaces, desk?.workspacePath],
  )
  const remoteScope = useMemo(
    () => workbenchRemoteHosts(specialist, hosts),
    [specialist, hosts],
  )

  /**
   * 待办与定时任务的归属：只看落盘在每一项上的 specialistId，不看工作区范围。
   * 工位会话只用来决定行上标「专员工位」还是会话标题。
   */
  const handworkOwner = useMemo<WorkbenchOwner>(
    () => ({
      specialistId: specialist.id,
      deskSessionId: desk?.sessionId ?? null,
    }),
    [specialist.id, desk?.sessionId],
  )

  const [todoView, setTodoView] = useState<WorkbenchTodoView | null>(null)
  const [scheduleView, setScheduleView] = useState<WorkbenchScheduleView | null>(null)
  // 拉取是异步的，事件可能比 state 更新更早到：归属始终读最新的一份。
  const ownerRef = useRef(handworkOwner)
  ownerRef.current = handworkOwner

  const loadHandwork = useCallback(async (): Promise<void> => {
    const owner = ownerRef.current
    try {
      const [todoGroups, scheduleGroups] = await Promise.all([
        window.pilot.allTodos(),
        window.pilot.allScheduledTasks(),
      ])
      setTodoView(workbenchTodos(todoGroups, owner))
      setScheduleView(workbenchSchedules(scheduleGroups, owner))
    } catch {
      // 读不到就保留上一次的数字：错的数字比没有更糟（与余量那块同一处理）。
    }
  }, [])

  useEffect(() => {
    void loadHandwork()
    const timer = setInterval(() => void loadHandwork(), HANDWORK_POLL_MS)
    const off = window.pilot.onEvent((event) => {
      if (event.type !== 'todos.changed' && event.type !== 'scheduled.changed') return
      void loadHandwork()
    })
    return () => {
      clearInterval(timer)
      off()
    }
  }, [loadHandwork, handworkOwner])

  /** 本地任务的状态来自会话列表；远程任务来自对端快照。两条通道各自失败不影响对方。 */
  const refreshTaskStates = useCallback(async (): Promise<void> => {
    const live = tasksRef.current.filter((entry) => entry.status === 'sent' && entry.sessionId)
    if (live.length === 0) return
    const byWorkspace = new Map<string, string[]>()
    const byHost = new Map<string, string[]>()
    for (const entry of live) {
      if (entry.target.kind === 'remote') {
        byHost.set(entry.target.hostId, [...(byHost.get(entry.target.hostId) ?? []), entry.sessionId!])
      } else {
        // 本机任务与工位任务都在某个工作区目录里，只是工位的路径记在任务上。
        const path = entry.target.kind === 'local' ? entry.target.path : entry.workspacePath
        if (!path) continue
        byWorkspace.set(path, [...(byWorkspace.get(path) ?? []), entry.sessionId!])
      }
    }

    const running = new Map<string, boolean>()
    for (const [workspacePath, ids] of byWorkspace) {
      try {
        const list = await window.pilot.listSessions(workspacePath)
        for (const summary of list) {
          if (ids.includes(summary.id)) running.set(summary.id, summary.running)
        }
      } catch {
        // 工作区被移除/不可读：状态保持上一次的样子，不把任务标成失败。
      }
    }
    for (const [hostId, ids] of byHost) {
      try {
        const snapshot = await window.pilot.remoteSessions(hostId)
        for (const summary of snapshot.sessions) {
          if (ids.includes(summary.id)) running.set(summary.id, summary.running)
        }
      } catch {
        // 对端暂时连不上：同上，只保留旧状态。
      }
    }
    if (running.size === 0) return
    setTasks((previous) =>
      previous.map((entry) =>
        entry.sessionId && running.has(entry.sessionId)
          ? { ...entry, running: running.get(entry.sessionId) }
          : entry,
      ),
    )
  }, [])

  const hasSent = tasks.some((entry) => entry.status === 'sent')
  useEffect(() => {
    if (!hasSent) return
    void refreshTaskStates()
    const timer = setInterval(() => void refreshTaskStates(), 8000)
    return () => clearInterval(timer)
  }, [hasSent, refreshTaskStates])

  const refreshHosts = useCallback(async (): Promise<void> => {
    try {
      const list = await window.pilot.remoteHosts()
      setHosts(list)
    } catch (error) {
      onError?.(error instanceof Error ? error.message : String(error))
    }
  }, [onError])

  const toggleHostConnection = useCallback(
    async (host: RemoteHostView): Promise<void> => {
      setBusyHost(host.id)
      try {
        const next =
          host.state === 'online'
            ? await window.pilot.disconnectRemoteHost(host.id)
            : await window.pilot.connectRemoteHost(host.id)
        setHosts((previous) => previous.map((entry) => (entry.id === next.id ? next : entry)))
        if (next.state === 'online') {
          const snapshot = await window.pilot.remoteWorkspaces(host.id)
          setRemoteSnapshots((previous) => ({
            ...previous,
            [host.id]: { ...(previous[host.id] ?? { sessions: [], roots: [] }), ...snapshot },
          }))
        }
      } catch (error) {
        onError?.(error instanceof Error ? error.message : String(error))
      } finally {
        setBusyHost(null)
      }
    },
    [onError],
  )

  const expandHost = useCallback(
    async (host: RemoteHostView): Promise<void> => {
      if (expandedHost === host.id) {
        setExpandedHost(null)
        return
      }
      setExpandedHost(host.id)
      if (remoteSnapshots[host.id]) return
      try {
        const snapshot = await window.pilot.remoteWorkspaces(host.id)
        setRemoteSnapshots((previous) => ({
          ...previous,
          [host.id]: {
            sessions: previous[host.id]?.sessions ?? [],
            workspaces: snapshot.workspaces,
            roots: snapshot.roots,
          },
        }))
      } catch (error) {
        onError?.(error instanceof Error ? error.message : String(error))
      }
    },
    [expandedHost, remoteSnapshots, onError],
  )

  const addDraft = (): void => {
    const text = draft.trim()
    if (!text) return
    sequence.current += 1
    setTasks((previous) => [
      ...previous,
      { id: `task-${Date.now()}-${sequence.current}`, text, target, status: 'queued' },
    ])
    setDraft('')
  }

  const patchTask = (id: string, patch: Partial<WorkbenchTask>): void => {
    setTasks((previous) => previous.map((entry) => (entry.id === id ? { ...entry, ...patch } : entry)))
  }

  const startAll = useCallback(async (): Promise<void> => {
    const queued = tasksRef.current.filter((entry) => entry.status === 'queued')
    if (queued.length === 0 || starting) return
    setStarting(true)
    setNotice(null)
    setTasks((previous) =>
      previous.map((entry) =>
        entry.status === 'queued' ? { ...entry, status: 'starting', error: undefined } : entry,
      ),
    )
    const outcomes = await dispatchWorkbenchTasks(
      api,
      queued.map((entry) => ({ text: entry.text, target: entry.target })),
      desk,
      specialist.id,
    )
    setTasks((previous) =>
      previous.map((entry) => {
        const index = queued.findIndex((queuedEntry) => queuedEntry.id === entry.id)
        if (index === -1) return entry
        const outcome = outcomes[index]
        if (!outcome || !outcome.ok) {
          return { ...entry, status: 'failed', error: outcome?.error ?? t('派单失败') }
        }
        return {
          ...entry,
          status: 'sent',
          sessionId: outcome.sessionId,
          workspacePath: outcome.workspacePath,
          error: undefined,
        }
      }),
    )
    const ok = outcomes.filter((entry) => entry.ok).length
    const failed = outcomes.length - ok
    setNotice(
      t('已启动 {v1} 条任务{v2}', {
        v1: ok,
        v2: failed > 0 ? t('，{v1} 条没发出去', { v1: failed }) : '',
      }),
    )
    setStarting(false)
    onNotice?.(t('已派 {v1} 条，打开会话看进度', { v1: ok }))
    void refreshTaskStates()
  }, [desk, onNotice, refreshTaskStates, starting, specialist.id])

  const statusText = (task: WorkbenchTask): string => taskStatusLabel(task.status, task.running)

  /**
   * 把已派出去的单汇报给专员（发回它自己的对话会话）。
   *
   * 专员是控制面：调度、跟你对话、做汇总；真正的活在各自会话里跑。
   * 所以这条消息只报状态、带会话 id，让专员去盯、去问、去决定下一步，
   * 而不是把执行指令塞进对话里让它自己干。
   */
  const reportToDesk = useCallback(async (): Promise<void> => {
    if (!desk?.sessionId || reporting) return
    const entries = tasksRef.current.filter(
      (entry) => entry.status === 'sent' || entry.status === 'failed',
    )
    const message = buildProgressReport(entries)
    if (!message) return
    setReporting(true)
    try {
      await window.pilot.sendMessage(desk.sessionId, message, 'queue')
      setNotice(t('已把 {v1} 条进度汇报给专员', { v1: entries.length }))
      onNotice?.(t('已汇报给 {v1}', { v1: specialist.name }))
    } catch (error) {
      onError?.(error instanceof Error ? error.message : String(error))
    } finally {
      setReporting(false)
    }
  }, [desk?.sessionId, onError, onNotice, reporting, specialist.name])

  const statusClass = (task: WorkbenchTask): string => {
    if (task.status === 'failed') return 'specialists-task failed'
    if (task.status === 'sent' && task.running === false) return 'specialists-task done'
    if (task.status === 'sent') return 'specialists-task live'
    return 'specialists-task'
  }

  const hostBusyLine = (host: RemoteHostView): string => {
    if (!host.load) return t('还没有上报负载')
    const { level } = hostPressure(host.load)
    if (level === 'stale') return t('资源上报已过期')
    const cpu = host.load.resource?.cpuPercent
    return t('运行 {v1} 个 · 排队 {v2} 条{cpu}', {
      v1: host.load.activeRuns,
      v2: host.load.queuedMessages,
      cpu: typeof cpu === 'number' ? t(' · CPU {v1}%', { v1: Math.round(cpu) }) : '',
    })
  }

  const hostStateText = (host: RemoteHostView): string => {
    if (host.state === 'online') return t('在线')
    if (host.state === 'connecting') return t('连接中')
    if (host.state === 'error') return t('出错')
    return t('未连接')
  }

  const scopeText =
    specialist.scope === 'selected'
      ? t('指定 {v1} 个工作区', { v1: (specialist.workspacePaths ?? []).length })
      : specialist.scope === 'roots'
        ? t('主仓库 + 成员仓库')
        : t('全部工作区')

  const deskKnown = desk !== null
  const targetView = ((): WorkbenchTarget | null => {
    if (target.kind === 'desk') return deskKnown ? target : null
    if (target.kind === 'local') return rows.some((row) => row.path === target.path) ? target : null
    return remoteScope.hosts.some((host) => host.id === target.hostId) ? target : null
  })()

  /**
   * 派活区里的目标下拉：不必先翻到资源区点一行，就在要发任务的地方选。
   * 远程目标只列已连接并取到清单的那些工作区——连不上时给不出路径，列了也点不动。
   */
  const targetOptions: WorkbenchTargetOption[] = []
  if (deskKnown) {
    targetOptions.push({
      key: 'desk',
      label: t('专员工位（对话不占用）'),
      target: { kind: 'desk' },
    })
  }
  for (const row of rows) {
    targetOptions.push({
      key: targetOptionKey({ kind: 'local', path: row.path, name: row.name }),
      label: `${row.name} · ${t('{v1} 条会话', { v1: row.sessionCount })}`,
      target: { kind: 'local', path: row.path, name: row.name },
    })
  }
  for (const host of remoteScope.hosts) {
    for (const workspace of remoteSnapshots[host.id]?.workspaces ?? []) {
      targetOptions.push({
        key: targetOptionKey({
          kind: 'remote',
          hostId: host.id,
          hostName: host.deviceName,
          path: workspace.path,
          name: workspace.name,
        }),
        label: `${host.deviceName} · ${workspace.name}`,
        target: {
          kind: 'remote',
          hostId: host.id,
          hostName: host.deviceName,
          path: workspace.path,
          name: workspace.name,
        },
      })
    }
  }

  /**
   * 目标条上的两段字：名字给「发到哪」，路径给「哪个目录」。
   * 路径只在一行里省略显示，完整值走 title；名字与路径都直接读现有 target，不另存一份。
   */
  const goalBar = targetView
    ? targetView.kind === 'desk'
      ? { name: t('专员工位'), path: desk?.workspacePath ?? '' }
      : targetView.kind === 'local'
        ? { name: targetView.name || targetView.path, path: targetView.path }
        : {
            name: `${targetView.hostName} · ${targetView.name || targetView.path}`,
            path: targetView.path,
          }
    : null

  /**
   * 在跑数：主进程现算过余量就以它为准（与状态带第一格同一口径）；拿不到时
   * 退回本组件自己数的「已派出去的任务数」，两种算法只在这里出现一次。
   */
  const runningCount = capacity
    ? capacity.running
    : tasks.filter((entry) => entry.status === 'sent').length

  /** 四个分区页签：只有名字与条数角标，数字概览已挪到上面的状态带。 */
  const tabs: { id: WorkbenchTab; label: string; value: string }[] = [
    { id: 'resource', label: t('资源'), value: String(rows.length + remoteScope.hosts.length) },
    { id: 'todo', label: t('待办'), value: String(todoView?.pending ?? 0) },
    { id: 'schedule', label: t('定时'), value: String(scheduleView?.total ?? 0) },
    { id: 'capability', label: t('能力'), value: String(specialist.capabilities.length) },
  ]

  return (
    <div className={`specialists-workbench${embedded ? ' is-embedded' : ''}`}>
      <div className="specialists-view-head">
        {embedded ? (
          <p className="specialists-view-sub">
            {scopeText} · {t('{v1} 台远程 Pilot 在范围内', { v1: remoteScope.hosts.length })}
          </p>
        ) : (
          <>
            <div className="specialists-view-head-main">
              <h2>{t('{v1} · 工作台', { v1: specialist.name })}</h2>
              <p className="specialists-view-sub">
                {scopeText} · {t('{v1} 台远程 Pilot 在范围内', { v1: remoteScope.hosts.length })}
              </p>
            </div>
            <div className="specialists-view-actions">
              {deskKnown ? (
                <button
                  type="button"
                  className="button ghost small"
                  title={t('对话会话不接任务，随时可以进来插话')}
                  onClick={onOpenDesk}
                >
                  <UsersIcon width={13} height={13} />
                  {t('进入对话')}
                </button>
              ) : null}
              {onClose ? (
                <button type="button" className="button ghost small" onClick={onClose}>
                  <PencilIcon width={13} height={13} />
                  {t('回到详情')}
                </button>
              ) : null}
            </div>
          </>
        )}
      </div>

      {/*
        状态带：一行 chips 把「还能派几个、在手几件事、范围多大」摊在顶上。

        页签只留四个分区名，数字改用角标；这几条是每看一眼都想确认的结论，
        不该需要先切一次页签才看得到。
        拿不到主进程现算的余量时整格不显示——编一个 0 会让人以为还能随便派。

        每条拆成「标签 + 数值」两个 span：标签用弱色、数值加粗，扫一眼先看到数字；
        文案不再拼成「余量 2/3」，否则整条只能同色同重。
      */}
      <div className="specialists-status-band">
        {capacity ? (
          <span
            className={`specialists-status-chip${
              capacity.limit > 0 && capacity.free <= 0 ? ' is-full' : ''
            }`}
            title={t('在跑 {v1}，排队 {v2}', { v1: capacity.running, v2: capacity.queued })}
          >
            <span className="specialists-status-chip-label">{t('余量')}</span>
            <span className="specialists-status-chip-value">
              {capacity.free}/{capacity.limit}
            </span>
          </span>
        ) : null}
        <span className="specialists-status-chip">
          <span className="specialists-status-chip-label">{t('在跑')}</span>
          <span className="specialists-status-chip-value">{runningCount}</span>
        </span>
        <span className="specialists-status-chip">
          <span className="specialists-status-chip-label">{t('待办')}</span>
          <span className="specialists-status-chip-value">{todoView?.pending ?? 0}</span>
        </span>
        <span className="specialists-status-chip">
          <span className="specialists-status-chip-label">{t('定时')}</span>
          <span className="specialists-status-chip-value">{scheduleView?.total ?? 0}</span>
        </span>
        <span className="specialists-status-chip is-scope" title={scopeText}>
          {scopeText}
        </span>
      </div>

      <section className="specialists-block specialists-dispatch">
        <div className="specialists-workbench-block-head">
          <h3>{t('并行任务')}</h3>
          {/*
            机制说明只在真有任务时给：队列空的时候下面那句空态已经说了「下一步干什么」，
            两段弱文字叠在一起，读者要自己分辨哪句是解释、哪句是「还没东西」。
          */}
          {tasks.length > 0 ? (
            <span className="specialists-block-hint">
              {t('每条任务各开一条会话，同时跑；专员的对话会话不接收任务，随时能插话。')}
            </span>
          ) : null}
        </div>
        {/*
          目标条：一行说清「这一单发到哪」，路径放不下就省略。
          换目标才展开清单 —— 平时不占地方，也不必先翻到资源区点一行。
          清单直接铺既有 targetOptions（由 rows / 远程快照算出来），点了就是 setTarget。
        */}
        <div className="specialists-goal-bar">
          <div className="specialists-goal-bar-main" title={goalBar?.path || undefined}>
            <span className="specialists-goal-bar-name">
              {goalBar ? goalBar.name : t('没有可用的目标')}
            </span>
            {goalBar?.path ? (
              <span className="specialists-goal-bar-path">{goalBar.path}</span>
            ) : null}
          </div>
          <button
            type="button"
            className="button ghost small"
            aria-expanded={targetPickerOpen}
            onClick={() => setTargetPickerOpen((open) => !open)}
          >
            {targetPickerOpen ? t('收起') : t('换目标')}
          </button>
        </div>
        {targetPickerOpen ? (
          <div className="specialists-workbench-list specialists-goal-picker">
            {targetOptions.map((option) => (
              <button
                key={option.key}
                type="button"
                className={`specialists-target is-compact${
                  targetView && targetOptionKey(targetView) === option.key ? ' active' : ''
                }`}
                onClick={() => {
                  setTarget(option.target)
                  setTargetPickerOpen(false)
                }}
              >
                <span className="specialists-target-name">{option.label}</span>
              </button>
            ))}
            {targetOptions.length === 0 ? (
              <p className="specialists-empty-line">
                {t('范围里还没有可派的目标：先给它加一个工作区。')}
              </p>
            ) : null}
          </div>
        ) : null}
        <textarea
          className="specialists-goal-input"
          rows={3}
          value={draft}
          placeholder={t('例如：把 orders 的导出拆成后台任务，并补一个回归测试')}
          onChange={(event) => setDraft(event.target.value)}
        />
        {/*
          按钮区：主操作紧跟输入框，其余三个 ghost 小按钮另起一行。
          外层这层只是为了让「宽栅（≥520px）时两行合成一行」有一个共同父级 ——
          窄栅仍然是竖着两行，与之前一模一样。
        */}
        <div className="specialists-dispatch-actions">
          <div className="specialists-compose-actions">
            <button
              type="button"
              className="button primary"
              disabled={!draft.trim() || !targetView}
              onClick={addDraft}
            >
              {t('加入队列')}
            </button>
          </div>
          {/* 其余三个收成一行 ghost 小按钮：窄栅里横向排开，不换行也不挤出边界。 */}
          <div className="specialists-form-actions is-toolbar">
            <button
              type="button"
              className="button ghost small"
              disabled={starting || tasks.every((entry) => entry.status !== 'queued')}
              onClick={() => void startAll()}
            >
              {t('全部启动')}
            </button>
            <button
              type="button"
              className="button ghost small"
              disabled={tasks.length === 0}
              onClick={() => setTasks((previous) => previous.filter((entry) => entry.status !== 'sent' && entry.status !== 'failed'))}
            >
              {t('清空已完成')}
            </button>
            <button
              type="button"
              className="button ghost small"
              title={
                desk?.sessionId
                  ? t('把这几条的状态汇总发给专员，让它接着盯、接着汇报')
                  : t('先给这个专员建工作台，才有对话会话可汇报')
              }
              disabled={!desk?.sessionId || reporting || !tasks.some((entry) => entry.status === 'sent' || entry.status === 'failed')}
              onClick={() => void reportToDesk()}
            >
              {reporting ? t('汇报中…') : t('汇报给专员')}
            </button>
          </div>
        </div>
        {notice ? <p className="specialists-block-hint">{notice}</p> : null}
        <div className="specialists-workbench-list">
          {tasks.length === 0 ? (
            <p className="specialists-empty-line">
              {t('队列是空的：在上面写一句要它做的事，选好目标再加进来。')}
            </p>
          ) : null}
          {tasks.map((task) => (
            <div
              key={task.id}
              className={statusClass(task)}
              /* 完整路径只进 title：360px 右栅里再印一遍会被压成三行。 */
              title={
                task.target.kind === 'desk'
                  ? task.workspacePath || desk?.workspacePath || ''
                  : task.target.path
              }
            >
              <div className="specialists-task-head">
                <span className="specialists-task-dot" aria-hidden="true" />
                <span className="specialists-task-status">{statusText(task)}</span>
                <span className="specialists-task-target">{targetLabel(task.target)}</span>
                <div className="specialists-task-actions">
                  {task.sessionId ? (
                    <button
                      type="button"
                      className="icon-button"
                      title={t('打开')}
                      aria-label={t('打开')}
                      onClick={() => {
                        if (task.target.kind === 'remote') {
                          onOpenRemoteSession(task.target.hostId, task.sessionId!)
                          return
                        }
                        const path = task.workspacePath || desk?.workspacePath || ''
                        if (path) onOpenSession(path, task.sessionId!)
                      }}
                    >
                      <ArrowUpRightIcon width={13} height={13} />
                    </button>
                  ) : task.status === 'queued' || task.status === 'failed' ? (
                    <button
                      type="button"
                      className="icon-button"
                      title={t('重试')}
                      aria-label={t('重试')}
                      onClick={() => patchTask(task.id, { status: 'queued', error: undefined })}
                    >
                      <RefreshIcon width={13} height={13} />
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="icon-button"
                    title={t('移除')}
                    aria-label={t('移除')}
                    onClick={() => setTasks((previous) => previous.filter((entry) => entry.id !== task.id))}
                  >
                    <XIcon width={13} height={13} />
                  </button>
                </div>
              </div>
              <p className="specialists-task-text">{task.text}</p>
              {task.error ? <p className="specialists-host-error">{task.error}</p> : null}
            </div>
          ))}
        </div>
        {dispatchBoard ?? null}
      </section>

      {/*
        分页区：资源 / 待办 / 定时 / 能力，一次只渲染一组。

        为什么不再把七块一路排下去：右栅只有 360px 宽，纵向堆叠要滚四五屏，
        「交待的事还挂着几件」与「还能派几个」这两条最该随时可见的结论会被推到屏幕外。
        数字已挪到状态带，这里只留分区名与条数角标。
      */}
      <div className="specialists-workbench-tabs" role="tablist">
        {tabs.map((entry) => (
          <button
            key={entry.id}
            type="button"
            role="tab"
            aria-selected={tab === entry.id}
            className={`specialists-tab${tab === entry.id ? ' active' : ''}`}
            onClick={() => setTab(entry.id)}
          >
            <span className="specialists-tab-label">{entry.label}</span>
            <span className="specialists-tab-value">{entry.value}</span>
          </button>
        ))}
      </div>

      {tab === 'resource' ? (
      <div className="specialists-workbench-grid">
        <section className="specialists-block">
          <h3>{t('可派活的工作区')}</h3>
          {/* 说明段只在真有行时出现：空的时候下面那句空态自己说得清楚。 */}
          {rows.length > 0 ? (
            <p className="specialists-block-hint">
              {t('只列这个专员范围内的。点一行设为任务目标，并行任务就在上面；鼠标停在行上可看完整路径。')}
            </p>
          ) : null}
          <div className="specialists-workbench-list">
            {rows.map((row) => (
              <WorkspaceChoice
                key={row.path}
                row={row}
                active={target.kind === 'local' && target.path === row.path}
                onPick={() => {
                  setTarget({ kind: 'local', path: row.path, name: row.name })
                }}
              />
            ))}
            {rows.length === 0 ? (
              <p className="specialists-empty-line">{t('范围里还没有工作区。')}</p>
            ) : null}
          </div>
          {deskKnown ? (
            <button
              type="button"
              className={`specialists-target is-compact${
                target.kind === 'desk' ? ' active' : ''
              }`}
              title={desk.workspacePath}
              onClick={() => {
                setTarget({ kind: 'desk' })
              }}
            >
              <span className="specialists-target-name">{t('专员工位')}</span>
              <span className="specialists-target-meta">{t('对话不占用')}</span>
            </button>
          ) : null}
        </section>

        <section className="specialists-block">
          <div className="specialists-workbench-block-head">
            <h3>{t('远程 Pilot')}</h3>
            <button type="button" className="button ghost small" onClick={() => void refreshHosts()}>
              <LayersIcon width={13} height={13} />
              {t('刷新')}
            </button>
          </div>
          {remoteScope.hosts.length > 0 ? (
            <p className="specialists-block-hint">
              {t('范围内的机器与它们的资源状态；连接后才能把任务派到对端工作区。')}
            </p>
          ) : null}
          <div className="specialists-workbench-list">
            {remoteScope.hosts.map((host) => {
              const snapshot = remoteSnapshots[host.id]
              return (
                <div key={host.id} className="specialists-host">
                  <div className="specialists-host-head">
                    <span className={`specialists-host-state ${host.state}`}>
                      {hostStateText(host)}
                    </span>
                    <strong>{host.deviceName}</strong>
                    <span className="specialists-host-busy">{hostBusyLine(host)}</span>
                    <button
                      type="button"
                      className="button ghost small"
                      disabled={busyHost === host.id}
                      onClick={() => void toggleHostConnection(host)}
                    >
                      {host.state === 'online' ? t('断开') : t('连接')}
                    </button>
                    <button
                      type="button"
                      className="button ghost small"
                      onClick={() => void expandHost(host)}
                    >
                      {expandedHost === host.id ? t('收起') : t('工作区')}
                    </button>
                  </div>
                  {host.error ? <p className="specialists-host-error">{host.error}</p> : null}
                  {expandedHost === host.id ? (
                    <div className="specialists-workbench-list">
                      {(snapshot?.workspaces ?? []).map((workspace) => (
                        <button
                          key={workspace.path}
                          type="button"
                          className={`specialists-target is-compact${
                            target.kind === 'remote' &&
                            target.hostId === host.id &&
                            target.path === workspace.path
                              ? ' active'
                              : ''
                          }`}
                          title={workspace.path}
                          onClick={() => {
                            setTarget({
                              kind: 'remote',
                              hostId: host.id,
                              hostName: host.deviceName,
                              path: workspace.path,
                              name: workspace.name,
                            })
                          }}
                        >
                          <span className="specialists-target-name">{workspace.name}</span>
                        </button>
                      ))}
                      {!snapshot || snapshot.workspaces.length === 0 ? (
                        <p className="specialists-empty-line">
                          {t('先点「连接」，连上之后这里列出对端工作区。')}
                        </p>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              )
            })}
            {remoteScope.hosts.length === 0 ? (
              <p className="specialists-empty-line">{t('范围里还没有远程 Pilot。')}</p>
            ) : null}
            {remoteScope.outside.map((id) => (
              <p key={id} className="specialists-block-hint">
                {t('{v1}（在清单里，但当前连不上）', { v1: id })}
              </p>
            ))}
          </div>
        </section>
      </div>
      ) : null}

      {/*
        两块「在手活儿」：待办与定时任务。

        它们跟资源区的区别是「已经是具体的事」：待办是还没发出去的一句话，定时任务是
        到点会自己跑起来的一句话。用户在这个页面上最想确认的就是「我交待的事还挂着几件」
        「明天早上那件还会不会自己跑」，两者都是点开就能回到对应会话去处理，
        所以这里只列不编，不重复一份编辑能力。
      */}
      {tab === 'todo' ? (
      <section className="specialists-block">
        <div className="specialists-workbench-block-head">
          <h3>{t('待办')}</h3>
          <button type="button" className="button ghost small" onClick={() => void loadHandwork()}>
            <RefreshIcon width={13} height={13} />
            {t('刷新')}
          </button>
        </div>
        {todoView && todoView.pending > 0 ? (
          <p className="specialists-block-hint">
            {t('它名下 {v1} 条待发送，分布在 {v2} 条会话上；点一行去那条会话里处理。', {
              v1: todoView.pending,
              v2: todoView.sessions,
            })}
          </p>
        ) : null}
        <div className="specialists-workbench-list">
          {(todoView?.rows ?? []).map((row) => (
            <TodoChoice
              key={row.id}
              row={row}
              onOpen={() => onOpenSession(row.workspacePath, row.sessionId)}
            />
          ))}
          {todoView && todoView.pending === 0 ? (
            <p className="specialists-empty-line">
              {t('这个专员名下还没有待办：在它的会话里交待一句，或让它自己记一条。')}
            </p>
          ) : null}
          {todoView && todoView.hidden > 0 ? (
            <p className="specialists-block-hint">
              {t('还有 {v1} 条没列出，去左上角的待办面板看全部。', { v1: todoView.hidden })}
            </p>
          ) : null}
        </div>
      </section>
      ) : null}

      {tab === 'schedule' ? (
      <section className="specialists-block">
        <div className="specialists-workbench-block-head">
          <h3>{t('定时任务')}</h3>
        </div>
        {scheduleView && scheduleView.total > 0 ? (
          <p className="specialists-block-hint">
            {t('它名下 {v1} 条，按「接下来会自己跑」排序；点一行去那条会话里改时间或停掉。', {
              v1: scheduleView.total,
            })}
          </p>
        ) : null}
        <div className="specialists-workbench-list">
          {(scheduleView?.rows ?? []).map((row) => (
            <ScheduleChoice
              key={row.id}
              row={row}
              onOpen={() => onOpenSession(row.workspacePath, row.sessionId)}
            />
          ))}
          {scheduleView && scheduleView.total === 0 ? (
            <p className="specialists-empty-line">
              {t('这个专员名下还没有定时任务：派给它、或在它的会话里建一条。')}
            </p>
          ) : null}
          {scheduleView && scheduleView.hidden > 0 ? (
            <p className="specialists-block-hint">
              {t('还有 {v1} 条没列出，去「定时任务」面板看全部。', { v1: scheduleView.hidden })}
            </p>
          ) : null}
        </div>
      </section>
      ) : null}

      {tab === 'capability' ? (
      <section className="specialists-block">
        <h3>{t('开放的能力')}</h3>
        <div className="specialists-tags">
          {specialist.capabilities.length === 0 ? (
            <span className="specialists-empty-line">{t('这一路都没开。')}</span>
          ) : (
            specialist.capabilities.map((capability) => (
              <span key={capability} className="specialists-tag">
                {capabilityLabel(capability)}
              </span>
            ))
          )}
        </div>
      </section>
      ) : null}
    </div>
  )
}

/** 待办一行：内容 + 优先级/工位/会话，点一下回到那条会话。 */
function TodoChoice({ row, onOpen }: { row: WorkbenchTodoRow; onOpen: () => void }) {
  return (
    <button type="button" className="specialists-handwork-row" onClick={onOpen}>
      <span className="specialists-handwork-text">{row.text}</span>
      <span className="specialists-target-meta">
        {[
          priorityLabel(row.priority),
          row.onDesk ? t('专员工位') : row.sessionTitle,
        ]
          .filter(Boolean)
          .join(' · ')}
      </span>
    </button>
  )
}

/** 定时任务一行：到点会做什么 + 什么时候跑，点一下回到那条会话。 */
function ScheduleChoice({ row, onOpen }: { row: WorkbenchScheduleRow; onOpen: () => void }) {
  return (
    <button
      type="button"
      className={row.enabled ? 'specialists-handwork-row' : 'specialists-handwork-row is-paused'}
      onClick={onOpen}
    >
      <span className="specialists-handwork-text">{row.content}</span>
      <span className="specialists-target-meta">
        {[
          row.when,
          row.onDesk ? t('专员工位') : row.sessionTitle,
          row.enabled ? '' : t('已暂停'),
          row.lastStatus === 'failed' ? t('上次跑失败') : '',
        ]
          .filter(Boolean)
          .join(' · ')}
      </span>
    </button>
  )
}

/** 资源区的一行工作区：一行放下名字与会话数，完整路径走 title，点一下设为任务目标。 */
function WorkspaceChoice({
  row,
  active,
  onPick,
}: {
  row: WorkbenchWorkspaceRow
  active: boolean
  onPick: () => void
}) {
  return (
    <button
      type="button"
      className={`specialists-target is-compact${active ? ' active' : ''}`}
      title={row.path}
      onClick={onPick}
    >
      <span className="specialists-target-name">{row.name}</span>
      <span className="specialists-target-meta">
        {[
          row.isDesk ? t('专员工位') : '',
          row.outsideList ? t('不在当前列表') : '',
          t('{v1} 条会话', { v1: row.sessionCount }),
        ]
          .filter(Boolean)
          .join(' · ')}
      </span>
    </button>
  )
}
