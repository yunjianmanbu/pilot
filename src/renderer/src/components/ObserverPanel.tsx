/**
 * 观察者面板：右侧滑出的旁路只读面板。
 *
 * 观察者在任务跑着的时候读一份由主进程代码拼出的简报（本次运行、最近步骤、
 * 需要留意的信号、同一会话上一轮的结论），用户可以在面板里提问，模型只看这份
 * 简报作答。面板里的一切都不进入主会话：不问不花 token，问了也不往会话写消息，
 * 所以不会打断正在执行的那一轮。
 *
 * 简报只在用户点刷新时才拉取，面板不轮询。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  ObserverAnswer,
  ObserverBrief,
  ObserverRecord,
  ObserverScope,
  ObserverSignal,
  ObserverStep,
} from '../../../shared/types'
import { ChevronDownIcon, EyeIcon, RefreshIcon, SendIcon, XIcon } from '../icons'
import { t } from '../i18n'
import { createToolView, formatDuration, stripIpcWrapper, summarizeTool } from '../ui'
import { Markdown } from './Markdown'

function describeError(caught: unknown): string {
  return stripIpcWrapper(caught instanceof Error ? caught.message : String(caught))
}

const STEP_MARK: Record<ObserverStep['status'], string> = {
  ok: '✓',
  failed: '✕',
  interrupted: '—',
  running: '⟳',
}

/** 一步工具调用的人读摘要，与对话里的执行过程框同一套措辞。 */
export function observerStepLabel(step: ObserverStep): string {
  const view = createToolView(
    { id: step.id, name: step.name, arguments: step.args },
    undefined,
    step.at,
  )
  return summarizeTool(view)
}

/** 一条待留意信号在界面上的说法。主进程只给数字，文案在这里本地化。 */
export function observerSignalText(signal: ObserverSignal): string {
  switch (signal.kind) {
    case 'failure':
      return signal.label
        ? t('有 {v1} 步失败：{v2}', { v1: signal.count ?? 0, v2: signal.label })
        : t('有 {v1} 步失败', { v1: signal.count ?? 0 })
    case 'paused':
      return t('任务已暂停，可以继续')
    case 'stalled':
      return t('已经 {v1} 分钟没有新动作', { v1: signal.count ?? 0 })
    case 'plan':
      return t('计划还有 {v1}/{v2} 项未完成', {
        v1: signal.count ?? 0,
        v2: signal.total ?? 0,
      })
    case 'queue':
      return t('有 {v1} 条排队消息，当前任务结束后发送', { v1: signal.count ?? 0 })
    case 'approval':
      return t('正在等你授权：{v1}', { v1: signal.label ?? '' })
  }
}

/** 上一轮结论是模型写的 markdown，超过这个长度就先折起来，由用户决定要不要展开。 */
const PRIOR_FOLD_CHARS = 160
/** 折叠摘要最多留多少个字：默认只露一两句，不让上几轮的细节占满一屏。 */
const PRIOR_EXCERPT_CHARS = 140

/**
 * 折叠时的摘要：先按第一句切，再按字数兜底。
 * 上几轮的结论往往是一大段带文件路径、像素数值的细节，折起来只留最先说完的那句。
 */
export function briefSummary(text: string, max: number = PRIOR_EXCERPT_CHARS): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  if (flat.length <= max) return flat
  const stop = flat.search(/[。！？!?]|\.\s/)
  if (stop > 24 && stop < max) return flat.slice(0, stop + 1)
  return `${flat.slice(0, max - 1)}…`
}

/** 方案条目的状态标记：做完的打勾，正在做的实心点，还没动的是空心圈。 */
const PLAN_MARK: Record<NonNullable<ObserverBrief['plan']>['items'][number]['status'], string> = {
  done: '✓',
  in_progress: '●',
  pending: '○',
}

