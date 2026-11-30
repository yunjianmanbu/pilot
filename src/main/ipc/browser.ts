// 多账号浏览器：账号库的增删改、会话绑定、打开与关闭。
// 与 `pilot:bootstrap` 那类设置通道同级，桌面窗口和网页控制台共用。
import { app } from 'electron'
import type { IpcContext } from '../ipc-context'
import { BrowserAccountService, browserAccountService } from '../browser/service'
import type { BrowserAccountInput } from '../../shared/browser-accounts'

/**
 * 工作区列表的来源。账号库要扫「各工作区 tmp 下已有的登录态目录」，但它本身
 * 不知道工作区在哪里，所以由 IPC 层注入一个取值函数，每次用之前刷新一次。
 */
let workspacePaths: () => string[] = () => []

function browserAccounts(): BrowserAccountService {
  const service = browserAccountService(app.getPath('userData'))
  service.setWorkspacePaths(workspacePaths())
  return service
}

export function registerBrowserAccountIpc(ctx: IpcContext): void {
  workspacePaths = () => ctx.store.workspaces().map((workspace) => workspace.path)

  // 账号绑定是会话资源：会话被删、工作区被移除、或单工作区超过上限而敦古
  // 裁剪时，把那些会话从账号库上摘掉。挂在这里是因为账号库与这里用的是同
  // 一个根目录（app.getPath('userData')），两边不会各管一份。
  ctx.store.onSessionsDropped((ids) => {
    void browserAccounts()
      .store.releaseSessions(ids)
      .catch(() => undefined)
  })
  // 启动时对一次账：老版本的脏数据（会话早就不在库里的绑定）就地释放，
  // 否则账号页会一直显示「绑定 2 个会话」而用户找不到是哪两个。
  const live = ctx.store.workspaces().flatMap((workspace) =>
    ctx.store.sessions(workspace.path).map((session) => session.id),
  )
  void browserAccounts()
    .store.reconcileSessions(live)
    .catch(() => undefined)

  ctx.handle('pilot:browser-accounts', () => browserAccounts().snapshot())

  ctx.handle('pilot:browser-account-save', async (input?: BrowserAccountInput) => {
    await browserAccounts().store.upsert(input ?? {})
    return browserAccounts().snapshot()
  })

  ctx.handle(
    'pilot:browser-account-remove',
    async (input?: { id?: unknown; deleteProfile?: unknown }) => {
      const id = typeof input?.id === 'string' ? input.id : ''
      if (!id) throw new Error('缺少要删除的账号 id')
      await browserAccounts().store.remove(id, { deleteProfile: input?.deleteProfile !== false })
      return browserAccounts().snapshot()
    },
  )

  ctx.handle(
    'pilot:browser-account-bind',
    async (input?: { sessionId?: unknown; accountId?: unknown; bound?: unknown }) => {
      const sessionId = typeof input?.sessionId === 'string' ? input.sessionId : ''
      const accountId = typeof input?.accountId === 'string' ? input.accountId : ''
      if (!sessionId || !accountId) throw new Error('绑定需要会话 id 与账号 id')
      const store = browserAccounts().store
      if (input?.bound === false) {
        await store.unbind(sessionId, accountId)
        const snapshot = await browserAccounts().snapshot()
        return {
          ...snapshot,
          account: snapshot.accounts.find((item) => item.id === accountId) ?? null,
          replaced: [],
        }
      }
      // bind 是替换语义：同平台旧号会从本会话解绑，逐个回给界面说清楚。
      const bound = await store.bind(sessionId, accountId)
      const snapshot = await browserAccounts().snapshot()
      const pick = (id: string) => snapshot.accounts.find((item) => item.id === id) ?? null
      return {
        ...snapshot,
        account: pick(accountId),
        replaced: (bound?.replaced ?? []).map((item) => pick(item.id)).filter((item) => item !== null),
      }
    },
  )

  ctx.handle(
    'pilot:browser-account-choose',
    async (input?: { sessionId?: unknown; accountId?: unknown }) => {
      const sessionId = typeof input?.sessionId === 'string' ? input.sessionId : ''
      const accountId = typeof input?.accountId === 'string' ? input.accountId : ''
      if (!sessionId || !accountId) throw new Error('选择账号需要会话 id 与账号 id')
      return browserAccounts().choose(sessionId, accountId)
    },
  )

  ctx.handle(
    'pilot:browser-account-open',
    async (input?: {
      id?: unknown
      url?: unknown
      bindSessionId?: unknown
      adopt?: unknown
      takeOver?: unknown
    }) => {
      const id = typeof input?.id === 'string' ? input.id : ''
      const service = browserAccounts()
      const account = id ? await service.store.get(id) : null
      if (!account) throw new Error(id ? `没有这个账号：${id}` : '缺少账号 id')
      const url = typeof input?.url === 'string' && input.url.trim() ? input.url.trim() : undefined
      const sessionId = typeof input?.bindSessionId === 'string' ? input.bindSessionId : ''
      // adopt 默认不开放：只有用户点「认领这个窗口」时才传 true。
      const options = {
        ...(url ? { url } : {}),
        ...(input?.adopt === true ? { adopt: true } : {}),
        ...(input?.takeOver === true ? { takeOver: true } : {}),
      }
      if (sessionId) return service.bindAndOpen(sessionId, account.id, options)
      return { account, outcome: await service.open(account, options) }
    },
  )

  // 租约的显式释放：界面上「我用完了」就走这里，绑定关系不动。
  ctx.handle(
    'pilot:browser-account-release',
    async (input?: { id?: unknown; sessionId?: unknown }) => {
      const id = typeof input?.id === 'string' ? input.id : ''
      if (!id) throw new Error('缺少账号 id')
      const sessionId = typeof input?.sessionId === 'string' ? input.sessionId : ''
      const released = await browserAccounts().releaseLease(id, sessionId || undefined)
      return { released, ...(await browserAccounts().snapshot()) }
    },
  )

  // 「端口上那个浏览器就是我」：人确认后补启动标记，之后才能被复用。
  ctx.handle('pilot:browser-account-adopt', async (input?: { id?: unknown }) => {
    const id = typeof input?.id === 'string' ? input.id : ''
    if (!id) throw new Error('缺少账号 id')
    const service = browserAccounts()
    const adopted = await service.adopt(id)
    return {
      adopted,
      snapshot: await service.snapshot(),
      ...(adopted ? {} : { hint: '这个账号的端口上现在没有浏览器在跑，先点「打开」。' }),
    }
  })

  ctx.handle('pilot:browser-account-close', async (input?: { id?: unknown }) => {
    const id = typeof input?.id === 'string' ? input.id : ''
    const service = browserAccounts()
    const account = id ? await service.store.get(id) : null
    if (!account) throw new Error(id ? `没有这个账号：${id}` : '缺少账号 id')
    const closed = await service.close(account)
    return { closed, ...(closed ? {} : { hint: `端口 ${account.port} 上没有正在运行的浏览器` }) }
  })

  // 检查登录态：回答「这个窗口里登的到底还是不是这个号」。
  // 探测结论会写进账号库（authState / authCheckedAt / authAccountName），所以这里
  // 回的是检查之后重新读出来的快照，界面上看到的与磁盘上的必须是同一份。
  ctx.handle('pilot:browser-account-check', async (input?: { id?: unknown }) => {
    const id = typeof input?.id === 'string' ? input.id : ''
    if (!id) throw new Error('缺少账号 id')
    const service = browserAccounts()
    const { probe } = await service.checkAuth(id)
    return { snapshot: await service.snapshot(), probe }
  })

  ctx.handle('pilot:browser-account-check-all', async (input?: { maxAgeMs?: unknown }) => {
    const asked = Number(input?.maxAgeMs)
    const maxAgeMs = Number.isFinite(asked) && asked > 0 ? asked : undefined
    const { probes, snapshot, skipped } = await browserAccounts().checkAuthAll({ maxAgeMs })
    return { snapshot, probes, skipped }
  })
}
