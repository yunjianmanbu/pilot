import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react'
import type {
  ApiKeyState,
  ApprovalMode,
  ApprovalRequest,
  MessageDelivery,
  RunRecord,
  RunningProcessSummary,
  ScheduledTask,
  ScheduledTaskInput,
  Session,
  SessionArtifact,
  SessionProcessSummary,
  Specialist,
  TodoItem,
  TodoPriority,
  QuickCommand,
  UiMode,
  WorkspaceSummary,
} from '../../../shared/types'
import { artifactsFromCalls, collectArtifactsByRun } from '../../../shared/artifacts'
import { ChevronIcon, InfoIcon, PilotMark } from '../icons'
import { buildTranscript, liveAnswerText, liveProcess, processParts, withPendingProcesses, type LiveRun } from '../ui'
import { nextFollow } from '../scroll-follow'
import { motionScrollBehavior, prefersReducedMotion } from '../a11y/reduced-motion'
import { Markdown } from './Markdown'
import { RunningProcessBar } from './RunningProcessBar'
import { StreamAnnouncer } from './StreamAnnouncer'
import { FileChangeBar } from './FileChangeBar'
import type { TranscriptUsage } from '../tokens'
import { ProcessBox } from './ProcessBox'
import { StepDialog, type StepView } from './StepDialog'
import { SelectionTodoMenu, type SelectionMenuState } from './SelectionTodoMenu'
import { normalizeSelectionText } from '../selection'
import { t } from '../i18n'
import { ApprovalDock } from './chat/approval'
import { Composer } from './chat/composer'
import {
  persistComposerPanels,
  readComposerPanels,
  type ComposerPanelVisibility,
} from './chat/composer-state'
import { AssistantMessageRow, UserMessageRow } from './chat/message-rows'
import { ContinueBar, LiveElapsed, QueuePanel, ThinkingIndicator, Welcome } from './chat/panels'
import { SessionIndex } from './chat/session-index'
import { SpecialistBoard } from './SpecialistBoard'
import {
  WORKBENCH_WIDTH_DEFAULT,
  WORKBENCH_WIDTH_MAX,
  WORKBENCH_WIDTH_MIN,
  clampWorkbenchWidth,
  readWorkbenchSideOpen,
  readWorkbenchWidth,
  writeWorkbenchSideOpen,
  writeWorkbenchWidth,
} from './specialist-workbench-side'

export interface ChatViewProps {
  workspace: WorkspaceSummary | null
  workspaces: WorkspaceSummary[]
  session: Session | null
  live: LiveRun | undefined
  runs: RunRecord[]
  approvals: ApprovalRequest[]
  runError: string | undefined
  hasKey: boolean
  /** 与 `hasKey` 搭配：区分「没配过」与「配过但本机解不开」。 */
  keyState?: ApiKeyState
  /**
   * 首启引导卡，由 App 渲染好传进来（这里只认「内容流最前面放一块东西」）。
   * 必须落在 `.messages-inner` 里面而不是 `.chat-stage` 里：放在 stage 里会占掉
   * 会话区固定高度，把 `.messages-scroll` 顶出一段滚动量，欢迎页的 P 标记被卷到
   * 卡片下面重叠（实测 scrollTop 129.6 / 卡片 bottom 282 + 标记 top 204）。
   */
  onboarding?: ReactNode
  running: boolean
  hasEarlier: boolean
  loadingEarlier: boolean
  contextUsage: TranscriptUsage | null
  /** 界面模式：日常不展示上下文用量这类运行细节。 */
  uiMode: UiMode
  focusMessageId: string | null
  /** A prompt inserted by another panel; `key` makes repeated seeds distinct. */
  composerSeed: { key: number; text: string } | null
  onLoadEarlier: () => Promise<boolean>
  /** Execution runs the loaded pages skipped; each expands into its own steps. */
  pendingProcesses: SessionProcessSummary[]
  onLoadProcess: (runId: string) => Promise<boolean>
  /**
   * 本会话仍然活着的外部进程（dev server、监听器、Electron 壳）。它们跟着
   * Pilot 活，所以这里只负责展示与关闭，不随一轮对话结束而消失。
   */
  runningProcesses: RunningProcessSummary[]
  /** 正在关闭的那个进程 id；null 表示没有正在进行的关闭。 */
  closingProcess: string | null
  onCloseProcess: (processId: string) => void
  onSend: (
    text: string,
    delivery: MessageDelivery,
    options?: { images?: string[]; references?: string[] },
  ) => Promise<boolean>
  onStop: () => void
  onPause: () => void
  onContinue: () => void
  onEditMessage: (messageId: string, content: string) => Promise<void>
  onDeleteMessage: (messageId: string) => Promise<void>
  onRegenerate: () => void
  onRetry: () => void
  continuing: boolean
  onDecideApproval: (callId: string, approved: boolean, remember: boolean) => void
  /** Switch the active session's execution mode (not available in review sessions). */
  onChangeApprovalMode?: (mode: ApprovalMode) => void
  onRemoveQueue: (taskId: string) => void
  onInsertQueue: (taskId: string) => void
  onUpdateQueue: (
    taskId: string,
    content: string,
    attachments?: { images?: string[]; references?: string[] },
  ) => Promise<void>
  onConvertQueue: (taskId: string) => void
  onFeedback: (runId: string, rating: 'up' | 'down') => void
  onReflect: (runId: string) => Promise<number>
  onQuickStart: (text: string) => void
  /** 空态的只读示例：点一下就在只读档位跑起来。 */
  onRunSample: (text: string) => void
  onPickWorkspace: () => void
  onOpenSettings: () => void
  /** 开发版 true：产品版隐藏空态里「自我进化」那条特性标签。 */
  evolutionEnabled: boolean
  onAddTodo: (text: string, priority?: TodoPriority) => Promise<void>
  /** 选中正文后「添加待办」：与输入框加待办分开，因为这里要额外提示一次。 */
  onAddSelectedTodo: (text: string) => Promise<void>
  onUpdateTodo: (todoId: string, text: string) => Promise<void>
  onRemoveTodo: (todoId: string) => Promise<void>
  onSendTodo: (todoId: string) => Promise<void>
  onSendAllTodos: () => Promise<void>
  onClearSentTodos: () => Promise<void>
  onScheduleTodo: (todo: TodoItem) => void
  /** 待办优先级循环：高→中→低，列表会按优先级重排。 */
  onSetTodoPriority: (todoId: string, priority: TodoPriority) => Promise<void>
  /** 待办时钟按钮带进来的内容；会话内定时面板据此展开表单。 */
  scheduleSeed: { content: string; todoId?: string; sessionId?: string } | null
  onScheduleSeedUsed: () => void
  onConvertTodoToSchedule: (
    todoId: string,
    input: ScheduledTaskInput,
  ) => Promise<ScheduledTask | null>
  onConvertScheduleToTodo: (taskId: string) => Promise<void>
  /** 提示气泡：定时面板保存、删除、转待办的结果走这条。 */
  onNotice: (message: string) => void
  /** Open one file from the answer's change bar (preview inside the files area). */
  onOpenArtifact: (artifact: SessionArtifact) => void
  /** 「查看更多」：open the session's files area. */
  onOpenArtifacts: () => void
  /** 正文里的本机路径被点中：打开任务资源的文件分类并落到那个目录。 */
  onOpenPath?: (raw: string) => void
  /**
   * 当前会话所属的专员。非空时右侧挂一块任务板：这个专员派出去的单现在
   * 跑到哪一步，边聊边看，不用切到专员面板。
   */
  specialist?: Specialist | null
  /** 点任务板上一行：跳到它落到的那条本机会话。 */
  onOpenDispatchSession?: (sessionId: string, workspacePath: string) => void
  /** 远程派单：切到那台机器上的那条会话。 */
  onOpenRemoteDispatchSession?: (hostId: string, sessionId: string) => void
  /**
   * 专员工作台（右栏）。传了它就切左右两半：左边照常对话，右边固定这块内容，
   * 不跟着消息滚；丢了就完全维持原来的单栏。参数是「收起」，工作台头部那个
   * 按钮用它。
   */
  specialistSide?: ((collapse: () => void) => ReactNode) | null
}

