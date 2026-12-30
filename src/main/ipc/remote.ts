// A 端（只当界面的电脑）的远程主机通道：列表、配对、连接、断开、移除。
//
// 与 `companion.ts` 的区别是方向相反：那里是「别人连进来」，这里是「我连出去」。
// 方法名沿用手册里的 `pilot:remote-*` 前缀，网页版走同一份 bridge 表。
import type { IpcContext } from '../ipc-context'
import { hostname } from 'node:os'
import type {
  RemoteDesktopInputEvent,
  RemoteEnrollAsk,
  RemoteEnrollInvite,
  RemoteEnrollSelfResult,
  RemoteHostView,
  RemoteReversePeer,
} from '../../shared/types'
import { reversePeerViews } from '../companion/reverse-peers'
import { openRemoteDesktopWindow } from '../remote-desktop-window'
import { devOnlyPluginsEnabled } from '../plugins/dev-only-gate'
import { enrollNodeToController } from '../remote/remote-enroll-client'
import {
  normalizeCreatedSession,
  normalizeHostSnapshot,
  normalizeWorkspaceSnapshot,
} from '../remote/remote-shape'

/**
 * 本机「要求被另一台 Pilot 控制」正在等的那一次。
 *
 * 同一时刻只允许一条：登记要占本机的一张接入码，两条并行会互相顶掉，
 * 先交出去的那条控制端批准时反而会失败。
 */
let enrollSelfAbort: AbortController | null = null

