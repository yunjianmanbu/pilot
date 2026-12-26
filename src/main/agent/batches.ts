/**
 * 分批任务的驱动器：一批跑完自动起下一批，不依赖用户点「继续」。
 *
 * 为什么要有它：59 页的原型按批次生成是 8-20 轮，如果每轮都要人点继续，
 * 「分批」就退化成「人工接力」，中途关窗、换会话、隔天回来都会断。这里的
 * 每个批次是一次独立运行（新的 run），跑完由本进程把下一批发进同一个会话，
 * 进度落在会话分片里，重启后仍在。
 *
 * 判据都在 shared/batches.ts 的纯函数里（结算、找下一批、算进度），
 * 本文件只负责副作用：写盘、发消息、广播。
 */
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { BatchItem, BatchPlan, BatchPlanInput, RunStatus } from '../../shared/types'
import {
  batchContextPreamble,
  batchDispatchTarget,
  batchHoldsQueue,
  batchManifestRelPath,
  batchOverwriteRejection,
  batchPlanManifest,
  batchPlanSettled,
  nextPendingBatch,
  resumeTarget,
  settleBatch,
  START_NOW_FALSE_NOTE,
  type BatchOutcome,
} from '../../shared/batches'
import type { Store } from '../store'

/** 一次远程派单的结果：没派出去时调用方退回本地，不把这一批丢掉。 */
export interface BatchRemoteDispatchResult {
  dispatched: boolean
  /** 远程主机上的会话 id（有则写回批次，后面的批次可复用）。 */
  remoteSessionId?: string
  /** 远程主机名，写进批次 note 方便人看。 */
  hostName?: string
  /** 没派出去的原因，退回本地时写进 note。 */
  reason?: string
}

/** 真正把指令变成一次运行的能力，由 AgentRunner 提供。 */
export interface BatchRunHost {
  isRunning(sessionId: string): boolean
  sendMessage(
    sessionId: string,
    content: string,
    delivery: 'queue' | 'insert',
  ): Promise<{ queued: boolean }>
  /** 续跑同一批：一轮把步数用完时，任务没做完而不是做坏了。 */
  continueRun(sessionId: string): Promise<{ queued: boolean }>
  /**
   * 把一批交给远程 Pilot 执行（宿主经 remote_pilot dispatch 同一条路发出）。
   * 缺失或返回 dispatched:false 时调度侧退回本地执行，并在 note 写明原因。
   */
  dispatchRemote?(item: BatchItem): Promise<BatchRemoteDispatchResult>
}

/**
 * 每一批最多自动续跑几次。
 *
 * 步数上限是「这一轮预算用完」，不是这一批做坏了：设置在 200 步时，一批两页
 * 必然踩到上限，如果一踩就判失败，十几批的计划会停在第一批，又回到人手接力。
 * 但也不能无限续——那等于绕开步数上限。三次约等于四倍预算，够了还做不完，
 * 说明这一批本身切得太大，交给用户重切。
 */
export const BATCH_BUDGET_RESUMES = 3

/** 宽严一致的映射：只有正常完成才算推进，其余都停下等人决定。 */
export function batchOutcomeOf(status: RunStatus): BatchOutcome {
  if (status === 'completed') return 'completed'
  if (status === 'max_steps') return 'max_steps'
  if (status === 'failed') return 'failed'
  if (status === 'paused') return 'paused'
  if (status === 'cancelled') return 'cancelled'
  return 'interrupted'
}

class BatchController {
  /**
   * 「刚发出去、还没等到 run.started」的批次。绑定的意义在结算：
   * 只有 runId 对得上的批次才会被这次运行改状态，用户手动聊一轮不会被
   * 当成「第 3 批做完了」。
   */
  private readonly armed = new Map<string, string>()
  /** 每一批已经自动续跑过几次，key 是 `会话:批次`。完成或跳过时清掉。 */
  private readonly budgetResumes = new Map<string, number>()

  constructor(
    private readonly store: Store,
    private readonly host: BatchRunHost,
    private readonly emit: (sessionId: string) => void,
  ) {}

  /** run 开始时调用：把刚发起的批次和这次运行绑在一起。 */
  async bind(sessionId: string, runId: string): Promise<void> {
    const batchId = this.armed.get(sessionId)
    if (!batchId) return
    this.armed.delete(sessionId)
    await this.store.updateBatch(sessionId, batchId, { runId, status: 'running' }).catch(() => undefined)
  }

