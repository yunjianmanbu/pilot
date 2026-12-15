import { watch as watchFs } from 'node:fs'
import type { FSWatcher } from 'node:fs'
import { resolve, sep } from 'node:path'
import type { RunEvent, ScheduledTask } from '../shared/types'
import type { AgentRunner } from './agent/runner'
import { localizeMain } from './localize'
import type { Store } from './store'

const TICK_MS = 15_000

/**
 * 一跳里最多同时启动几条到期任务。
 *
 * 原来是一条条 `await`：前一条卡在 resolveReferences（磁盘 IO）或等某个会话
 * 的锁时，后面已经到期的任务陪它一起等——用户看到的是「明明都到点了，只跑
 * 了一个」。但也不能无上限并发：一次开机补跑可能同时有几十条。4 路在「多条
 * 不再互相阻塞」与「不把 IO 和队列一次性打满」之间取值。
 */
export const MAX_CONCURRENT_FIRES = 4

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
 * 建监听失败之后的退避：第一次等 1 分钟，之后翻倍，5 分钟封顶。
 *
 * 不重试不行——「先建任务，等智能体把文件生成出来」是 watch 最常见的用法之一，
 * 不重试就永远等不到。每一跳都重试也不行：tick 是 15 秒（TICK_MS），一天 5760 次，
 * 而每次失败都会往通知列表里塞一条「无法监听」，通知列表上限 200 条
 * （renderer 的 NOTICE_LIMIT），几十分钟就把更新提示、审批提醒这些真通知全挤掉。
 * 所以只告警第一次，之后静默退避；路径一出现就在下一次重试里接上，最多晚 5 分钟。
 */
const WATCH_RETRY_MIN_MS = 60_000
const WATCH_RETRY_MAX_MS = 5 * 60_000
/**
 * 失败次数记到这个数就不再涨。等待时间早已被 5 分钟封顶，再往上加只会让
 * `2 ** (attempts - 1)` 变成 Infinity——虽然 Math.min 还能兜住，但那是个没人
 * 看得懂的数，也没有第二个用途。
 */
const WATCH_RETRY_MAX_ATTEMPTS = 10

/**
 * 两次「由文件变化触发」之间至少隔这么久。
 *
 * 去抖只合并在同一个窗口内连报的事件；一次 tsc / vite 构建会连续写几十秒文件，
 * 于是每隔两秒就起一轮完整 run。run 走的是普通会话队列，排满 MAX_QUEUE_ITEMS
 * （runner.ts:220 的 20 条）后最早的一条会被静默挤掉，被挤掉的可能是用户手写的任务。
 * 冷却期内到达的改动不丢：文件名攒下来，冷却结束合并成一次跑。
 */
const WATCH_MIN_INTERVAL_MS = 60_000

/**
 * 冷却期与去抖窗口内最多记下这么多个不同的文件名；再多的只累加计数，不再占内存。
 * 250 个文件同时变的情况真实存在（`git checkout`、整目录重新生成），通知里要报
 * 真实总数，而不是被这个上限截断成 200。
 */
const WATCH_PENDING_LIMIT = 200

/**
 * 一条 watch 任务当前的监听参数指纹。路径、去抖、会话任何一项变了就要重建
 * 监听：留着旧监听会出现「面板上改了路径，实际还在盯老文件」这种查不出来的怪事。
 */
export function watchSignature(task: ScheduledTask): string {
  return [task.sessionId, task.watchPath ?? '', task.watchDebounceMs ?? 2_000].join('|')
}

/** 目录监听在 Windows / macOS 上可以递归；Linux 上 fs.watch 不支持，只能盯顶层。 */
function recursiveSupported(): boolean {
  return process.platform === 'win32' || process.platform === 'darwin'
}

interface WatchEntry {
  signature: string
  watcher: FSWatcher
  timer: NodeJS.Timeout | null
  /**
   * 去抖窗口。建监听时就按任务算好，事件来了不必回表查：构建期间文件事件
   * 每秒可能几十条，每一条都去 `watchScheduledTasks()` 扫一遍全表是白花的。
   */
  debounce: number
  /** 上一次真正触发运行的时刻；0 表示这次监听还没跑过，第一处改动不必等冷却。 */
  lastFireAt: number
  /**
   * 冷却期与去抖窗口内累积的文件名（拿不到文件名时记事件类型），触发时合并报出。
   * 只存文件名、不存 `change:`/`rename:` 前缀：编辑器保存一次会同时报 change 与
   * rename，带上事件类型就成了同一文件的两条，通知里看着像变了两个文件。
   */
  pending: Set<string>
  /** 文件数超过 WATCH_PENDING_LIMIT 之后没被记下的条数，只为让通知里的总数仍然真实。 */
  pendingDropped: number
}

