/**
 * 被控节点登记：`remote.enroll`，以及它背后的登记码与待批准队列。
 *
 * ## 为什么需要这一层
 *
 * 客户端当被控端时，人在那台电脑前点一次「允许」就够了。被控端换成
 * `pilot serve`（CLI、无界面）之后这步就没人做了：配对请求弹不出、也没人点。
 * 于是把方向反过来——**被控端主动把「我是谁、我的接入码」交给控制端**，
 * 由控制端的人批准一次，之后控制端随时能反连它。
 *
 * ## 流程
 *
 * 1. 控制端生成**登记码**（`autoApprove + enrollOnly` 的一次性配对码）；
 * 2. 被控端执行 `pilot remote enroll <登记码>`：用这个码连上控制端，
 *    调用 `remote.enroll { link, token, kind, name }`，`link` 是被控端自己
 *    生成的一次性接入码；
 * 3. 控制端弹「有节点要登记」，人批准 → 控制端用 `link` 反连被控端完成配对
 *    并落库；被控端就再也不需要有人在它前面点确认；
 * 4. 被控端在此期间阻塞等待回答，拒绝/超时都拿到明确原因。
 *
 * ## 安全边界
 *
 * - 登记码是 autoApprove 的，所以连接本身不需要人点第二次；因此这条连接
 *   只能换到**登记**这一项能力（`purpose: 'enroll'`，见 `handlers/index.ts`），
 *   会话、终端、设置一律拒绝。
 * - 真正能执行指令的是随后的正常配对，而配对对象只能是「用户在本机看过
 *   并批准的那一条 link」，控制端不会自己去找地址连。
 * - 一律 fail-closed：没人批准就超时拒绝；控制端连不上 `onEvent`（没有界面
 *   可弹）时立刻拒绝，而不是默认放行。
 */
import { canManageHost, type AccessLevel } from '../access-level'
import { reversePeerViews } from '../reverse-peers'
import { randomId } from '../crypto'
import { nowIso } from '../helpers'
import { parseRemotePairingText } from '../../remote/remote-pairing'
import type { CompanionPairing, RemoteEnrollAsk } from '../../../shared/types'
import type { CompanionServer } from '../server'
import type { StoredPhone } from '../types'

/** 等本机用户批准登记的上限。超过就当作没人处理，被控端拿到明确拒绝。 */
export const ENROLL_ASK_TTL_MS = 10 * 60_000

/** 令牌只用于「这台控制端是不是登记过」，不参与加密，长度够即可。 */
const TOKEN_RE = /^[A-Za-z0-9_-]{16,128}$/

export interface EnrollAnswer {
  approved: boolean
  reason?: string
}

/** 待批准登记的内部记录：`link`/`token` 不发给界面，只给批准流程用。 */
export interface PendingEnrollEntry {
  request: RemoteEnrollAsk
  link: string
  token: string
}

interface PendingEnrollState extends PendingEnrollEntry {
  settle: (answer: EnrollAnswer) => void
}

/** 待批准登记的内部状态：server 只持引用，字段含义见 `PendingEnrollEntry`。 */
export type { PendingEnrollState }

/** 生成登记码：autoApprove 让被控端连上来不必有人再点一次，enrollOnly 限定用途。 */
export async function createEnrollInvite(server: CompanionServer): Promise<CompanionPairing> {
  return server.buildPairingOffer(true, true)
}

export function pendingEnrollAsk(server: CompanionServer): RemoteEnrollAsk | null {
  return server.pendingEnroll?.request ?? null
}

/** 批准流程需要 link/token，但不应该出现在任何返回给渲染层的视图里。 */
export function pendingEnrollEntry(server: CompanionServer): PendingEnrollEntry | null {
  const pending = server.pendingEnroll
  if (!pending) return null
  return { request: pending.request, link: pending.link, token: pending.token }
}