  /**
   * 暂停后用户点「继续」：续跑发的是被中断那一批的指令，但新一轮带着新 runId。
   * armed 里没有东西、bind 绑不上；这一轮结束 settleBatch 也找不到 running 的
   * 批次，于是它只是单独跑了一轮，下一批永远不会自动起——整份计划就卡在暂停处。
   *
   * 这里把被中断退回 pending（仍带着旧 runId）的那一批认回来，挂到新 runId 上、
   * 状态回到 running：settle 随后认得出它，正常完成就照常推进下一批。
   * 只认「计划开着自动推进、没有失败批、当前没有批次在 running」的那一批。
   */
  async claimResume(sessionId: string, runId: string): Promise<BatchItem | null> {
    if (!runId) return null
    const plan = this.store.batches(sessionId)
    if (!plan || plan.autoAdvance === false) return null
    if (plan.items.some((item) => item.status === 'failed')) return null
    if (plan.items.some((item) => item.status === 'running')) return null
    const interrupted = plan.items.find((item) => item.status === 'pending' && Boolean(item.runId))
    if (!interrupted) return null
    const next = await this.store.updateBatch(sessionId, interrupted.id, {
      runId,
      status: 'running',
      note: '',
    })
    this.emit(sessionId)
    return next?.items.find((item) => item.id === interrupted.id) ?? null
  }

  /** 这次运行是不是计划里某一批（结算、推进、续跑都由本控制器负责）。 */
  owns(sessionId: string, runId: string): boolean {
    if (!runId) return false
    const plan = this.store.batches(sessionId)
    return plan?.items.some((item) => item.runId === runId) ?? false
  }

  /**
   * 会话刚派出去的批次还没绑上 runId（arm 到 bind 之间）。下一批那次运行开头要
   * 认得出它是这份计划自己的指令，而不是用户新开的活。
   */
  armedFor(sessionId: string): boolean {
    return this.armed.has(sessionId)
  }

  list(sessionId: string): BatchPlan | null {
    return this.store.batches(sessionId)
  }

  async save(sessionId: string, input: BatchPlanInput): Promise<BatchPlan | null> {
    if (input.append === true) {
      if (input.replace === true) {
        throw new Error('append=true and replace=true cannot be used together: append keeps the existing batches, replace throws them away. Pick one.')
      }
      const requested = Array.isArray(input.items) ? input.items.length : 0
      if (requested === 0 && input.startOnSettle !== undefined) {
        // 空 items 的 append 只改计划级标记（例如把 append 阶段误传的 startNow=false
        // 改回 true），不增删批次；没有计划时 patchBatchPlan 返回 null，不新建空计划。
        const patched = await this.store.patchBatchPlan(sessionId, {
          startOnSettle: input.startOnSettle,
          ...(input.autoAdvance === undefined ? {} : { autoAdvance: input.autoAdvance }),
        })
        if (patched) this.emit(sessionId)
        return patched
      }
      const appended = await this.store.appendBatches(sessionId, input)
      if (appended) {
        await this.writeManifest(sessionId, appended)
        this.emit(sessionId)
      }
      return appended
    }
    const before = this.store.batches(sessionId)
    // 全量替换会作废已完成与在跑的批次。判据在 batchOverwriteRejection 里，
    // 抛出而不是静默覆盖：模型会把拒绝理由当成工具结果看到，当场改口，
    // 而旧行为是回一句「Saved a batch plan with 3 batch(es)」把 26 批抹平。
    const rejection = batchOverwriteRejection(before, input.items, { replace: input.replace === true })
    if (rejection) throw new Error(rejection)
    // 交付里的这一批：要么已经 arm 但还没 bind（run 刚发起），要么已经 bind
    // 带上 runId 在跑。两者都要在重写后保住，否则「正在跑」这件事会从盘上消失。
    const armedId = this.armed.get(sessionId)
    const live = armedId
      ? before?.items.find((item) => item.id === armedId)
      : before?.items.find((item) => item.status === 'running' && Boolean(item.runId))
    this.armed.delete(sessionId)
    const plan = await this.store.setBatches(sessionId, input)
    // 整份计划落工作区一份可打开的清单（`.pilot/batches/<planId>.md`）。清单只含
    // 序号/标题/摘要/pages，与批次进度无关，所以立刻写即可；写盘失败不阻断建计划。
    await this.writeManifest(sessionId, plan)
    // setBatches 给每条都发新 id（全部 pending、无 runId）。运行途中调
    // plan_batches 重写计划时，那一批的 runId 就无处可依：面板会把在跑的批次
    // 显示成 pending，settle 里 settleBatch 也找不到归属——步数用完时连「同批
    // 续跑」都进不去，整份计划停在原地（jiangnanjinzu 会话 95dc14ab 的多批
    // 计划就这样一次都没推进）。把在跑的那一批搬到新计划的对应条目上：标题
    // 相同优先，否则按原序号，让「这一轮属于哪一批」跨重写不丢。
    if (!plan || !live) return plan
    const target =
      plan.items.find((item) => item.title === live.title) ??
      plan.items[(live.index ?? 1) - 1] ??
      plan.items[0]
    if (!target) return plan
    if (live.runId) {
      await this.store.updateBatch(sessionId, target.id, {
        runId: live.runId,
        status: 'running',
        ...(live.startedAt ? { startedAt: live.startedAt } : {}),
      })
      if (!before?.items.some((item) => item.status === 'running' && item.runId === live.runId)) {
        // 只 arm 过、还没 bind：新条目的 id 才是 bind 要找的那个。
        this.armed.set(sessionId, target.id)
      }
    } else {
      this.armed.set(sessionId, target.id)
    }
    this.emit(sessionId)
    return this.store.batches(sessionId)
  }

