// 主进程运行时状态：都是 whenReady 前后才赋值的单例引用，入口文件只做装配。
// 单独成模块后，窗口 / 托盘 / 个人分支等逻辑模块可以读写同一份状态，不再需要把
// 所有代码挤在 index.ts 里。类型与初值与原入口文件中的 let 声明保持一致。
import { createAppLog } from './app-log'
import type { AgentRunner } from './agent/runner'
import type { BatchController } from './agent/batches'
import type { AppLogEntry } from './app-log'
import type { BackgroundScheduler } from './background'
import type { LagMonitor } from './runtime-health'

const EARLY_LOG_LIMIT = 50
import type { BillingService } from './billing'
import type { CheckpointService } from './checkpoints'
import type { CompanionServer } from './companion/server'
import type { CompanionModeControl } from './companion/mode-control'
import type { CompanionStatus } from '../shared/types'
import type { createEvolveControls } from '../core/evolve'
import type { Engine } from '../core/engine'
import type { FeedbackBox } from './feedback'
import type { ModuleCheckService } from './module-check'
import type { MailNotifier } from './notify/mail-notify'
import type { PersonalEvolutionService } from './personal'
import type { AgentScheduler } from './scheduler'
import type { ReflectService } from './reflect/service'
import type { SelfHealService } from './self-heal'
import type { resolveSelfSource } from './self-source-git'
import type { Store } from './store'
import type { RemoteService } from './remote/remote-service'
import type { AppRestartScheduler } from './app-restart'
import type { SupervisorService } from './supervisor'
import type { SuperPilot } from './super-pilot'
import type { UpdaterService } from './updater'
import type { BrowserWindow, Tray } from 'electron'

export const appState = {
  mainWindow: null as BrowserWindow | null,
  tray: null as Tray | null,
  quitting: false,
  /**
   * 退出时等到子进程真的被收完才放行：长驻进程（dev server 等）挂在 Pilot 的
   * 生命周期上，如果 before-quit 只是 fire-and-forget 地调 shutdown，Electron
   * 会在 taskkill 完成前就退掉，留下孤儿进程。
   */
  processesStopped: false,
  trayHintShown: false,
  store: undefined as unknown as Store,
  runner: undefined as unknown as AgentRunner,
  checkpoints: undefined as unknown as CheckpointService,
  feedback: undefined as unknown as FeedbackBox,
  updater: undefined as unknown as UpdaterService,
  /** 自升级循环控制面：手机面板与桌面「自循环进化」页签共用同一份实例。 */
  evolve: undefined as unknown as ReturnType<typeof createEvolveControls>,
  companion: null as CompanionServer | null,
  /** A 端（只当界面的电脑）连接的远程执行机；装配前为 null。 */
  remote: null as RemoteService | null,
  /** 客户端「无任务时重启」的排定器；装配前为 null。 */
  appRestart: null as AppRestartScheduler | null,
  /**
   * 桌面端「网页服务」开关的协调器：手机连接的 `enabled` 与设置里的
   * `serverMode` 共用同一个 CompanionServer，由它统一决定启停与监听选项。
   * `pilot serve` 的 CLI 不装这个对象，仍走 `setEnabled()` 的老语义。
   */
  companionMode: null as CompanionModeControl | null,
  /** 客户机用户的数据面；装配完成前为 null，客户机请求会被明确拒绝。 */
  guestEngine: null as Engine | null,
  scheduler: null as AgentScheduler | null,
  reflect: null as ReflectService | null,
  /**
   * 分批计划驱动器（主引擎那一套）。装配完成前为 null，IPC 会明确拒绝，
   * 不会静默返回空计划让界面以为「没有批次」。
   */
  batches: null as BatchController | null,
  /** 自愈服务：由失败的那一轮提出提案，用户确认后开修复会话。 */
  selfHeal: null as SelfHealService | null,
  /** 邮件通知：把运行事件翻成一封「发给自己」的信；设置里的邮箱与事件开关都读同一份 store。 */
  mailNotifier: null as MailNotifier | null,
  moduleCheck: undefined as unknown as ModuleCheckService,
  /** 自主优化闭环：定时分析自检/运行信号，在护栏内自己开一轮会话。 */
  supervisor: undefined as unknown as SupervisorService,
  appLog: undefined as unknown as ReturnType<typeof createAppLog>,
  earlyLogs: [] as AppLogEntry[],
  billing: undefined as unknown as BillingService,
  /**
   * 副线任务队列：维护、扫描、索引这类工作统一走它，保证同一时刻只跑一个，
   * 且在会话进行中让路。见 `background.ts` 的三条硬约束。
   */
  background: null as BackgroundScheduler | null,
  /** 主进程事件循环延迟采样；用来区分「模型慢」与「主进程被堵住」。 */
  lagMonitor: null as LagMonitor | null,
  /**
   * 用户主目录 `~/.pilot`：跟着「人」走、不跟工作区走的那一层。
   * 未解析出来时（拿不到 home）回退到 userData，宁可位置难看也不丢数据。
   */
  userHome: "",

  /**
   * 应急引擎（超级 Pilot）。它是**另一套** store / 回退点 / 运行器，与主引擎
   * 互不影响；装配失败时这里为 null，界面会明确说「未能启动」而不是假装可用。
   */
  superPilot: null as SuperPilot | null,
  checkpointMaintenanceTimer: null as NodeJS.Timeout | null,
  pendingCheckpointMaintenance: false,
  personalResolve: null as {
  key: string
  at: number
  promise: Promise<PersonalEvolutionService>
} | null,
  selfSourceResolve: null as {
  key: string
  at: number
  promise: ReturnType<typeof resolveSelfSource>
} | null,
}

/**
 * 写一条应用日志：日志就绪前排队，永不抛错。
 *
 * 放在这里是因为它只依赖 `appState`，而 `diagnostics.ts` 会把 Electron、插件宿主、
 * 自检等一堆模块拖进导入图；运行器只需要写日志，不该为此依赖它们。
 */
export function writeAppLog(entry: AppLogEntry): void {
  if (!appState.appLog) {
    if (appState.earlyLogs.length < EARLY_LOG_LIMIT) appState.earlyLogs.push(entry)
    return
  }
  appState.appLog.write(entry)
}

/**
 * 紧急同步写：主进程未捕获异常时进程随时可能退出，异步队列里的最后一条会丢。
 * 日志尚未就绪（启动早期）时仍退回排队，由启动完成后的补写链处理。
 */
export function writeAppLogSync(entry: AppLogEntry): void {
  if (!appState.appLog) {
    if (appState.earlyLogs.length < EARLY_LOG_LIMIT) appState.earlyLogs.push(entry)
    return
  }
  appState.appLog.writeSync(entry)
}
