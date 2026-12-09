import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from 'react'
import { formatTime, type UIMessage } from '../../ui'
import { t } from '../../i18n'

/**
 * 会话右边的「指令竖轴」。
 *
 * 一屏长会话里想找回某条指令只能一直往回滚，这里把每条用户指令压成竖轴上的一
 * 个刻度：鼠标移进来展开摘要列表，停在某条上过一小会儿再显示完整指令，点一下
 * 就滚回它在正文里的位置。
 *
 * 三个数字都是可感知的体验参数，不随数据变化：
 *   - INDEX_HOVER_DELAY 是「悬停多久才算想读」——太快会在竖轴上滑过时一路闪，
 *     太慢会让人以为没反应；
 *   - INDEX_HIDE_DELAY 只用来吃掉指针从条目挪到气泡之间的空隙；
 *   - INDEX_MAX_ITEMS 决定一屏最多列几条，再多就按当前阅读位置取窗口。
 */
export const INDEX_HOVER_DELAY = 420
export const INDEX_HIDE_DELAY = 160
export const INDEX_MAX_ITEMS = 12
/** 摘要截断长度：够认出是哪条指令，又不至于在竖轴上撑成一大块。 */
export const INDEX_LABEL_LENGTH = 22

export interface IndexEntry {
  id: string
  /** 从 1 开始的序号，和「第 N 条指令」对得上。 */
  no: number
  /** 单行摘要。 */
  label: string
  /** 完整指令文本，悬停详情里用。 */
  detail: string
  createdAt: string
}

/** 把一段指令压成单行摘要：换行/连续空白折成一个空格，超长截断。 */
export function indexLabel(content: string, max = INDEX_LABEL_LENGTH): string {
  const line = content.replace(/\s+/g, ' ').trim()
  if (!line) return t('（空指令）')
  return line.length > max ? `${line.slice(0, max)}…` : line
}

/**
 * 只收用户真正发出的指令：`control` 那条是「从中断处继续」的内部续跑标记，
 * 正文里也只是一行小字，不该在索引里占一个刻度。
 */
export function indexEntries(messages: readonly UIMessage[]): IndexEntry[] {
  const entries: IndexEntry[] = []
  for (const message of messages) {
    if (message.kind !== 'user' || message.control) continue
    entries.push({
      id: message.id,
      no: entries.length + 1,
      label: indexLabel(message.content),
      detail: message.content.trim(),
      createdAt: message.createdAt,
    })
  }
  return entries
}

/**
 * 一屏放不下时的窗口：以 `anchor`（当前阅读位置对应的指令）为中心取 `max` 条，
 * 两端各留一半余量。返回半开区间 [start, end)，调用方用它切片并提示两端还有
 * 多少条没显示。
 */
export function sliceIndexWindow(
  total: number,
  anchor: number,
  max = INDEX_MAX_ITEMS,
): { start: number; end: number } {
  if (total <= max) return { start: 0, end: total }
  const half = Math.floor((max - 1) / 2)
  const clampedAnchor = Math.min(Math.max(anchor, 0), total - 1)
  const start = Math.min(Math.max(0, clampedAnchor - half), total - max)
  return { start, end: start + max }
}

/**
 * 展开后要在框里列出哪些条目。
 *
 * 收起时只是贴在正文边上的刻度，一屏放不下就按锚点取窗口（两端提示还有多少条）；
 * 展开后是一张可滚动的列表，必须给出全部指令——用户展开就是为了找第 40 条，
 * 只给锚点附近的 12 条等于让他先滚正文再来找。
 */
export function visibleIndexEntries(
  entries: readonly IndexEntry[],
  anchor: number,
  expanded: boolean,
  max = INDEX_MAX_ITEMS,
): { items: IndexEntry[]; start: number; end: number } {
  if (expanded) return { items: entries.slice(), start: 0, end: entries.length }
  const { start, end } = sliceIndexWindow(entries.length, anchor, max)
  return { items: entries.slice(start, end), start, end }
}

/**
 * 当前阅读位置对应第几条指令：取「还没滚过视口 35% 线」的最后一条。用 35% 而不
 * 是顶部 0，是因为一屏里往往能同时看到上一条的尾部，锚在顶部会让窗口来回跳。
 * `offsets` 是各条指令相对内容顶部的纵坐标，必须与 entries 同序。
 */
export function indexAnchor(
  offsets: readonly number[],
  scrollTop: number,
  clientHeight: number,
): number {
  if (offsets.length === 0) return 0
  const line = scrollTop + Math.max(clientHeight, 0) * 0.35
  let found = 0
  for (let index = 0; index < offsets.length; index += 1) {
    if ((offsets[index] ?? 0) <= line) found = index
    else break
  }
  return found
}

