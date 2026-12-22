// 日志、审计与内视：崩溃记录、审批审计、基准对比与自检采样。
import { appState, writeAppLog, writeAppLogSync } from './app-state'
import type {
  AppLogView,
  DiagnosticsGroupView,
  DiagnosticsJobView,
  DiagnosticsSnapshot,
  ProfileBenchmarkRow,
  ProfileBenchmarkRuler,
  RunEvent,
} from '../shared/types'
import { loadMcpConfig } from './agent/mcp'
import type { BenchmarkRun } from './agent/profile-benchmark'
import { DynamicToolRegistry } from './agent/toolsmith'
import { approvalAuditEntry, crashEntry, toolAuditEntry, toolFailureEntry } from './app-audit'
import type { AppLogEntry } from './app-log'
import { onRunFinished, onRunSettled } from './checkpoint-maintenance'
import { evolutionEnabled, isEvolutionNoticeTopic } from './evolution-gate'
import { sendToRenderers } from './renderer-sink'
import { pluginOverview } from './plugins/studio'
import { sandboxStatus } from './sandbox'
import { runSelfCheck } from './self-check'
import { systemInfo } from './system-info'
import { safeUrl } from './window-platform'
import { resolveExisting } from './workspace'
import { app, dialog } from 'electron'

/** 审批事件本身不带风险等级：`tool.call` 时记一笔，审批落定时取出并删除。 */
const callRisks = new Map<string, 'read' | 'write' | 'exec' | 'control'>()

const CALL_RISK_LIMIT = 200

/**
 * 最近一次带 runId 的运行事件：崩溃记录带上它，事后能回答「当时在跑哪一轮」。
 * `active` 区分崩溃发生在运行中还是运行刚结束之后，避免把收尾问题误算到下一轮。
 */
let runContext: { sessionId: string; runId: string; active: boolean } | null = null

function updateRunContext(event: RunEvent): void {
  const candidate = event as { sessionId?: unknown; runId?: unknown }
  if (typeof candidate.runId !== 'string' || !candidate.runId) return
  if (typeof candidate.sessionId !== 'string' || !candidate.sessionId) return
  runContext = {
    sessionId: candidate.sessionId,
    runId: candidate.runId,
    active: event.type !== 'run.completed' && event.type !== 'run.failed',
  }
}

/** 给崩溃条目补上最近一轮运行的关联信息；调用方已写明 runId 时不覆盖。 */
function withRunContext(entry: AppLogEntry): AppLogEntry {
  if (entry.area !== 'crash' || !runContext) return entry
  const detail = entry.detail ?? {}
  if (detail['runId']) return entry
  return {
    ...entry,
    detail: {
      ...detail,
      runId: runContext.runId,
      sessionId: runContext.sessionId,
      runActive: runContext.active,
    },
  }
}

/** 写一条应用日志：日志就绪前排队，永不抛错。 */
export function log(entry: AppLogEntry): void {
  writeAppLog(withRunContext(entry))
}

/**
 * 崩溃捕获：主进程未捕获异常、未处理的 Promise 拒绝、渲染进程与子进程消失。
 *
 * 主进程异常只记一条然后**保持运行**：它们多数来自单个 IPC 调用或某个工具，
 * 直接退出会丢掉用户未保存的状态；重复失败会在日志里累积，下次启动能查到。
 * 渲染进程正常退出（`clean-exit`）不记，否则每次关窗都是一条 error。
 */
export function installCrashLogging(): void {
  process.on('uncaughtException', (error) => {
    // 进程随时可能退出：走同步追加，保证最后一条真正落盘。
    writeAppLogSync(withRunContext(crashEntry({ event: 'uncaught-exception', source: 'main', error })))
  })
  process.on('unhandledRejection', (reason) => {
    writeAppLogSync(withRunContext(crashEntry({ event: 'unhandled-rejection', source: 'main', error: reason })))
  })
  app.on('render-process-gone', (_event, contents, details) => {
    if (details.reason === 'clean-exit') return
    log(
      crashEntry({
        event: 'render-process-gone',
        source: 'renderer',
        detail: {
          reason: details.reason,
          exitCode: details.exitCode,
          url: safeUrl(contents.getURL()),
        },
      }),
    )
  })
  app.on('child-process-gone', (_event, details) => {
    log(
      crashEntry({
        event: 'child-process-gone',
        source: 'child',
        detail: {
          type: details.type,
          reason: details.reason,
          exitCode: details.exitCode,
          service: details.serviceName,
        },
      }),
    )
  })
}

