import { useCallback, useEffect, useState } from 'react'
import type { BatchItem, BatchPlan, BatchStatus } from '../../../shared/types'
import { batchProgress } from '../../../shared/batches'
import {
  LayersIcon,
  PauseIcon,
  PlayIcon,
  RefreshIcon,
  TrashIcon,
  XIcon,
} from '../icons'
import { t } from '../i18n'

/**
 * 分批任务面板：第几批、整体进度、每批状态，以及手动控制。
 *
 * 为什么面板是「观察者」而不是驱动器：推进下一批的主进程那一侧
 * （`main/agent/batches.ts` 的 BatchController 在一轮正常结束后自己发下一条），
 * 界面只订阅 `batches.changed` 重读计划。这样关掉窗口、隔天回来，进度都还在，
 * 不需要人守着点「继续」。
 *
 * 没有计划时面板也渲染一行提示：圆点是常驻开关，点开却什么都没有会让人以为
 * 坏了；这里说明怎么让 Pilot 拆批次，也给「第一次用」一个解释。
 *
 * 但空态默认收起：展开的空面板比一条提示还高，而输入框上方本来就挤。三块
 * 面板全空时 composer 把它们并排成一行（见 `.composer-panel-stack`），这里必须
 * 收起才能挤得进那一行；读到真有计划时自动展开一次，用户不必再点一下。
 */

const STATUS_TEXT: Record<BatchStatus, string> = {
  pending: t('待跑'),
  running: t('进行中'),
  done: t('已完成'),
  failed: t('失败'),
  skipped: t('已跳过'),
}

/** 面板的折叠状态。三者一起推移，拆开会互相矛盾（见 `foldBatchPanel`）。 */
export interface BatchPanelFold {
  open: boolean
  /** 上一次读到的是不是「有批次」的计划。 */
  hadItems: boolean
  /** 有内容的计划已经自动展开过一次，用户手动收起后不再抢回来。 */
  autoOpened: boolean
}

export const BATCH_PANEL_FOLD_INITIAL: BatchPanelFold = {
  open: false,
  hadItems: false,
  autoOpened: false,
}

/**
 * 读到计划后该怎么折叠。纯函数，只由「上一次的折叠状态 + 这次读到几批」决定。
 *
 * 三条规则都是被真实报告逼出来的：
 * 1. 没有批次 → 保持收起。以前空面板会一直开着占掉输入框上方一行；
 * 2. 从「有批次」变成「没有」（清空、跑完清掉）→ 收起，并且把自动展开还回去，
 *    这样同一会话里再建一份计划时还会自动展开一次；
 * 3. 有批次 → 只在第一次自动展开；之后无论如何以用户点出来的 open 为准。
 */
export function foldBatchPanel(prev: BatchPanelFold, items: number): BatchPanelFold {
  if (items > 0) {
    if (prev.autoOpened) return prev.hadItems ? prev : { ...prev, hadItems: true }
    return { open: true, hadItems: true, autoOpened: true }
  }
  if (!prev.hadItems && !prev.autoOpened) return prev
  return BATCH_PANEL_FOLD_INITIAL
}

