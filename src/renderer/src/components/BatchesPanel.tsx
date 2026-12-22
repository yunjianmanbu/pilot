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
 * 面板一律默认收起，只有用户点 summary 才展开。以前有个「读到计划就自动展开
 * 一次」的规则，结果跑过分批任务的老会话每次进来都把历史计划弹开；而这面板
 * 自己已经写明「共 N 批 · 完成 x · 失败 y」或「第 i/N 批 · 进行中」，想细看
 * 再点一下就够了，不值得抢走输入框上方的视线。
 */

const STATUS_TEXT: Record<BatchStatus, string> = {
  pending: t('待跑'),
  running: t('进行中'),
  done: t('已完成'),
  failed: t('失败'),
  skipped: t('已跳过'),
}

export function BatchesPanel({
  sessionId,
  autoStartHint,
  onNotice,
  onBusyChange,
}: {
  sessionId: string
  /** 会话正在跑时说明「这一批跑完会自动接下一批」，避免重复点开始。 */
  autoStartHint: boolean
  onNotice: (message: string, level: 'info' | 'warn' | 'error') => void
  /**
   * 告诉输入框这一块有没有正在跑的批次（还没读到数据时不报）：没有在跑时
   * 四块面板并排成一行，跑起来就回到纵向。判断在 composer 里做，这里只报事实。
   */
  onBusyChange?: (busy: boolean) => void
}) {
  /** undefined = 还没读到，null = 读了但没有计划。两者显示不同。 */
  const [plan, setPlan] = useState<BatchPlan | null | undefined>(undefined)
  const [open, setOpen] = useState(false)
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

  // 换会话时清空上一次读到的计划并收起：React 复用同一个组件实例，不重置的话
  // 从「刚点开过分批任务」的会话切到另一个会话，展开状态会被带过去。
  useEffect(() => {
    setPlan(undefined)
    setOpen(false)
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

  // 只上报「有没有在跑的批次」（composer 用来决定四块面板是否并排），不碰 open。
  useEffect(() => {
    if (plan === undefined) return
    onBusyChange?.(plan?.items.some((item) => item.status === 'running') ?? false)
  }, [plan, onBusyChange])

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
      open={open}
      onToggle={(event) => {
        const next = event.currentTarget.open
        setOpen((prev) => (prev === next ? prev : next))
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
