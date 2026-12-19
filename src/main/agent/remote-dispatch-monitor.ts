// 远程派单回执：派到另一台电脑上的任务跑完后，把结果作为一条消息送回专员。
//
// 本地派单由 runner 的收尾直接汇报（dispatch-monitor.ts）；远程会话跑在别人机上，
// 本机 runner 收不到它的收尾事件，所以这里在远程派单台账上轮询：对每条未回报的
// 远程派单问一次对端 `sessions.get`，按快照判定这条单的终态，把结论按同一份文案
// （dispatchReportMessage）交给宿主投回专员的工位会话，并写 reportedAt + 结算结论。
//
// 终态一共五种（与 `RemoteDispatchOutcome` 同一组值）：
//   completed  对端上一轮跑完（有回答，或 lastRunStatus=completed）
//   failed     对端上一轮失败 / 跑满步数
//   stopped    对端上一轮被取消或中断
//   lost       对端回包里已经没有这条会话（被删了），或明确回「会话不存在」
//   timeout    派单超过 REMOTE_DISPATCH_TIMEOUT_MS 还没有结论
//
// 判据是纯函数、请求与投递由宿主注入，单测可以直接喂一组会话快照断言。
import type { RemoteDispatchOutcome, RunStatus, SpecialistDispatch } from '../../shared/types'
import type { RemoteDispatchStatus } from '../store-schema'
import { DISPATCH_REPORT_ANSWER_CHARS, clipReportText } from './dispatch-monitor'

/** 远程派单多久还没有结论就按超时结算：24 小时。 */
export const REMOTE_DISPATCH_TIMEOUT_MS = 24 * 60 * 60 * 1000

const RUN_STATUSES: readonly RunStatus[] = [
  'running',
  'completed',
  'paused',
  'failed',
  'cancelled',
  'interrupted',
  'max_steps',
]

/** 对端会话此刻的样子：够判断「这一轮结束了没有」以及取回答。 */
export interface RemoteSessionProbe {
  /**
   * 对端还有这条会话。false = 会话被删了 / 这台机器上没有它
   * （`sessions.get` 回包里没有 session，或对端直接报「会话不存在」）。
   */
  exists: boolean
  /** 对端正在跑这条会话（或有一轮在跑）。 */
  running: boolean
  /** 对端队列里还有待跑的消息。 */
  queued: boolean
  /** 会话停着等用户（暂停不算结束）。 */
  paused: boolean
  /** 对端记录的上一轮运行状态；缺失或脏值不写这个字段。 */
  lastRunStatus?: RunStatus
  /** 这一轮已经出了回答：不在跑、队列空、最后一条 assistant 在最后一次 user 之后。 */
  answered: boolean
  /** 回答正文（可能为空串）。 */
  answer: string
  /** 会话标题，回执文案里用它代替派单目标名。 */
  title: string
}

/** 对端已经没有这条会话时的空快照：只有 exists=false 有意义。 */
function missingProbe(): RemoteSessionProbe {
  return {
    exists: false,
    running: false,
    queued: false,
    paused: false,
    answered: false,
    answer: '',
    title: '',
  }
}

/** 消息正文可能是字符串，也可能是多模态片段数组：只取文字部分。 */
function textOf(content: unknown): string {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  return content
    .map((part) => {
      if (typeof part === 'string') return part
      if (part && typeof part === 'object') {
        const text = (part as Record<string, unknown>)['text']
        return typeof text === 'string' ? text : ''
      }
      return ''
    })
    .join(' ')
    .trim()
}

/**
 * `sessions.get` 的回包 → 这一轮的完成情况。
 *
 * 「跑完了没有」不能只看 running：刚派出去时对端可能还在排队（队列非空），
 * 此时最后一条 assistant 还是上一轮的回答，照它汇报会把旧结果当成新回执。
 * 回包是对象但没有 `session`（或 `session` 不是对象）= 对端已经翻不到这条会话。
 */
export function parseRemoteSessionProbe(raw: unknown): RemoteSessionProbe | null {
  if (!raw || typeof raw !== 'object') return null
  const value = raw as Record<string, unknown>
  const session = value['session']
  if (!session || typeof session !== 'object') return missingProbe()
  const sessionRecord = session as Record<string, unknown>
  const running = sessionRecord['running'] === true || value['activeRun'] != null
  const queueCount =
    typeof sessionRecord['queueCount'] === 'number'
      ? sessionRecord['queueCount']
      : Array.isArray(sessionRecord['queue'])
        ? sessionRecord['queue'].length
        : 0
  const lastRaw = sessionRecord['lastRunStatus']
  const lastRunStatus =
    typeof lastRaw === 'string' && (RUN_STATUSES as readonly string[]).includes(lastRaw)
      ? (lastRaw as RunStatus)
      : undefined
  const paused = sessionRecord['paused'] === true || lastRunStatus === 'paused'
  const messages = Array.isArray(sessionRecord['messages']) ? sessionRecord['messages'] : []
  let lastUser = -1
  let lastAssistant = -1
  let answer = ''
  messages.forEach((item, index) => {
    if (!item || typeof item !== 'object') return
    const message = item as Record<string, unknown>
    const role = message['role']
    if (role === 'user') {
      lastUser = index
      return
    }
    if (role !== 'assistant') return
    const text = textOf(message['content'])
    if (!text) return
    lastAssistant = index
    answer = text
  })
  return {
    exists: true,
    running,
    queued: queueCount > 0,
    paused,
    ...(lastRunStatus ? { lastRunStatus } : {}),
    answered: !running && queueCount === 0 && lastUser >= 0 && lastAssistant > lastUser,
    answer,
    title: typeof sessionRecord['title'] === 'string' ? sessionRecord['title'] : '',
  }
}