/**
 * 把模型写的 markdown 结论压成一段纯文字，用来做折叠时的摘要。
 *
 * 折叠不再用 max-height 硬切：markdown 里标题、列表、段落行高各不相同，
 * 固定高度会把某一行从中间裁掉，读者看到的是半个字。摘要改成单段纯文字，
 * 行高统一，可以按行高算出整数倍的高度来裁切，展开后再交给 Markdown 渲染。
 */
export function plainConclusion(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/~~~[\s\S]*?~~~/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}#{1,6}[ \t]+/gm, '')
    .replace(/^\s{0,3}>[ \t]?/gm, '')
    .replace(/^\s{0,3}(?:[-*+]|\d+[.)])[ \t]+/gm, '')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/(\*\*|__|~~)/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

export interface ObserverBriefViewProps {
  brief: ObserverBrief
}

/**
 * 简报正文。拆成纯展示组件，测试不需要真的拉 IPC 就能断言渲染结构。
 *
 * 一屏里只回答三件事：这一轮要做什么、做到第几步、方案走到哪一项；
 * 步骤明细、上一轮结论、还没发的待办都折起来，点开才看。
 */
export function ObserverBriefView({ brief }: ObserverBriefViewProps) {
  const [priorOpen, setPriorOpen] = useState(false)
  const [instructionOpen, setInstructionOpen] = useState(false)
  const [stepsOpen, setStepsOpen] = useState(false)
  const [todosOpen, setTodosOpen] = useState(false)
  const steps = brief.steps
  const running = [...steps].reverse().find((step) => step.status === 'running')
  // 正在跑的那一步是全轮的第几步：步骤列表只留最后 12 步，截断后靠总步数反推。
  const runningIndex = running
    ? Math.max(1, brief.stepCount - (steps.length - 1 - steps.indexOf(running)))
    : 0
  /** 进度徽标：一眼看出做到第几步，没动手时直说没动手。 */
  const progressPill =
    runningIndex > 0
      ? t('第 {v1} 步', { v1: runningIndex })
      : brief.stepCount > 0
        ? t('已做 {v1} 步', { v1: brief.stepCount })
        : t('还没动手')
  /** 进度说明：大白话说这一秒在干什么。 */
  const progressText = running
    ? t('正在做：{v1}', { v1: observerStepLabel(running) })
    : brief.status === 'running'
      ? brief.stepCount > 0
        ? t('正在等模型回下一步')
        : t('刚开始，模型还在想第一步要做什么')
      : brief.status === 'paused'
        ? brief.stepCount > 0
          ? t('等你点「继续」')
          : t('已暂停，还没开始动手')
        : brief.status === 'finished'
          ? brief.stepCount > 0
            ? t('这一轮做完了')
            : t('这一轮做完了，没有调用工具')
          : t('还没有开始运行')
  const plan = brief.plan && brief.plan.items.length > 0 ? brief.plan : null
  const todoItems = brief.todoItems ?? []
  // 计划类信号已经展开成方案清单，再在顶部重复一句就是噪音。
  const signals = brief.signals.filter((signal) => signal.kind !== 'plan')
  const planPercent =
    plan && plan.total > 0
      ? Math.max(0, Math.min(100, Math.round((plan.done / plan.total) * 100)))
      : 0
  const priorPlain = brief.priorConclusion ? plainConclusion(brief.priorConclusion) : ''
  const priorLong = priorPlain.length > PRIOR_FOLD_CHARS
  const instructionLong = brief.instruction.length > 72
  return (
    <>
      <section className={`observer-hero is-${brief.status}`}>
        <div className="observer-hero-label">
          <span className={`observer-dot is-${brief.status}`} aria-hidden="true" />
          <span>{t('这一轮的任务')}</span>
        </div>
        {brief.instruction ? (
          <div className={`observer-task${instructionOpen ? ' is-open' : ''}`}>
            <span className="observer-task-text" title={brief.instruction}>
              {brief.instruction}
            </span>
            {instructionLong ? (
              <button
                type="button"
                className="observer-more"
                aria-expanded={instructionOpen}
                onClick={() => setInstructionOpen((value) => !value)}
              >
                {instructionOpen ? t('收起') : t('展开')}
                <ChevronDownIcon width={11} height={11} />
              </button>
            ) : null}
          </div>
        ) : null}
        <p className="observer-now">
          <span className="observer-now-pill">{progressPill}</span>
          <span className="observer-now-text">{progressText}</span>
        </p>
      </section>

      {signals.length > 0 ? (
        <div className="observer-signals">
          {signals.map((signal) => (
            <div
              key={signal.kind}
              className={`observer-signal is-${signal.kind}`}
              data-kind={signal.kind}
            >
              <span className="observer-signal-dot" aria-hidden="true" />
              <span>{observerSignalText(signal)}</span>
            </div>
          ))}
        </div>
      ) : null}

      {plan ? (
        <section className="observer-section">
          <div className="observer-section-head">
            <h3 className="observer-section-title">{t('它的方案')}</h3>
            <span className="observer-section-count">
              {t('已做 {v1}/{v2} 项', { v1: plan.done, v2: plan.total })}
            </span>
          </div>
          {plan.goal ? <p className="observer-plan-goal">{plan.goal}</p> : null}
          <ol className="observer-plan-list">
            {plan.items.map((item, index) => (
              <li
                key={`${index}:${item.text}`}
                className={`observer-plan-item is-${item.status}`}
                data-status={item.status}
              >
                <span className="observer-plan-mark" aria-hidden="true">
                  {PLAN_MARK[item.status]}
                </span>
                <span className="observer-plan-text">{item.text}</span>
              </li>
            ))}
          </ol>
          {plan.itemCount > plan.items.length ? (
            <p className="observer-empty">
              {t('还有 {v1} 项没列出', { v1: plan.itemCount - plan.items.length })}
            </p>
          ) : null}
          <div
            className="observer-plan-bar"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={planPercent}
          >
            <span style={{ width: `${planPercent}%` }} />
          </div>
        </section>
      ) : null}

      {brief.note ? (
        <section className="observer-section">
          <div className="observer-section-head">
            <h3 className="observer-section-title">
              {brief.status === 'finished' ? t('这一轮的结果') : t('它刚才说')}
            </h3>
          </div>
          <p className="observer-note">{brief.note}</p>
        </section>
      ) : null}

      {steps.length > 0 ? (
        <section className="observer-section">
          <div className="observer-section-head">
            <h3 className="observer-section-title">{t('最近的步骤')}</h3>
            <button
              type="button"
              className={`observer-more${stepsOpen ? ' is-open' : ''}`}
              aria-expanded={stepsOpen}
              onClick={() => setStepsOpen((value) => !value)}
            >
              {stepsOpen ? t('收起') : t('共 {v1} 步', { v1: brief.stepCount })}
              <ChevronDownIcon width={11} height={11} />
            </button>
          </div>
          {stepsOpen ? (
            <ol className="observer-steps">
              {steps.map((step) => (
                <li
                  key={step.id}
                  className={`observer-step is-${step.status}`}
                  data-status={step.status}
                >
                  <span className="observer-step-mark" aria-hidden="true">
                    {STEP_MARK[step.status]}
                  </span>
                  <span className="observer-step-label" title={observerStepLabel(step)}>
                    {observerStepLabel(step)}
                  </span>
                  {typeof step.durationMs === 'number' ? (
                    <span className="observer-step-duration">
                      {formatDuration(step.durationMs)}
                    </span>
                  ) : null}
                  {step.error ? <span className="observer-step-error">{step.error}</span> : null}
                </li>
              ))}
            </ol>
          ) : null}
        </section>
      ) : null}

      {brief.priorConclusion ? (
        <section className="observer-section">
          <div className="observer-section-head">
            <h3 className="observer-section-title">{t('上一轮（不是这一轮）')}</h3>
            {priorLong ? (
              <button
                type="button"
                className={`observer-more${priorOpen ? ' is-open' : ''}`}
                aria-expanded={priorOpen}
                onClick={() => setPriorOpen((value) => !value)}
              >
                {priorOpen ? t('收起') : t('展开全文')}
                <ChevronDownIcon width={11} height={11} />
              </button>
            ) : null}
          </div>
          <div className="observer-prior">
            {priorLong && !priorOpen ? (
              <p className="observer-prior-excerpt">{briefSummary(priorPlain)}</p>
            ) : (
              <Markdown content={brief.priorConclusion} />
            )}
          </div>
        </section>
      ) : null}

      {todoItems.length > 0 ? (
        <section className="observer-section">
          <div className="observer-section-head">
            <h3 className="observer-section-title">{t('还没发的待办')}</h3>
            <button
              type="button"
              className={`observer-more${todosOpen ? ' is-open' : ''}`}
              aria-expanded={todosOpen}
              onClick={() => setTodosOpen((value) => !value)}
            >
              {todosOpen ? t('收起') : t('共 {v1} 条待办', { v1: brief.todos })}
              <ChevronDownIcon width={11} height={11} />
            </button>
          </div>
          {todosOpen ? (
            <>
              <ol className="observer-plan-list">
                {todoItems.map((todo, index) => (
                  <li key={`${index}:${todo.text}`} className="observer-plan-item is-pending">
                    <span className="observer-plan-mark" aria-hidden="true">
                      {PLAN_MARK.pending}
                    </span>
                    <span className="observer-plan-text">{todo.text}</span>
                  </li>
                ))}
              </ol>
              {brief.todos > todoItems.length ? (
                <p className="observer-empty">
                  {t('还有 {v1} 条没列出', { v1: brief.todos - todoItems.length })}
                </p>
              ) : null}
            </>
          ) : null}
        </section>
      ) : null}
    </>
  )
}

