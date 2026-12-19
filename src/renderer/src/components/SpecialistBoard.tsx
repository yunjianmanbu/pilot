/**
 * 专员任务板：贴在对话会话右侧的一小块浮层，边聊边看这个专员派出去的单。
 *
 * 为什么要它：专员的对话会话只负责调度与汇报，真正的活在各条执行会话里跑，
 * 那些会话在别的工作区、甚至是别的机器上。用户如果只能靠专员复述，就永远
 * 不知道「刚派的那三条现在到底跑到哪一步」。这块板把派单记录直接列出来：
 * 落点、状态、原文开头，点一下就能跳过去看那条会话本身。
 *
 * 数据只有一份来源：主进程的 `specialistDispatches`（记录 + 现算的运行状态）。
 * 这里不自己推断状态，也不缓存到磁盘——状态每一刻都在变，缓存下来必然对不上。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { PointerEvent as ReactPointerEvent } from 'react'
import type {
  Specialist,
  SpecialistDispatchState,
  SpecialistDispatchView,
} from '../../../shared/types'
import { t } from '../i18n'
import { HistoryIcon, RefreshIcon, StopIcon, TrashIcon } from '../icons'
import {
  clampBoardPos,
  isDragGesture,
  readBoardPos,
  writeBoardPos,
  type BoardPos,
} from './specialist-board-pos'

/** 折叠状态记在本机：用户收起来一次，下次进来还是收着的。 */
const OPEN_KEY = 'pilot.specialist-board.open'
/** 状态每 5 秒重算一次：running 变化没有事件，只能靠这一次轻量 IPC 拉。 */
const POLL_MS = 5_000

function readOpen(): boolean {
  try {
    return localStorage.getItem(OPEN_KEY) !== '0'
  } catch {
    return true
  }
}

function writeOpen(open: boolean): void {
  try {
    localStorage.setItem(OPEN_KEY, open ? '1' : '0')
  } catch {
    // 隐私模式等写不进去：只影响下次默认展开，不影响这一屏。
  }
}

/** 状态词。跑着的要说「运行中」，只剩「已派发」看不出它到底动没动。 */
function stateLabel(state: SpecialistDispatchState): string {
  switch (state) {
    case 'running':
      return t('运行中')
    case 'paused':
      return t('已暂停')
    case 'done':
      return t('已完成')
    case 'failed':
      return t('失败')
    case 'missing':
      return t('会话已删除')
    case 'queued':
      return t('排队中')
    case 'remote':
      return t('远程执行')
    case 'stopped':
      return t('已停止')
    case 'lost':
      return t('会话已丢失')
    case 'timeout':
      return t('已超时')
    default:
      return t('已派发')
  }
}

/** 左侧色条只认三种颜色：在跑、跑完了、出事了。其余的用默认色。 */
function stateClass(state: SpecialistDispatchState): string {
  if (state === 'running' || state === 'remote') return 'live'
  if (state === 'done') return 'done'
  if (state === 'failed' || state === 'lost' || state === 'timeout') return 'failed'
  return ''
}

/**
 * 一条记录的「从哪派到哪」。工作台派单的落点常常就叫「工作台」，拼起来会读成
 * 「工作台 · 工作台」，看起来像重复渲染。同名时只留一个。
 */
function targetLabel(source: SpecialistDispatchView['source'], targetName: string): string {
  const label = source === 'workbench' ? t('工作台') : t('对话')
  const target = targetName.trim()
  return !target || target === label ? label : `${label} · ${target}`
}

