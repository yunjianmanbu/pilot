// 自愈服务：一轮失败 → 提案 → 用户确认 → 开一个普通编码会话去修 → 回写结论。
//
// 与自主优化（supervisor）同一条纪律：**服务自己不改任何源码**。真要动手时它
// 只创建一个普通编码会话，改动仍然走那个会话的沙箱、审批、检查点与回退点，
// 与用户手写任务完全相同。区别在于触发点是「刚失败的那一轮」，而结论会同时
// 落进状态（进化页可复盘）与运行事件（面板即时可见）。
//
// 判定与文案全在 `src/shared/self-heal.ts`，这里只做 IO 编排。
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { basename } from 'node:path'
import type { RunEvent, RunStatus } from '../shared/types'
import {
  buildHealPrompt,
  classifyHealable,
  healFingerprint,
  normalizeHealError,
  pickFailureEvidence,
  ruleDiagnose,
  type SelfHealKind,
  type SelfHealRecord,
} from '../shared/self-heal'
import { log } from './diagnostics'
import type { Store } from './store'

export interface SelfHealDeps {
  store: Store
  emit: (event: RunEvent) => void
  /**
   * 开一个修复会话。宿主传进来的是「唯一创建自修改会话的入口」，
   * 因此沙箱/审批/队列语义与手写任务一致。
   */
  startSession: (workspacePath: string, prompt: string) => Promise<{ sessionId: string; queued: boolean }>
  now?: () => Date
}

export interface SelfHealProposalInput {
  sessionId: string
  runId: string
  workspacePath: string
  error: unknown
  cancelled?: boolean
  paused?: boolean
  /** 模型侧致命错误（密钥/余额/模型权限）：改代码不会改变结果，不提案。 */
  fatal?: boolean
  sessionKind?: string
  toolErrors?: number
  /** 失败工具调用的摘录，用来做证据。 */
  evidence?: string[]
}

/** 同一指纹在这个窗口内不重复提案（用户已经拒绝过就别再弹）。 */
const COOLDOWN_MS = 10 * 60 * 1000
/** 同一工作区连续几次修复都没成，就先停下，免得烧 token。 */
export const MAX_HEAL_ATTEMPTS = 2

export class SelfHealService {
  private readonly now: () => Date
  /** 指纹 → 最近一次提案时间。只在内存里：重启后允许重新提一次。 */
  private readonly proposedAt = new Map<string, number>()
  /** 正在跟踪的修复会话，结束时回写结论。 */
  private readonly tracked = new Map<string, string>()

  constructor(private readonly deps: SelfHealDeps) {
    this.now = deps.now ?? (() => new Date())
  }

  /**
   * 由失败的那一轮调用。返回 null 表示这次失败不值得提自愈，
   * 原因会写进日志（用户在面板上看不到噪音）。
   */
  async propose(input: SelfHealProposalInput): Promise<SelfHealRecord | null> {
    const verdict = classifyHealable({
      error: input.error,
      cancelled: input.cancelled,
      paused: input.paused,
      fatal: input.fatal,
      sessionKind: input.sessionKind,
      toolErrors: input.toolErrors,
    })
    if (!verdict.healable) {
      log({ area: 'self-heal', event: 'skipped', detail: { reason: verdict.reason } })
      return null
    }
    // 修不好又反复失败时先停手：连续失败已经说明不是一句报错能解决的。
    const recent = this.deps.store.selfHealRecords()
    const failedCount = recent.filter(
      (entry) => entry.workspacePath === input.workspacePath && entry.status === 'failed',
    ).length
    if (failedCount >= MAX_HEAL_ATTEMPTS) {
      log({
        area: 'self-heal',
        event: 'skipped',
        detail: { reason: 'repeated-failure', workspace: basename(input.workspacePath), failedCount },
      })
      return null
    }
    const fingerprint = healFingerprint(input.workspacePath, input.error)
    const last = this.proposedAt.get(fingerprint) ?? 0
    if (this.now().getTime() - last < COOLDOWN_MS) {
      log({ area: 'self-heal', event: 'skipped', detail: { reason: 'cooldown' } })
      return null
    }
    this.proposedAt.set(fingerprint, this.now().getTime())

    const error = normalizeHealError(input.error)
    // 存盘前就用同一个过滤器：记录里的 evidence 会进修复会话的 prompt，也会
    // 在进化页当「失败证据」展示，不能留策略拒绝/计划门这类引导文本。
    const evidence = pickFailureEvidence(input.evidence ?? [], 6)
    const diagnosis = ruleDiagnose(error, verdict.kind as SelfHealKind, evidence)
    const record: SelfHealRecord = {
      id: `heal_${randomUUID()}`,
      at: this.now().toISOString(),
      workspacePath: input.workspacePath,
      workspace: basename(input.workspacePath) || input.workspacePath,
      sessionId: input.sessionId,
      runId: input.runId,
      error,
      kind: verdict.kind,
      diagnose: diagnosis.diagnose,
      plan: diagnosis.plan,
      files: diagnosis.files,
      status: 'pending',
      attempts: 0,
      evidence,
      source: 'runner',
    }
    await this.deps.store.addSelfHealRecord(record)
    this.deps.emit({ type: 'self-heal.proposed', record })
    log({
      area: 'self-heal',
      event: 'proposed',
      detail: { workspace: record.workspace, kind: record.kind, error: record.error.slice(0, 160) },
    })
    return record
  }