  /**
   * 把整份计划写成会话工作区里的清单文件。
   *
   * 路径从会话的 workspacePath 推导（不写死绝对路径），进不了 git（`.pilot/`
   * 属于工作区本地产物）。任何失败（没有工作区、目录不可写）都只返回 null，
   * 不能把「清没写成」变成「计划没建成」。
   */
  private async writeManifest(sessionId: string, plan: BatchPlan | null): Promise<string | null> {
    if (!plan || plan.items.length === 0) return null
    try {
      const workspacePath = this.store.session(sessionId)?.workspacePath
      if (!workspacePath) return null
      const rel = batchManifestRelPath(plan)
      const file = join(workspacePath, ...rel.split('/'))
      await mkdir(dirname(file), { recursive: true })
      await writeFile(file, batchPlanManifest(plan), 'utf8')
      return rel
    } catch {
      return null
    }
  }

  /**
   * 启动第一个 pending 批次。
   *
   * 会话正忙时拒绝启动而不是排队：批次状态一旦写成 running 就代表「有一个
   * 运行在替它干活」，排进队列的批次没有 runId 可绑，留在 running 只会让
   * 面板显示一个永远不动的幽灵批次。
   */
  async startNext(sessionId: string): Promise<BatchItem | null> {
    const plan = this.store.batches(sessionId)
    const item = nextPendingBatch(plan)
    if (!plan || !item) return null
    // 带 hostId 的批次不占本地会话：交给远程派单，不写 running、也不调本地 sendMessage。
    // 派不出去时 dispatchRemoteBatch 会在 note 里写明原因并返回 null，下面照常本地执行。
    if (batchDispatchTarget(item).remote) {
      const settled = await this.dispatchRemoteBatch(sessionId, plan, item)
      if (settled) return settled
    }
    if (this.host.isRunning(sessionId)) {
      await this.store.updateBatch(sessionId, item.id, {
        note: '这一轮还在跑，结束后再开始这一批',
      })
      this.emit(sessionId)
      return null
    }
    // 待起飞标记只在真的启动之后才清：会话还在跑时先清掉它，这一轮结束时
    // settle 读到的 startOnSettle 已经是 false，第一批就再也不会起飞。
    if (plan.startOnSettle) {
      await this.store.patchBatchPlan(sessionId, { startOnSettle: false })
    }
    // 先写盘再发消息：发出去就崩的情况下，重启后看到的是 pending 而不是
    // 「跑了两小时的假 running」。
    await this.store.updateBatch(sessionId, item.id, { status: 'running' })
    this.armed.set(sessionId, item.id)
    this.emit(sessionId)
    try {
      // 带上「第 N/共 M 批」的定位说明：批次是独立 run，不带这句它就不知道
      // 自己在一份多批计划里，会按「这个任务要拆批」再建一份计划把它覆盖掉。
      const result = await this.host.sendMessage(
        sessionId,
        batchContextPreamble(plan, item) + item.content,
        'queue',
      )
      if (result.queued) {
        this.armed.delete(sessionId)
        await this.store.updateBatch(sessionId, item.id, {
          status: 'pending',
          note: '这一批没能在空闲窗口起跑（消息进了队列），自动推进已停止；队列会先按顺序执行，之后可手点「开始下一批」重跑这一批',
        })
        // 自动推进必须在这里关掉，不能只留一句 note：这一批仍是 pending，
        // 排队任务就会被「链还没完」一直挡住，而批次自己又没有 run 会结束
        // 来再次触发推进——队列与批次一起饿死。关掉后面板上能看到自动推进
        // 已停，排队任务按顺序接手。
        await this.store.patchBatchPlan(sessionId, { autoAdvance: false })
        this.emit(sessionId)
        return null
      }
      return this.store.batches(sessionId)?.items.find((entry) => entry.id === item.id) ?? item
    } catch (error) {
      this.armed.delete(sessionId)
      await this.store.updateBatch(sessionId, item.id, {
        status: 'failed',
        finishedAt: new Date().toISOString(),
        note: `没能启动：${error instanceof Error ? error.message : String(error)}`,
      })
      this.emit(sessionId)
      return null
    }
  }