function timeLabel(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export interface SpecialistBoardProps {
  /** 当前会话所属的专员；不是专员的会话就整块不渲染。 */
  specialist: Specialist | null
  /** 点一条去看它落到的那条会话（本机：切工作区再切会话）。 */
  onOpenSession(sessionId: string, workspacePath: string): void
  /** 远程派单：切到那台机器的会话视图。没传就只显示、不给点。 */
  onOpenRemoteSession?(hostId: string, sessionId: string): void
  onError?(message: string): void
  /**
   * 嵌在右栏里而不是浮在对话上。
   *
   * 浮板与右栏列表是同一份数据、同一套跳转，做成第二个组件就会两份实现慢慢
   * 跑偏。嵌入时只关掉「浮层定位 + 拖拽」两件事：位置由右栏排版决定，拖了也
   * 没意义。
   */
  embedded?: boolean
}

export function SpecialistBoard({
  specialist,
  onOpenSession,
  onOpenRemoteSession,
  onError,
  embedded = false,
}: SpecialistBoardProps): React.JSX.Element | null {
  const [rows, setRows] = useState<SpecialistDispatchView[]>([])
  /** 第一次读回之前不能把空列表当成「还没有派出去的任务」，否则一进来就闪一下空态。 */
  const [loaded, setLoaded] = useState(false)
  /** 正在执行的那颗行内按钮（用文案当键）：处理完之前禁用整组，避免连点重复派单。 */
  const [busyKey, setBusyKey] = useState<string | null>(null)
  /**
   * 同步锁：只靠 busyKey 拦不住「同一次重渲染之前又点一下」——两下都读到旧闭包里的 null，
   * 重派与清理都会真的跑两次。ref 当场就变，不等渲染。
   */
  const busyRef = useRef(false)
  const [open, setOpen] = useState(readOpen)
  /** null = 还没拖过，位置交给 CSS。 */
  const [pos, setPos] = useState<BoardPos | null>(readBoardPos)
  const [dragging, setDragging] = useState(false)
  const boardRef = useRef<HTMLElement | null>(null)
  const posRef = useRef<BoardPos | null>(pos)
  const dragRef = useRef<{
    x: number
    y: number
    left: number
    top: number
    moved: boolean
  } | null>(null)
  /** 上一次指针动作是不是拖着走：是的话，松手后那一次 click 不能当成折叠。 */
  const draggedRef = useRef(false)
  const specialistId = specialist?.id ?? ''

  const place = (next: BoardPos | null): void => {
    posRef.current = next
    setPos(next)
  }

  /** 板子与它的定位父容器（chat-view）的像素框：拖动只在父容器内夹住。 */
  const frames = (): { board: HTMLElement; parent: HTMLElement } | null => {
    const board = boardRef.current
    const parent = (board?.offsetParent ?? null) as HTMLElement | null
    if (!board || !parent) return null
    return { board, parent }
  }

  const onDragStart = (event: ReactPointerEvent<HTMLButtonElement>): void => {
    if (event.button !== 0) return
    const framesNow = frames()
    if (!framesNow) return
    const boardRect = framesNow.board.getBoundingClientRect()
    const parentRect = framesNow.parent.getBoundingClientRect()
    dragRef.current = {
      x: event.clientX,
      y: event.clientY,
      left: boardRect.left - parentRect.left,
      top: boardRect.top - parentRect.top,
      moved: false,
    }
    draggedRef.current = false
    event.currentTarget.setPointerCapture?.(event.pointerId)
  }

  const onDragMove = (event: ReactPointerEvent<HTMLButtonElement>): void => {
    const drag = dragRef.current
    if (!drag) return
    const dx = event.clientX - drag.x
    const dy = event.clientY - drag.y
    if (!drag.moved) {
      if (!isDragGesture(dx, dy)) return
      drag.moved = true
      draggedRef.current = true
      setDragging(true)
    }
    const framesNow = frames()
    if (!framesNow) return
    // 夹在父容器内：拖出可视区之后就没有把手能把它拖回来了。
    place(
      clampBoardPos(
        { left: drag.left + dx, top: drag.top + dy },
        {
          width: framesNow.parent.clientWidth,
          height: framesNow.parent.clientHeight,
          boardWidth: framesNow.board.offsetWidth,
        },
      ),
    )
  }

  const onDragEnd = (event: ReactPointerEvent<HTMLButtonElement>): void => {
    const drag = dragRef.current
    dragRef.current = null
    if (!drag) return
    event.currentTarget.releasePointerCapture?.(event.pointerId)
    if (!drag.moved) return
    setDragging(false)
    writeBoardPos(posRef.current)
  }

  const onDragCancel = (): void => {
    dragRef.current = null
    setDragging(false)
  }

  const load = useCallback(async (): Promise<void> => {
    if (!specialistId) {
      setRows([])
      setLoaded(true)
      return
    }
    try {
      setRows(await window.pilot.specialistDispatches(specialistId))
    } catch (error) {
      onError?.(error instanceof Error ? error.message : String(error))
    } finally {
      setLoaded(true)
    }
  }, [onError, specialistId])

  // 切专员、或这个专员派了新单（本机工具派单会广播 specialists.changed）时重读。
  useEffect(() => {
    void load()
    return window.pilot.onEvent((event) => {
      if (event.type !== 'specialists.changed') return
      if (event.specialistId && event.specialistId !== specialistId) return
      void load()
    })
  }, [load, specialistId])

  // 状态是主进程现算的，running 起落没有事件可听，靠这一次轮询跟上。
  useEffect(() => {
    if (!specialistId) return undefined
    const timer = setInterval(() => {
      // 窗口在后台时没人看，别拿 IPC 去打搅主进程。
      if (document.visibilityState === 'hidden') return
      void load()
    }, POLL_MS)
    return () => clearInterval(timer)
  }, [load, specialistId])

  // 窗口尺寸变了，拖过的位置可能已经落到视野外：按新尺寸夹回来。
  useEffect(() => {
    const fit = (): void => {
      const framesNow = frames()
      const current = posRef.current
      if (!framesNow || !current) return
      const next = clampBoardPos(current, {
        width: framesNow.parent.clientWidth,
        height: framesNow.parent.clientHeight,
        boardWidth: framesNow.board.offsetWidth,
      })
      if (next.left !== current.left || next.top !== current.top) place(next)
    }
    window.addEventListener('resize', fit)
    return () => window.removeEventListener('resize', fit)
  }, [])

  // 只数真正的「在本机跑着」。远程派单的状态本机看不到（可能是排队、也可能早跑完了），
  // 把它算进「运行中」会让标题栏报出一个用户无法核实的数。
  const runningCount = useMemo(
    () => rows.filter((row) => row.state === 'running').length,
    [rows],
  )
  // 专员没有余量时指令会先进队，看板不说清楚「现在有几条在等」就等于没说资源。
  const queuedCount = useMemo(
    () => rows.filter((row) => row.state === 'queued').length,
    [rows],
  )

  /**
   * 行内操作（取消/重派/删除/清理）统一走这里：成功就直接拿返回的新列表刷新；
   * 失败把原因交给上层提示，不把错误吞成「点了没反应」。
   */
  const act = (key: string, run: () => Promise<SpecialistDispatchView[]>): void => {
    // 上一下还没回来时忽略新的点击：重派与清理各自都会改多条记录，并发点只会打架。
    if (busyRef.current) return
    busyRef.current = true
    setBusyKey(key)
    void (async () => {
      try {
        const next = await run()
        if (Array.isArray(next)) setRows(next)
        else await load()
      } catch (error) {
        onError?.(error instanceof Error ? error.message : String(error))
      } finally {
        busyRef.current = false
        setBusyKey(null)
      }
    })()
  }

  const toggle = (): void => {
    // 刚拖完的那一次 click 是拖动的尾巴，不能顺手把板子收起来。
    if (draggedRef.current) {
      draggedRef.current = false
      return
    }
    setOpen((previous) => {
      writeOpen(!previous)
      return !previous
    })
  }

  /**
   * 一颗行内图标按钮：标题与 aria-label 同一份文案，点击交给 act 统一收尾。
   * 原生 button 自带 Enter/Space 激活；处理中整组禁用并用 aria-busy 标出是哪一颗在跑。
   */
  const actButton = (
    label: string,
    Icon: typeof StopIcon,
    run: () => Promise<SpecialistDispatchView[]>,
    danger = false,
  ): React.JSX.Element => (
    <button
      type="button"
      className={`icon-button${danger ? ' danger' : ''}`}
      title={label}
      aria-label={label}
      disabled={busyKey !== null}
      aria-busy={busyKey === label}
      onClick={() => act(label, run)}
    >
      <Icon width={13} height={13} />
    </button>
  )

  if (!specialist) return null

  return (
    <section
      ref={boardRef}
      className={`specialist-board${open ? ' is-open' : ''}${dragging ? ' is-dragging' : ''}${
        embedded ? ' is-embedded' : ''
      }`}
      // 拖过之后用 left/top 覆盖 CSS 的 right/top；没拖过就仍由样式表定。
      // 嵌入模式不吃这份缓存：那个位置是相对浮层父容器的，右栏里没有意义。
      style={!embedded && pos ? { left: pos.left, top: pos.top, right: 'auto' } : undefined}
      aria-label={t('任务板')}
    >
      <button
        type="button"
        className="specialist-board-toggle"
        onClick={toggle}
        // 右栏里不绑拖拽：那个位置是相对浮层父容器算的，嵌进来后拖不动也不该动。
        {...(embedded
          ? {}
          : {
              onPointerDown: onDragStart,
              onPointerMove: onDragMove,
              onPointerUp: onDragEnd,
              onPointerCancel: onDragCancel,
            })}
        aria-expanded={open}
        title={
          embedded
            ? t('点一下收起或展开')
            : t('拖动标题栏可移动位置，点一下收起或展开')
        }
      >
        <span className="specialist-board-title">{t('任务板')}</span>
        <span className="specialist-board-count">
          {queuedCount > 0
            ? t('运行中 {v1} · 排队 {v2} · 共 {v3}', {
                v1: runningCount,
                v2: queuedCount,
                v3: rows.length,
              })
            : t('运行中 {v1} · 共 {v2}', { v1: runningCount, v2: rows.length })}
        </span>
        <span className="specialist-board-caret" aria-hidden="true">
          {open ? '▾' : '▸'}
        </span>
      </button>

      {open ? (
        <div className="specialist-board-body">
          {!loaded ? (
            <p className="specialists-empty-line" aria-busy="true">
              {t('读取中…')}
            </p>
          ) : rows.length === 0 ? (
            <p className="specialists-empty-line">{t('还没有派出去的任务')}</p>
          ) : (
            <ul className="specialist-board-list">
              {rows.map((row) => {
                // 排队中的那条还没有落点会话，点进去只会报错：等它被投出去再点。
                // 远程会话已丢失（被删）也一样点不开，别把用户送进一个打不开的远程会话。
                const clickable =
                  row.state !== 'missing' && row.state !== 'queued' && row.state !== 'lost'
                const openThis = (): void => {
                  if (row.hostId) {
                    onOpenRemoteSession?.(row.hostId, row.sessionId)
                    return
                  }
                  onOpenSession(row.sessionId, row.workspacePath)
                }
                return (
                  // 这一行是 hover / focus-within 的锚点：右上行内操作只在它上面显形。
                  <li key={row.id} className="specialist-board-row">
                    <button
                      type="button"
                      className={`specialists-task specialist-board-task ${stateClass(row.state)}`}
                      onClick={openThis}
                      disabled={!clickable}
                      title={row.content}
                    >
                      <span className="specialists-task-head">
                        <span className="specialists-task-status">{stateLabel(row.state)}</span>
                        <span className="specialists-task-target">
                          {targetLabel(row.source, row.targetName)}
                        </span>
                        <span className="specialist-board-time">{timeLabel(row.createdAt)}</span>
                      </span>
                      <span className="specialists-task-text specialist-board-text">
                        {row.content}
                      </span>
                    </button>
                    {/* 行内操作：运行中给「取消」，本机单给「重派」，任意行可删，
                        落点会话已删的行再加一个「清理遗留」。远程单的取消与重派
                        要在对方机器上做，这里不放（放了只会报错）。 */}
                    <div className="specialist-board-actions">
                      {row.state === 'running' && !row.hostId
                        ? actButton(t('取消派单'), StopIcon, () =>
                            window.pilot.cancelSpecialistDispatch(row.id, specialistId),
                          )
                        : null}
                      {!row.hostId
                        ? actButton(t('重派'), RefreshIcon, () =>
                            window.pilot.redispatchSpecialistDispatch(row.id, specialistId),
                          )
                        : null}
                      {actButton(
                        t('删除派单记录'),
                        TrashIcon,
                        () => window.pilot.removeSpecialistDispatch(row.id, specialistId),
                        true,
                      )}
                      {row.state === 'missing'
                        ? actButton(t('清理遗留派单'), HistoryIcon, () =>
                            window.pilot.cleanupSpecialistDispatches(specialistId),
                          )
                        : null}
                    </div>
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      ) : null}
    </section>
  )
}