  /**
   * 用户点了确认：开一个修复会话并开始跟踪。
   * 拒绝走 `decline`，跳过（例如会话已不存在）走 `skip`。
   */
  async confirm(id: string): Promise<SelfHealRecord | null> {
    const record = this.deps.store.selfHealRecords().find((entry) => entry.id === id)
    if (!record) return null
    if (record.status !== 'pending') return record
    if (!existsSync(record.workspacePath)) {
      return this.deps.store.updateSelfHealRecord(id, {
        status: 'skipped',
        outcome: '工作区已不存在，跳过',
        finishedAt: this.now().toISOString(),
      })
    }
    let started: { sessionId: string; queued: boolean }
    try {
      // 记录可能来自上一次运行：目录还在，但这个工作区没被打开过（重启后没进过），
      // 而 createSession 只认已登记的工作区。这里先补登记并把规范化后的路径交给
      // 修复会话，否则用户点「开始修复」只会拿到一句 Workspace is not open。
      // activate: false —— 自愈在后台修，不抢用户当前打开的工作区。
      const workspace = await this.deps.store.addWorkspace(record.workspacePath, {
        activate: false,
      })
      started = await this.deps.startSession(workspace.path, buildHealPrompt(record))
    } catch (error) {
      const message = normalizeHealError(error, 300)
      const failed = await this.deps.store.updateSelfHealRecord(id, {
        status: 'failed',
        attempts: record.attempts + 1,
        outcome: `没能开出修复会话：${message}`,
        finishedAt: this.now().toISOString(),
      })
      if (failed) this.deps.emit({ type: 'self-heal.changed', record: failed })
      return failed
    }
    this.tracked.set(started.sessionId, id)
    const updated = await this.deps.store.updateSelfHealRecord(id, {
      status: 'running',
      healSessionId: started.sessionId,
      attempts: record.attempts + 1,
      outcome: started.queued ? '已排进队列（没有可用模型密钥），配好后会自动开始修复' : undefined,
    })
    if (updated) this.deps.emit({ type: 'self-heal.changed', record: updated })
    return updated
  }

  /** 用户点了忽略：记下来，冷却窗口内不再提同一条。 */
  async decline(id: string): Promise<SelfHealRecord | null> {
    const updated = await this.deps.store.updateSelfHealRecord(id, {
      status: 'declined',
      finishedAt: this.now().toISOString(),
      outcome: '用户选择忽略',
    })
    if (updated) this.deps.emit({ type: 'self-heal.changed', record: updated })
    return updated
  }

  /**
   * 修复会话结束时由 runner 的事件推动。只认自己跟踪的会话，
   * 结论取那一轮的报告首段，避免重复贴整段日志。
   */
  async settle(sessionId: string, status: RunStatus, detail: string): Promise<void> {
    const id = this.tracked.get(sessionId)
    if (!id) return
    this.tracked.delete(sessionId)
    const healed = status === 'completed'
    const summary = normalizeHealError(detail, 600)
    const updated = await this.deps.store.updateSelfHealRecord(id, {
      status: healed ? 'healed' : 'failed',
      finishedAt: this.now().toISOString(),
      outcome: summary
        ? summary
        : healed
          ? '修复会话正常结束，结论见该会话的会话报告'
          : `修复会话以 ${status} 结束，没有给出可用结论`,
    })
    if (!updated) return
    this.deps.emit({ type: 'self-heal.changed', record: updated })
    log({
      area: 'self-heal',
      event: 'settled',
      detail: {
        status: updated.status,
        workspace: updated.workspace,
        outcome: (updated.outcome ?? '').slice(0, 160),
      },
    })
  }

  /** 主进程启动后接上上一次没跑完的跟踪：重启不该让记录卡在「修复中」。 */
  async resume(): Promise<void> {
    for (const record of this.deps.store.selfHealRecords()) {
      if (record.status === 'running' && record.healSessionId) {
        this.tracked.set(record.healSessionId, record.id)
      }
      if (record.status === 'pending') {
        // 重启后重新允许提醒（不是弹框）：pending 记录还在，面板里有入口，
        // 这里只负责把去重时间重置，让新失败还能再投一条通知。
        this.proposedAt.set(healFingerprint(record.workspacePath, record.error), this.now().getTime())
      }
    }
  }
}
