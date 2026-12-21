// 远程派活：本地忙不过来时，把一段任务交给已被这台电脑控制的另一台 Pilot。
//
// 这个文件只做判断，不发任何网络请求：谁在线、谁的会话最像这件事、本地到底
// 忙不忙、对端还有多少力气，都是纯函数，测试里喂一组候选就能验。真正把一句话
// 发进远程会话的是 `tools/remote.ts`，它拿这里的结论去调宿主注入的
// `remotePilots`。
//
// 判定口径刻意保守：
// - 「忙」要求同时跑着 3 个以上会话、或已排着 3 条以上消息。单开会话就算忙，
//   会让每个会话都把自己的活推给别人。
// - 只挑 `online` 的主机。`idle` 表示还没连接，派过去只会等到超时。
// - 打平不换机器：保持登记顺序，取第一台。换机器等于换工作区，用户看不出为什么。
// - 资源上报只降权、不否绝：一台报「忙」但没人可派的机器，接了也比死在本地好；
//   一份过了 5 分钟的快照不参与打分，旧数字不该改变今天的决定。
import type { RemoteHostLoad } from '../../shared/types'
import { hostPressure } from '../../shared/remote-load'
import {
  hostFit,
  hostProfileOf,
  taskHostDemand,
  type HostProfileFields,
} from '../../shared/host-profile'

// 资源阈值与判定只有一份，放在 shared：界面也要用它显示「忙 / 空闲」。
export {
  describeHostLoad,
  hostLoadTrusted,
  hostPressure,
  REMOTE_BUSY_ACTIVE_RUNS,
  REMOTE_BUSY_QUEUED_MESSAGES,
  REMOTE_CRITICAL_CPU_PERCENT,
  REMOTE_FULL_DISK_RATIO,
  REMOTE_HOT_CPU_PERCENT,
  REMOTE_LOAD_STALE_MS,
  REMOTE_OVERLOADED_ACTIVE_RUNS,
  REMOTE_OVERLOADED_QUEUED_MESSAGES,
  REMOTE_TIGHT_MEMORY_RATIO,
} from '../../shared/remote-load'
export type { HostPressure } from '../../shared/remote-load'

/** 一台受控远程 Pilot 的最小描述，够判断「能不能派、派给谁」。 */
export interface RemoteHostDescriptor {
  id: string
  name: string
  /** 与 `RemoteHostView.state` 同义：只有 online 能接活。 */
  state: 'idle' | 'connecting' | 'online' | 'error'
  /** desktop = 有界面的那台；cli = `pilot serve` 常驻节点，更适合挂长任务。 */
  kind: 'desktop' | 'cli'
  error?: string
  /**
   * 最近一次 `system.load` 查询失败的原因（socket 还连着时会一直记着）。
   * 有它说明 `load` 可能是上一次成功拿到的数字，调度不能把它当现状。
   */
  loadError?: string
  /** 对端自报的资源；旧版本对端或还没上报过时为空。 */
  load?: RemoteHostLoad
}

/** 本机的压力：同时跑着的会话数与排在它们后面的消息数。 */
export interface LocalLoad {
  activeRuns: number
  queuedMessages: number
}

/** 选中一台远程主机的结果：带上是哪条规则选的，日志与回执都能引用。 */
export interface RemotePick {
  host: RemoteHostDescriptor
  score: number
  why: string
}

/** 同时跑着的会话达到这个数就认为本地有排队压力。 */
export const BUSY_ACTIVE_RUNS = 3

/** 正在跑的会话里排着的消息达到这个数也算忙。 */
export const BUSY_QUEUED_MESSAGES = 3

/** 本地是否忙到适合把可以并行的事交出去。 */
export function isLocalBusy(load: LocalLoad): boolean {
  return load.activeRuns >= BUSY_ACTIVE_RUNS || load.queuedMessages >= BUSY_QUEUED_MESSAGES
}

/** 给模型/日志看的一行负载描述：结论在前，数字在后。 */
export function describeLocalLoad(load: LocalLoad): string {
  const verdict = isLocalBusy(load) ? '忙（可以并行的事适合交出去）' : '不忙'
  return `本地${verdict}：同时运行 ${load.activeRuns} 个会话，排队 ${load.queuedMessages} 条消息`
}

/**
 * 按「能不能接活 + 像不像这件事」给远程主机排序。
 *
 * 显式给 `hostId` 时只留那一台（哪怕它不在线，让调用方把「你指定的那台没连上」
 * 说清楚，而不是悄悄换一台）；否则只留 online 的主机。
 */
