// A 端（只当界面的电脑）的远程主机通道：列表、配对、连接、断开、移除。
//
// 与 `companion.ts` 的区别是方向相反：那里是「别人连进来」，这里是「我连出去」。
// 方法名沿用手册里的 `pilot:remote-*` 前缀，网页版走同一份 bridge 表。
import type { IpcContext } from '../ipc-context'
import type { RemoteHostView } from '../../shared/types'

export function registerRemoteIpc(ctx: IpcContext): void {
  const service = () => {
    const remote = ctx.remote
    if (!remote) throw new Error('远程连接服务还没有启动完成，请稍后再试')
    return remote
  }

  ctx.handle('pilot:remote-hosts', () => service().list())

  ctx.handle('pilot:remote-pair', async (linkText: string, name?: string) => {
    const text = typeof linkText === 'string' ? linkText.trim() : ''
    if (!text) throw new Error('请先粘贴对方电脑生成的接入码')
    return service().pair(text, typeof name === 'string' ? name : undefined)
  })

  ctx.handle('pilot:remote-connect', (id: string) => service().connect(id))
  ctx.handle('pilot:remote-disconnect', (id: string) => service().disconnect(id))
  ctx.handle('pilot:remote-remove', (id: string) => service().remove(id))

  /**
   * 远程会话列表。`sessions.list` 是手机端与 A 端共用的方法名，B 端不做区分，
   * 所以这里不新增协议，只把结果原样转回渲染层。
   */
  ctx.handle('pilot:remote-sessions', (id: string) => service().link(id).request('sessions.list', {}))

  ctx.handle('pilot:remote-workspaces', (id: string) =>
    service().link(id).request('workspaces.list', {}),
  )

  /**
   * 打开一条远程会话：历史与摘要各取一次，形状与本机的 `Session` 对齐，
   * 界面因此可以复用同一套气泡组件。
   */
  ctx.handle('pilot:remote-session-open', async (id: string, sessionId: string) => {
    const link = service().link(id)
    const [session, history] = await Promise.all([
      link.request('sessions.get', { sessionId }).catch(() => null),
      link.request('sessions.history', { sessionId }).catch(() => null),
    ])
    return { session, history } as unknown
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

  ctx.handle('pilot:remote-create-session', (id: string, workspacePath: string) =>
    service().link(id).request('sessions.create', { workspacePath }),
  )
}

/** 让类型在编译期核对：视图只在 shared/types 里定义一份。 */
export type { RemoteHostView }
