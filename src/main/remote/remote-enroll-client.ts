/**
 * CLI 被控端登记：`pilot remote enroll <登记码>`。
 *
 * ## 为什么被控端要自己出一张接入码
 *
 * 客户端被控端前面坐着人，控制端点「配对」时过去点一下允许就行。`pilot serve`
 * 前面没有人，所以方向反过来（协议见 `companion/handlers/enroll.ts`）：
 *
 * 1. 被控端（这里）为**自己**出一张一次性接入码——`autoApprove`，因为真正的
 *    批准动作发生在控制端那一侧，没有第二个人可点；
 * 2. 用控制端的登记码连过去，调 `remote.enroll` 把这张接入码交上去；
 * 3. 控制端的人批准后，控制端用这张接入码反连回来完成配对并落库。
 *
 * 之后被控端不需要再做任何事：它就是 `pilot serve` 本身，控制端下发的每条
 * 指令都走已经存在的加密通道。
 *
 * ## 安全边界
 *
 * - 登记码是 `enrollOnly` 的，这条连接只换得到「提交节点登记」一项能力；
 * - 我们出的接入码只能**用一次**（配对成功即 `consumeOffer`）且 12 分钟过期，
 *   所以它只该发给正在等它的那台控制端；
 * - 全程 fail-closed：控制端拒绝、超时、连不上，都返回明确的 `approved:false`，
 *   由调用方决定是否退出。
 */
import type { CompanionPairing } from '../../shared/types'
import { ENROLL_NODE_LINK_TTL_MS } from '../companion/constants'
import { randomSecret } from '../companion/crypto'
import { ENROLL_ASK_TTL_MS } from '../companion/handlers/enroll'
import { pairRemoteDesktop, RemotePilotLink } from './remote-client'
import { parseRemotePairingText } from './remote-pairing'

/** 被控端 host 只需要提供「给自己出码」这一项能力。 */
export interface EnrollHost {
  buildPairingOffer(
    autoApprove: boolean,
    enrollOnly?: boolean,
    ttlMs?: number,
  ): Promise<CompanionPairing>
}

export interface EnrollNodeOptions {
  /** 控制端生成的登记码，`pilot://pair#p=…`。 */
  invite: string
  /**
   * 本机自报的形态。控制端只把它显示成标签（「命令行节点」/「桌面端」），
   * 但两种形态走的是同一条 `remote.enroll`：客户端也可以主动要求被控。
   */
  kind?: 'desktop' | 'cli'
  /** 本机在控制端列表里显示的名字；不给时按形态取默认名。 */
  name?: string
  /**
   * 取消等待（界面上点「取消」）。控制端那边无法撤回一条已经提交的登记，
   * 但本机会立刻断开连接，不再占着一条等待十回合的长连接。
   */
  signal?: AbortSignal
  /**
   * 等控制端裁决的上限。默认比控制端自己的等待上限多 30 秒，这样先退出的
   * 是控制端那侧的超时，被控端拿到的是它给出的原因，而不是自己先掐断。
   */
  timeoutMs?: number
  /** 进度回调，CLI 直接写终端，测试里可忽略。 */
  onNote?: (text: string) => void
}

export interface EnrollNodeResult {
  approved: boolean
  /** 控制端给出的拒绝原因。 */
  reason?: string
  /** 本机出的那条接入码（排障用；不要写进日志文件或聊天记录）。 */
  link: string
  /** 控制端的设备名，来自登记码。 */
  controller: string
}

function abortReason(): Error {
  const error = new Error('已取消这次登记')
  error.name = 'AbortError'
  return error
}

/**
 * 让一次长等待可被打断：`signal` 触发时先跑 `onAbort`（通常是关掉连接，
 * 否则底层请求会一直挂到自己的超时），再用 AbortError 结束这一轮。
 */
function untilAborted<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  onAbort: () => void,
): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) {
    onAbort()
    return Promise.reject(abortReason())
  }
  return new Promise<T>((resolve, reject) => {
    const handle = (): void => {
      onAbort()
      reject(abortReason())
    }
    signal.addEventListener('abort', handle, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', handle)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', handle)
        reject(error as Error)
      },
    )
  })
}

export async function enrollNodeToController(
  host: EnrollHost,
  options: EnrollNodeOptions,
): Promise<EnrollNodeResult> {
  // 先把登记码解析干净：解析失败要在动网络之前报错，而不是连上中继才
  // 收到一条 auth_failed 让人猜是哪一段错了。
  const target = parseRemotePairingText(options.invite)
  const note = options.onNote ?? ((): void => undefined)
  const signal = options.signal
  const kind = options.kind ?? 'cli'
  const displayName = options.name?.trim() || (kind === 'cli' ? 'Pilot CLI 节点' : 'Pilot 桌面端')

  // 界面发起的登记会顶掉本机「手机连接」里现成的那张配对码（只持有一条 offer），
  // 所以在动 offer 之前先让调用方把人劝回来。
  if (signal?.aborted) throw abortReason()
  const offer = await host.buildPairingOffer(true, false, ENROLL_NODE_LINK_TTL_MS)
  const minutes = Math.max(1, Math.round(ENROLL_NODE_LINK_TTL_MS / 60_000))
  note(`本机接入码已生成，${minutes} 分钟内有效，配对成功即失效`)

  // 令牌只用于证明「这条登记来自同一台节点」，控制端不做加密校验，
  // 但协议要求它存在且形状合法（`enrollTokenLooksValid`）。
  const token = randomSecret(24)
  const credentials = await pairRemoteDesktop(target, { name: displayName })
  const link = new RemotePilotLink(credentials)
  try {
    await link.connect()
    note('已连上控制端，等待它确认这次登记…')
    const answer = (await untilAborted(
      link.request(
        'remote.enroll',
        { link: offer.url, token, kind },
        { timeoutMs: options.timeoutMs ?? ENROLL_ASK_TTL_MS + 30_000 },
      ),
      signal,
      () => void link.close().catch(() => undefined),
    )) as { approved?: unknown; reason?: unknown } | null
    const approved = answer?.approved === true
    const reason =
      typeof answer?.reason === 'string' && answer.reason.trim() ? answer.reason.trim() : undefined
    return {
      approved,
      ...(reason ? { reason } : {}),
      link: offer.url,
      controller: target.deviceName,
    }
  } finally {
    await link.close().catch(() => undefined)
  }
}