export function rankRemoteHosts(
  hosts: RemoteHostDescriptor[],
  options: { text?: string; hostId?: string; now?: number } = {},
): RemotePick[] {
  const wanted = (options.hostId ?? '').trim()
  const text = (options.text ?? '').toLowerCase()
  const now = options.now ?? Date.now()
  const demand = taskHostDemand(text)
  const picks: RemotePick[] = []

  for (const host of hosts) {
    if (wanted !== '' && host.id !== wanted) continue
    if (wanted === '' && host.state !== 'online') continue

    let score = 0
    const reasons: string[] = []
    if (wanted !== '' && host.id === wanted) {
      score += 100
      reasons.push('你指定的主机')
    }
    if (host.state === 'online') {
      score += 10
      reasons.push('在线')
    } else {
      // 指定了但没连上：分数压到最低，调用方会按「不可达」回退本地。
      score -= 100
      reasons.push(host.state === 'error' ? '上一条连接报错' : '还没连上')
    }
    const name = host.name.trim().toLowerCase()
    if (text !== '' && name !== '' && text.includes(name)) {
      score += 6
      reasons.push('名字出现在任务里')
    }
    if (host.kind === 'cli') {
      score += 1
      reasons.push('常驻节点')
    }
    // 资源上报只影响排序，不让一台机器出局：后者会让「全部很快」变成「哪台都不派」。
    const pressure = hostPressure(host.load, now)
    if (pressure.level === 'free') {
      score += 2
      reasons.push('空闲')
    } else if (pressure.level === 'busy') {
      score -= 4
      reasons.push(...pressure.notes)
    } else if (pressure.level === 'overloaded') {
      score -= 8
      reasons.push(`对方已经很忙（运行 ${host.load?.activeRuns ?? 0} 个会话、排队 ${host.load?.queuedMessages ?? 0} 条）`)
    } else {
      // 没上报 / 上报过期：不扣分但说清楚，让人知道这次是按「不知道」选的。
      reasons.push(pressure.notes[0] ?? '资源状态未知')
    }
    // 能力匹配：任务要 darwin/xcodebuild 时，有这套环境的机器排在前面。
    // 只影响排序，不让任何一台在线机器出局（用户仍可点名派给它）。
    const fit = hostFit(hostProfileOf(host.load), demand)
    if (fit.notes.length > 0) {
      score += fit.score
      reasons.push(...fit.notes)
    }
    picks.push({ host, score, why: reasons.join('、') })
  }

  // sort 在 V8 上是稳定的：同分保持登记顺序，不替用户换机器。
  return picks.sort((left, right) => right.score - left.score)
}

/** 挑一台；没有可派的就返回 null，让调用方留在本地自己干。 */
export function pickRemoteHost(
  hosts: RemoteHostDescriptor[],
  options: { text?: string; hostId?: string; now?: number } = {},
): RemotePick | null {
  const [first] = rankRemoteHosts(hosts, options)
  if (!first) return null
  // 指定了但连不上、或全部不达标时视为没有目标：派过去只会等到超时。
  if (first.host.state !== 'online') return null
  return first
}

/**
 * 本地不忙时仍值得换机的第二种理由：这件事本机做不了。
 *
 * `rankRemoteHosts` 的「能力匹配」只影响排序，前提是已经决定要派出（本地忙）。
 * 但「iOS 打包要找那台有 Xcode 的 mac」这种事，本机再不忙也做不了：本机画像对
 * 这件事的要求不符（`hostFit` 分数为负），而有一台在线主机比本机更匹配时，返回它；
 * 否则返回 null，调用方照旧留在本地。
 *
 * 先筛掉不比本机强的主机再排序：名字出现在任务里、或更空闲，都不是「换一台更
 * 能做事」的理由——换机器等于换工作区，用户看不出为什么。
 */
export function pickHostByCapability(
  hosts: RemoteHostDescriptor[],
  options: { text?: string; local?: HostProfileFields; now?: number } = {},
): RemotePick | null {
  const demand = taskHostDemand(options.text ?? '')
  if (demand.platforms.length === 0 && demand.tools.length === 0) return null
  const localFit = hostFit(options.local ?? {}, demand)
  // 本机画像未知时 hostFit 不扣分（score 0）：不知道它行不行，就没有理由说它不行。
  if (localFit.score >= 0) return null
  const candidates = hosts.filter(
    (host) =>
      host.state === 'online' && hostFit(hostProfileOf(host.load), demand).score > localFit.score,
  )
  if (candidates.length === 0) return null
  const [best] = rankRemoteHosts(candidates, {
    text: options.text,
    ...(options.now !== undefined ? { now: options.now } : {}),
  })
  if (!best || best.host.state !== 'online') return null
  const bestFit = hostFit(hostProfileOf(best.host.load), demand)
  return {
    host: best.host,
    score: best.score,
    why: `本机不适合（${localFit.notes.join('、')}），「${best.host.name}」更合适（${bestFit.notes.join('、')}）`,
  }
}