/** 打开中的步骤弹框：由聊天视图持有，跨过一轮的实时框 → 历史块的替换。 */
type OpenStep = StepView

export function ChatView({
  workspace,
  workspaces,
  session,
  live,
  runs,
  approvals,
  runError,
  hasKey,
  keyState,
  onboarding,
  running,
  hasEarlier,
  loadingEarlier,
  contextUsage,
  uiMode,
  focusMessageId,
  composerSeed,
  onLoadEarlier,
  pendingProcesses,
  onLoadProcess,
  runningProcesses,
  closingProcess,
  onCloseProcess,
  onSend,
  onStop,
  onPause,
  onContinue,
  onEditMessage,
  onDeleteMessage,
  onRegenerate,
  onRetry,
  continuing,
  onDecideApproval,
  onChangeApprovalMode,
  onRemoveQueue,
  onInsertQueue,
  onUpdateQueue,
  onConvertQueue,
  onFeedback,
  onReflect,
  onQuickStart,
  onRunSample,
  onPickWorkspace,
  onOpenSettings,
  evolutionEnabled,
  onAddTodo,
  onAddSelectedTodo,
  onUpdateTodo,
  onRemoveTodo,
  onSendTodo,
  onSendAllTodos,
  onClearSentTodos,
  onScheduleTodo,
  onSetTodoPriority,
  onOpenArtifact,
  onOpenArtifacts,
  onOpenPath,
  specialist,
  onOpenDispatchSession,
  onOpenRemoteDispatchSession,
  specialistSide,
  scheduleSeed,
  onScheduleSeedUsed,
  onConvertTodoToSchedule,
  onConvertScheduleToTodo,
  onNotice,
}: ChatViewProps) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const stickRef = useRef(true)
  const lastSessionRef = useRef<string | null>(null)
  const earlierAnchor = useRef<{ height: number; top: number } | null>(null)
  /** 刚由我们自己滚过：下一次 scroll 事件不是用户意图。 */
  const pinRef = useRef(false)
  /** smooth 滚动会连发多次 scroll 事件，用时间窗替代单次标记。 */
  const pinUntilRef = useRef(0)
  /** 已排队的「滚到底」帧；用户一往上滚就要能撤掉它。 */
  const followFrameRef = useRef<number | null>(null)
  /** 上一次 scroll 的 scrollTop，用来分辨滚动方向。 */
  const lastTopRef = useRef(0)
  /** 上一次 scroll 的 scrollHeight，用来分辨「内容变矮」与用户上滚。 */
  const lastHeightRef = useRef(0)
  /**
   * 空会话（还没任何消息）：这一屏是欢迎页 + 可选的引导卡，应该从顶部读起。
   * 跟随最新对空会话本来没有意义，但首启引导卡把内容顶到一屏以上之后，不动
   * 手就会一挂载就滚到底（实测 scrollTop 132.8 = 正好到底），卡片被卷出视口
   * 顶部（top -13）。发第一条消息后 messages.length > 0，跟随自行恢复。
   */
  const emptyTranscriptRef = useRef(true)
  emptyTranscriptRef.current = !session || session.messages.length === 0
  const [showJump, setShowJump] = useState(false)
  // 输入框上方两块面板（待办 / 定时任务）的显隐，默认都开，选择记在本机。
  const [panels, setPanels] = useState<ComposerPanelVisibility>(readComposerPanels)
  const togglePanel = useCallback((panel: keyof ComposerPanelVisibility) => {
    setPanels((previous) => {
      const next = { ...previous, [panel]: !previous[panel] }
      persistComposerPanels(next)
      return next
    })
  }, [])
  // 待办上的时钟按钮带种子进来时，如果定时任务面板被小点关掉了，先把面板打开：
  // 面板不渲染，种子就没人消费，用户点完什么都没发生（「点了没有显示出来」）。
  // 种子带 sessionId，属于别的会话的种子只过滤不打开。
  const activeScheduleSeed =
    scheduleSeed &&
    (!scheduleSeed.sessionId || scheduleSeed.sessionId === session?.id)
      ? scheduleSeed
      : null
  useEffect(() => {
    if (!activeScheduleSeed) return
    setPanels((previous) => {
      if (previous.schedule) return previous
      const next = { ...previous, schedule: true }
      persistComposerPanels(next)
      return next
    })
  }, [activeScheduleSeed])
  // 正文里滑动选中后弹出的「添加待办」菜单；null = 没有选中。
  const [selectionMenu, setSelectionMenu] = useState<SelectionMenuState | null>(null)
  // null = never customized; the welcome screen then shows the built-in prompts.
  const [quickCommands, setQuickCommands] = useState<QuickCommand[] | null>(null)
  /** Runs whose box stayed open across the placeholder → loaded swap. */
  const [expandedRuns, setExpandedRuns] = useState<ReadonlySet<string>>(() => new Set())
  /** 刚由右侧竖轴跳过来的那条指令：播一次「找到了」的闪烁，1.8s 后自动收掉。 */
  const [flashMessageId, setFlashMessageId] = useState<string | null>(null)

  /** Load a run and keep its box open; the placeholder is replaced on success. */
  const loadProcessSteps = useCallback(
    async (runId: string): Promise<boolean> => {
      const loaded = await onLoadProcess(runId)
      if (!loaded) return false
      setExpandedRuns((previous) => new Set(previous).add(runId))
      return true
    },
    [onLoadProcess],
  )

  useEffect(() => {
    let cancelled = false
    window.pilot
      .quickCommands()
      .then((list) => {
        if (!cancelled) setQuickCommands(list)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [])

  // 只跟着 messages 数组走：运行中 session 对象会因为状态字段（lastStatus、
  // 计时等）反复换引用，而消息很可能一条都没变。依赖整个 session 的话，每次
  // 都要重建全部 display 块，下游 memo 的 message row 随之全部失效重渲染。
  const sessionMessages = session?.messages
  const transcript = useMemo(
    () => (sessionMessages ? withPendingProcesses(buildTranscript(sessionMessages), pendingProcesses) : []),
    [sessionMessages, pendingProcesses],
  )
  const runsById = useMemo(
    () => new Map(runs.map((run) => [run.id, run])),
    [runs],
  )
  // Files per run, so each answer can carry its own change bar. Both sides use
  // the same collector (shared/artifacts.ts) as the files drawer, so a file can
  // never show up in one place and not the other.
  const filesByRun = useMemo(
    () => (sessionMessages ? collectArtifactsByRun(sessionMessages) : new Map<string, SessionArtifact[]>()),
    [sessionMessages],
  )
  // The run still streaming has no stored messages yet; read its live tool views.
  const liveFiles = useMemo(
    () =>
      artifactsFromCalls(
        (live?.tools ?? []).map((tool) => ({
          name: tool.name,
          args: tool.args,
          ok: tool.status === 'ok',
        })),
      ),
    [live],
  )
  const filesForRun = useCallback(
    (runId: string | undefined): SessionArtifact[] => {
      if (!runId) return []
      const stored = filesByRun.get(runId)
      if (stored && stored.length > 0) return stored
      return live?.runId === runId ? liveFiles : []
    },
    [filesByRun, live?.runId, liveFiles],
  )
  // Legacy plans can still carry an in_progress item after their run ended.
  // Treat it as settled only when the session's latest run actually completed.
  const planSettled = useMemo(() => {
    if (running || !session) return false
    let latest: RunRecord | null = null
    for (const run of runs) {
      if (run.sessionId !== session.id) continue
      if (!latest || run.startedAt > latest.startedAt) latest = run
    }
    return latest?.status === 'completed'
  }, [running, runs, session])
  const process = liveProcess(live)

  /**
   * 打开中的步骤弹框。状态放在这一层而不是执行过程框里：一轮结束时实时框
   * 会被换成历史块（组件重挂），只有不重挂的上层持有，弹框才能做到「用户不
   * 关就一直开着」，而不是思考完成就自己消失。
   */
  const [stepView, setStepView] = useState<OpenStep | null>(null)
  // The answer area shows the run's answer, never the text that followed it.
  const answerText = liveAnswerText(live)
  const empty = transcript.length === 0 && !live
  const lastAssistantId = useMemo(() => {
    for (let index = transcript.length - 1; index >= 0; index -= 1) {
      const message = transcript[index]
      if (message?.kind === 'assistant') return message.id
    }
    return null
  }, [transcript])

  // ── 跟随最新 ────────────────────────────────────────────────────────
  // 判定规则在 scroll-follow.ts 里（可单测），这里只负责把 DOM 事件喂进去。
  // 两条硬要求：用户往上滚的当帧就要停（wheel 比 scroll 事件先到，能赶在已
  // 排队的 rAF 之前）；排队的滚到底执行前必须复查一次，否则流式的下一帧还会
  // 把人按回底部。
  const cancelFollowFrame = useCallback(() => {
    if (followFrameRef.current !== null) {
      cancelAnimationFrame(followFrameRef.current)
      followFrameRef.current = null
    }
  }, [])

  const scrollToBottom = useCallback((smooth = false) => {
    const element = scrollRef.current
    if (!element) return
    lastHeightRef.current = element.scrollHeight
    // 「减少动效」下不滑：那 800ms 的位移对前庭敏感的用户是负担，顺带也让
    // 「自己滚出来的事件」窗口缩短。样式文件管不到 JS 的 behavior，只能在这里降级。
    const glide = smooth && !prefersReducedMotion()
    if (glide) {
      pinUntilRef.current = performance.now() + 800
    } else {
      const bottom = element.scrollHeight - element.clientHeight
      // 已经在底部：再设一次不产生 scroll 事件，pinRef 会一直赖着，把用户
      // 下一次真实滚动误判成自己的。
      if (Math.abs(element.scrollTop - bottom) < 1) return
      pinUntilRef.current = performance.now() + 200
      pinRef.current = true
    }
    element.scrollTo({
      top: element.scrollHeight,
      behavior: glide ? 'smooth' : 'auto',
    })
    lastTopRef.current = element.scrollTop
  }, [])

  const followLatest = useCallback(() => {
    if (!stickRef.current || followFrameRef.current !== null) return
    // 空会话停在顶部：见 emptyTranscriptRef 的说明。
    if (emptyTranscriptRef.current) return
    followFrameRef.current = requestAnimationFrame(() => {
      followFrameRef.current = null
      // 这一帧里用户已经滚上去了，就什么都不要做。
      if (!stickRef.current) return
      scrollToBottom()
    })
  }, [scrollToBottom])

  const stopFollowing = useCallback(() => {
    // 已经停跟：不再重复取消，免得滚轮连发时每次都动一次 scrollTop。
    if (!stickRef.current && followFrameRef.current === null) return
    stickRef.current = false
    pinRef.current = false
    pinUntilRef.current = 0
    cancelFollowFrame()
    const element = scrollRef.current
    // 中断可能还在播放的 smooth 滚动，否则动画会继续把人拖回底部。
    if (element) element.scrollTo({ top: element.scrollTop, behavior: 'auto' })
    setShowJump(true)
  }, [cancelFollowFrame])

  // 弹框里的内容跟着这一轮走：思考续写就追加，工具出结果就换上新状态，
  // 这一轮结束后只把 live 标记摘掉，文本停在最后一次写到的位置，等用户自己关。
  useEffect(() => {
    setStepView((current) => {
      if (!current) return current
      if (!process) {
        return current.kind === 'reasoning' && current.live ? { ...current, live: false } : current
      }
      if (current.kind === 'tool') {
        const tool = process.tools.find((entry) => entry.id === current.key)
        if (!tool || tool === current.tool) return current
        return { ...current, tool }
      }
      const parts = processParts(process)
      const part = parts.find((entry) => entry.key === current.key)
      if (!part) {
        return current.kind === 'reasoning' && current.live ? { ...current, live: false } : current
      }
      if (current.kind === 'reasoning') {
        if (part.kind !== 'reasoning') {
          return current.live ? { ...current, live: false } : current
        }
        const live = Boolean(process.live) && parts[parts.length - 1]?.key === part.key
        if (part.text === current.text && live === current.live) return current
        return { ...current, text: part.text, live }
      }
      // 说明文字不会续写；读者开着弹框时，这一轮的新步骤不应改它。
      if (part.kind === 'tool' || part.text === current.text) return current
      return { ...current, text: part.text }
    })
  }, [process])

  /** 执行过程框请求打开一项：思考、说明、工具调用走同一个弹框。 */
  const openStep = useCallback(
    (step: OpenStep) => {
      setStepView(step)
      // 读者在看这一步，就别让新到达的正文把他按回底部。
      stopFollowing()
    },
    [stopFollowing],
  )

  useEffect(() => {
    const id = session?.id ?? null
    if (lastSessionRef.current !== id) {
      lastSessionRef.current = id
      stickRef.current = true
      lastTopRef.current = scrollRef.current?.scrollTop ?? 0
      lastHeightRef.current = scrollRef.current?.scrollHeight ?? 0
      setShowJump(false)
      // 空会话上面顶着首启引导卡：这一屏是让人从头读的，滚到底会把卡片和
      // 欢迎页的标题一起推到屏幕外（实测滚到底 = 裁掉 150px）。留在顶部。
      const welcomeOnly = !session || session.messages.length === 0
      const element = scrollRef.current
      if (onboarding && welcomeOnly && element) {
        element.scrollTo({ top: 0, behavior: 'auto' })
        lastTopRef.current = 0
      } else {
        followLatest()
      }
    }
  }, [session, onboarding, followLatest])

  useEffect(() => {
    if (!focusMessageId) return
    const element = scrollRef.current?.querySelector(
      `[data-message-id="${CSS.escape(focusMessageId)}"]`,
    )
    if (!element) return
    stopFollowing()
    element.scrollIntoView({
      block: 'center',
      behavior: motionScrollBehavior(prefersReducedMotion()),
    })
  }, [focusMessageId, session?.messages.length, stopFollowing])

  /**
   * 右侧竖轴点一下：把那条指令滚到视口中间，并按 `.message.is-focused` 的样式
   * 闪一下。不走 App 的 `focusMessageId`——那个是「从搜索/通知跳进某个会话」的
   * 入口，会话内自己滚动不该改外面的选中目标。
   */
  const jumpToMessage = useCallback(
    (messageId: string) => {
      const element = scrollRef.current?.querySelector<HTMLElement>(
        `[data-message-id="${CSS.escape(messageId)}"]`,
      )
      if (!element) return
      stopFollowing()
      element.scrollIntoView({
        block: 'center',
        behavior: motionScrollBehavior(prefersReducedMotion()),
      })
      setFlashMessageId(messageId)
    },
    [stopFollowing],
  )

  // 闪烁只播一次：留着这个 id 反而会让同一条再点一次时不重新触发动画。
  useEffect(() => {
    if (!flashMessageId) return
    const timer = window.setTimeout(() => setFlashMessageId(null), 1800)
    return () => window.clearTimeout(timer)
  }, [flashMessageId])

  useEffect(() => {
    followLatest()
  }, [
    session?.messages.length,
    session?.plan?.updatedAt,
    live?.content.length,
    live?.answer?.length,
    live?.reasoning.length,
    live?.tools.length,
    live?.step,
    approvals.length,
    followLatest,
  ])

  const onScroll = () => {
    const element = scrollRef.current
    if (!element) return
    const metrics = {
      scrollHeight: element.scrollHeight,
      scrollTop: element.scrollTop,
      clientHeight: element.clientHeight,
    }
    const previousTop = lastTopRef.current
    const previousHeight = lastHeightRef.current
    lastTopRef.current = metrics.scrollTop
    lastHeightRef.current = metrics.scrollHeight
    // 自己滚出来的事件不能当成用户意图，否则跟随状态会被自己的滚动续命。
    const own = pinRef.current || performance.now() < pinUntilRef.current
    pinRef.current = false
    if (!own) {
      const following = nextFollow(stickRef.current, {
        kind: 'scroll',
        metrics,
        previousTop,
        previousHeight,
      })
      stickRef.current = following
      setShowJump(!following)
    }
    // 菜单用的是视口坐标，正文一滚就错位了，直接收掉。
    setSelectionMenu((previous) => (previous ? null : previous))
  }

  // wheel / 触摸 / 键盘的向上意图比 scroll 事件早一个任务，能在排队的 rAF
  // 之前就把跟随关掉，这样流式输出不会再把人按回底部。
  useEffect(() => {
    const element = scrollRef.current
    if (!element) return
    const onWheel = (event: WheelEvent) => {
      if (event.deltaY < 0) stopFollowing()
    }
    let touchY: number | null = null
    const onTouchStart = (event: TouchEvent) => {
      touchY = event.touches[0]?.clientY ?? null
    }
    const onTouchMove = (event: TouchEvent) => {
      const y = event.touches[0]?.clientY ?? touchY
      // 手指往下拖 = 内容往上翻，等价于滚轮的 deltaY < 0。
      if (touchY !== null && y !== null && y > touchY + 2) stopFollowing()
      if (y !== null) touchY = y
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'ArrowUp' || event.key === 'PageUp' || event.key === 'Home') {
        stopFollowing()
      }
    }
    element.addEventListener('wheel', onWheel, { passive: true })
    element.addEventListener('touchstart', onTouchStart, { passive: true })
    element.addEventListener('touchmove', onTouchMove, { passive: true })
    element.addEventListener('keydown', onKeyDown)
    return () => {
      element.removeEventListener('wheel', onWheel)
      element.removeEventListener('touchstart', onTouchStart)
      element.removeEventListener('touchmove', onTouchMove)
      element.removeEventListener('keydown', onKeyDown)
    }
  }, [stopFollowing])

  const loadEarlier = () => {
    const element = scrollRef.current
    if (!element || loadingEarlier) return
    earlierAnchor.current = { height: element.scrollHeight, top: element.scrollTop }
    void onLoadEarlier().then((added) => {
      if (!added) earlierAnchor.current = null
    })
  }

  // ── 选中正文 → 添加待办 ──────────────────────────────────────────────
  // 鼠标拖选与触摸端滑动选中走同一条路径：拖动过程中浏览器不断触发
  // selectionchange，抬手（pointerup）时选区已经就位，这里再按选区末行
  // 的位置把菜单放到文字下方。右键则直接落在光标处。
  const readSelection = useCallback(() => {
    const element = scrollRef.current
    if (!element) return null
    const domSelection = window.getSelection()
    if (!domSelection || domSelection.isCollapsed || domSelection.rangeCount === 0) return null
    const range = domSelection.getRangeAt(0)
    // 只认会话正文里的选区：输入框、侧栏里的选中不该弹这个菜单。
    if (!element.contains(range.commonAncestorContainer)) return null
    const text = normalizeSelectionText(range.toString())
    if (!text) return null
    const rects = Array.from(range.getClientRects()).filter(
      (rect) => rect.width > 0 && rect.height > 0,
    )
    const rect = rects[rects.length - 1] ?? range.getBoundingClientRect()
    return { text, rect }
  }, [])

  const addSelectedTodo = useCallback(
    (text: string) => {
      setSelectionMenu(null)
      // 选中的文字已经落到待办里，正文里的高亮可以收了。
      window.getSelection()?.removeAllRanges()
      void onAddSelectedTodo(text)
    },
    [onAddSelectedTodo],
  )

  useEffect(() => {
    const handleUp = (event: PointerEvent) => {
      // 右键由 contextmenu 负责，否则抬手会先弹在选区下沿、再跳到光标。
      if (event.button === 2) return
      const target = event.target instanceof Element ? event.target : null
      if (target?.closest('.selection-menu')) return
      const found = readSelection()
      if (!found) return
      setSelectionMenu({
        x: found.rect.left,
        y: found.rect.bottom + 8,
        text: found.text,
      })
    }
    document.addEventListener('pointerup', handleUp)
    return () => document.removeEventListener('pointerup', handleUp)
  }, [readSelection])

  // 选区没了（点了空白、按了 Esc、正文重渲染）就把菜单一起收掉。
  useEffect(() => {
    if (!selectionMenu) return
    const sync = () => {
      if (!readSelection()) setSelectionMenu(null)
    }
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') setSelectionMenu(null)
    }
    const onPointerDown = (event: Event) => {
      const target = event.target instanceof Element ? event.target : null
      if (target?.closest('.selection-menu')) return
      setSelectionMenu(null)
    }
    document.addEventListener('selectionchange', sync)
    document.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('resize', sync)
    return () => {
      document.removeEventListener('selectionchange', sync)
      document.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('resize', sync)
    }
  }, [selectionMenu, readSelection])

  const onContextMenu = (event: ReactMouseEvent<HTMLDivElement>) => {
    const found = readSelection()
    if (!found) return
    event.preventDefault()
    setSelectionMenu({
      x: event.clientX || found.rect.left,
      y: event.clientY || found.rect.bottom + 8,
      text: found.text,
    })
  }

  useLayoutEffect(() => {
    const anchor = earlierAnchor.current
    const element = scrollRef.current
    if (!anchor || !element) return
    earlierAnchor.current = null
    // Prepending changes scrollHeight; keep the reader's viewport stable.
    element.scrollTop = anchor.top + (element.scrollHeight - anchor.height)
  }, [session?.messages.length])

  const showWelcome = !session || (empty && !running)

  const [sideOpen, setSideOpen] = useState(() =>
    readWorkbenchSideOpen(window.localStorage),
  )
  const collapseSide = useCallback(() => {
    writeWorkbenchSideOpen(false, window.localStorage)
    setSideOpen(false)
  }, [])
  const expandSide = useCallback(() => {
    writeWorkbenchSideOpen(true, window.localStorage)
    setSideOpen(true)
  }, [])

  /*
    右栏调宽：把手在左缘，往左拖变宽。

    三个入口（拖拽 / 方向键 / 双击复位）都走 applySideWidth，取值与夹紧只在这里算一次；
    拖拽过程只改内存（每帧写 localStorage 没有意义），松手才落盘。
  */
  const [sideWidth, setSideWidth] = useState(() => readWorkbenchWidth(window.localStorage))
  const sideWidthRef = useRef(sideWidth)
  const dragSide = useRef<{ x: number; width: number } | null>(null)
  const applySideWidth = useCallback((next: number, persist: boolean) => {
    const width = clampWorkbenchWidth(next)
    sideWidthRef.current = width
    setSideWidth(width)
    if (persist) writeWorkbenchWidth(width, window.localStorage)
  }, [])
  const onSideResizeStart = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    dragSide.current = { x: event.clientX, width: sideWidthRef.current }
    event.currentTarget.setPointerCapture(event.pointerId)
  }
  const onSideResizeMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragSide.current
    if (!drag) return
    // 把手在右栏左缘：指针往左移（clientX 变小）右栏变宽。
    applySideWidth(drag.width + (drag.x - event.clientX), false)
  }
  const onSideResizeEnd = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragSide.current) return
    dragSide.current = null
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
    writeWorkbenchWidth(sideWidthRef.current, window.localStorage)
  }
  const onSideResizeKey = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    // 20px 一步，按住 Shift 走大步；与拖拽同一套夹紧，不会越界。
    const step = event.shiftKey ? 80 : 20
    if (event.key === 'ArrowLeft') {
      event.preventDefault()
      applySideWidth(sideWidthRef.current + step, true)
    } else if (event.key === 'ArrowRight') {
      event.preventDefault()
      applySideWidth(sideWidthRef.current - step, true)
    }
  }
  const sideStyle = { '--chat-side-width': `${sideWidth}px` } as CSSProperties
  const side = specialistSide ?? null

  return (
    <div className={`chat-view${side ? ' is-split' : ''}`}>
      {/* 读屏的播报通道：与屏幕上的流式正文同源，但按句节流，不逐字重播。 */}
      <StreamAnnouncer
        text={answerText}
        active={Boolean(live && live.status === 'running')}
        resetKey={live?.runId ?? session?.id ?? ''}
      />
      {/* 左半：从进程条到输入框，完全是原来的会话面。 */}
      <div className="chat-main">
        {/* 进程条固定在会话正文上方：会话结束后进程仍在跑，用户要随时看得到、
            随手能关，不用翻回启动它的那一步。 */}
        <RunningProcessBar
          processes={runningProcesses}
          closing={closingProcess}
          onClose={onCloseProcess}
        />
      <div
        className="messages-scroll"
        ref={scrollRef}
        onScroll={onScroll}
        onContextMenu={onContextMenu}
      >
        <div className="messages-inner">
          {onboarding}

          {hasEarlier && !showWelcome ? (
            <button
              type="button"
              className="load-earlier"
              onClick={loadEarlier}
              disabled={loadingEarlier}
            >
              {loadingEarlier ? (
                <i className="spinner" />
              ) : (
                <ChevronIcon width={14} height={14} className="rotate-up" />
              )}
              {loadingEarlier ? t("载入中…") : t("加载更早消息")}
            </button>
          ) : null}

          {showWelcome ? (
            <Welcome
              workspace={workspace}
              hasKey={hasKey}
              hasSession={Boolean(session)}
              quickCommands={quickCommands}
              onQuickCommandsChange={setQuickCommands}
              onPickWorkspace={onPickWorkspace}
              onOpenSettings={onOpenSettings}
              onQuickStart={onQuickStart}
              onRunSample={onRunSample}
              evolutionEnabled={evolutionEnabled}
            />
          ) : null}

          {transcript.map((message) => {
            if (message.kind === 'user') {
              return (
                <UserMessageRow
                  message={message}
                  key={message.id}
                  focused={focusMessageId === message.id || flashMessageId === message.id}
                  busy={running}
                  canDelete={!running && !message.control}
                  onEdit={onEditMessage}
                  onDelete={onDeleteMessage}
                />
              )
            }
            if (message.kind === 'process') {
              return (
                <ProcessBox
                  process={message}
                  onLoadSteps={loadProcessSteps}
                  initialExpanded={message.runId ? expandedRuns.has(message.runId) : false}
                  onOpenStep={openStep}
                  key={message.id}
                />
              )
            }
            const files = filesForRun(message.runId)
            return (
              <AssistantMessageRow
                message={message}
                key={message.id}
                focused={focusMessageId === message.id}
                canRegenerate={!running && message.id === lastAssistantId}
                files={files}
                onOpenFile={onOpenArtifact}
                onOpenAll={onOpenArtifacts}
                {...(message.runId && runsById.has(message.runId)
                  ? { run: runsById.get(message.runId)! }
                  : {})}
                onFeedback={onFeedback}
                onReflect={onReflect}
                onRegenerate={onRegenerate}
                evolutionEnabled={evolutionEnabled}
              />
            )
          })}

          {process ? (
            <ProcessBox
              process={process}
              onLoadSteps={loadProcessSteps}
              initialExpanded={process.runId ? expandedRuns.has(process.runId) : false}
              onEngage={stopFollowing}
              onOpenStep={openStep}
            />
          ) : null}

          {live?.error && !process ? (
            <div className="run-error-card" role="alert">
              <InfoIcon width={15} height={15} />
              <div>
                <strong>{t("运行失败")}</strong>
                <span>{live.error}</span>
              </div>
              {session && !running ? (
                <button type="button" className="button ghost small" onClick={onRetry}>
                  {t("重试")}</button>
              ) : null}
            </div>
          ) : null}

          {live && answerText ? (
            <div className="message assistant-message live-message">
              <div className="assistant-avatar live">
                <PilotMark width={18} height={18} />
              </div>
              <div className="assistant-content">
                <div className="message-head">
                  <span className="message-author">Pilot</span>
                  <span className="live-label">
                    <i className="live-dot" />
                    {t("回复中")}</span>
                </div>
                {/* 流式期间图片只占位：每帧重排时图的高度会在 0 与实际之间反复。 */}
                <Markdown content={answerText} streaming onOpenPath={onOpenPath} />
                <span className="stream-caret" />
                <FileChangeBar
                  files={liveFiles}
                  onOpenFile={onOpenArtifact}
                  onOpenAll={onOpenArtifacts}
                />
              </div>
            </div>
          ) : null}

          {running && !answerText && !process ? (
            <ThinkingIndicator step={live?.step ?? 0} startedAt={live?.startedAt} />
          ) : null}

          {running && answerText && !process ? (
            <div className="thinking-row subtle">
              <span className="typing-dots">
                <i />
                <i />
                <i />
              </span>
              <LiveElapsed startedAt={live?.startedAt} />
            </div>
          ) : null}

          {runError && !live?.error ? (
            <div className="run-error-card" role="alert">
              <InfoIcon width={15} height={15} />
              <div>
                <strong>{t("运行失败")}</strong>
                <span>{runError}</span>
              </div>
              {session && !running ? (
                <button type="button" className="button ghost small" onClick={onRetry}>
                  {t("重试")}</button>
              ) : null}
            </div>
          ) : null}

          <div className="scroll-anchor" />
        </div>
      </div>

      {/* 右侧指令竖轴：只读会话记录本身，跳转由这里负责滚动与闪烁。 */}
      {session && !showWelcome ? (
        <SessionIndex messages={transcript} scrollRef={scrollRef} onJump={jumpToMessage} />
      ) : null}

      {/* 专员任务板：浮在右下角，不挤占正文宽度。只挂在专员这条工作台会话上，
          别的会话里这块东西对用户没有意义。 */}
      {/* 右栏开着时不再叠一层浮板：同一份派单记录在两处渲染，用户会怀疑哪边是准的。 */}
      {specialist && !side ? (
        <SpecialistBoard
          specialist={specialist}
          onOpenSession={(sessionId, workspacePath) =>
            onOpenDispatchSession?.(sessionId, workspacePath)
          }
          {...(onOpenRemoteDispatchSession
            ? { onOpenRemoteSession: onOpenRemoteDispatchSession }
            : {})}
        />
      ) : null}

      {showJump ? (
        <button
          type="button"
          className="jump-latest"
          onClick={() => {
            stickRef.current = nextFollow(stickRef.current, { kind: 'user-jump' })
            setShowJump(false)
            scrollToBottom(true)
          }}
        >
          <ChevronIcon width={14} height={14} className="rotate-90" />
          {t("回到最新")}</button>
      ) : null}

      {selectionMenu ? (
        <SelectionTodoMenu
          state={selectionMenu}
          onAddTodo={addSelectedTodo}
          onClose={() => setSelectionMenu(null)}
        />
      ) : null}

      {stepView ? <StepDialog step={stepView} onClose={() => setStepView(null)} /> : null}

      <div className="composer-dock">
        <ApprovalDock
          approvals={approvals}
          workspaces={workspaces}
          approvalMode={session?.approvalMode ?? 'auto'}
          onDecide={onDecideApproval}
          {...(session && session.kind !== 'review' && onChangeApprovalMode
            ? { onSwitchToAuto: () => onChangeApprovalMode('auto') }
            : {})}
        />
        {session && !running && (session.paused || session.canContinue) ? (
          <ContinueBar
            session={session}
            busy={continuing}
            onContinue={onContinue}
            onOpenSettings={onOpenSettings}
          />
        ) : null}
        <QueuePanel
          queue={session?.queue ?? []}
          running={running}
          paused={session?.paused === true}
          onInsert={onInsertQueue}
          onRemove={onRemoveQueue}
          onUpdate={onUpdateQueue}
          onConvert={onConvertQueue}
          onNotice={onNotice}
        />
        <Composer
          session={session}
          workspaces={workspaces}
          running={running}
          planSettled={planSettled}
          hasKey={hasKey}
          keyState={keyState}
          hideKeyWarning={showWelcome}
          contextUsage={contextUsage}
          uiMode={uiMode}
          panels={panels}
          onTogglePanel={togglePanel}
          composerSeed={composerSeed}
          onSend={onSend}
          onStop={onStop}
          onPause={onPause}
          onOpenSettings={onOpenSettings}
          onAddTodo={onAddTodo}
          onUpdateTodo={onUpdateTodo}
          onRemoveTodo={onRemoveTodo}
          onSendTodo={onSendTodo}
          onSendAllTodos={onSendAllTodos}
          onClearSentTodos={onClearSentTodos}
          onScheduleTodo={onScheduleTodo}
          onSetTodoPriority={onSetTodoPriority}
          scheduleSeed={activeScheduleSeed}
          onScheduleSeedUsed={onScheduleSeedUsed}
          onConvertTodoToSchedule={onConvertTodoToSchedule}
          onConvertScheduleToTodo={onConvertScheduleToTodo}
          onNotice={onNotice}
        />
      </div>
      </div>

      {side ? (
        sideOpen ? (
          <aside className="chat-side" aria-label={t("专员工作台")} style={sideStyle}>
            {/*
              左缘 4px 把手：拖拽 / 方向键 / 双击复位。
              用 focusable 的 separator（窗口分隔条）语义，读屏能报出当前宽度。
            */}
            <div
              className="chat-side-resize"
              role="separator"
              aria-orientation="vertical"
              aria-label={t("拖动调整工作台宽度，方向键微调，双击复位")}
              aria-valuenow={sideWidth}
              aria-valuemin={WORKBENCH_WIDTH_MIN}
              aria-valuemax={WORKBENCH_WIDTH_MAX}
              tabIndex={0}
              onPointerDown={onSideResizeStart}
              onPointerMove={onSideResizeMove}
              onPointerUp={onSideResizeEnd}
              onPointerCancel={onSideResizeEnd}
              onKeyDown={onSideResizeKey}
              onDoubleClick={() => applySideWidth(WORKBENCH_WIDTH_DEFAULT, true)}
            />
            {side(collapseSide)}
          </aside>
        ) : (
          <button
            type="button"
            className="chat-side-handle"
            onClick={expandSide}
            title={t("展开专员工作台")}
            aria-label={t("展开专员工作台")}
          >
            {t("工作台")}
          </button>
        )
      ) : null}
    </div>
  )
}
