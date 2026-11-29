import type { RunEvent } from '../shared/types'
import type { AgentRunner } from './agent/runner'
import { localizeMain } from './localize'
import type { Store } from './store'

const TICK_MS = 15_000

/**
 * 晚了超过这个时长才算「错过」。
 *
 * tick 是 15 秒一跳，正常的调度抖动远小于一分钟；而电脑睡眠、关机、进程被挂起
 * 造成的迟到至少是分钟级。5 分钟这个值能把两者分开，又不至于把「晚了两分钟」
 * 当成错过。
 */
export const MISSED_AFTER_MS = 5 * 60_000

/** 这一次调度是不是已经错过很久（开着「跳过错过的」时才用它）。 */
export function missedLongAgo(nextRunAt: string, at = Date.now()): boolean {
  const planned = Date.parse(nextRunAt)
  if (!Number.isFinite(planned)) return false
  return at - planned > MISSED_AFTER_MS
}

/**
 * Polls persisted scheduled tasks and feeds due ones through the normal agent
 * runner. Scheduled work gets exactly the same workspace jail, approval policy
 * and tool limits as a task the user typed by hand.
 */
export class AgentScheduler {
  private timer: NodeJS.Timeout | null = null
  private ticking = false

  constructor(
    private readonly store: Store,
    private readonly runner: AgentRunner,
    private readonly emit: (event: RunEvent) => void,
  ) {}

  start(): void {
    if (this.timer) return
    this.timer = setInterval(() => {
      void this.tick()
    }, TICK_MS)
    this.timer.unref?.()
    void this.tick()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  /** @background-isolated 见 tests/background-isolation.test.ts：异常在本方法内收口。 */
  private async tick(): Promise<void> {
    if (this.ticking) return
    this.ticking = true
    try {
      const due = this.store.dueScheduledTasks()
      for (const task of due) {
        const session = this.store.session(task.sessionId)
        if (!session) {
          await this.store.removeScheduledTask(task.sessionId, task.id)
          continue
        }
        try {
          // 关机一夜后开机，「每天 9:00 发一条」不该在 23:00 突然发出去：
          // 内容往往已经过期，而且用户并不在场。默认仍补跑一次（多数人希望今天
          // 这次仍然发生），只有用户在设置里选择跳过时才换成推进到下一次。
          if (
            this.store.settings().scheduledSkipMissed &&
            missedLongAgo(task.nextRunAt)
          ) {
            await this.store.skipScheduledRun(task.id, '错过太久，按设置跳过')
            this.emit({ type: 'scheduled.changed', sessionId: task.sessionId })
            const english = this.store.uiLocale() === 'en'
            const preview = task.content.slice(0, 60)
            this.emit({
              type: 'notice',
              level: 'info',
              topic: 'schedule',
              message: english
                ? `Skipped a missed run: ${preview}`
                : `错过的那次已跳过：${preview}`,
            })
            continue
          }
          const result = await this.runner.sendMessage(task.sessionId, task.content, 'queue')
          await this.store.completeScheduledRun(task.id, 'queued')
          this.emit({ type: 'scheduled.changed', sessionId: task.sessionId })
          const english = this.store.uiLocale() === 'en'
          const preview = task.content.slice(0, 60)
          this.emit({
            type: 'notice',
            level: 'info',
            topic: 'schedule',
            message: result.queued
              ? english
                ? `Scheduled task queued: ${preview}`
                : `定时任务已加入队列：${preview}`
              : english
                ? `Scheduled task started: ${preview}`
                : `定时任务已开始执行：${preview}`,
          })
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          await this.store.completeScheduledRun(task.id, 'failed', message)
          this.emit({ type: 'scheduled.changed', sessionId: task.sessionId })
          const english = this.store.uiLocale() === 'en'
          this.emit({
            type: 'notice',
            level: 'warn',
            topic: 'schedule',
            message: english
              ? `Scheduled task failed: ${localizeMain(message, 'en')}`
              : `定时任务执行失败：${message}`,
          })
        }
      }
    } catch (error) {
      // 定时轮询是副线：任何意外失败只报警。主进程不会因此退出（diagnostics 统一兜住
      // 未处理的 rejection），但这一轮已排好的任务会被整批跳过，用户只看到「定时任务不动了」。
      // 所以在这里收口并明确告知，下一轮 tick 照常重试。
      const message = error instanceof Error ? error.message : String(error)
      const english = this.store.uiLocale() === 'en'
      this.emit({
        type: 'notice',
        level: 'warn',
        topic: 'schedule',
        message: english
          ? `Scheduled task poll failed: ${localizeMain(message, 'en')}`
          : `定时任务轮询失败：${message}`,
      })
    } finally {
      this.ticking = false
    }
  }
}
