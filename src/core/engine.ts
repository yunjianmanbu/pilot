/**
 * Shared engine assembly.
 *
 * The desktop app (`src/main/index.ts`, Electron) and the headless server
 * (`src/server/main.ts`, `pilot serve`) run the same engine: one store, one
 * checkpoint service, one runner, one scheduler, one companion server. Only the
 * host differs, and only in where events go and which desktop-only features
 * exist.
 *
 * Both hosts used to build that chain themselves and copy the two companion
 * adapters verbatim, so a change made for one host could silently miss the
 * other. Everything both hosts share lives here now; the hosts keep only what
 * is genuinely host-specific (the window, the updater, the event fan-out).
 */
import type { BrowserWindow } from 'electron'
import { mkdir } from 'node:fs/promises'
import { AgentRunner } from '../main/agent/runner'
import { BatchController } from '../main/agent/batches'
import { BillingService } from '../main/billing'
import { listSessionChanges, revertSessionFile } from '../main/changes'
import { CheckpointService, DisabledCheckpointService } from '../main/checkpoints'
import type { CompanionOptions } from '../main/companion/server'
import { ReflectService } from '../main/reflect/service'
import { AgentScheduler } from '../main/scheduler'
import { Store } from '../main/store'
import { resumeTarget } from '../shared/batches'
import type { RunEvent } from '../shared/types'

/** What a host must supply to run the engine. Kept deliberately small. */
export interface EngineHostOptions {
  store: Store
  /** Directory the store, checkpoints and the runner all write under. */
  dataDir: string
  /**
   * Fan-out for engine events. The desktop host mirrors them into the window,
   * the OS notifier and the companion socket; the server host only has the
   * companion socket.
   */
  publish: (event: RunEvent) => void
  /** Desktop hosts pass theirs so tools can show or restore the window. */
  getWindow?: () => BrowserWindow | null
  /** Root of the bundled quality baseline; empty when the host ships none. */
  packageRoot?: string
  /**
   * Repaint the native window chrome when the theme changes.
   *
   * The renderer learns the new theme from `settings.changed`, but the title bar
   * overlay and window background are native, so the host has to apply them.
   * Headless hosts (server, rescue engine) leave it out and only the renderer
   * follows. `pilot_app` set-theme uses this.
   */
  applyTheme?: (theme: 'dark' | 'light') => void
  /**
   * 跟着「人」走的数据目录（`~/.pilot`）：全局技能、全局记忆、用户画像、
   * 全局指令。桌面端与服务器模式都传，客户机用户的 `createGuestEngine`
   * 不传——它有自己独立的数据面，不能看到主机主人的画像与记忆。
   */
  userHomeDir?: string
  /**
   * Checkpoint tuning for this engine's own service.
   *
   * The rescue engine (super Pilot) passes `watch: false`: it must never spend
   * time on a workspace watcher or a full tree walk, because its whole purpose
   * is to stay usable while the main engine is stuck.
   *
   * `enabled: false` swaps in the inert implementation instead (Dream, whose
   * product is everyday assistance rather than source code: no snapshot is ever
   * taken). Absent keeps the real one.
   */
  checkpoint?: { watch?: boolean; fastPathMinFiles?: number; enabled?: boolean }
}

export interface Engine {
  store: Store
  billing: BillingService
  checkpoints: CheckpointService
  runner: AgentRunner
  scheduler: AgentScheduler
  reflect: ReflectService
  /** 分批计划驱动器：IPC 用它读写计划并启动下一批。 */
  batches: BatchController
  /**
   * 重启后接上跑到一半的分批计划，返回接上的会话数。
   *
   * 宿主在 scheduler.start 之后调一次；不调的话，进程一退计划就停在 pending，
   * 十几批的计划要人守十几轮，分批退回人工接力。判据见 shared/batches.ts。
   */
  resumeBatches: () => Promise<number>
}

/**
 * Build the engine the same way in every host. Order matters: checkpoints
 * before the runner (the runner snapshots through them), the runner before the
 * scheduler (the scheduler drives it). `scheduler.start()` stays with the host,
 * because the host decides when the process is ready to take work.
 */