  /**
   * 远程批次：把指令交给那台远程 Pilot，成功后把这一批记为 done（已交付），
   * 再按与 settle 相同的口径推进下一批。
   *
   * 返回 null 表示远程没接住，调用方退回本地执行；它不会把批次留在半途。
   */
  private async dispatchRemoteBatch(
    sessionId: string,
    plan: BatchPlan,
    item: BatchItem,
  ): Promise<BatchItem | null> {
    const target = batchDispatchTarget(item)
    if (!target.remote || !target.hostId) return null
    const fallback = async (reason: string): Promise<null> => {
      await this.store.updateBatch(sessionId, item.id, {
        note: `远程主机 ${target.hostId} 暂不可用（${reason}），这一批退回本地执行`,
      })
      this.emit(sessionId)
      return null
    }
    if (!this.host.dispatchRemote) return fallback('当前宿主没有接入远程连接服务')
    let result: BatchRemoteDispatchResult
    try {
      // 发给对端的指令带普通批次定位文（第 N/M 批、不要重建计划），但去掉「交给远程
      // 主机执行」那条指引：对端自己就是执行方，再让它 dispatch 会遇到递归。
      result = await this.host.dispatchRemote({
        ...item,
        content:
          batchContextPreamble(plan, { ...item, hostId: undefined, sessionId: undefined }) +
          item.content,
      })
    } catch (error) {
      return fallback(error instanceof Error ? error.message : String(error))
    }
    if (!result.dispatched) return fallback(result.reason || '远程没有接单')
    if (plan.startOnSettle) {
      await this.store.patchBatchPlan(sessionId, { startOnSettle: false })
    }
    const at = new Date().toISOString()
    await this.store.updateBatch(sessionId, item.id, {
      status: 'done',
      startedAt: at,
      finishedAt: new Date().toISOString(),
      note: result.remoteSessionId
        ? `已交给远程 Pilot${result.hostName ? `「${result.hostName}」` : ` ${target.hostId} `}的会话 ${result.remoteSessionId} 执行`
        : `已交给远程 Pilot${result.hostName ? `「${result.hostName}」` : ` ${target.hostId}`} 执行`,
    })
    // 对端新建了会话时写回本批，后面的批次可以复用同一条远程会话。
    if (result.remoteSessionId && !item.sessionId) {
      const current = this.store.batches(sessionId)
      if (current) {
        await this.store.replaceBatches(sessionId, {
          ...current,
          items: current.items.map((entry) =>
            entry.id === item.id ? { ...entry, sessionId: result.remoteSessionId } : entry,
          ),
        })
      }
    }
    this.budgetResumes.delete(`${sessionId}:${item.id}`)
    this.emit(sessionId)
    await this.advance(sessionId)
    return this.store.batches(sessionId)?.items.find((entry) => entry.id === item.id) ?? item
  }

