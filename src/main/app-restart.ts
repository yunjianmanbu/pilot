// 客户端「无任务时重启」：只重启电脑上的 Pilot 本身，与更新安装解耦。
//
// 手机在设置页点「无任务时重启」时调用；有任务在跑就排队，等所有任务
// （跨工作区，含超级 Pilot）结束后再重启，随时可以取消。本模块不依赖
// electron，`relaunch` 由主进程注入，便于单测。
export interface AppRestartState {
  /** 正在执行的任务数（与更新状态里的 `activeRuns` 同口径）。 */
  activeRuns: number
  /** 是否已排定「任务结束后重启」。 */
  restartWhenIdle: boolean
  /** 给界面看的说明（排定 / 正在重启）。 */
  message: string
  /** 排定或触发重启的时间（ISO），没有排定时为 null。 */
  at: string | null
}

export interface AppRestartOptions {
  /** 正在执行的任务数（`store.runningCount()`）。 */
  busyCount: () => number
  /** 真正重启应用：主进程传 `app.relaunch() + app.quit()`。 */
  relaunch: () => void
}

const POLL_MS = 2_000
/** 回复先发给手机，再退出进程，避免请求被半途掐断。 */
const EXIT_DELAY_MS = 600

export class AppRestartScheduler {
  private timer: NodeJS.Timeout | null = null
  private queued = false
  private restarting = false
  private message = ''
  private at: string | null = null

  constructor(private readonly options: AppRestartOptions) {}

  state(): AppRestartState {
    return {
      activeRuns: Math.max(0, this.options.busyCount()),
      restartWhenIdle: this.queued || this.restarting,
      message: this.message,
      at: this.at,
    }
  }

  /**
   * 排定「任务全部结束后重启」：当前没有任务就立即重启；有任务就起一个
   * 2 秒轮询器，忙数归零时再重启。返回值 `ok: false` 表示还在排队。
   */
  restartWhenIdle(): { ok: boolean; state: AppRestartState } {
    if (this.restarting) return { ok: true, state: this.state() }
    const running = Math.max(0, this.options.busyCount())
    if (running === 0) {
      this.triggerNow()
      return { ok: true, state: this.state() }
    }
    this.queued = true
    if (!this.at) this.at = new Date().toISOString()
    this.message = `已排定：${running} 个任务全部结束后自动重启`
    if (!this.timer) {
      const timer = setInterval(() => this.checkIdle(), POLL_MS)
      // 不阻止进程退出：卸载 / 关窗口时不能被一个排队器拖着不退出。
      timer.unref?.()
      this.timer = timer
    }
    return { ok: false, state: this.state() }
  }

  /** 取消排定；已经触发重启后不再撤回（进程马上退出）。 */
  cancelRestartWhenIdle(): { state: AppRestartState } {
    if (!this.restarting) {
      this.stopTimer()
      this.queued = false
      this.message = ''
      this.at = null
    }
    return { state: this.state() }
  }

  dispose(): void {
    this.stopTimer()
  }

  private checkIdle(): void {
    if (this.restarting) return
    const running = Math.max(0, this.options.busyCount())
    if (running > 0) {
      this.message = `已排定：${running} 个任务全部结束后自动重启`
      return
    }
    this.triggerNow()
  }

  private triggerNow(): void {
    this.stopTimer()
    this.queued = false
    this.restarting = true
    this.at = new Date().toISOString()
    this.message = '电脑端正在重启…'
    const timer = setTimeout(() => {
      try {
        this.options.relaunch()
      } catch {
        // 重启没有成功时恢复成可再次排定，避免界面永远停在「正在重启」。
        this.restarting = false
        this.message = ''
      }
    }, EXIT_DELAY_MS)
    timer.unref?.()
  }

  private stopTimer(): void {
    if (!this.timer) return
    clearInterval(this.timer)
    this.timer = null
  }
}