/** 对端把「会话不存在」当错误回过来时，它也等于这条会话丢了（不是暂时没应答）。 */
export function isRemoteSessionMissing(error: unknown): boolean {
  const message =
    error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  return /会话不存在|session\s+not\s+found|unknown\s+session/i.test(message)
}

/** 单看快照本身能定下来的终态；还在跑/排队/暂停/没结论时返回 null。 */
function terminalOutcome(probe: RemoteSessionProbe): RemoteDispatchOutcome | null {
  if (probe.running || probe.queued || probe.paused) return null
  switch (probe.lastRunStatus) {
    case 'completed':
      return 'completed'
    case 'failed':
    case 'max_steps':
      return 'failed'
    case 'cancelled':
    case 'interrupted':
      return 'stopped'
    default:
      break
  }
  return probe.answered ? 'completed' : null
}

/**
 * 对端快照 → 这条远程派单的终态；还不能结算就返回 null（下一轮再查）。
 *
 * 顺序：会话没了 → lost；快照给了结论直接映射；否则看从 createdAt 起是否已超过
 * 超时阈值（24 小时）——一直不停、一直暂停、或对方毫无回音的单子也要有个了结。
 */
export function settleRemoteDispatch(
  probe: RemoteSessionProbe,
  createdAt: string,
  now: number = Date.now(),
): RemoteDispatchOutcome | null {
  if (!probe.exists) return 'lost'
  const conclusion = terminalOutcome(probe)
  if (conclusion) return conclusion
  const started = Date.parse(createdAt)
  if (Number.isFinite(started) && now - started >= REMOTE_DISPATCH_TIMEOUT_MS) return 'timeout'
  return null
}

/** 非 completed 终态在回执里的简短结论（对端没有产出文字时给专员看）。 */
export function remoteOutcomeNote(outcome: RemoteDispatchOutcome): string {
  const hours = Math.round(REMOTE_DISPATCH_TIMEOUT_MS / 3_600_000)
  switch (outcome) {
    case 'failed':
      return '远程会话上一轮以失败结束，没有返回文字结论。'
    case 'stopped':
      return '远程会话这一轮被停止（取消或中断），没有产出结论。'
    case 'lost':
      return '远程会话在对方机器上已经不存在（可能被删除），结果无法取回。'
    case 'timeout':
      return `远程派单超过 ${hours} 小时没有结论，已按超时结算。`
    default:
      return ''
  }
}

/** 结算结论 → 「派给远程 Pilot」台账的状态（台账里「成功结束」叫 done）。 */
export function toRemoteDispatchStatus(outcome: RemoteDispatchOutcome): RemoteDispatchStatus {
  return outcome === 'completed' ? 'done' : outcome
}

/** 回投什么：只带专员看懂结论需要的字段。 */
export interface RemoteDispatchReport {
  outcome: RemoteDispatchOutcome
  answer: string
  sessionTitle: string
}

export interface RemoteDispatchWatcherDeps {
  /** 专员派单台账（含已回报的，watcher 自己筛）。 */
  dispatches: () => SpecialistDispatch[]
  /** 转发一次远程通道请求（`sessions.get`）。 */
  request: (hostId: string, method: string, params?: Record<string, unknown>) => Promise<unknown>
  /**
   * 把结果交给专员。返回 true 表示这条已经处理完（已投递，或没人可报已标掉），
   * 返回 false 表示这次没成（下一轮再试）。写 reportedAt 与结算结论由实现方负责。
   */
  deliver: (dispatch: SpecialistDispatch, report: RemoteDispatchReport) => Promise<boolean>
}

/** 只挑还没回报、不是排队项的远程派单。 */
export function pendingRemoteDispatches(
  dispatches: readonly SpecialistDispatch[],
): SpecialistDispatch[] {
  return dispatches.filter(
    (entry) =>
      (entry.hostId ?? '').trim() !== '' &&
      entry.pending !== true &&
      !entry.reportedAt &&
      entry.sessionId.trim() !== '',
  )
}

export class RemoteDispatchWatcher {
  /** 上一次 tick 还没回来时不叠下一次（定时器每 15 秒敲一次）。 */
  private ticking = false

  constructor(private readonly deps: RemoteDispatchWatcherDeps) {}

  /** 查一遍还没回报的远程派单；返回这一轮处理掉（投递或标掉）的条数。 */
  async tick(): Promise<number> {
    if (this.ticking) return 0
    const pending = pendingRemoteDispatches(this.deps.dispatches())
    if (pending.length === 0) return 0
    this.ticking = true
    let handled = 0
    try {
      for (const dispatch of pending) {
        let probe: RemoteSessionProbe | null = null
        try {
          probe = parseRemoteSessionProbe(
            await this.deps.request(dispatch.hostId, 'sessions.get', {
              sessionId: dispatch.sessionId,
            }),
          )
        } catch (error) {
          // 对端明确回「会话不存在」= 这条会话已经丢了，按 lost 结算；
          // 其它错误（断线、忙）才是下一轮再查、不改台账。
          if (isRemoteSessionMissing(error)) probe = missingProbe()
          else continue
        }
        if (!probe) continue
        const outcome = settleRemoteDispatch(probe, dispatch.createdAt)
        if (!outcome) continue
        const answer =
          outcome === 'completed'
            ? probe.answer
            : probe.answer || remoteOutcomeNote(outcome)
        const report: RemoteDispatchReport = {
          outcome,
          answer: clipReportText(answer, DISPATCH_REPORT_ANSWER_CHARS),
          sessionTitle: probe.title || dispatch.targetName,
        }
        const done = await this.deps.deliver(dispatch, report).catch(() => false)
        if (done) handled += 1
      }
    } finally {
      this.ticking = false
    }
    return handled
  }
}