/** 定时器的最小接口：组件传 window，测试传假时钟，行为因此可以被钉住。 */
export interface PreviewTimers {
  schedule(callback: () => void, delay: number): number
  cancel(handle: number): void
}

export interface HoverPreview {
  /** 当前应当在显示详情的那条指令 id。 */
  readonly visible: string | null
  /** 指针进入某条指令（或它获得焦点）。 */
  hover(id: string): void
  /** 指针离开那条指令。 */
  leave(): void
  /** 整条竖轴收起：待弹出的与正在显示的都清掉。 */
  reset(): void
}

const realTimers: PreviewTimers = {
  schedule: (callback, delay) => window.setTimeout(callback, delay),
  cancel: (handle) => window.clearTimeout(handle),
}

/**
 * 悬停详情的时间轴，从组件里拆出来单独测：
 *
 *   hover → 等 INDEX_HOVER_DELAY → 显示；
 *   已经显示着一条时 hover 另一条 → 立刻换（来回比较两条摘要才顺手）；
 *   leave → 等 INDEX_HIDE_DELAY → 收起（中途再进来会取消这个计时）。
 *
 * 「稍等一下再弹」是刻意的：竖轴上的指针经常只是路过，立刻弹会在列表里一路闪。
 */
export function createHoverPreview(
  show: (id: string) => void,
  hide: () => void,
  timers: PreviewTimers = realTimers,
  delay = INDEX_HOVER_DELAY,
  hideDelay = INDEX_HIDE_DELAY,
): HoverPreview {
  let showHandle: number | null = null
  let hideHandle: number | null = null
  let visible: string | null = null
  let pending: string | null = null

  const cancelShow = () => {
    if (showHandle === null) return
    timers.cancel(showHandle)
    showHandle = null
  }
  const cancelHide = () => {
    if (hideHandle === null) return
    timers.cancel(hideHandle)
    hideHandle = null
  }

  return {
    get visible() {
      return visible
    },
    hover(id: string) {
      cancelHide()
      if (visible !== null) {
        visible = id
        show(id)
        return
      }
      // 指针从 A 滑到 B 时重新计时：到点该弹的是此刻指着的那条。
      cancelShow()
      pending = id
      showHandle = timers.schedule(() => {
        showHandle = null
        visible = pending
        if (pending !== null) show(pending)
      }, delay)
    },
    leave() {
      cancelShow()
      pending = null
      cancelHide()
      hideHandle = timers.schedule(() => {
        hideHandle = null
        visible = null
        hide()
      }, hideDelay)
    },
    reset() {
      cancelShow()
      cancelHide()
      pending = null
      visible = null
    },
  }
}

/**
 * 悬停详情气泡：序号 + 时间一行，下面是完整指令。时间取该条用户消息自己的
 * `createdAt`，和正文里消息脚注用的是同一个 `formatTime`，两处读数不会打架。
 */
export function IndexPreview({ entry }: { entry: IndexEntry }) {
  const time = formatTime(entry.createdAt)
  return (
    <div className="session-index-preview" role="tooltip">
      <span className="session-index-preview-head">
        {t('第 {v1} 条指令', { v1: entry.no })}
        {time ? <span className="session-index-preview-time">{time}</span> : null}
      </span>
      <p>{entry.detail}</p>
    </div>
  )
}

export interface SessionIndexProps {
  /** 整段会话（用户 + 助手 + 过程），这里只挑用户指令。 */
  messages: readonly UIMessage[]
  /** 会话正文的滚动容器，用来测量每条指令的位置。 */
  scrollRef: RefObject<HTMLDivElement | null>
  /** 点击刻度：由 ChatView 负责滚动与高亮。 */
  onJump: (messageId: string) => void
}

