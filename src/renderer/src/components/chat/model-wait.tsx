import { useEffect, useState } from 'react'
import { t } from '../../i18n'
import { formatDuration } from '../../ui'

/** 提醒卡片无人操作时自动收起、继续等待的秒数。 */
export const MODEL_WAIT_ANSWER_MS = 20_000

export interface ModelWaitNotice {
  runId: string
  waitedMs: number
  /** 主进程的提醒间隔，用于说明下一次提醒何时再来。 */
  intervalMs: number
  /** 收到提醒的本地时间，倒计时从这里起算。 */
  promptedAt: number
}

/**
 * 模型长时间没有返回时的等待提醒：继续等待 / 终止任务。
 * 20 秒内没有任何操作就当作继续等待，自动收起；主进程下一次静默满阈值会再提醒。
 */
export function ModelWaitDock({
  wait,
  onContinue,
  onTerminate,
}: {
  wait: ModelWaitNotice
  onContinue: () => void
  onTerminate: () => void
}) {
  const [remaining, setRemaining] = useState(MODEL_WAIT_ANSWER_MS)
  const deadline = wait.promptedAt + MODEL_WAIT_ANSWER_MS
  const key = `${wait.runId}:${wait.promptedAt}`
  useEffect(() => {
    const tick = (): void => {
      const left = Math.max(0, deadline - Date.now())
      setRemaining(left)
      if (left <= 0) onContinue()
    }
    tick()
    const timer = window.setInterval(tick, 500)
    return () => window.clearInterval(timer)
    // 每次新提醒（key 变化）重新倒计时；回调身份变化不该重置计时。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])
  const seconds = Math.max(0, Math.ceil(remaining / 1000))
  return (
    <div className="model-wait-card" role="alertdialog" aria-label={t("模型长时间没有返回")}>
      <div className="model-wait-head">
        <span className="model-wait-pulse" />
        <span className="model-wait-title">
          {t("模型已经 {v1} 没有返回，仍在等待", { v1: formatDuration(wait.waitedMs) })}
        </span>
        <span className="model-wait-countdown">
          {t("{v1} 秒后自动继续等待", { v1: String(seconds) })}
        </span>
      </div>
      <div className="model-wait-actions">
        <button type="button" className="button ghost" onClick={onContinue}>
          {t("继续等待")}
        </button>
        <button type="button" className="button danger ghost" onClick={onTerminate}>
          {t("终止任务")}
        </button>
      </div>
    </div>
  )
}