export function createEngine(options: EngineHostOptions): Engine {
  const { store, dataDir, publish } = options
  const billing = new BillingService({ store })
  const checkpoints: CheckpointService =
    options.checkpoint?.enabled === false
      ? new DisabledCheckpointService(dataDir, store)
      : new CheckpointService(dataDir, store, options.checkpoint ?? {})
  // Reflection is created after the runner but has to see its failures. The
  // wrapper only forwards the event; the service is wired below.
  let reflect: ReflectService | null = null
  const publishToReflect = (event: RunEvent): void => {
    if (event.type === 'run.failed') void reflect?.onRunFailure(event.message)
    publish(event)
  }
  const runner = new AgentRunner(
    store,
    publishToReflect,
    checkpoints,
    dataDir,
    options.getWindow ?? null,
    options.packageRoot ?? '',
    options.applyTheme ?? null,
    options.userHomeDir ?? '',
  )
  const scheduler = new AgentScheduler(store, runner, publish)
  /**
   * 分批驱动器：一批跑完由它把下一批发进同一会话。
   *
   * 必须在这里装配而不是由界面的「继续」承担：59 页的原型是 8-20 批，
   * 每批一次独立运行，人接不住十几轮，关窗就得从头再来。
   */
  const batches = new BatchController(store, runner, (sessionId) => {
    publish({ type: 'batches.changed', sessionId, batches: store.batches(sessionId) })
  })
  runner.useBatches(batches)
  /**
   * 重启后把停在 pending 上的计划接上（每批一次独立运行，进程退了就断）。
   *
   * 只接「真的跑过一半」的计划：从没启动过、用户关过自动推进、有失败批的，
   * 一律留着等人决定（判据在 resumeTarget）。
   * 没密钥时不静默跳过：那会让用户重启后看到计划静静停着、找不到原因。
   * 这里只发一条说清原因的通知，不动任何批次状态。
   */
  const resumeBatches = async (): Promise<number> => {
    const candidates: { id: string; title: string; index: number; total: number }[] = []
    for (const workspace of store.workspaces()) {
      for (const summary of store.sessions(workspace.path)) {
        if (summary.running) continue
        const plan = store.batches(summary.id)
        if (!plan) continue
        const item = resumeTarget(plan, { paused: summary.paused, running: false })
        if (!item) continue
        candidates.push({
          id: summary.id,
          title: summary.title,
          index: item.index,
          total: plan.items.length,
        })
      }
    }
    if (candidates.length === 0) return 0
    if (!store.getApiKey()) {
      const first = candidates[0]!
      publish({
        type: 'notice',
        level: 'warn',
        message: `有 ${candidates.length} 个分批计划可以自动接上（如「${first.title}」第 ${first.index}/${first.total} 批），但还没有配置模型密钥，配好后重启就会自己继续`,
      })
      return 0
    }
    let resumed = 0
    for (const candidate of candidates) {
      try {
        const started = await batches.resume(candidate.id)
        if (!started) continue
        resumed += 1
        publish({
          type: 'notice',
          level: 'info',
          message: `已自动接上「${candidate.title}」的第 ${started.index}/${candidate.total} 批（上次退出时这一批还没跑完）`,
        })
      } catch {
        // 起不来就停在这一批：计划还在，用户点「开始」即可。
      }
    }
    return resumed
  }
  // Reflection reads local evidence only and never calls a tool, so it can run
  // on a timer without asking for approval or touching the workspace.
  reflect = new ReflectService(store, publish)
  return { store, billing, checkpoints, runner, scheduler, reflect, batches, resumeBatches }
}

/** 客户机用户专用的第二套数据面。 */
export interface GuestEngineOptions {
  /** Host engine: only its model channel (endpoints + keys) is inherited. */
  source: Store
  /** Root the guest store, checkpoints and runner all write under. */
  dataDir: string
  /** Directory handed to client users as their own workspace (created if absent). */
  workspaceDir: string
  /** Fan-out for guest events: they must only reach client-user sockets. */
  publish: (event: RunEvent) => void
  packageRoot?: string
}

/**
 * Build the client-user engine: same classes, different data.
 *
 * A client user must never share the host's store (sessions, memory, settings,
 * billing) or the host's runner (approvals would surface in the owner's window).
 * Giving them a store rooted at their own directory and a runner over it is
 * what makes “independent user” true rather than cosmetic.
 *
 * The model channel is the one thing inherited from the host: without an
 * endpoint and a key the guest store could not run a single turn. Approval
 * policy, trusted commands and memory are deliberately *not* inherited — those
 * are host data.
 *
 * The guest workspace is created and registered here because client users are
 * refused the local-only workspace commands (`workspaces.create` / `browse`):
 * they pick files freely inside this directory, not on the host's disk.
 */
export async function createGuestEngine(options: GuestEngineOptions): Promise<Engine> {
  await mkdir(options.workspaceDir, { recursive: true })
  const store = new Store(options.dataDir)
  await store.load()
  await store.inheritModelChannelFrom(options.source)
  if (!store.workspaces().some((workspace) => workspace.path === options.workspaceDir)) {
    await store.addWorkspace(options.workspaceDir, { activate: store.activeWorkspace() === null })
  }
  return createEngine({
    store,
    dataDir: options.dataDir,
    publish: options.publish,
    ...(options.packageRoot ? { packageRoot: options.packageRoot } : {}),
  })
}

type EngineSlice = Pick<Engine, 'store' | 'checkpoints'>

/**
 * Checkpoint controls the panel drives (list, manual snapshot, restore). This
 * block existed twice, character for character, before this file existed.
 */
export function checkpointBridge(
  engine: EngineSlice,
): NonNullable<CompanionOptions['checkpoints']> {
  const { store, checkpoints } = engine
  return {
    removeSession: (sessionId) => checkpoints.removeSession(sessionId),
    list: (sessionId) => checkpoints.list(sessionId),
    create: async (sessionId, label) => {
      const session = store.session(sessionId)
      if (!session) throw new Error('Session not found')
      const english = store.uiLocale() === 'en'
      return checkpoints.create({
        sessionId,
        workspacePath: session.workspacePath,
        label:
          label?.trim() ||
          (english
            ? `Manual snapshot ${new Date().toLocaleString('en-US')}`
            : `手动快照 ${new Date().toLocaleString('zh-CN')}`),
        messageCount: session.messages.length,
        trigger: 'manual',
        retention: store.settings().checkpointRetention,
        maxBytes: store.settings().checkpointMaxBytes,
        ignore: store.settings().checkpointIgnore,
        scope: store.settings().checkpointScope,
      })
    },
    restore: (sessionId, checkpointId, mode) =>
      checkpoints.restore(sessionId, checkpointId, mode),
  }
}

/** Per-file change list and revert behind the panel's diff view. */
export function changesBridge(
  engine: EngineSlice,
): NonNullable<CompanionOptions['changes']> {
  const { store, checkpoints } = engine
  return {
    list: async (sessionId) => {
      const session = store.session(sessionId)
      if (!session) throw new Error('Session not found')
      return listSessionChanges(session, checkpoints)
    },
    revert: async (sessionId, path) => {
      const session = store.session(sessionId)
      if (!session) throw new Error('Session not found')
      return revertSessionFile(session, checkpoints, path)
    },
  }
}