interface ObserverQa {
  id: string
  question: string
  pending: boolean
  answer?: string
  model?: string
  error?: string
}


export interface ObserverPanelProps {
  sessionId: string
  /** 简报还没拉回来时先显示的标题，来自侧栏或顶栏那一条会话。 */
  title: string
  onClose: () => void
  /**
   * 从工作区右键「问答」打开时带上工作区路径、sessionId 留空：
   * 观察者以这个工作区最近更新的会话为锚点，范围默认停在「整个工作区」。
   */
  workspacePath?: string
  /** 打开时预先选中的问答范围；不传则按旧默认「最新任务」。 */
  initialScope?: ObserverScope
  /**
   * 打开时恢复的观察记录（某轮运行下已经问过的问答），顺序不限，
   * 面板按 askedAt 正序排好当作已有对话。
   */
  initialRecords?: ObserverRecord[]
  /** 恢复用的锚点：换一条记录重开面板时，即使会话没变也要重置问答列表。 */
  restoreKey?: string
  /** 一条问答落盘成功后回调，会话页据此立刻在该轮下方显示「观察记录」入口。 */
  onRecorded?: (record: ObserverRecord) => void
}

export function ObserverPanel({
  sessionId,
  title,
  onClose,
  workspacePath,
  initialScope,
  initialRecords,
  restoreKey,
  onRecorded,
}: ObserverPanelProps) {
  // 恢复用的记录只在重置那一刻读一次：每次渲染都变化的新数组不该触发重置。
  const seedRef = useRef<ObserverRecord[]>(initialRecords ?? [])
  seedRef.current = initialRecords ?? []
  const defaultScope = (): ObserverScope =>
    initialScope ?? (workspacePath ? 'workspace' : 'run')
  const [brief, setBrief] = useState<ObserverBrief | null>(null)
  const [loadError, setLoadError] = useState('')
  const [question, setQuestion] = useState('')
  const [asked, setAsked] = useState<ObserverQa[]>([])
  const [refreshing, setRefreshing] = useState(false)
  const [refreshedAt, setRefreshedAt] = useState<number | null>(null)
  /** 简报默认折起来：面板的高度主要留给和观察者的对话，点折叠条才展开看简报。 */
  const [briefOpen, setBriefOpen] = useState(false)
  /** 问答基于什么材料：最新一轮任务 / 整条当前会话 / 整个工作区。 */
  const [scope, setScope] = useState<ObserverScope>(defaultScope)
  const [now, setNow] = useState(() => Date.now())
  const aliveRef = useRef(true)
  const sequenceRef = useRef(0)
  const qaListRef = useRef<HTMLDivElement | null>(null)
  /** 简报请求的序号：切范围 / 连点刷新时只采用最后一次请求的结果。 */
  const briefSeqRef = useRef(0)

  const refresh = useCallback(
    async (rawScope?: ObserverScope) => {
      const target = rawScope ?? scope
      briefSeqRef.current += 1
      const seq = briefSeqRef.current
      setRefreshing(true)
      try {
        const next = await window.pilot.observerBrief(sessionId, target, workspacePath)
        if (!aliveRef.current || seq !== briefSeqRef.current) return
        if (!next) {
          setLoadError(
            workspacePath ? t('这个工作区还没有会话，请先新建任务') : t('会话不存在'),
          )
          return
        }
        setBrief(next)
        setLoadError('')
        setRefreshedAt(Date.now())
      } catch (caught) {
        if (aliveRef.current && seq === briefSeqRef.current) setLoadError(describeError(caught))
      } finally {
        if (aliveRef.current && seq === briefSeqRef.current) setRefreshing(false)
      }
    },
    [sessionId, scope, workspacePath],
  )

  // 换会话（或换成另一个工作区）时只重置面板状态，不自动拉简报也不轮询：
  // 什么时候看由用户点刷新决定。
  useEffect(() => {
    aliveRef.current = true
    setBrief(null)
    setLoadError('')
    setQuestion('')
    // 从「观察记录」入口或续接上一次对话打开时，把已问过的问答放回列表里。
    setAsked(
      [...seedRef.current]
        .sort((left, right) => left.askedAt.localeCompare(right.askedAt))
        .map((record) => ({
          id: record.id,
          question: record.question,
          pending: false,
          answer: record.answer,
          model: record.model,
        })),
    )
    setRefreshedAt(null)
    setBriefOpen(false)
    setScope(initialScope ?? (workspacePath ? 'workspace' : 'run'))
    return () => {
      aliveRef.current = false
    }
  }, [sessionId, workspacePath, initialScope, restoreKey])

  /**
   * 切换问答范围：旧范围的问答列表作废（它们依据的是另一份材料）；
   * 已经拉过简报时顺手按新范围重读一次，只是本地读存储，不调模型。
   * 还没拉过就什么也不发，第一次仍然由用户点刷新决定。
   */
  const changeScope = useCallback(
    (next: ObserverScope) => {
      if (next === scope) return
      setScope(next)
      setAsked([])
      if (brief) void refresh(next)
    },
    [scope, brief, refresh],
  )

  // 运行中的耗时每秒走一格：这是本地时钟，不发请求，简报仍是上次刷新那一刻的快照。
  useEffect(() => {
    if (brief?.status !== 'running') return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1_000)
    return () => window.clearInterval(timer)
  }, [brief?.status])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  // 问答列表自己有滚动条，新回答进来直接滚到底，不去动外层的简报滚动位置。
  useEffect(() => {
    const list = qaListRef.current
    if (list) list.scrollTop = list.scrollHeight
  }, [asked])

  const ask = useCallback(
    async (raw: string) => {
      const text = raw.trim()
      if (!text) return
      sequenceRef.current += 1
      const id = `observer-qa-${sequenceRef.current}`
      setAsked((previous) => [...previous, { id, question: text, pending: true }])
      setQuestion('')
      try {
        const answer: ObserverAnswer = await window.pilot.observerAsk(
          sessionId,
          text,
          scope,
          workspacePath,
        )
        if (answer.record) onRecorded?.(answer.record)
        if (!aliveRef.current) return
        setAsked((previous) =>
          previous.map((item) =>
            item.id === id
              ? { ...item, pending: false, answer: answer.answer, model: answer.model }
              : item,
          ),
        )
      } catch (caught) {
        if (!aliveRef.current) return
        setAsked((previous) =>
          previous.map((item) =>
            item.id === id ? { ...item, pending: false, error: describeError(caught) } : item,
          ),
        )
      }
    },
    [sessionId, scope, workspacePath, onRecorded],
  )

  const startedMs = brief?.startedAt ? Date.parse(brief.startedAt) : Number.NaN
  const elapsedMs =
    brief?.status === 'running' && Number.isFinite(startedMs)
      ? Math.max(0, now - startedMs)
      : typeof brief?.elapsedMs === 'number'
        ? brief.elapsedMs
        : null
  const statusLabel =
    brief?.status === 'running'
      ? t('执行中')
      : brief?.status === 'paused'
        ? t('已暂停')
        : brief?.status === 'finished'
          ? t('已结束')
          : t('未开始')
  const suggestions = [t('现在卡在哪？'), t('还差什么才完成？'), t('需要我介入吗？')]
  // 问答范围选项：只影响喂给模型的材料，不改会话。文案写成字面量 t()，
  // 保证 i18n 校验能扫到这几个 key。
  const scopeOptions: ReadonlyArray<{ id: ObserverScope; label: string }> = [
    { id: 'run', label: t('最新任务') },
    { id: 'session', label: t('当前会话') },
    { id: 'workspace', label: t('整个工作区') },
  ]
  const status = brief?.status ?? 'idle'
  // 范围说明：已经拉过对应范围的简报时带上实际读到的数量，否则只说读什么。
  const scopeNote =
    scope === 'run'
      ? t('只读最新一轮任务：本次运行、最近步骤和上一轮结论')
      : scope === 'session'
        ? brief?.scope === 'session'
          ? t('读整条当前会话：最近 {v1} 轮的指令与结论', { v1: brief.coverage.runs })
          : t('读整条当前会话：各轮的指令与结论')
        : brief?.scope === 'workspace'
          ? t('读整个工作区：最近 {v1} 条会话的指令与结论', { v1: brief.coverage.sessions })
          : t('读整个工作区：各会话的标题、指令与结论')

  return (
    <aside
      className={`observer-panel${briefOpen ? ' is-brief-open' : ' is-brief-closed'}`}
      role="complementary"
      aria-label={t('观察者')}
    >
      <header className="observer-head">
        <div className="observer-head-top">
          <div className="observer-eyebrow">
            <EyeIcon width={12} height={12} />
            <span>{t('观察者')}</span>
          </div>
          <div className="observer-head-actions">
            <button
              type="button"
              className={`icon-button observer-refresh${refreshing ? ' is-spinning' : ''}`}
              title={t('立即刷新简报')}
              aria-label={t('立即刷新简报')}
              disabled={refreshing}
              onClick={() => {
                // 主动点刷新就是要看简报，顺手把折叠的简报展开。
                setBriefOpen(true)
                void refresh()
              }}
            >
              <RefreshIcon width={14} height={14} />
            </button>
            <button
              type="button"
              className="icon-button"
              title={t('关闭观察者面板')}
              aria-label={t('关闭观察者面板')}
              onClick={onClose}
            >
              <XIcon width={14} height={14} />
            </button>
          </div>
        </div>
        <h2 className="observer-title" title={brief?.title || title}>
          {brief?.title || title}
        </h2>
        <div className="observer-meta-row">
          <span className={`observer-status is-${status}`}>{statusLabel}</span>
          {elapsedMs !== null && brief?.status === 'running' ? (
            <span className="observer-elapsed">
              {t('已运行 {v1}', { v1: formatDuration(elapsedMs) })}
            </span>
          ) : null}
          {refreshedAt !== null ? (
            <span className="observer-refreshed">
              {t('刷新于 {v1}', {
                v1: new Date(refreshedAt).toLocaleTimeString([], {
                  hour: '2-digit',
                  minute: '2-digit',
                  second: '2-digit',
                }),
              })}
            </span>
          ) : null}
        </div>
      </header>

      <div className="observer-brief">
        <button
          type="button"
          className="observer-brief-toggle"
          aria-expanded={briefOpen}
          aria-controls="observer-brief-body"
          onClick={() => setBriefOpen((value) => !value)}
        >
          <span className="observer-brief-label">
            <span className={`observer-dot is-${status}`} aria-hidden="true" />
            <span>{t('任务简报')}</span>
          </span>
          <span className="observer-brief-summary">
            {brief
              ? brief.stepCount > 0
                ? `${statusLabel} · ${t('已做 {v1} 步', { v1: brief.stepCount })}`
                : statusLabel
              : t('还没有读取简报')}
          </span>
          <span className={`observer-more${briefOpen ? ' is-open' : ''}`}>
            {briefOpen ? t('收起') : t('查看简报')}
            <ChevronDownIcon width={11} height={11} />
          </span>
        </button>
      </div>

      {briefOpen ? (
        <div className="observer-body" id="observer-brief-body">
          {loadError ? <div className="observer-error">{loadError}</div> : null}
          {brief ? (
            <ObserverBriefView brief={brief} />
          ) : (
            <div className="observer-idle">
              <span className="observer-idle-icon" aria-hidden="true">
                <EyeIcon width={18} height={18} />
              </span>
              <p className="observer-idle-title">
                {refreshing ? t('正在读取任务简报…') : t('还没有读取简报')}
              </p>
              <p className="observer-empty">{t('点击刷新查看当前进度，简报不会自动更新')}</p>
              <button
                type="button"
                className="observer-load"
                disabled={refreshing}
                onClick={() => void refresh()}
              >
                {t('刷新简报')}
              </button>
            </div>
          )}
        </div>
      ) : null}

      <section className="observer-ask">
        <div className="observer-ask-head">
          <h3 className="observer-section-title">{t('问观察者')}</h3>
          <span className="observer-qa-note">{t('回答只引用材料，不会进入主会话')}</span>
        </div>
        <div className="observer-scope" role="radiogroup" aria-label={t('观察者问答范围')}>
          {scopeOptions.map((option) => (
            <button
              key={option.id}
              type="button"
              role="radio"
              aria-checked={scope === option.id}
              className={`observer-scope-option${scope === option.id ? ' is-active' : ''}`}
              onClick={() => changeScope(option.id)}
            >
              {option.label}
            </button>
          ))}
        </div>
        <p className="observer-scope-note" title={scopeNote}>
          {scopeNote}
        </p>
        {asked.length > 0 ? (
          <div className="observer-qa-list" ref={qaListRef}>
            {asked.map((item) => (
              <div key={item.id} className="observer-qa-item">
                <p className="observer-qa-question">{item.question}</p>
                {item.pending ? (
                  <p className="observer-qa-pending">{t('观察者正在看简报…')}</p>
                ) : item.error ? (
                  <p className="observer-qa-error">{item.error}</p>
                ) : (
                  <div className="observer-qa-answer">
                    <Markdown content={item.answer ?? ''} />
                  </div>
                )}
              </div>
            ))}
          </div>
        ) : (
          <div className="observer-suggestions">
            {suggestions.map((text) => (
              <button
                key={text}
                type="button"
                className="observer-suggestion"
                onClick={() => void ask(text)}
              >
                {text}
              </button>
            ))}
          </div>
        )}
        <form
          className="observer-composer"
          onSubmit={(event) => {
            event.preventDefault()
            void ask(question)
          }}
        >
          <input
            type="text"
            className="observer-input"
            value={question}
            placeholder={t('问观察者：现在卡在哪？')}
            aria-label={t('问观察者')}
            onChange={(event) => setQuestion(event.target.value)}
          />
          <button
            type="submit"
            className="observer-send"
            disabled={!question.trim()}
            title={t('发送问题')}
            aria-label={t('发送问题')}
          >
            <SendIcon width={14} height={14} />
          </button>
        </form>
      </section>
    </aside>
  )
}