/**
 * 建监听失败的任务：下次允许重试的时刻与已失败次数。键是任务 id。
 *
 * 记签名是为了让「用户在面板上换了路径」立刻作废退避并重新告警——否则改完
 * 路径还要静默等最多 5 分钟，用户会以为改动没生效。
 */
interface WatchFailure {
  signature: string
  attempts: number
  retryAt: number
}

/**
 * Polls persisted scheduled tasks and feeds due ones through the normal agent
 * runner. Scheduled work gets exactly the same workspace jail, approval policy
 * and tool limits as a task the user typed by hand.
 *
 * 除了按时间的任务，这里还管 `kind=watch`：盯住工作区里的某个路径，变了就用
 * 同一套 runner 发一条消息。它不是独立的执行通道，只是「什么时候开始」换了
 * 一个来源，所以权限、工作区边界、队列行为全都照旧。
 */
export class AgentScheduler {
  private timer: NodeJS.Timeout | null = null
  private ticking = false
  private readonly watchers = new Map<string, WatchEntry>()
  /** 建监听失败的任务，用于退避与「只告警一次」。 */
  private readonly failures = new Map<string, WatchFailure>()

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
    this.closeWatchers()
  }

  /**
   * 主动重建监听；面板增删改 watch 任务后立刻调用，不必等下一跳 tick。
   * 只做同步与重建，不触发任何运行。
   */
  refreshWatchers(): void {
    try {
      this.syncWatchers()
    } catch (error) {
      this.notice('warn', errorText(error), '文件变化监听未建立')
    }
  }

  /** @background-isolated 见 tests/background-isolation.test.ts：异常在本方法内收口。 */
  private async tick(): Promise<void> {
    if (this.ticking) return
    this.ticking = true
    try {
      this.syncWatchers()
      const due = this.store.dueScheduledTasks()
      await this.fireDue(due)
    } catch (error) {
      // 定时轮询是副线：任何意外失败只报警。主进程不会因此退出（diagnostics 统一兜住
      // 未处理的 rejection），但这一轮已排好的任务会被整批跳过，用户只看到「定时任务不动了」。
      // 所以在这里收口并明确告知，下一轮 tick 照常重试。
      const message = errorText(error)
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

  /**
   * 把这一跳到期的任务分给有限个 worker 并行启动。
   *
   * 并行只影响「什么时候开始」：每条仍然走 runner.sendMessage，同一会话里的
   * 多条依旧按会话队列串行（MAX_QUEUE_ITEMS），不同会话才是真并行。
   */
  private async fireDue(tasks: ScheduledTask[]): Promise<void> {
    if (tasks.length === 0) return
    const queue = [...tasks]
    const workers = Math.min(MAX_CONCURRENT_FIRES, queue.length)
    // allSettled 而不是 all：fireTask 自己把运行结果写进 lastStatus，但它开头的
    // 「会话已不存在 → 删掉这条任务」仍可能抛（磁盘只读、任务刚被别处删掉）。
    // 用 all 时一个 worker 的 rejection 会让整批一起失败，其余 worker 已经排上的
    // 任务也跟着被丢弃；allSettled 保证谁失败只影响它自己那一条。
    const settled = await Promise.allSettled(
      Array.from({ length: workers }, async () => {
        for (;;) {
          const task = queue.shift()
          if (!task) return
          // fireTask 自己收口异常（失败写入 lastStatus），一个 worker 不会因一条失败而停。
          await this.fireTask(task)
        }
      }),
    )
    for (const entry of settled) {
      if (entry.status !== 'rejected') continue
      const message = errorText(entry.reason)
      const english = this.store.uiLocale() === 'en'
      this.emit({
        type: 'notice',
        level: 'warn',
        topic: 'schedule',
        message: english
          ? `A due task could not be started: ${localizeMain(message, 'en')}`
          : `有到期任务未能启动：${message}`,
      })
    }
  }

  /**
   * 真正把一条任务送进 runner。时间触发与文件触发共用这一段，保证「经过文件
   * 变化触发的那次」与「到点触发的那次」在权限、记录、通知上完全一致。
   */
  private async fireTask(task: ScheduledTask): Promise<void> {
    if (!this.store.session(task.sessionId)) {
      await this.store.removeScheduledTask(task.sessionId, task.id)
      return
    }
    try {
      // 关机一夜后开机，「每天 9:00 发一条」不该在 23:00 突然发出去：
      // 内容往往已经过期，而且用户并不在场。默认仍补跑一次（多数人希望今天
      // 这次仍然发生），只有用户在设置里选择跳过时才换成推进到下一次。
      // watch 任务没有「该在什么时候跑」，不参与这个判断。
      if (
        task.kind !== 'watch' &&
        this.store.settings().scheduledSkipMissed &&
        missedLongAgo(task.nextRunAt)
      ) {
        await this.store.skipScheduledRun(task.id, '错过太久，按设置跳过')
        this.emit({ type: 'scheduled.changed', sessionId: task.sessionId })
        const preview = task.content.slice(0, 60)
        this.notice('info', `错过的那次已跳过：${preview}`, `Skipped a missed run: ${preview}`)
        return
      }
      const result = await this.runner.sendMessage(task.sessionId, task.content, 'queue')
      await this.store.completeScheduledRun(task.id, 'queued')
      this.emit({ type: 'scheduled.changed', sessionId: task.sessionId })
      const preview = task.content.slice(0, 60)
      this.notice(
        'info',
        result.queued ? `定时任务已加入队列：${preview}` : `定时任务已开始执行：${preview}`,
        result.queued ? `Scheduled task queued: ${preview}` : `Scheduled task started: ${preview}`,
      )
    } catch (error) {
      const message = errorText(error)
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

  /** 让现存监听与「当前启用的 watch 任务」对齐：多余关掉、缺的建上、改过的重建。 */
  private syncWatchers(): void {
    const wanted = new Map<string, ScheduledTask>()
    for (const task of this.store.watchScheduledTasks()) {
      if (this.store.session(task.sessionId)) wanted.set(task.id, task)
    }
    for (const [id, entry] of this.watchers) {
      const task = wanted.get(id)
      if (task && entry.signature === watchSignature(task)) continue
      this.closeWatcher(id)
    }
    // 任务被删或改名后，它的失败记录也该跟着走，否则 Map 只增不减。
    for (const id of [...this.failures.keys()]) {
      if (!wanted.has(id)) this.failures.delete(id)
    }
    const at = Date.now()
    for (const [id, task] of wanted) {
      if (this.watchers.has(id)) continue
      const failure = this.failures.get(id)
      // 退避期内、且参数没变：这一跳不重建也不告警，等 retryAt 到了再试。
      if (failure && failure.signature === watchSignature(task) && at < failure.retryAt) continue
      this.openWatcher(id, task)
    }
  }

  private openWatcher(taskId: string, task: ScheduledTask): void {
    const session = this.store.session(task.sessionId)
    if (!session || !task.watchPath) return
    const { target, inside } = watchTarget(session.workspacePath, task.watchPath)
    if (!inside) {
      // 相对路径在 store 侧已经拦掉 `..` 与绝对路径，这里再核一次解析结果，
      // 防止符号链接或盘符大小写之类把监听带到工作区外面去。
      this.failWatcher(
        task,
        `监听路径不在工作区内，已忽略：${task.watchPath}`,
        `Watch path is outside the workspace, ignored: ${task.watchPath}`,
      )
      return
    }
    try {
      const watcher = watchFs(target, { recursive: recursiveSupported() }, (eventType, filename) => {
        this.queueWatchRun(taskId, eventType, filename)
      })
      watcher.on('error', (error) => {
        // 目标被删掉/改名后监听会失效：关掉并进入退避，下一跳 tick 再按任务表重建。
        // 这里交给 failWatcher 告警，免得同一件事连着报两条（中断 + 无法监听）。
        this.closeWatcher(taskId)
        this.failWatcher(
          task,
          `文件变化监听中断：${errorText(error)}`,
          `File watch stopped: ${errorText(error)}`,
        )
      })
      watcher.on('close', () => {
        this.closeWatcher(taskId)
      })
      this.watchers.set(taskId, {
        signature: watchSignature(task),
        watcher,
        timer: null,
        debounce: Math.min(Math.max(task.watchDebounceMs ?? 2_000, 300), 600_000),
        lastFireAt: 0,
        pending: new Set<string>(),
        pendingDropped: 0,
      })
      this.failures.delete(taskId)
    } catch (error) {
      this.failWatcher(
        task,
        `无法监听 ${task.watchPath}：${errorText(error)}`,
        `Cannot watch ${task.watchPath}: ${errorText(error)}`,
      )
    }
  }

  /**
   * 记一次建监听失败：只告警第一次，之后静默按 1 分钟起步、翻倍到 5 分钟封顶退避。
   *
   * 每次都告警会把通知列表刷满（上限 200 条），用户反而看不到真正的新消息；
   * 完全不告警又会让「路径写错了」变成哑巴故障。中间这条线：说一次，然后自己重试。
   */
  private failWatcher(task: ScheduledTask, zh: string, en: string): void {
    const signature = watchSignature(task)
    const previous = this.failures.get(task.id)
    const attempts =
      previous && previous.signature === signature
        ? Math.min(previous.attempts + 1, WATCH_RETRY_MAX_ATTEMPTS)
        : 1
    const wait = Math.min(WATCH_RETRY_MIN_MS * 2 ** (attempts - 1), WATCH_RETRY_MAX_MS)
    this.failures.set(task.id, { signature, attempts, retryAt: Date.now() + wait })
    if (attempts === 1) {
      this.notice('warn', `${zh}（会自动重试）`, `${en} (will retry automatically)`)
    }
  }

  /**
   * 文件系统一次编辑往往连着报好几条事件（写临时文件再改名、IDE 保存 + 格式化）。
   * 去抖后只跑一次，否则用户改一个文件会看到三四个排队任务。
   */
  private queueWatchRun(taskId: string, eventType: string, filename: string | Buffer | null): void {
    const entry = this.watchers.get(taskId)
    if (!entry) return
    const name = filename ? filename.toString() : eventType
    if (entry.pending.has(name)) {
      // 同一个文件在一次构建里会被反复写（保存 + 格式化 + 改名），已经记过就不再
      // 记账：否则「共 N 个变化」会把一个文件数成十几次，用户按这个数判断不了规模。
    } else if (entry.pending.size < WATCH_PENDING_LIMIT) {
      entry.pending.add(name)
    } else {
      entry.pendingDropped += 1
    }
    if (entry.timer) clearTimeout(entry.timer)
    // 冷却期内到达的改动不丢，只推迟到冷却结束；本次监听还没跑过时不必等冷却，
    // 用户改完一个文件仍然只等去抖那么久。
    const sinceLast = entry.lastFireAt === 0 ? Number.POSITIVE_INFINITY : Date.now() - entry.lastFireAt
    const cooldown = Math.max(0, WATCH_MIN_INTERVAL_MS - sinceLast)
    entry.timer = setTimeout(() => {
      entry.timer = null
      const detail = describeWatchChanges(entry.pending, entry.pendingDropped)
      entry.pending = new Set<string>()
      entry.pendingDropped = 0
      entry.lastFireAt = Date.now()
      // fireTask 自己收口了主路径，但失败分支里还要落盘记录状态；那一步再出错
      // 不能变成未处理的 rejection，否则整个定时轮询会跟着停。
      void this.runWatchedTask(taskId, detail).catch((error: unknown) => {
        this.notice('warn', errorText(error), '文件变化触发的任务未能执行')
      })
    }, Math.max(entry.debounce, cooldown))
    entry.timer.unref?.()
  }

  private async runWatchedTask(taskId: string, detail: string): Promise<void> {
    const task = this.store.watchScheduledTasks().find((item) => item.id === taskId)
    if (!task) return
    this.emit({ type: 'notice', level: 'info', topic: 'schedule', message: `文件变化触发：${detail}` })
    await this.fireTask(task)
  }

  private closeWatcher(taskId: string): void {
    const entry = this.watchers.get(taskId)
    if (!entry) return
    if (entry.timer) clearTimeout(entry.timer)
    this.watchers.delete(taskId)
    try {
      entry.watcher.close()
    } catch {
      // 已经关过的监听再关会抛，没有副作用。
    }
  }

  private closeWatchers(): void {
    for (const id of [...this.watchers.keys()]) this.closeWatcher(id)
  }

  private notice(level: 'info' | 'warn', zh: string, en: string): void {
    this.emit({
      type: 'notice',
      level,
      topic: 'schedule',
      message: this.store.uiLocale() === 'en' ? en : zh,
    })
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 把冷却期与去抖窗口里攒下的变化说成一句话。
 *
 * 一条变化时就是文件名本身；几条时只报前三个加总数——面板通知里塞不下几十个
 * 文件名，要看细节的已经在会话里。总数用「记下的 + 因上限没记下的」，避免大批量
 * 变化时报出一个被 200 截断的数字。
 */
function describeWatchChanges(pending: Set<string>, dropped = 0): string {
  const total = pending.size + dropped
  if (total === 0) return '文件变化'
  const items = [...pending]
  if (total <= 3) return items.join('、')
  return `${items.slice(0, 3).join('、')} 等 ${total} 个变化`
}

/** 把相对监听路径解析成绝对路径，并判断它是否仍在工作区内。 */
export function watchTarget(
  workspacePath: string,
  watchPath: string,
): { target: string; inside: boolean } {
  const root = resolve(workspacePath)
  const target = resolve(root, watchPath)
  // 只做前缀比较会把 `C:\w2` 当成 `C:\w` 的子目录，所以要求后一个字符是分隔符。
  const prefix = `${root}${sep}`
  const inside =
    process.platform === 'win32'
      ? target.toLowerCase().startsWith(prefix.toLowerCase())
      : target.startsWith(prefix)
  return { target, inside }
}