function resolveEnroll(
  server: CompanionServer,
  requestId: string,
  approved: boolean,
  reason?: string,
): void {
  const pending = server.pendingEnroll
  if (!pending || pending.request.requestId !== requestId) return
  server.pendingEnroll = null
  if (server.enrollTimer) {
    clearTimeout(server.enrollTimer)
    server.enrollTimer = null
  }
  pending.settle({ approved, ...(reason ? { reason } : {}) })
}

/**
 * 回答一条待批准登记。
 *
 * 由控制端的「批准」流程调用：**先**反连被控端并落库，成功之后才回答
 * approved——反过来先回答再连，被控端会以为已经登记好，而控制端其实连不上。
 */
export function settleEnroll(
  server: CompanionServer,
  requestId: string,
  approved: boolean,
  reason?: string,
): boolean {
  const pending = server.pendingEnroll
  if (!pending || pending.request.requestId !== requestId) return false
  resolveEnroll(server, requestId, approved, reason)
  try {
    server.options.onEvent?.({
      type: 'remote.enroll_resolved',
      requestId,
      approved,
      ...(reason ? { reason } : {}),
    })
  } catch {
    // 控制端界面只是镜像，通知失败不影响已经作出的决定。
  }
  return true
}

/**
 * 被控端提交登记。
 *
 * 只有 `purpose === 'enroll'` 的连接能走到这里：普通已配对设备的调用会被拒绝，
 * 避免一台已经拿到凭据的设备把「再拉一台进来」当常规操作。
 */
export async function handleRemoteEnroll(
  server: CompanionServer,
  phone: StoredPhone,
  params: Record<string, unknown>,
): Promise<EnrollAnswer> {
  if (phone.purpose !== 'enroll') {
    throw new Error('只有登记专用连接可以提交节点登记')
  }
  const link = typeof params['link'] === 'string' ? params['link'].trim() : ''
  const token = typeof params['token'] === 'string' ? params['token'].trim() : ''
  // 被控端自报的身份优先：CLI 节点（`pilot remote enroll`）走的是与客户端
  // 同一条 `pairRemoteDesktop`，它的 `platform` 恒为 `desktop`，靠 platform
  // 判断会把命令行节点误标成桌面端。只有对方没说时才用 platform 兜底。
  const declaredKind =
    params['kind'] === 'desktop' || params['kind'] === 'cli' ? params['kind']
    : phone.platform === 'desktop' ? 'desktop'
    : 'cli'
  if (!link) throw new Error('被控节点没有提供接入码')
  if (!TOKEN_RE.test(token)) throw new Error('被控节点提供的令牌格式不正确')
  let target
  try {
    target = parseRemotePairingText(link)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new Error(`被控节点的接入码无法解析：${reason}`)
  }
  if (server.pendingEnroll) {
    throw new Error('已经有一条待确认的节点登记，请先在控制端处理它')
  }
  const requestedAt = nowIso()
  const request: RemoteEnrollAsk = {
    requestId: randomId(12),
    deviceId: target.deviceId,
    deviceName: target.deviceName || '远程 Pilot',
    kind: declaredKind,
    // 有房间号才是经中继进来的（`remote-pairing.ts` 只在走中继时才写 `x`/`h`）。
    // 不能按 relayUrl 判：局域网直接连时那个字段存的是对方的 ws://ip:port/ws。
    via: target.room ? '中继' : '局域网',
    requestedAt,
    expiresAt: new Date(Date.now() + ENROLL_ASK_TTL_MS).toISOString(),
  }
  return new Promise<EnrollAnswer>((resolve) => {
    let settled = false
    const finish = (answer: EnrollAnswer): void => {
      if (settled) return
      settled = true
      resolve(answer)
    }
    const state: PendingEnrollState = { request, link, token, settle: finish }
    server.pendingEnroll = state
    server.enrollTimer = setTimeout(() => {
      if (server.pendingEnroll?.request.requestId !== request.requestId) return
      server.pendingEnroll = null
      server.enrollTimer = null
      finish({ approved: false, reason: '控制端没有在限定时间内确认登记' })
      try {
        server.options.onEvent?.({
          type: 'remote.enroll_resolved',
          requestId: request.requestId,
          approved: false,
          reason: '登记请求已过期',
        })
      } catch {
        // 同上：界面拿不到通知不影响 fail-closed。
      }
    }, ENROLL_ASK_TTL_MS)
    server.enrollTimer.unref?.()
    try {
      server.options.onEvent?.({ type: 'remote.enroll_request', request })
    } catch {
      // 没有界面可弹时必须拒绝，不能把「没人看得到」当成默认批准。
      resolveEnroll(server, request.requestId, false, '控制端无法显示登记确认')
    }
  })
}

