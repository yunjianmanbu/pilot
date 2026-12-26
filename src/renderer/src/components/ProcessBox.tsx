import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { ChevronDownIcon, InfoIcon } from '../icons'
import { processParts, recentProcessParts, runElapsedLabel, type ProcessPart, type ToolView, type UIMessage } from '../ui'
import { ReasoningBlock } from './ReasoningBlock'
import { ProcessNoteRow, noteStep, reasoningStep, toolStep, type StepView } from './StepDialog'
import { ToolCard } from './ToolCard'
import {
  TOOL_KINDS,
  kindGlyph,
  partGlyph,
  partKind,
  toolKind,
  type ToolKind,
} from './process-icons'
import { t } from '../i18n'

type ProcessMessage = Extract<UIMessage, { kind: 'process' }>

/** Collapsed view keeps only the newest steps, like the mobile client. */
const LATEST_PARTS = 5

/** 执行过程的筛选维度：非工具的两种步骤，加上每一种工具动作类别。 */
export type ProcessFilter = 'all' | 'reasoning' | 'note' | ToolKind

/** 筛选条上的一条：某一类，以及这一轮里它有多少条。 */
export interface ProcessFilterChip {
  key: Exclude<ProcessFilter, 'all'>
  count: number
}

/**
 * 这一轮真的出现过的步骤类型与各自条数，顺序固定：先思考、说明，再按
 * `TOOL_KINDS` 的类别顺序。只列出现过的类型——点开一个没有内容的类别，
 * 只会看到一片空白。
 */
export function processFilterChips(
  parts: ProcessPart[],
  tools: ToolView[],
): ProcessFilterChip[] {
  const byId = new Map(tools.map((tool) => [tool.id, tool]))
  const counts = new Map<ProcessFilter, number>()
  const bump = (key: ProcessFilter) => counts.set(key, (counts.get(key) ?? 0) + 1)
  for (const part of parts) {
    if (part.kind !== 'tool') {
      bump(part.kind)
      continue
    }
    const tool = byId.get(part.toolId)
    // 没有对应工具卡的步骤渲染不出来，计数时也不能算进去。
    if (tool) bump(toolKind(tool.name))
  }
  const chips: ProcessFilterChip[] = []
  const keys: ProcessFilter[] = ['reasoning', 'note', ...TOOL_KINDS]
  for (const key of keys) {
    if (key === 'all') continue
    const count = counts.get(key) ?? 0
    if (count > 0) chips.push({ key, count })
  }
  return chips
}

/**
 * 只留下某一类步骤，时间线顺序不动。`all` 原样返回：筛选是看的维度，不改写
 * 这一轮的记录。
 */
export function filterProcessParts(
  parts: ProcessPart[],
  tools: ToolView[],
  filter: ProcessFilter,
): ProcessPart[] {
  if (filter === 'all') return parts
  if (filter === 'reasoning' || filter === 'note') {
    return parts.filter((part) => part.kind === filter)
  }
  const byId = new Map(tools.map((tool) => [tool.id, tool]))
  return parts.filter((part) => {
    if (part.kind !== 'tool') return false
    const tool = byId.get(part.toolId)
    return tool ? toolKind(tool.name) === filter : false
  })
}

/** 筛选条上每一类的名字。全写成 t() 字面量，词表脚本才扫得到。 */
function filterLabel(key: ProcessFilterChip['key']): string {
  switch (key) {
    case 'reasoning':
      return t("思考")
    case 'note':
      return t("说明")
    case 'exec':
      return t("命令")
    case 'write':
      return t("写入")
    case 'read':
      return t("读取")
    case 'search':
      return t("检索")
    case 'list':
      return t("目录")
    case 'git':
      return t("Git")
    case 'net':
      return t("联网")
    case 'image':
      return t("截图")
    case 'drive':
      return t("界面")
    case 'delegate':
      return t("委派")
    case 'plan':
      return t("计划")
    case 'todo':
      return t("待办")
    case 'memory':
      return t("记忆")
    case 'schedule':
      return t("定时")
    case 'evolve':
      return t("自省")
    case 'tool':
      return t("其它")
  }
}

/** 筛选条上那一类的图标，与工具卡、思考行用的是同一套形状。 */
function filterGlyph(key: ProcessFilterChip['key'], size: number): ReactNode {
  if (key === 'reasoning' || key === 'note') return partGlyph(key, size)
  return kindGlyph(key, size)
}