export function registerRemoteIpc(ctx: IpcContext): void {
  const service = () => {
    const remote = ctx.remote
    if (!remote) throw new Error('远程连接服务还没有启动完成，请稍后再试')
    return remote
  }

  ctx.handle('pilot:remote-hosts', () => service().list())

  // 反控对端：被控端（A）视角，列出连到本机、并在它那边打开了「反控」的 Pilot（B）。
  // B 发来的 `reverse.set` 会把 A 侧配对记录的 `reverse` 置上，所以这里直接读配对记录；
  // 连接服务还没起来时返回空列表，不让面板因此报错。
  ctx.handle('pilot:remote-reverse-peers', (): RemoteReversePeer[] => {
    const companion = ctx.companion
    if (!companion) return []
    return reversePeerViews(companion.state.phones, (phoneId) =>
      companion.byPhone.has(phoneId),
    )
  })

  ctx.handle('pilot:remote-pair', async (linkText: string, name?: string) => {
    const text = typeof linkText === 'string' ? linkText.trim() : ''
    if (!text) throw new Error('请先粘贴对方电脑生成的接入码')
    return service().pair(text, typeof name === 'string' ? name : undefined)
  })

  // 唯一码直连：9 位唯一码 + 60 秒内都有效的 6 位动态密码，不走一次性接入码。
  ctx.handle('pilot:remote-pair-code', async (code: string, password: string, name?: string) =>
    service().pairByCode(
      typeof code === 'string' ? code : '',
      typeof password === 'string' ? password : '',
      typeof name === 'string' ? name : undefined,
    ),
  )

  ctx.handle('pilot:remote-connect', (id: string) => service().connect(id))
  ctx.handle('pilot:remote-disconnect', (id: string) => service().disconnect(id))
  ctx.handle('pilot:remote-remove', (id: string) => service().remove(id))
  ctx.handle('pilot:remote-rename', (id: string, name: string) =>
    service().rename(id, typeof name === 'string' ? name : ''),
  )
  ctx.handle('pilot:remote-reverse', (id: string, enabled: boolean) =>
    service().setReverse(id, enabled === true),)
  ctx.handle('pilot:remote-open-ssh-terminal', (id: string) => service().openSshTerminal(id))
  // 内嵌终端面板的输入输出：面板挂载后 attach 一次，键盘输入走 write，关标签页走 close。
  // 输出不经 invoke 返回，而是经 `remote.terminal` 事件（index.ts 的 onEvent 里广播）。
  ctx.handle('pilot:remote-terminal-attach', (sessionId: string) => {
    service().attachTerminal(String(sessionId ?? ''))
  })
  ctx.handle('pilot:remote-terminal-write', (sessionId: string, data: string) => {
    service().writeTerminal(String(sessionId ?? ''), typeof data === 'string' ? data : '')
  })
  ctx.handle('pilot:remote-terminal-close', (sessionId: string) =>
    service().closeTerminal(String(sessionId ?? '')),
  )
  // 对方没开 SSH 时，界面上「打开设置页」按钮：先取回可执行的修复动作，
  // 再由用户点按钮让对面那台电脑自己打开系统授权页。
  ctx.handle('pilot:remote-ssh-fix', (id: string) => service().sshFix(id))
  ctx.handle('pilot:remote-ssh-open-settings', (id: string) => service().openSshSettings(id))

  /**
   * 远程会话列表。`sessions.list` 是手机端与 A 端共用的方法名，B 端不做区分，
   * 所以这里不新增协议；但回包在返回渲染层之前收窄一次形状，否则
   * `workspaceName` 会在渲染层被丢掉，远程会话看上去「没有工作区」。
   */
  ctx.handle('pilot:remote-sessions', async (id: string) =>
    normalizeHostSnapshot(await service().link(id).request('sessions.list', {})),
  )

  ctx.handle('pilot:remote-workspaces', async (id: string) =>
    normalizeWorkspaceSnapshot(await service().link(id).request('workspaces.list', {})),
  )

  /**
   * 打开一条远程会话：历史与摘要各取一次，形状与本机的 `Session` 对齐，
   * 界面因此可以复用同一套气泡组件。
   */
  ctx.handle('pilot:remote-session-open', async (id: string, sessionId: string) => {
    const link = service().link(id)
    // 以前这两处 `.catch(() => null)` 把失败吞成空值，界面拿到的是一条「空会话」，
    // 用户看到的现象是「连上了，但远程会话打不开」——分不清是对端没回、超时,
    // 还是会话不存在。这里把对端的错误原文收集起来一起带回渲染层。
    const failures: string[] = []
    const grab = (method: string): Promise<unknown> =>
      link.request(method, { sessionId }).catch((error: unknown) => {
        const text = error instanceof Error ? error.message : String(error)
        failures.push(`${method}: ${text}`)
        return null
      })
    const [session, history] = await Promise.all([grab('sessions.get'), grab('sessions.history')])
    // 会话本体取不到就等于「打开失败」，直接抛错，不再让界面上当成空会话。
    if (!session) throw new Error(`打开远程会话失败：${failures.join('；') || '对端没有回包'}`)
    return { session, history, error: failures.length ? failures.join('；') : undefined } as unknown
  })

  /**
   * 在远程会话里发一句话。参数名与手机端逐字一致（`chat.send` 读的是
   * sessionId / content / delivery / images / references），因此 B 端不需要
   * 为了「另一台 Pilot 接入」多写一种分支。
   */
  ctx.handle(
    'pilot:remote-send',
    (id: string, sessionId: string, content: string, options?: { images?: unknown; references?: unknown }) => {
      const text = typeof content === 'string' ? content : ''
      const params: Record<string, unknown> = { sessionId, content: text }
      if (options?.images) params['images'] = options.images
      if (options?.references) params['references'] = options.references
      return service().link(id).request('chat.send', params)
    },
  )

  ctx.handle('pilot:remote-stop', (id: string, sessionId: string) =>
    service().link(id).request('chat.stop', { sessionId }),
  )

  // 管理面板「线上正在跑」列表的停止按钮用这条；与 `pilot:remote-stop` 同一动作，
  // 单独一条通道让面板不必依赖会话视图的通道命名。
  ctx.handle('pilot:remote-stop-session', (id: string, sessionId: string) =>
    service().stopRunningSession(id, sessionId),
  )

  /**
   * 删除远程会话。被控端早就实现 `sessions.delete`（`companion/handlers/session.ts:79`），
   * 只是控制端一直没接线：侧栏里本地会话行右边有删除按钮、远程行没有，两段列表
   * 并排看就是少一个控件。确认与后果提示由渲染层给，这里只转发。
   */
  ctx.handle('pilot:remote-delete-session', (id: string, sessionId: string) =>
    service().link(id).request('sessions.delete', { sessionId }),
  )

  // 远程桌面：两端都装并启用 `remote-desktop` 插件后，控制端经已建立的连接
  // 转发抓屏与输入（方法名与手机端同一张表）。不是 SSH 终端，也不开第二个端口。
  //
  // 桌面端把远程桌面开成独立 BrowserWindow（可最小化、不挡主界面）；这个入口
  // 只负责开窗并回 true。网页版（`pilot serve`）在 browser-bridge 里把它覆盖修为
  // 返回 false，主界面据此退回页内浮层。
  //
  // 远程桌面插件只在开发版发放（见 `plugins/dev-only-gate`）：产品化版这里拒绝，
  // 即使渲染层入口已经收起，也不让任何调用路径开出远程桌面窗口。
  const requireRemoteDesktop = (): void => {
    if (!devOnlyPluginsEnabled()) {
      throw new Error('远程桌面插件只在开发版开放，当前版本不提供')
    }
  }
  ctx.handle('pilot:remote-desktop-open', (id: string): boolean => {
    requireRemoteDesktop()
    const hostId = typeof id === 'string' ? id : ''
    const host = service()
      .list()
      .find((item) => item.id === hostId)
    if (!host) throw new Error('找不到这台远程主机，请刷新远程主机列表后重试')
    openRemoteDesktopWindow({
      hostId: host.id,
      deviceName: host.deviceName,
      transport: host.transport,
      theme: ctx.store.settingsView().theme,
    })
    return true
  })
  ctx.handle('pilot:remote-desktop-status', (id: string) => {
    requireRemoteDesktop()
    return service().remoteDesktopStatus(id)
  })
  ctx.handle(
    'pilot:remote-desktop-screen',
    (id: string, options?: { maxWidth?: number; quality?: number }) => {
      requireRemoteDesktop()
      return service().remoteDesktopScreen(id, options)
    },
  )
  ctx.handle('pilot:remote-desktop-input', (id: string, event: RemoteDesktopInputEvent) => {
    requireRemoteDesktop()
    return service().remoteDesktopInput(id, event)
  })

  /**
   * 在远程电脑上建一条会话。新建之后界面要立刻能选中它，所以不能只转回一个
   * `unknown`：这里收窄成「编号 + 工作区」，工作区名缺失时用对端工作区表补。
   */
  ctx.handle('pilot:remote-create-session', async (id: string, workspacePath: string) => {
    const link = service().link(id)
    const created = await link.request('sessions.create', { workspacePath })
    let workspaceError: string | undefined
    const workspaces = await link
      .request('workspaces.list', {})
      .then(normalizeWorkspaceSnapshot)
      .catch((error: unknown) => {
        // 工作区表只用来补会话所属工作区的名字，取不到不该让建会话失败；
        // 但也不能像以前那样静默 —— 带上原因，渲染层可提示「名字没取到」。
        workspaceError = error instanceof Error ? error.message : String(error)
        return { workspaces: [], roots: [] }
      })
    return {
      ...normalizeCreatedSession(created, workspaces.workspaces),
      workspaceError,
    } as unknown
  })

  /**
   * 被控节点登记：给没有界面的被控端（`pilot serve`）出码、看待批请求、批准或拒绝。
   *
   * 控制端本身的 `companion` 服务必须已经在跑（登记码要从它的中继/局域网地址出），
   * 所以这里直接借用 `ctx.companion`，不另开一套监听。
   */
  ctx.handle('pilot:remote-enroll-invite', async () => {
    const companion = ctx.companion
    if (!companion) throw new Error('这台电脑的连接服务还没有启动，无法生成登记码')
    const pairing = await companion.createEnrollInvite()
    const invite: RemoteEnrollInvite = {
      url: pairing.url,
      qrDataUrl: pairing.qrDataUrl,
      expiresAt: pairing.expiresAt,
      mode: pairing.mode,
    }
    return invite
  })

  ctx.handle('pilot:remote-enroll-pending', (): RemoteEnrollAsk | null => {
    const companion = ctx.companion
    if (!companion) return null
    return companion.pendingEnrollAsk()
  })

  /**
   * 批准：先反连被控端并落库，成功才回答 approved。
   *
   * 顺序反了的话，被控端会以为登记成功退出，而控制端其实连不上它，
   * 用户只看到一条“已登记但离线”的记录，无法分辨是被控端没起来还是网络不通。
   */
  ctx.handle('pilot:remote-enroll-decide', async (requestId: string, approved: boolean) => {
    const companion = ctx.companion
    if (!companion) throw new Error('这台电脑的连接服务还没有启动')
    const entry = companion.enrollEntry()
    if (!entry || entry.request.requestId !== requestId) {
      throw new Error('这条登记请求已经失效')
    }
    if (!approved) {
      companion.settleEnroll(requestId, false, '控制端拒绝了这次登记')
      return null
    }
    try {
      const view = await service().adopt(entry.link, entry.request.deviceName, entry.request.kind)
      companion.settleEnroll(requestId, true)
      return view
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      // 反连失败也要给被控端一个明确结论，否则它要等到十分钟超时。
      companion.settleEnroll(requestId, false, `控制端连接不到这台节点：${reason}`)
      throw new Error(`登记没有完成：${reason}`)
    }
  })

  /**
   * 反向：本机主动要求被另一台 Pilot 控制（客户端也能发起，不只 CLI）。
   *
   * 复用 CLI 那条 `enrollNodeToController`：本机出一张一次性接入码，交给控制端
   * 登记队列，由控制端的人批准。所以这里不要“先检查控制端在不在线”之类的
   * 预判，真正的裁决只发生在对方点批准的那一刻。
   */
  ctx.handle('pilot:remote-enroll-self', async (invite: string, name?: string) => {
    const text = typeof invite === 'string' ? invite.trim() : ''
    if (!text) throw new Error('请先粘贴对方电脑生成的登记码')
    const companion = ctx.companion
    if (!companion) throw new Error('这台电脑的连接服务还没有启动，无法发起登记')
    if (enrollSelfAbort) throw new Error('已经有一条登记在等对方批准，先取消它再试')
    // 本机只持有一张 offer（`clearOffer`）：此刻若有手机正等确认，登记会把它顶掉。
    if (companion.pendingPair) {
      throw new Error('这台电脑上有一条手机配对正在等确认，先处理它再发起登记')
    }
    const abort = new AbortController()
    enrollSelfAbort = abort
    try {
      const result = await enrollNodeToController(companion, {
        invite: text,
        kind: 'desktop',
        name: typeof name === 'string' && name.trim() ? name.trim() : hostname(),
        signal: abort.signal,
      })
      if (!result.approved) throw new Error(result.reason ?? '控制端没有批准这次登记')
      // 本机那条接入码不返回渲染层：它是能直接连进来的凭据。
      const answer: RemoteEnrollSelfResult = { approved: true, controller: result.controller }
      return answer
    } finally {
      if (enrollSelfAbort === abort) enrollSelfAbort = null
    }
  })

  ctx.handle('pilot:remote-enroll-self-cancel', (): boolean => {
    const abort = enrollSelfAbort
    if (!abort) return false
    enrollSelfAbort = null
    abort.abort()
    return true
  })
}

/** 让类型在编译期核对：视图只在 shared/types 里定义一份。 */
export type { RemoteHostView }