export function BatchesPanel({
  sessionId,
  autoStartHint,
  onNotice,
  onEmptyChange,
}: {
  sessionId: string
  /** 会话正在跑时说明「这一批跑完会自动接下一批」，避免重复点开始。 */
  autoStartHint: boolean
  onNotice: (message: string, level: 'info' | 'warn' | 'error') => void
  /**
   * 告诉输入框这一块是不是空的（还没读到数据时不报）：三块都空时它们并排成
   * 一行，省掉竖着堆三张空卡的高度。判断在 composer 里做，这里只报事实。
   */
  onEmptyChange?: (empty: boolean) => void
}) {
  /** undefined = 还没读到，null = 读了但没有计划。两者显示不同。 */
  const [plan, setPlan] = useState<BatchPlan | null | undefined>(undefined)
  const [fold, setFold] = useState<BatchPanelFold>(BATCH_PANEL_FOLD_INITIAL)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')

  const refresh = useCallback(() => {
    window.pilot
      .listBatches(sessionId)
      .then((next) => setPlan(next))
      .catch((caught: unknown) =>
        setError(caught instanceof Error ? caught.message : String(caught)),
      )
  }, [sessionId])

  // 换会话时清空上一次读到的计划与折叠状态：React 复用同一个组件实例，不清
  // 的话从「有分批任务」的会话切到没有计划的会话，上一份计划留下的展开状态会
  // 被带过去，看起来就是「没有分批任务却默认打开」。
  useEffect(() => {
    setPlan(undefined)
    setFold(BATCH_PANEL_FOLD_INITIAL)
    setError('')
  }, [sessionId])

  useEffect(() => {
    let cancelled = false
    window.pilot
      .listBatches(sessionId)
      .then((next) => {
        if (!cancelled) setPlan(next)
      })
      .catch((caught: unknown) => {
        if (!cancelled) setError(caught instanceof Error ? caught.message : String(caught))
      })
    return () => {
      cancelled = true
    }
  }, [sessionId])

  // 主进程改计划（跑完一批、自动起下一批、另一台设备点了重试）都会广播；
  // 面板跟着重画，不需要本地计时器。
  useEffect(() => {
    return window.pilot.onEvent((event) => {
      if (event.type !== 'batches.changed') return
      if (event.sessionId !== sessionId) return
      setPlan(event.batches)
    })
  }, [sessionId])

  useEffect(() => {
    if (plan === undefined) return
    const items = plan?.items.length ?? 0
    onEmptyChange?.(items === 0)
    setFold((prev) => foldBatchPanel(prev, items))
  }, [plan, onEmptyChange])

  const run = async (label: string, action: () => Promise<unknown>) => {
    setBusy(label)
    setError('')
    try {
      const result = await action()
      refresh()
      return result
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : String(caught)
      setError(message)
      onNotice(message, 'error')
      return undefined
    } finally {
      setBusy('')
    }
  }

  const start = async (item: BatchItem) => {
    const started = await run(item.id, () => window.pilot.startNextBatch(sessionId))
    if (started === null) {
      onNotice(t('这一轮还在跑：这一批会在当前运行结束后开始。'), 'warn')
    }
  }

  const retry = async (item: BatchItem) => {
    const started = await run(item.id, () => window.pilot.retryBatch(sessionId, item.id))
    if (started === null) {
      onNotice(t('这一批已退回待跑，但当前运行还没结束，结束后会接着跑。'), 'warn')
    }
  }

  const skip = async (item: BatchItem) => {
    await run(item.id, () => window.pilot.skipBatch(sessionId, item.id))
  }

  const toggleAuto = async (next: boolean) => {
    await run('auto', () => window.pilot.setBatchAutoAdvance(sessionId, next))
  }

  const clear = async () => {
    if (!window.confirm(t('清空分批计划？已完成与失败的记录也会一起清掉。'))) return
    await run('clear', () => window.pilot.clearBatches(sessionId))
  }

  const progress = batchProgress(plan ?? null)
  const pending = plan?.items.find((item) => item.status === 'pending') ?? null
  const current = plan?.items.find((item) => item.status === 'running') ?? null

  const summary = current
    ? t('第 {v1}/{v2} 批 · 进行中', { v1: current.index, v2: progress.total })
    : plan && progress.total > 0
      ? t('共 {v1} 批 · 完成 {v2} · 失败 {v3}', {
          v1: progress.total,
          v2: progress.done,
          v3: progress.failed,
        })
      : t('还没有分批计划')

  return (
    <details
      className="todo-panel batches-panel"
      open={fold.open}
      onToggle={(event) => {
        const open = event.currentTarget.open
        setFold((prev) => (prev.open === open ? prev : { ...prev, open }))
      }}
    >
      <summary>
        <span className="todo-badge">
          <LayersIcon width={12} height={12} />
          {t('分批任务')}
        </span>
        <span className="todo-summary-text">{summary}</span>
        {plan && progress.total > 0 ? (
          <span
            className="batches-ratio"
            title={t('已完成 {v1} / 共 {v2} 批', { v1: progress.done, v2: progress.total })}
          >
            {Math.round(progress.ratio * 100)}%
          </span>
        ) : null}
      </summary>

      <div className="batches-body">
        {plan === undefined ? null : plan === null || plan.items.length === 0 ? (
          <div className="schedule-empty">
            <LayersIcon width={14} height={14} />
            {t('还没有分批计划：让 Pilot 用 plan_batches 把大任务拆成每批一次独立运行，它跑完一批会自动接着下一批。')}
          </div>
        ) : (
          <>
            <div className="batches-bar" role="progressbar" aria-valuemin={0} aria-valuemax={progress.total} aria-valuenow={progress.done}>
              <span style={{ width: `${Math.round(progress.ratio * 100)}%` }} />
            </div>

            <div className="batches-actions">
              {pending ? (
                <button
                  type="button"
                  className="batches-btn is-start"
                  disabled={busy !== ''}
                  onClick={() => void start(pending)}
                >
                  {busy === pending.id ? (
                    <i className="spinner tiny" />
                  ) : (
                    <PlayIcon width={12} height={12} />
                  )}
                  {t('开始第 {v1} 批', { v1: pending.index })}
                </button>
              ) : null}
              <button
                type="button"
                className={`batches-btn${plan.autoAdvance ? ' is-active' : ''}`}
                disabled={busy !== ''}
                onClick={() => void toggleAuto(!plan.autoAdvance)}
                title={t('开着时：一批正常结束就自动发下一批，不需要人守在这里')}
              >
                <PauseIcon width={12} height={12} />
                {plan.autoAdvance ? t('自动推进已开') : t('自动推进已关')}
              </button>
              <button
                type="button"
                className="batches-btn"
                disabled={busy !== ''}
                onClick={() => void clear()}
                title={t('清空这份计划，已有的批次记录一起删掉')}
              >
                <TrashIcon width={12} height={12} />
                {t('清空')}
              </button>
            </div>

            {autoStartHint && current ? (
              <div className="batches-hint">
                {t('第 {v1} 批正在跑，结束后自动开始第 {v2} 批。', {
                  v1: current.index,
                  v2: Math.min(progress.total, current.index + 1),
                })}
              </div>
            ) : null}

            <div className="todo-list batches-list">
              {plan.items.map((item) => (
                <div className={`todo-item batches-item is-${item.status}`} key={item.id}>
                  <span className="batches-index">{item.index}</span>
                  <span className="batches-main">
                    <span className="batches-title">{item.title}</span>
                    {item.pages && item.pages.length > 0 ? (
                      <span className="batches-pages">
                        {t('{v1} 个页面', { v1: item.pages.length })}
                      </span>
                    ) : null}
                    {item.note ? <span className="batches-note">{item.note}</span> : null}
                  </span>
                  <span className={`batches-status is-${item.status}`}>
                    {STATUS_TEXT[item.status]}
                  </span>
                  {item.status === 'failed' ? (
                    <button
                      type="button"
                      className="batches-btn is-tiny"
                      disabled={busy !== ''}
                      onClick={() => void retry(item)}
                      title={t('回到待跑并立刻再试一次')}
                    >
                      {busy === item.id ? (
                        <i className="spinner tiny" />
                      ) : (
                        <RefreshIcon width={12} height={12} />
                      )}
                      {t('重试')}
                    </button>
                  ) : null}
                  {item.status === 'pending' ? (
                    <button
                      type="button"
                      className="batches-btn is-tiny"
                      disabled={busy !== ''}
                      onClick={() => void skip(item)}
                      title={t('这一批不跑了，标记为已跳过')}
                    >
                      <XIcon width={12} height={12} />
                      {t('跳过')}
                    </button>
                  ) : null}
                </div>
              ))}
            </div>
          </>
        )}

        {error ? <div className="schedule-error">{error}</div> : null}
      </div>
    </details>
  )
}