const eventObservers = new Set<(event: RunEvent) => void>()

/**
 * 订阅主进程向外广播的全部运行事件。
 *
 * 目前只有一个用户：`agent/app-bridge.ts` 用一个 200 条的环形缓冲记住最近的
 * 通知，好让会话里的 `pilot_app` 工具能读到铃铛里那些内容（它们只活在主进程
 * 转发出去的那一份里）。观察者拿到的事件与渲染层看到的一致，失败也吞掉，
 * 以免一个监听器报错就把整条广播链断掉。
 */
export function observeEvents(listener: (event: RunEvent) => void): () => void {
  eventObservers.add(listener)
  return () => {
    eventObservers.delete(listener)
  }
}

export function broadcast(event: RunEvent): void {
  // 产品化版整套关闭自进化：这些主题的 notice 一个都不出去（桌面铃铛、系统
  // 通知、邮件、手机面板都从这里分发）。其余事件（含普通运行提示）照常。
  if (event.type === 'notice' && !evolutionEnabled() && isEvolutionNoticeTopic(event.topic)) {
    return
  }
  updateRunContext(event)
  sendToRenderers('pilot:event', event)
  auditEvent(event)
  for (const listener of eventObservers) {
    try {
      listener(event)
    } catch {
      // 观察者只是旁路记忆，失败不能影响真正的分发。
    }
  }
  if (event.type === 'run.completed' || event.type === 'run.failed') onRunFinished()
  if (event.type === 'run.completed') onRunSettled(event.sessionId, event.status, event.runId)
  if (event.type === 'run.failed') onRunSettled(event.sessionId, 'failed', event.runId)
}

/**
 * 审计：高危工具调用（`write` / `exec`）与审批裁决都写进同一份应用日志，带上
 * `runId`，事后能按一次运行把「调了什么、谁批的」串起来。只写元数据，命令参数
 * 与工具输出仍然只在会话文件里。
 */
function auditEvent(event: RunEvent): void {
  if (event.type === 'tool.call') {
    if (event.risk !== 'read') {
      callRisks.set(event.call.id, event.risk)
      // 上限保护：拒绝/超时以外的调用不会发出 approval 事件，条目会一直留着。
      if (callRisks.size > CALL_RISK_LIMIT) {
        const oldest = callRisks.keys().next().value
        if (oldest) callRisks.delete(oldest)
      }
    }
    const entry = toolAuditEntry(event)
    if (entry) log(entry)
    return
  }
  if (event.type === 'tool.approval_resolved') {
    const risk = callRisks.get(event.callId)
    callRisks.delete(event.callId)
    log(approvalAuditEntry({ ...event, risk }))
    return
  }
  if (event.type === 'tool.result') {
    const entry = toolFailureEntry(event, callRisks.get(event.callId))
    if (entry) log(entry)
  }
}

/** 解析一个已存在的工作区目录，再建工具注册表；路径越界会被 `resolveExisting` 拒。 */export async function toolRegistryFor(path: string): Promise<DynamicToolRegistry> {
  await resolveExisting(path, '.')
  const settings = appState.store.settings()
  return new DynamicToolRegistry({
    workspacePath: path,
    userDataDir: app.getPath('userData'),
    testTargets: settings.testTargets,
    testCaptchaMode: settings.testCaptchaMode,
    testCaptcha: appState.store.getTestCaptcha(),
  })
}