  /**
   * 结算/派单之后按计划推进下一批：自动推进开着、计划没完、会话没暂停才继续。
   */
  private async advance(sessionId: string): Promise<void> {
    const current = this.store.batches(sessionId)
    if (!current) return
    if (current.startOnSettle) {
      await this.store.patchBatchPlan(sessionId, { startOnSettle: false })
      this.emit(sessionId)
    }
    if (!current.autoAdvance || batchPlanSettled(current)) return
    if (this.store.session(sessionId)?.paused) return
    await this.startNext(sessionId)
  }

  /**
   * 运行结束时结算并决定是否推进。
   *
   * 只有「正常完成 + 计划开了自动推进 + 会话没被暂停」才起下一批；
   * 失败与步数上限一律停在这里，因为下一批很可能重复同一类错误。
   */
  async settle(sessionId: string, runId: string, status: RunStatus): Promise<void> {
    this.armed.delete(sessionId)
    const plan = this.store.batches(sessionId)
    if (!plan) return
    const outcome = batchOutcomeOf(status)
    // 步数用完先续跑同一批（有上限），续不上才按失败结算。判据与理由见
    // BATCH_BUDGET_RESUMES：不这么做，200 步的设置会让第一批就停住。
    if (outcome === 'max_steps') {
      const owner = plan.items.find((item) => item.runId === runId && item.status === 'running')
      if (owner) {
        const key = `${sessionId}:${owner.id}`
        const used = this.budgetResumes.get(key) ?? 0
        if (used < BATCH_BUDGET_RESUMES) {
          this.budgetResumes.set(key, used + 1)
          await this.store.updateBatch(sessionId, owner.id, {
            note: `这一轮步数用完了，已自动续跑同一批（第 ${used + 1}/${BATCH_BUDGET_RESUMES} 次）`,
          })
          // 续跑也是一次新运行：重新 arm，让 bind 把新 runId 记到这一批上。
          this.armed.set(sessionId, owner.id)
          this.emit(sessionId)
          try {
            await this.host.continueRun(sessionId)
            return
          } catch {
            // 续跑没能起来（例如续跑入口已被关掉）：退回按失败结算。
            this.armed.delete(sessionId)
          }
        }
      }
    }
    const result = settleBatch(plan, runId, outcome, new Date().toISOString())
    if (result.changed) {
      await this.store.replaceBatches(sessionId, result.plan)
      if (result.settled && result.settled.status !== 'running') {
        this.budgetResumes.delete(`${sessionId}:${result.settled.id}`)
      }
      this.emit(sessionId)
      // 失败与步数上限停在这一批：下一批很可能重复同一类错误。
      if (result.settled?.status !== 'done') return
    } else if (!(plan.startOnSettle === true && outcome === 'completed')) {
      // 这一轮不属于任何批次。只有「计划刚建好、本轮正常结束」才顺带起飞，
      // 否则用户随手聊一轮也会把整份计划推起来。
      //
      // 但「刚建好却永远不会起飞」不能静默：plan_batches 传 startNow=false 时
      // 计划就停在这个状态（内存实测 3 批全 pending、无 runId、note 为空），
      // 面板上看不出是等人点还是坏了。这里只补一条说明，不改批次状态。
      const fresh = plan.items.every((item) => item.status === 'pending' && !item.runId)
      const first = plan.items[0]
      if (fresh && first && plan.autoAdvance !== false && !first.note) {
        await this.store.updateBatch(sessionId, first.id, { note: START_NOW_FALSE_NOTE })
        this.emit(sessionId)
      }
      return
    }
    await this.advance(sessionId)
  }

