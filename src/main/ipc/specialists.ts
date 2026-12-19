// 专员面板与「独立工作台」的 IPC：桌面端、网页端与手机端都走这一份。
//
// 设计边界：这里只做参数整形与广播，真正的规则在 store（记录怎么读、怎么存）
// 与 agent/specialist-desk.ts（工作台怎么建、怎么抬档）。渲染层不直接碰磁盘，
// 也不自己推断「专员该落在哪个工作区」。
import type { IpcContext } from '../ipc-context'
import type {
  RunStatus,
  SpecialistDesk,
  SpecialistDispatch,
  SpecialistDispatchInput,
  SpecialistDispatchState,
  SpecialistDispatchView,
  SpecialistInput,
  SpecialistsSnapshot,
} from '../../shared/types'
import { ensureSpecialistDesk, openSpecialistDesk } from '../agent/specialist-desk'
import { seatCapacity } from '../agent/specialist-seat'

// 渲染层通过 `window.pilot.specialists()` 拿同一份形状，所以类型放在 shared，
// 这里再导出一次，主进程内部与测试仍能从 IPC 模块导入。
export type { SpecialistsSnapshot }

/**
 * 派单记录 + 现在跑得怎么样。
 *
 * 状态不存盘，每次读取现算：`store.isRunning` 是内存里的真实忙闲，
 * 而会话落点里拿得到暂停与上一次跑的结果。远程派单只看得到「已经派出去了」——
 * 那条会话在另一台机器上，本机不替它猜状态。
 *
 * 导出是为了让测试能直接断言状态映射（五种状态各一遍）：这段推演是看板上
 * 唯一会「说错话」的地方，靠 IPC 端到端测它太重。
 */
export function dispatchViews(ctx: IpcContext, specialistId?: string): SpecialistDispatchView[] {
  return ctx.store
    .specialistDispatches(specialistId)
    .map((dispatch) => resolveDispatchView(dispatch, ctx.store))
}

/** 状态推演只用到会话的两件事：是不是正在跑，以及那条会话本身的停/果。 */
export interface DispatchProbe {
  isRunning(sessionId: string): boolean
  session(sessionId: string): DispatchSessionProbe | null | undefined
}

interface DispatchSessionProbe {
  id: string
  title: string
  paused: boolean
  lastRunStatus?: RunStatus
}

/**
 * 一条派单记录此刻是什么状态（看板上那一行的颜色与文字）。
 *
 * 判定顺序有讲究：正在跑优先于一切（刚失败了一次但这一轮已经在跑，用户要看的是
 * 在跑）；其次是暂停（停着等用户，不当成「已完成」）；再看上一轮结果；都不是
 * 就是 idle（派过去了但还没开跑）。远程派单连会话都不在本机，直接 remote。
 *
 * 排队中的派单必须第一个判：它故意没有落点会话（槽位不足时不去选工作区、不建会话），
 * 往下走会被当成 `missing`，看板上会写「会话已删除」——那是一条正常在队里的指令，
 * 把它报成事故会让用户以为任务丢了。
 */
export function resolveDispatchView(
  dispatch: SpecialistDispatch,
  probe: DispatchProbe,
): SpecialistDispatchView {
  if (dispatch.pending === true) return { ...dispatch, state: 'queued', sessionTitle: '' }
  if (dispatch.hostId) {
    // 远程派单看持久化的结算结论（见 RemoteDispatchOutcome）：没结算 = 远程执行中。
    const remote: SpecialistDispatchState =
      dispatch.remoteOutcome === 'completed'
        ? 'done'
        : dispatch.remoteOutcome === 'failed'
          ? 'failed'
          : dispatch.remoteOutcome === 'stopped'
            ? 'stopped'
            : dispatch.remoteOutcome === 'lost'
              ? 'lost'
              : dispatch.remoteOutcome === 'timeout'
                ? 'timeout'
                : 'remote'
    return { ...dispatch, state: remote, sessionTitle: '' }
  }
  const session = probe.session(dispatch.sessionId)
  if (!session) return { ...dispatch, state: 'missing', sessionTitle: '' }
  const state: SpecialistDispatchState = probe.isRunning(session.id)
    ? 'running'
    : session.paused
      ? 'paused'
      : session.lastRunStatus === 'failed'
        ? 'failed'
        : session.lastRunStatus === 'completed'
          ? 'done'
          : 'idle'
  return { ...dispatch, state, sessionTitle: session.title }
}

function snapshot(ctx: IpcContext): SpecialistsSnapshot {
  const specialists = ctx.store.specialists()
  const desks: SpecialistsSnapshot['desks'] = []
  for (const specialist of specialists) {
    if (!specialist.sessionId) continue
    const session = ctx.store.session(specialist.sessionId)
    if (!session) continue
    desks.push({
      specialistId: specialist.id,
      sessionId: session.id,
      workspacePath: session.workspacePath,
    })
  }
  return { specialists, desks }
}