/**
 * 内视：只读 Pilot 自己的服务实例，不接受工作区路径参数。
 * 工作区相关模块（自写工具、MCP、插件）只读当前打开的那一个；
 * 没打开就报“未启用”，不去猜路径。
 *
 * 桌面 IPC 与手机（companion）都调这一份，避免两端采样出不同结果。
 */
export async function collectSelfCheck() {
  const workspace = appState.store.activeWorkspace()
  await appState.moduleCheck.load().catch(() => undefined)
  const report = await runSelfCheck({
    version: app.getVersion(),
    packaged: app.isPackaged,
    appPath: app.getAppPath(),
    userDataPath: app.getPath('userData'),
    currentWorkspace: workspace,
    settings: () => appState.store.settingsView(),
    workspaces: () => appState.store.workspaces(),
    modelResources: () => appState.store.modelResources(),
    scheduled: () => appState.store.allScheduledTasks(),
    // 产品版不建模块自检服务（没有源码树）：这里给一句明确原因，而不是让同步
    // 采样抛一个 undefined 的 TypeError 在报告里。
    moduleCheck: () => {
      const service = appState.moduleCheck
      if (!service) throw new Error('当前版本没有模块自检服务（产品版不带源码）')
      return service.snapshot()
    },
    sandbox: sandboxStatus,
    update: () => appState.updater.stateSnapshot(),
    systemInfo: () => systemInfo(app.getPath('userData')),
    feedback: appState.feedback,
    dynamicTools: async () => (workspace ? (await toolRegistryFor(workspace)).list() : []),
    plugins: (path: string) => pluginOverview(path),
    mcpServers: async (path: string) => loadMcpConfig(path),
  })
  // 内视只探查状态：这里记录结果摘要，但不建会话、不改任何文件。
  log({
    area: 'self-check',
    event: 'inspect.completed',
    detail: {
      durationMs: report.durationMs,
      items: report.items.length,
      broken: report.counts.broken,
      warn: report.counts.warn,
      off: report.counts.off,
      workspace,
    },
  })
  return report
}

/**
 * 客户端运行状态快照：设置页「运行日志」与 CLI 共用。
 *
 * 只读：不触发维护、不重扫日志文件之外的东西。四个字段分别回答四个问题：
 * - `health`：主进程是不是被堵住了（堵住说明不是模型慢）；
 * - `jobs`：副线队列此刻在跑什么、让路了几次、哪次超时；
 * - `running`：哪些会话正在跑、跑了多久；
 * - `groups` / `records`：最近日志的聚合与明细（已脱敏，不含正文）。
 */