/** 令牌形状校验，供被控端命令行在联网之前先报错。 */
export function enrollTokenLooksValid(token: string): boolean {
  return TOKEN_RE.test(token.trim())
}

const REMOTE_UNSUPPORTED =
  '这台电脑的 Pilot 版本不支持在手机上管理远程 Pilot，请升级电脑端后再试'

function paramText(params: Record<string, unknown>, key: string): string {
  const value = params[key]
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * `remote.*` 域：`remote.enroll` 给登记专用连接，其余是控制端（A 端）
 * 「远程 Pilot 管理」的手机版，与桌面 IPC `pilot:remote-*` 同一组动作。
 *
 * 安全边界：客户机用户（`client`）是这台电脑上的另一个受限身份，不能改本机
 * 的远程主机登记表与连接状态；登记专用连接在路由层已被白名单挡在外面。
 */
export async function handleRemoteRequest(
  server: CompanionServer,
  method: string,
  params: Record<string, unknown>,
  phone: StoredPhone,
  access: AccessLevel = 'paired',
): Promise<unknown> {
  if (method === 'remote.enroll') return handleRemoteEnroll(server, phone, params)
  if (!canManageHost(access)) throw new Error('客户机用户不能管理远程电脑')
  if (method === 'remote.reversePeers') {
    return reversePeerViews(server.state.phones, (phoneId) => server.byPhone.has(phoneId))
  }
  const remote = server.options.remote
  if (!remote) throw new Error(REMOTE_UNSUPPORTED)
  const needId = (): string => {
    const id = paramText(params, 'id')
    if (!id) throw new Error('缺少远程主机')
    return id
  }
  const name = paramText(params, 'name') || undefined
  switch (method) {
    case 'remote.hosts':
      return remote.list()
    case 'remote.pair': {
      const linkText = paramText(params, 'linkText')
      if (!linkText) throw new Error('请先粘贴对方电脑生成的接入码')
      return remote.pair(linkText, name)
    }
    case 'remote.pairCode':
      return remote.pairByCode(paramText(params, 'code'), paramText(params, 'password'), name)
    case 'remote.connect':
      return remote.connect(needId())
    case 'remote.disconnect':
      return remote.disconnect(needId())
    case 'remote.remove':
      return remote.remove(needId())
    case 'remote.rename':
      return remote.rename(needId(), paramText(params, 'name'))
    case 'remote.setReverse':
      return remote.setReverse(needId(), params['enabled'] === true)
    case 'remote.openSshTerminal':
      // 终端已经改成控制端窗口里的内嵌面板（xterm），手机端没有终端面板可挂，
      // 也没有 attach / write 的入口；让手机调用只会建出一条无人接管的会话。
      throw new Error('远程终端在电脑端的 Pilot 窗口里打开，请在那台电脑上点「打开 SSH 终端」')
    case 'remote.sshFix':
      return remote.sshFix(needId())
    case 'remote.openSshSettings':
      return remote.openSshSettings(needId())
    case 'remote.stopSession': {
      const sessionId = paramText(params, 'sessionId')
      if (!sessionId) throw new Error('缺少要停止的会话')
      await remote.stopRunningSession(needId(), sessionId)
      return { ok: true }
    }
    default:
      throw new Error(`远程节点不支持该操作：${method}`)
  }
}