export function SessionIndex({ messages, scrollRef, onJump }: SessionIndexProps) {
  const entries = useMemo(() => indexEntries(messages), [messages])
  const [anchor, setAnchor] = useState(0)
  const [expanded, setExpanded] = useState(false)
  const [hoverId, setHoverId] = useState<string | null>(null)
  const [previewId, setPreviewId] = useState<string | null>(null)
  const railRef = useRef<HTMLDivElement | null>(null)
  /** 展开瞬间要定位到的锚点：effect 里读它，避免把 anchor 写进依赖后跟着正文滚动跑。 */
  const anchorRef = useRef(anchor)
  anchorRef.current = anchor

  const preview = useRef<HoverPreview | null>(null)
  if (preview.current === null) {
    preview.current = createHoverPreview(setPreviewId, () => setPreviewId(null))
  }

  useEffect(() => {
    const controller = preview.current
    return () => controller?.reset()
  }, [])

  /**
   * 测量每条指令在正文里的纵坐标，算出当前阅读位置对应第几条。滚动事件很多，
   * 用 rAF 合并到一帧一次；只有锚点真的变了才 setState，避免整块重渲染。
   */
  const measure = useCallback(() => {
    const scroll = scrollRef.current
    if (!scroll || entries.length === 0) return
    const base = scroll.getBoundingClientRect().top + scroll.scrollTop
    const offsets: number[] = []
    for (const entry of entries) {
      const element = scroll.querySelector<HTMLElement>(
        `[data-message-id="${CSS.escape(entry.id)}"]`,
      )
      if (!element) return
      offsets.push(element.getBoundingClientRect().top - base)
    }
    const next = indexAnchor(offsets, scroll.scrollTop, scroll.clientHeight)
    setAnchor((previous) => (previous === next ? previous : next))
  }, [entries, scrollRef])

  useEffect(() => {
    const scroll = scrollRef.current
    if (!scroll) return
    let frame: number | null = null
    const schedule = () => {
      if (frame !== null) return
      frame = window.requestAnimationFrame(() => {
        frame = null
        measure()
      })
    }
    measure()
    scroll.addEventListener('scroll', schedule, { passive: true })
    window.addEventListener('resize', schedule)
    return () => {
      if (frame !== null) window.cancelAnimationFrame(frame)
      scroll.removeEventListener('scroll', schedule)
      window.removeEventListener('resize', schedule)
    }
  }, [measure, scrollRef])

  const enterItem = useCallback((id: string) => {
    setHoverId(id)
    preview.current?.hover(id)
  }, [])

  const leaveItem = useCallback(() => {
    setHoverId(null)
    preview.current?.leave()
  }, [])

  /** 指针整条竖轴都移出去：列表收起，详情也别留。 */
  const collapse = useCallback(() => {
    setExpanded(false)
    setHoverId(null)
    preview.current?.reset()
    setPreviewId(null)
  }, [])

  const expand = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    // 触摸屏没有「悬停」，点开列表反而挡住正文，直接走点击跳转。
    if (event.pointerType === 'touch') return
    setExpanded(true)
  }, [])

  /**
   * 展开后列表从第一条开始渲染，半天找不到正在读的那条。所以展开这一下把锚点条目
   * 滚到可视区中间：只在展开时做一次，之后用户自己滚列表不被打断。
   */
  useEffect(() => {
    if (!expanded) return
    const rail = railRef.current
    const current = entries[anchorRef.current]
    if (!rail || !current) return
    const item = rail.querySelector<HTMLElement>(
      `[data-index-id="${CSS.escape(current.id)}"]`,
    )
    if (!item) return
    const target = item.offsetTop - rail.clientHeight / 2 + item.offsetHeight / 2
    rail.scrollTop = Math.max(0, target)
  }, [expanded, entries])

  const { items: visible, start, end } = visibleIndexEntries(entries, anchor, expanded)
  const active = previewId ? (entries.find((entry) => entry.id === previewId) ?? null) : null

  if (entries.length === 0) return null

  return (
    <div
      className={`session-index${expanded ? ' is-expanded' : ''}${active ? ' is-previewing' : ''}`}
      onPointerEnter={expand}
      onPointerLeave={collapse}
    >
      <div
        className="session-index-rail"
        role="navigation"
        aria-label={t('会话索引')}
        ref={railRef}
      >
        {start > 0 ? (
          <span className="session-index-more">{t('更早 {v1} 条', { v1: start })}</span>
        ) : null}
        {visible.map((entry) => (
          <button
            key={entry.id}
            type="button"
            className={[
              'session-index-item',
              hoverId === entry.id ? 'is-hover' : '',
              active && active.id === entry.id ? 'is-preview' : '',
            ]
              .filter(Boolean)
              .join(' ')}
            data-index-id={entry.id}
            onPointerEnter={() => enterItem(entry.id)}
            onPointerLeave={leaveItem}
            onFocus={() => enterItem(entry.id)}
            onBlur={leaveItem}
            onClick={() => onJump(entry.id)}
          >
            <span className="session-index-label">{entry.label}</span>
            <span className="session-index-tick" aria-hidden="true" />
          </button>
        ))}
        {end < entries.length ? (
          <span className="session-index-more">
            {t('更晚 {v1} 条', { v1: entries.length - end })}
          </span>
        ) : null}
      </div>
      {active ? <IndexPreview entry={active} /> : null}
    </div>
  )
}