  /**
   * 重启后接上跑到一半的计划（宿主启动时调用一次）。
   *
   * 没有这一步，进程一退，running 归回 pending，计划就停在「等待点开始」上：
   * 十几批的计划要人守十几轮，分批等于退回人工接力。判据在 resumeTarget 里，
   * 这里只补一句「这批是自动接上的」让人看得出进度没有丢。
   */
  async resume(sessionId: string): Promise<BatchItem | null> {
    const plan = this.store.batches(sessionId)
    const item = resumeTarget(plan, {
      paused: this.store.session(sessionId)?.paused === true,
      running: this.host.isRunning(sessionId),
    })
    if (!item || !plan) return null
    // 一批都没跑过就退出的计划，说明待起飞标记在「会话还忙」时被吃掉了；
    // 文案要说清楚是「标记丢了被接上」，不然面板上看起来像上次跑到一半。
    const neverStarted = plan.items.every((entry) => !entry.runId && entry.status === 'pending')
    await this.store.updateBatch(sessionId, item.id, {
      note: neverStarted
        ? '这份计划一批都没跑过（待起飞标记在会话忙时被清掉了），已自动接上第一批'
        : '上次退出时这一批还没跑完，已自动接上',
    })
    this.emit(sessionId)
    return this.startNext(sessionId)
  }

  /**
   * 排队任务要不要给这一会话的分批链让行。
   *
   * armed 只有控制器自己知道：批次已经发出去、run 还没 bind 的那一瞬，盘上那
   * 一条可能还是 pending，只看计划会被当成「链没在动」而把队列放上来。
   */
  holdsQueue(sessionId: string, paused: boolean): boolean {
    return batchHoldsQueue(this.store.batches(sessionId), {
      paused,
      armed: this.armed.has(sessionId),
    })
  }

  /** 重试某一批：回到 pending，立刻启动（前面的 pending 仍是先跑）。 */
  async retry(sessionId: string, batchId: string): Promise<BatchItem | null> {
    const plan = this.store.batches(sessionId)
    const item = plan?.items.find((entry) => entry.id === batchId)
    if (!plan || !item) return null
    const next: BatchPlan = {
      ...plan,
      items: plan.items.map((entry) =>
        entry.id === batchId
          ? { ...entry, status: 'pending', note: undefined, finishedAt: undefined }
          : entry,
      ),
    }
    await this.store.replaceBatches(sessionId, next)
    this.emit(sessionId)
    return this.startNext(sessionId)
  }

  async skip(sessionId: string, batchId: string): Promise<BatchPlan | null> {
    const plan = this.store.batches(sessionId)
    if (!plan || !plan.items.some((entry) => entry.id === batchId)) return plan ?? null
    const next: BatchPlan = {
      ...plan,
      items: plan.items.map((entry) =>
        entry.id === batchId
          ? { ...entry, status: 'skipped', note: '已跳过', finishedAt: new Date().toISOString() }
          : entry,
      ),
    }
    const saved = await this.store.replaceBatches(sessionId, next)
    this.emit(sessionId)
    return saved
  }

  /** 停止自动推进；正在跑的那一轮不打断，跑完就停在这里。 */
  async stop(sessionId: string): Promise<BatchPlan | null> {
    const plan = await this.store.patchBatchPlan(sessionId, { autoAdvance: false })
    this.emit(sessionId)
    return plan
  }

  async setAutoAdvance(sessionId: string, autoAdvance: boolean): Promise<BatchPlan | null> {
    const plan = await this.store.patchBatchPlan(sessionId, { autoAdvance })
    this.emit(sessionId)
    return plan
  }

  async clear(sessionId: string): Promise<void> {
    this.armed.delete(sessionId)
    await this.store.clearBatches(sessionId)
    this.emit(sessionId)
  }

  /**
   * 新指令开了新回合：上一回合留下的分批计划不再属于当前这一轮。
   *
   * 先把终态挂到上一轮的结果消息上（与链自己停住时同一处、同一格式，历史里仍
   * 看得到停在第几批；那条消息已经挂过就不重复写），再从会话上清掉——面板与
   * 手机端只跟着创建它的那条指令显示。
   */
  async archive(sessionId: string): Promise<void> {
    const plan = this.store.batches(sessionId)
    if (!plan) return
    const messages = this.store.session(sessionId)?.messages ?? []
    const lastAnswer = [...messages]
      .reverse()
      .find((message) => message.role === 'assistant' && message.content.trim() !== '')
    if (lastAnswer) {
      await this.store
        .attachBatchesToMessage(sessionId, lastAnswer.id, plan)
        .catch(() => undefined)
    }
    this.armed.delete(sessionId)
    await this.store.clearBatches(sessionId)
    this.emit(sessionId)
  }
}

export { BatchController }
