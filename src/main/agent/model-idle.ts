/**
 * 模型静默看守：一次模型调用多久没有任何字节或增量回来，就提醒界面一次。
 *
 * 流式读取本身没有空闲超时（`model.ts` 里的 `reader.read()` 会一直等），上游
 * 网关挂住时界面只能一直转圈、日志里也没有失败可看。这里只负责计时与提醒：
 * 静默满一个阈值发一次，之后每再隔满一个阈值（以上次提醒为起点）再发一次；
 * 「继续等待」不需要回话，下一次提醒照常发出。
 */

/** 静默多久提醒一次：两分钟。 */
export const MODEL_IDLE_REMINDER_MS = 120_000

export interface ModelIdleWatch {
  /** 观察到一次活动（首字节、增量、重试开始）：静默从此刻重新计时。 */
  touch(): void
  stop(): void
}

export interface ModelIdleWatchOptions {
  /** 静默阈值，0 或负数表示不提醒。 */
  intervalMs: number
  onIdle: (info: { waitedMs: number; intervalMs: number }) => void
  /** 计时源，测试可注入，默认 Date.now。 */
  now?: () => number
  /** 轮询粒度，默认 1 秒；不会超过阈值。 */
  tickMs?: number
}

export function startModelIdleWatch(options: ModelIdleWatchOptions): ModelIdleWatch {
  const intervalMs = Math.round(options.intervalMs)
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    return { touch: () => undefined, stop: () => undefined }
  }
  const now = options.now ?? Date.now
  const tickMs = Math.max(10, Math.min(options.tickMs ?? 1_000, intervalMs))
  let lastActivityAt = now()
  let lastReminderAt: number | null = null
  const timer = setInterval(() => {
    const at = now()
    if (at - lastActivityAt < intervalMs) return
    // 第一次满阈值就提醒；之后与上次提醒隔满一个阈值才提醒（从上次提醒起算）。
    if (lastReminderAt !== null && at - lastReminderAt < intervalMs) return
    lastReminderAt = at
    options.onIdle({ waitedMs: at - lastActivityAt, intervalMs })
  }, tickMs)
  ;(timer as { unref?: () => void }).unref?.()
  return {
    touch() {
      lastActivityAt = now()
      lastReminderAt = null
    },
    stop() {
      clearInterval(timer)
    },
  }
}