/** 图标颜色：沿用 `.glyph-*` 的类别色，筛选条不用再学一套。 */
function filterTone(key: ProcessFilterChip['key']): string {
  return key === 'reasoning' || key === 'note' ? `glyph-${partKind(key)}` : `glyph-${key}`
}
/** While a run streams, stay glued to the bottom until the user scrolls up. */
const STICK_THRESHOLD_PX = 24

/**
 * One-second heartbeat, active only while the box is still running. A long run
 * that has produced nothing new looks the same as a stuck one; the counter is
 * what separates the two.
 */
function useNowTicker(active: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1_000)
    return () => window.clearInterval(timer)
  }, [active])
  return now
}

function renderReasoning(
  part: ProcessPart & { kind: 'reasoning' },
  live: boolean,
  onOpen?: (step: StepView) => void,
) {
  // The folded row carries one line of the thinking. Opening it hands the text
  // to the dialogue box that owns it: the step itself never grows in place, so a
  // streaming thought cannot push the transcript around.
  return (
    <ReasoningBlock
      key={part.key}
      text={part.text}
      className="process-reasoning"
      live={live}
      {...(onOpen
        ? { onOpen: () => onOpen(reasoningStep(part, live)) }
        : {})}
    />
  )
}

function ProcessBoxRow({
  process,
  onLoadSteps,
  initialExpanded = false,
  onEngage,
  onOpenStep,
  showReasoning = false,
}: {
  process: ProcessMessage
  /**
   * 是否在执行过程里画思考步骤。默认关：思考内容仍存在记录里，只是不展示；
   * 打开后思考和以前一样占步骤、筛选计数和「含思考」标记。
   */
  showReasoning?: boolean
  /** Fetch one run's steps when its page did not carry them. */
  onLoadSteps?: ((runId: string) => Promise<boolean>) | undefined
  /** Re-opens the box after its placeholder was replaced by the loaded run. */
  initialExpanded?: boolean
  /**
   * The reader started inspecting this box (opened it, or scrolled inside it).
   * The transcript stops following the newest output: otherwise the next
   * streamed token scrolls the box they are reading out of view.
   */
  onEngage?: (() => void) | undefined
  /**
   * Open one step in a dialog. The owner of the dialog (the chat view) holds it
   * so it outlives this box: a finished run replaces the live box with the
   * stored one, and a dialog that lived here would vanish mid-read.
   */
  onOpenStep?: ((step: StepView) => void) | undefined
}) {
  const [expanded, setExpanded] = useState(initialExpanded)
  const [filter, setFilter] = useState<ProcessFilter>('all')
  const [loading, setLoading] = useState(false)
  const pending = process.pending
  const bodyRef = useRef<HTMLDivElement | null>(null)
  const stackRef = useRef<HTMLDivElement | null>(null)
  const stickRef = useRef(true)
  /** True while a pin-to-bottom scroll we issued is still being reported. */
  const pinningRef = useRef(false)
  const failures = process.tools.filter((tool) => tool.status === 'error').length
  const running = process.live && !process.error
  const startedAt = process.startedAt
  const now = useNowTicker(Boolean(running) && Boolean(startedAt))
  const elapsed = running ? runElapsedLabel(startedAt, now) : ''
  const allParts = processParts(process)
  // 关掉思考显示时，在进入折叠窗口与筛选计数之前就滤掉：否则窗口会被看不见的
  // 步骤占位，头部也会写「含思考」而里面找不到任何思考。
  const parts = showReasoning
    ? allParts
    : allParts.filter((part) => part.kind !== 'reasoning')
  const windowed = recentProcessParts(process, LATEST_PARTS, parts)
  const chips = processFilterChips(parts, process.tools)
  // 停在「思考」筛选上时又把开关关掉：那一类已不存在，退回全部。
  const activeFilter: ProcessFilter =
    filter === 'reasoning' && !showReasoning ? 'all' : filter
  const filtering = expanded && activeFilter !== 'all'
  // 挑了某一类就看整轮里的这一类：再套「最新 5 条」的窗口，刚筛出来的内容
  // 又会被截掉一半。不筛选时行为与以前一致。
  const hidden = expanded || filtering ? 0 : windowed.hidden
  const visible = filtering
    ? filterProcessParts(parts, process.tools, activeFilter)
    : expanded
      ? parts
      : windowed.parts
  const waiting = process.tools.some((tool) => tool.status === 'waiting')
  const status = pending
    ? pending.failed > 0
      ? 'warn'
      : 'idle'
    : process.error
      ? 'error'
      : failures > 0
        ? 'warn'
        : running
          ? 'running'
          : 'ok'
  const statusText = pending
    ? loading
      ? t("载入中…")
      : t("未加载")
    : process.error
      ? t("运行失败")
      : waiting
        ? t("等待批准")
        : running
          ? t("执行中")
          : failures > 0
            ? t("{v1} 个工具失败", { v1: failures })
            : t("执行完成")

  const lastKey = visible.at(-1)?.key ?? ''

  /** Fetch this run's steps; the parent swaps the placeholder for the real box. */
  const loadSteps = useCallback(() => {
    if (!process.runId || !onLoadSteps) return
    setLoading(true)
    void onLoadSteps(process.runId).then((loaded) => {
      setLoading(false)
      if (loaded) setExpanded(true)
    })
  }, [onLoadSteps, process.runId])

  // Follow the newest step: the window is only five entries tall, so the box
  // stays pinned to the bottom unless the reader scrolled up.
  const pinToBottom = useCallback((node: HTMLDivElement) => {
    const bottom = node.scrollHeight - node.clientHeight
    // Already there: setting scrollTop would not fire a scroll event, and a
    // stale "ours" flag would swallow the reader's next scroll.
    if (Math.abs(node.scrollTop - bottom) < 1) return
    pinningRef.current = true
    node.scrollTop = bottom
  }, [])

  // Layout effect: pin in the same commit that renders the new step, before the
  // browser fires the scroll event caused by its own scroll-anchoring.
  useLayoutEffect(() => {
    const node = bodyRef.current
    if (node && stickRef.current) pinToBottom(node)
  }, [expanded, activeFilter, lastKey, visible.length, process.tools.length, running, pinToBottom])

  // The max-height transition and late markdown layout change the scroll range
  // after the commit above, so keep pinning while the reader is at the bottom.
  useEffect(() => {
    const node = bodyRef.current
    if (!node || typeof ResizeObserver === 'undefined') return
    const pin = () => {
      if (stickRef.current) pinToBottom(node)
    }
    const observer = new ResizeObserver(pin)
    observer.observe(node)
    if (stackRef.current) observer.observe(stackRef.current)
    node.addEventListener('transitionend', pin)
    return () => {
      observer.disconnect()
      node.removeEventListener('transitionend', pin)
    }
  }, [pinToBottom])

  const atBottomOf = (node: HTMLDivElement) =>
    node.scrollHeight - node.scrollTop - node.clientHeight < STICK_THRESHOLD_PX

  const handleScroll = () => {
    const node = bodyRef.current
    if (!node) return
    // The scroll event our own pinning produced: keep following.
    if (pinningRef.current) {
      pinningRef.current = false
      return
    }
    const following = atBottomOf(node)
    // Leaving the bottom means the reader is reading this box, not the answer.
    if (!following && stickRef.current) onEngage?.()
    stickRef.current = following
  }

  // Explicit user intent (wheel, touch, drag) releases the pin.
  const releasePin = (event: { deltaY?: number }) => {
    // A gesture from the reader always wins over a pending pin.
    pinningRef.current = false
    const node = bodyRef.current
    if (!node) return
    if (!atBottomOf(node) || (event.deltaY ?? 0) < 0) {
      stickRef.current = false
      onEngage?.()
    }
  }

  // Steps carry no ordinal any more: the reader tracks the work by its content,
  // and numbering shifted as the collapsed window slid forward.
  const toolById = new Map(process.tools.map((tool) => [tool.id, tool]))
  const nodes: ReactNode[] = []
  let toolBuffer: ToolView[] = []
  const flushTools = () => {
    if (toolBuffer.length === 0) return
    nodes.push(
      <div className="tool-list" key={`tools-${toolBuffer[0]!.id}`}>
        {toolBuffer.map((tool) => (
          <ToolCard
            tool={tool}
            key={tool.id}
            {...(onOpenStep ? { onOpen: () => onOpenStep(toolStep(tool)) } : {})}
          />
        ))}
      </div>,
    )
    toolBuffer = []
  }

  for (const part of visible) {
    if (part.kind === 'tool') {
      // Resolve by id so a result attached after the step was recorded still shows.
      const tool = toolById.get(part.toolId)
      if (tool) toolBuffer.push(tool)
      continue
    }
    flushTools()
    if (part.kind === 'reasoning') {
      // Only the newest step of a running box is still being written.
      const live = Boolean(running) && part.key === lastKey
      nodes.push(
        renderReasoning(part, live, (step) => {
          onEngage?.()
          onOpenStep?.(step)
        }),
      )
      continue
    }
    nodes.push(
      <ProcessNoteRow
        key={part.key}
        text={part.text}
        {...(onOpenStep
          ? {
              onOpen: () => {
                onEngage?.()
                onOpenStep(noteStep(part))
              },
            }
          : {})}
      />,
    )
  }
  flushTools()

  return (
    <section className={`process-box process-${status}${expanded ? ' expanded' : ''}`}>
      <button
        type="button"
        className="process-head"
        onClick={() => {
          // Re-opening the box starts from the newest step again.
          stickRef.current = true
          // Inspecting the steps is a read: stop the transcript from scrolling.
          onEngage?.()
          // 收起时同时退回「全部」：折叠窗口只放最新 5 条，带着一个筛选状态
          // 收起来，再展开会看到一个和头部 meta 对不上的列表。
          if (expanded) setFilter('all')
          setExpanded((value) => !value)
          // A placeholder loads its steps only when the reader opens it.
          if (!expanded && pending && !loading) loadSteps()
        }}
        aria-expanded={expanded}
      >
        <span className="process-indicator">
          {running ? <i className="spinner" /> : <i className={`process-dot dot-${status}`} />}
        </span>
        <span className="process-title">{t("执行过程")}</span>
        <span className="process-meta">
          {pending
            ? t("{v1} 项步骤", { v1: pending.stepCount })
            : `${process.tools.length} ${t("个工具")}${
                showReasoning &&
                (process.reasoning.length > 0 ||
                  parts.some((part) => part.kind === 'reasoning'))
                  ? t(" · 含思考")
                  : ''
              }`}
        </span>
        {elapsed ? <span className="process-elapsed">{elapsed}</span> : null}
        <span className={`process-status text-${status}`}>{statusText}</span>
        <span className="process-expand">{expanded ? t("收起") : t("展开")}</span>
        <ChevronDownIcon
          width={14}
          height={14}
          className={`process-chevron${expanded ? ' open' : ''}`}
        />
      </button>

      {process.compacted ? (
        <div className="compact-note">
          <InfoIcon width={13} height={13} />
          {process.compacted}
        </div>
      ) : null}

      {expanded && chips.length > 1 ? (
        <div className="process-filters" role="group" aria-label={t("按类型筛选")}>
          <button
            type="button"
            className={`process-filter process-filter-all${activeFilter === 'all' ? ' on' : ''}`}
            aria-pressed={activeFilter === 'all'}
            onClick={() => {
              // 换一种看法等于重新看最新一条：先回到贴底。
              stickRef.current = true
              onEngage?.()
              setFilter('all')
            }}
          >
            {t("全部")}
            <span className="process-filter-count">{parts.length}</span>
          </button>
          {chips.map((chip) => (
            <button
              key={chip.key}
              type="button"
              className={`process-filter${activeFilter === chip.key ? ' on' : ''}`}
              aria-pressed={activeFilter === chip.key}
              onClick={() => {
                stickRef.current = true
                onEngage?.()
                setFilter(chip.key)
              }}
            >
              <span className={`process-filter-glyph ${filterTone(chip.key)}`}>
                {filterGlyph(chip.key, 13)}
              </span>
              {filterLabel(chip.key)}
              <span className="process-filter-count">{chip.count}</span>
            </button>
          ))}
        </div>
      ) : null}

      {hidden > 0 && !expanded ? (
        <div className="process-more-wrap">
          <button
            type="button"
            className="process-more"
            onClick={() => {
              onEngage?.()
              setExpanded(true)
            }}
          >
            {t("更早的 {v1} 项执行过程 · 展开", { v1: hidden })}
          </button>
        </div>
      ) : null}

      <div
        className="process-body"
        ref={bodyRef}
        onScroll={handleScroll}
        onWheel={releasePin}
        onTouchMove={() => releasePin({})}
        onPointerDown={() => {
          pinningRef.current = false
        }}
      >
        <div className="process-stack" ref={stackRef}>
          {pending && nodes.length === 0 ? (
            <div className="process-pending">
              <span>
                {loading
                  ? t("正在载入执行过程…")
                  : t("这一轮的执行过程尚未载入，展开即可查看。")}
              </span>
              {!loading ? (
                <button type="button" className="button ghost small" onClick={loadSteps}>
                  {t("载入执行过程")}
                </button>
              ) : null}
            </div>
          ) : null}

          {nodes}

          {process.error ? (
            <div className="process-error">
              <strong>{t("运行失败")}</strong>
              <span>{process.error}</span>
            </div>
          ) : null}
        </div>
      </div>
    </section>
  )
}

// Historical process rows are immutable while a later answer streams.
export const ProcessBox = memo(ProcessBoxRow)