export function registerSpecialistIpc(ctx: IpcContext): void {
  ctx.handle('pilot:specialists-list', () => snapshot(ctx))

  ctx.handle('pilot:specialist-save', async (input: SpecialistInput) => {
    const saved = await ctx.store.saveSpecialist(input)
    // 创建即工作台：用户建专员就是为了马上能对话，不该再让他手动点一次
    // 「建工作台」。ensureSpecialistDesk 是幂等的：编辑已有专员（已有会话）
    // 时它只把「受托伙伴」抬到全部自动，不会多建一条空会话。
    let deskWorkspace = saved.primaryRoot
    if (!saved.sessionId) {
      try {
        const desk = await ensureSpecialistDesk(ctx.store, saved)
        deskWorkspace = desk.workspacePath
        ctx.broadcast({ type: 'session.changed', sessionId: desk.sessionId })
      } catch {
        // 应用里还没打开过任何工作区时建不出来：记录照样保存，等用户打开一个
        // 工作区后再点「进入工作台」，那条路径同样会走 ensureSpecialistDesk。
      }
    }
    // 侧栏的会话组要看得到「这是某个专员的工作台」，列表一起刷。主仓库可以留空
    // （无归属的全能员工），这时用工作台会话所在的工作区，不广播一个空路径。
    const workspacePath =
      deskWorkspace || (saved.sessionId ? ctx.store.session(saved.sessionId)?.workspacePath ?? '' : '')
    if (workspacePath) ctx.broadcast({ type: 'sessions.changed', workspacePath })
    return snapshot(ctx)
  })

  ctx.handle('pilot:specialist-remove', async (id: string) => {
    const before = ctx.store.specialists().find((entry) => entry.id === id)
    await ctx.store.removeSpecialist(id)
    const workspacePath =
      before?.primaryRoot ||
      (before?.sessionId ? ctx.store.session(before.sessionId)?.workspacePath ?? '' : '')
    if (workspacePath) ctx.broadcast({ type: 'sessions.changed', workspacePath })
    return snapshot(ctx)
  })

  /**
   * 打开（必要时建出）某个专员的工作台。返回 workspacePath + sessionId：
   * 渲染层据此切工作区、切会话，与「任务资源里点开一个会话」走同一条路。
   */
  ctx.handle('pilot:specialist-desk', async (id: string): Promise<SpecialistDesk> => {
    const desk = await openSpecialistDesk(ctx.store, id)
    ctx.broadcast({ type: 'sessions.changed', workspacePath: desk.workspacePath })
    return desk
  })

  /** 把某个专员挂到指定会话上（或传空串解绑）。 */
  ctx.handle('pilot:specialist-bind', async (id: string, sessionId: string) => {
    const bound = await ctx.store.bindSpecialist(id, sessionId)
    ctx.broadcast({ type: 'session.changed', sessionId: bound.sessionId })
    return snapshot(ctx)
  })

  /**
   * 派单历史：工作台派完后写、对话旁的看板读。
   *
   * 只存「谁派了什么到哪条会话」，运行状态不在这里——那条会话自己知道，
   * 看板拿 sessionId 去查，所以这里没有 update 接口，也没有轮询写回。
   */
  ctx.handle('pilot:specialist-dispatches', (specialistId?: string) =>
    dispatchViews(ctx, specialistId),
  )

  /**
   * 余量：上限 / 在跑 / 排队 / 余量。
   *
   * 判据不在这里重写：`seatCapacity` 就是工具层与派单排队看的那一份，
   * 右栏工作台只是把它显示出来。专员的余地每一刻都在变，所以不存盘、
   * 也不给渲染层自己算——两处算法迟早会跑偏。
   */
  ctx.handle('pilot:specialist-capacity', (specialistId: string) => {
    const specialist = ctx.store.specialist(specialistId)
    return specialist ? seatCapacity(ctx.store, specialist) : null
  })

  ctx.handle('pilot:specialist-dispatch-record', async (input: SpecialistDispatchInput) => {
    await ctx.store.recordSpecialistDispatch(input)
    ctx.broadcast({ type: 'specialists.changed', specialistId: input.specialistId })
    return dispatchViews(ctx, input.specialistId)
  })

  ctx.handle('pilot:specialist-dispatch-remove', async (id: string, specialistId?: string) => {
    await ctx.store.removeSpecialistDispatch(id)
    ctx.broadcast({ type: 'specialists.changed', specialistId })
    return dispatchViews(ctx, specialistId)
  })

  ctx.handle('pilot:specialist-dispatch-clear', async (specialistId: string) => {
    await ctx.store.clearSpecialistDispatches(specialistId)
    ctx.broadcast({ type: 'specialists.changed', specialistId })
    return dispatchViews(ctx, specialistId)
  })

  // 取消：停掉落点会话当前这一轮，并把记录标成已回报。工位会话是控制面，
  // 停手后看板不应该再把它当「还在跑」。
  ctx.handle('pilot:specialist-dispatch-cancel', async (id: string, specialistId?: string) => {
    const dispatch = ctx.store.specialistDispatches().find((entry) => entry.id === id)
    if (!dispatch) throw new Error('派单记录不存在，可能已被清理')
    if (dispatch.hostId) throw new Error('远程派单请在对应的主机上停止')
    if (dispatch.pending !== true && dispatch.sessionId && ctx.runner.isRunning(dispatch.sessionId)) {
      await ctx.runner.cancelRun(dispatch.sessionId)
    }
    await ctx.store.cancelSpecialistDispatch(id)
    const owner = specialistId ?? dispatch.specialistId
    ctx.broadcast({ type: 'specialists.changed', specialistId: owner })
    return dispatchViews(ctx, owner)
  })

  // 重派：按原内容与专员重新登记一条，投到原落点；原落点已删或落在工位会话时，
  // 改投该专员工位所在工作区的一条普通会话（没有就新建）。
  ctx.handle('pilot:specialist-dispatch-redispatch', async (id: string, specialistId?: string) => {
    const source = ctx.store.specialistDispatches().find((entry) => entry.id === id)
    if (!source) throw new Error('派单记录不存在，可能已被清理')
    if (source.hostId) throw new Error('远程派单请在对应的主机上重新派发')
    const target = await resolveRedispatchTarget(ctx, source)
    await ctx.store.redispatchSpecialistDispatch(source.id, target)
    const owner = specialistId ?? source.specialistId
    ctx.broadcast({ type: 'specialists.changed', specialistId: owner })
    ctx.broadcast({ type: 'sessions.changed', workspacePath: target.workspacePath })
    await ctx.runner.sendMessage(target.sessionId, source.content, 'queue')
    return dispatchViews(ctx, owner)
  })

  // 清理：删掉落点会话已不存在的遗留记录，以及已回报超过 7 天的旧记录。
  ctx.handle('pilot:specialist-dispatch-cleanup', async (specialistId?: string) => {
    await ctx.store.cleanupSpecialistDispatches(specialistId)
    ctx.broadcast({ type: 'specialists.changed', specialistId })
    return dispatchViews(ctx, specialistId)
  })
}