export async function collectDiagnostics(limit = 200): Promise<DiagnosticsSnapshot> {
  const capped = Math.max(1, Math.min(2_000, Math.round(limit || 200)))
  // 旧日志文件没有 level 字段（早期只写了 area/event），统一补成 info 再聚合，
  // 否则面板会把一批历史行当成 undefined 级别丢掉。
  // 读日志失败不能连带把健康、队列、会话一起弄没：面板要回答的是
  // 「主进程是不是被堵住了」，这部分数据都在内存里，日志只是附加证据。
  let records: AppLogView[] = []
  if (appState.appLog) {
    try {
      records = (await appState.appLog.recent(capped)).map((record) => ({
        at: record.at,
        area: record.area,
        event: record.event,
        level: record.level ?? 'info',
        ...(record.detail ? { detail: record.detail } : {}),
      }))
    } catch {
      records = []
    }
  }
  const health = appState.lagMonitor?.snapshot() ?? {
    startedAt: new Date().toISOString(),
    uptimeMs: 0,
    lagMs: 0,
    worstLagMs: 0,
    stallCount: 0,
    stalls: [],
  }
  // 运行中的排在最前：面板首屏要直接回答「谁在占着主线程」。
  const stateWeight: Record<string, number> = { running: 0, deferred: 1, queued: 2 }
  const jobs: DiagnosticsJobView[] = (appState.background?.snapshot() ?? [])
    .slice()
    .sort((a, b) => {
      const weight = (stateWeight[a.state] ?? 3) - (stateWeight[b.state] ?? 3)
      if (weight !== 0) return weight
      return b.queuedAt.localeCompare(a.queuedAt)
    })
    .map((job) => ({
      name: job.name,
      state: job.state,
      queuedAt: job.queuedAt,
      ...(job.startedAt ? { startedAt: job.startedAt } : {}),
      ...(job.finishedAt ? { finishedAt: job.finishedAt } : {}),
      ...(job.durationMs === undefined ? {} : { durationMs: job.durationMs }),
      deferrals: job.deferrals,
      ...(job.error ? { error: job.error } : {}),
    }))
  const now = Date.now()
  const running = (appState.store?.activeRuns?.() ?? []).map((entry) => ({
    sessionId: entry.sessionId,
    sessionTitle: entry.sessionTitle,
    runId: entry.runId,
    instruction: entry.instruction.slice(0, 120),
    startedAt: entry.startedAt,
    elapsedMs: Math.max(0, now - new Date(entry.startedAt).getTime()),
  }))
  // 聚合在内存里做：面板一次就能说「哪类事件刷屏」，不用逐行翻。
  const groups = new Map<string, DiagnosticsGroupView>()
  for (const record of records) {
    const key = `${record.level}\u0000${record.area}\u0000${record.event}`
    const current = groups.get(key)
    if (current) {
      current.count += 1
      if (record.at > current.lastAt) {
        current.lastAt = record.at
        if (record.detail) current.lastDetail = record.detail
      }
      continue
    }
    groups.set(key, {
      area: record.area,
      event: record.event,
      level: record.level,
      count: 1,
      lastAt: record.at,
      ...(record.detail ? { lastDetail: record.detail } : {}),
    })
  }
  return {
    at: new Date(now).toISOString(),
    health,
    jobs,
    running,
    groups: [...groups.values()].sort((a, b) => b.count - a.count || b.lastAt.localeCompare(a.lastAt)),
    records: records.slice().reverse(),
    scanned: records.length,
  }
}

  /** One row per task for the benchmark dialog; the raw samples stay internal. */
  export const benchmarkRows = (samples: BenchmarkRun['samples']): ProfileBenchmarkRow[] => {
    const rows = new Map<string, ProfileBenchmarkRow>()
    for (const sample of samples) {
      const row: ProfileBenchmarkRow = rows.get(sample.taskId) ?? {
        taskId: sample.taskId,
        currentPassed: false,
        candidatePassed: false,
        currentSteps: 0,
        candidateSteps: 0,
      }
      if (sample.variant === 'current') {
        row.currentPassed = sample.ok
        row.currentSteps = sample.steps
        if (sample.judgeScore !== undefined) row.currentJudgeScore = sample.judgeScore
      } else {
        row.candidatePassed = sample.ok
        row.candidateSteps = sample.steps
        if (sample.judgeScore !== undefined) row.candidateJudgeScore = sample.judgeScore
      }
      rows.set(sample.taskId, row)
    }
    return [...rows.values()]
  }

  /**
   * How good the ruler was for one run, and what the next comparison will run on.
   * Everything here comes from the run itself, so the UI never has to guess why a
   * verdict was `inconclusive`: an all-passing suite and two equal profiles both
   * say "no difference", and only this tells them apart.
   */
  export const benchmarkRuler = (run: BenchmarkRun): ProfileBenchmarkRuler => {
    const discrimination = run.discrimination
    const version = run.suite?.version ?? run.adapt?.usedVersion ?? 0
    return {
      version,
      pairs: discrimination?.pairs ?? 0,
      separating: discrimination?.separating ?? 0,
      tooEasy: discrimination?.tooEasy ?? 0,
      tooHard: discrimination?.tooHard ?? 0,
      flaky: discrimination?.flaky ?? 0,
      summary: discrimination?.summary ?? '本轮没有做区分度分析。',
      nextVersion: run.adapt?.nextVersion ?? version,
      nextTaskIds: run.adapt?.taskIds ?? [],
      nextReasons: run.adapt?.reasons ?? [],
    }
  }