/** 重派落到哪条会话：原落点还能接活就用它，否则用专员工作区里的普通会话。 */
export interface RedispatchTarget {
  sessionId: string
  workspacePath: string
  targetName: string
}

/**
 * 给一次重派选落点会话。
 *
 * 工位会话与评审会话都不能当落点：前者是控制面（塞进去会把对话堵住），
 * 后者只读代码。原落点两者皆是、或已被删除时，先在该专员工作区找一条已有
 * 的普通会话，没有就新建一条挂在上班。
 */
export async function resolveRedispatchTarget(
  ctx: Pick<IpcContext, 'store'>,
  source: SpecialistDispatch,
): Promise<RedispatchTarget> {
  const store = ctx.store
  const deskSessions = new Set(
    store
      .specialists()
      .map((entry) => entry.sessionId)
      .filter((id) => id !== ''),
  )
  const usable = (id: string): boolean => {
    const session = store.session(id)
    return Boolean(session) && session!.kind !== 'review' && !deskSessions.has(id)
  }
  const original = store.session(source.sessionId)
  if (original && usable(source.sessionId)) {
    return {
      sessionId: original.id,
      workspacePath: original.workspacePath,
      targetName: source.targetName || original.title,
    }
  }
  const owner = store.specialist(source.specialistId)
  const deskSession = owner?.sessionId ? store.session(owner.sessionId) : null
  const workspacePath = deskSession?.workspacePath || source.workspacePath || ''
  if (!workspacePath) throw new Error('该专员没有可用的工作区，无法重派')
  const existing = store.sessions(workspacePath).find((session) => usable(session.id))
  if (existing) {
    return {
      sessionId: existing.id,
      workspacePath,
      targetName: source.targetName || existing.title,
    }
  }
  const title = source.content.split('\n')[0]?.trim().slice(0, 60) || source.targetName || '重派任务'
  const created = await store.createSession(workspacePath, { title })
  return {
    sessionId: created.id,
    workspacePath: created.workspacePath,
    targetName: source.targetName || created.title,
  }
}
