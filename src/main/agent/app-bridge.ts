// 「Pilot 应用操作」的宿主实现：把工具层声明的 `PilotAppHost` 接到真的 store、
// 主题与广播上。
//
// 为什么单独一层：工具文件（`tools/app.ts`）只描述参数与输出，不 import
// `appState`/`window-tray`——那样它就没法在 vitest 里单独跑，也会让「改完之后
// 界面该收到什么事件」的判断漏进工具。这里只做三件事：
//   1. 调 store 上已有的方法（改名、切会话、建会话、开工作区、导入工作区包）；
//   2. 让渲染层知道要刷新（`sessions.changed` / `session.activated`，
//      经 `diagnostics.broadcast` 同时到达桌面、网页与手机）；
//   3. 缓存主进程广播出去的通知，供会话里读「铃铛里那些内容」。
import { existsSync, readdirSync } from 'node:fs'
import { mkdir, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import type { RunEvent, Specialist, SpecialistCapacity, SpecialistInput } from '../../shared/types'
import type { Store } from '../store'
import { observeEvents } from '../diagnostics'
import { importWorkspacePackFromFile } from '../workspace-pack-import'
import { MAX_SPECIALIST_DEPTH } from '../store-schema'
import { matchSpecialist } from './specialist-match'
import { ensureSpecialistDesk, liftSpecialistDesk } from './specialist-desk'
import { specialistWorkspaceInScope } from './tools/resource-gate'
import {
  dispatchWorkerTask,
  sameDispatchPath,
  type DispatchWorkerRequest,
  type DispatchWorkspaceCandidate,
  type DispatchWorkerResult,
  type WorkerSessionCandidate,
} from './worker-dispatch'
import { specialistParallelLimit } from './specialist-capacity'
import { seatCapacity, seatFor } from './specialist-seat'
import type { PilotAppHost } from './tools/spec'
import { resolveDispatchView } from '../ipc/specialists'

type ThemeMode = 'dark' | 'light'

/** 通知环形缓冲的容量：与界面铃铛历史上限（`NOTICE_LIMIT`）保持同一量级。 */
const NOTICE_LIMIT = 200

export interface CapturedNotice {
  at: number
  level: string
  message: string
  topic?: string
}

/**
 * 主进程广播出去的通知。
 *
 * 通知的「已读」状态只存在界面里，主进程拿不到；这里记的是**发出过什么**，
 * 足够回答「刚才有什么提示」「有没有报错」。产品版关闭自进化时这些提示不会
 * 广播出去，也就不会进这份缓存——会话读到的和用户看到的始终是同一批。
 */
const notices: CapturedNotice[] = []
let capturing = false

function captureNotices(): void {
  if (capturing) return
  capturing = true
  observeEvents((event: RunEvent) => {
    if (event.type !== 'notice') return
    notices.unshift({
      at: Date.now(),
      level: event.level,
      message: event.message,
      ...(event.topic ? { topic: event.topic } : {}),
    })
    if (notices.length > NOTICE_LIMIT) notices.length = NOTICE_LIMIT
  })
}

export interface PilotAppBridgeOptions {
  store: Store
  /** 切换窗口配色（标题栏/背景）。桌面端是 `window-tray.applyTheme`。 */
  applyTheme: (theme: ThemeMode) => void
  broadcast: (event: RunEvent) => void
  /** 工作区包导入时检查点文件的落盘根目录。 */
  checkpointRoot: string
  /** 本次运行所属的会话，`overview()` 用它回报当前档位。 */
  sessionId?: string
  /**
   * 往另一条会话里发一条消息（派单的执行通道）。
   *
   * 真实实现是 `runner.sendMessage(id, content, 'queue')`：目标会话正在跑时排队，
   * 而不是报错——控制面派单不应该因为执行侧在忙就失败。
   */
  sendToSession?: (sessionId: string, content: string) => Promise<void>
  /**
   * 交出「补位」入口：宿主在一条 run 结束后调它一次，把排队的派单捡起来。
   * 不把补位做成定时器：余量只在 run 收尾时真正变出来，轮询只会白跑。
   */
  registerDispatchDrainer?: (drain: () => Promise<number>) => void
}

/** 目录名清洗：包里的工作区名可能带路径分隔符或 Windows 非法字符。 */
function safeDirName(name: string): string {
  const cleaned = name.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '-').trim().slice(0, 80)
  return cleaned === '' || cleaned === '.' || cleaned === '..' ? 'imported-workspace' : cleaned
}

/** 取一个还不存在（或为空）的目录：`name`、`name-2`、`name-3`… */
function freeDirName(base: string, name: string): string {
  let candidate = join(base, safeDirName(name))
  for (let index = 2; existsSync(candidate); index += 1) {
    try {
      if (readdirSync(candidate).length === 0) return candidate
    } catch {
      // 读不了就当被占用，继续往下试。
    }
    candidate = join(base, `${safeDirName(name)}-${index}`)
    if (index > 50) break
  }
  return candidate
}

/**
 * 连磁盘一起删工作区前的护栏：只允许删除具体项目目录。
 * 盘根、用户主目录及其祖先一律拒绝——这几处一旦 rm -rf 无法回滚。
 */
function assertDeletableDirectory(path: string): void {
  const target = resolve(path)
  const home = resolve(homedir())
  if (dirname(target) === target) throw new Error('拒绝删除磁盘根目录')
  const norm = (value: string) => value.replace(/\\/g, '/').replace(/\/+$/, '')
  const t = norm(target)
  const h = norm(home)
  if (t === h || h.startsWith(`${t}/`)) {
    throw new Error(`拒绝删除磁盘目录：${target} 是用户主目录或其上级`)
  }
}

export function createPilotAppHost(options: PilotAppBridgeOptions): PilotAppHost {
  const { store, broadcast } = options
  captureNotices()

  const activeWorkspace = (): string => store.activeWorkspace() ?? options.store.workspaces()[0]?.path ?? ''
  /**
   * 确保工作区已经注册，但**不抢用户当前打开的那个**。
   *
   * 派单可能落到一个还没打开过的仓库：注册它（否则 `createSession` 会报
   * `Workspace is not open`），但不把用户的界面切过去——他在看别的仓库时
   * 不该因为专员派了一张单而丢上下文。
   */
  const ensureWorkspaceRegistered = async (
    rawPath: string,
  ): Promise<{ path: string; name: string; created: boolean }> => {
    const known = store.workspaces().find((entry) => sameDispatchPath(entry.path, rawPath))
    if (known) return { path: known.path, name: known.name, created: false }
    const added = await store.addWorkspace(rawPath, { activate: false })
    broadcast({ type: 'workspace.changed', workspacePath: added.path })
    return { path: added.path, name: added.name, created: true }
  }
  const sessionLine = (sessionId: string | null): { id: string; title: string; workspacePath: string } => {
    const session = sessionId ? store.session(sessionId) : null
    if (!session) throw new Error(`会话不存在：${sessionId ?? '(空)'}`)
    return { id: session.id, title: session.title, workspacePath: session.workspacePath }
  }

  /** 专员此刻的余量；四个数字现算，不存盘——一轮 run 结束就会变。 */
  const capacityOf = (owner: Specialist): SpecialistCapacity => seatCapacity(store, owner)

  /**
   * 派单的公共部分：选落点→投递→回执。容量判断与台账由调用方负责。
   *
   * 抽出来是为了让「工具派单」和「排队补位」走同一条路径：落点规则只写一次，
   * 两边的选法就不会慢慢跑偏。
   */
  const dispatchInto = async (
    owner: Specialist,
    send: (sessionId: string, content: string) => Promise<void>,
    request: DispatchWorkerRequest,
  ): Promise<DispatchWorkerResult> => {
    const desk = seatFor(store, owner).deskWorkspace
    const inScope = (path: string): boolean => specialistWorkspaceInScope(owner, path, desk)
    // 别的专员的工作台也是控制面：把任务塞进去会把那条对话堵住。
    const deskSessions = new Set(
      store
        .specialists()
        .map((entry) => entry.sessionId)
        .filter((id) => id !== ''),
    )
    // 能接活的会话：评审会话只读代码不能干活；专员工作台是控制面，塞进去会把对话堵住。
    const workerSessions = (workspacePath: string): WorkerSessionCandidate[] =>
      store
        .sessions(workspacePath)
        .filter((session) => session.kind !== 'review' && !deskSessions.has(session.id))
        .map<WorkerSessionCandidate>((session) => ({
          id: session.id,
          title: session.title,
          updatedAt: session.updatedAt,
          running: session.running,
        }))
    const candidates = (): DispatchWorkspaceCandidate[] =>
      store
        .workspaces()
        .filter((workspace) => inScope(workspace.path))
        .map((workspace) => ({
          path: workspace.path,
          name: workspace.name,
          sessions: workerSessions(workspace.path),
          ...(sameDispatchPath(workspace.path, desk) ? { preferred: true } : {}),
        }))
    return dispatchWorkerTask(
      {
        text: request.text,
        ...(request.workspacePath ? { workspacePath: request.workspacePath } : {}),
        ...(request.sessionId ? { sessionId: request.sessionId } : {}),
        ...(request.title ? { title: request.title } : {}),
      },
      {
        ensureWorkspace: async (rawPath) => {
          if (!inScope(rawPath)) {
            throw new Error(
              `工作区 ${rawPath} 不在这个专员的范围内：要么请用户在专员面板里把它勾上，` +
                '要么把工作区范围改成「全部」。',
            )
          }
          const opened = await ensureWorkspaceRegistered(rawPath)
          return { path: opened.path, name: opened.name }
        },
        workspaces: candidates,
        sessions: workerSessions,
        session: (id) => {
          const found = store.session(id)
          if (!found) return null
          return {
            id: found.id,
            title: found.title,
            workspacePath: found.workspacePath,
            running: found.running,
          }
        },
        createSession: async (workspacePath, title) => {
          const created = await store.createSession(workspacePath, { title })
          broadcast({ type: 'sessions.changed', workspacePath })
          return { id: created.id, title: created.title }
        },
        send: async (id, content) => {
          await send(id, content)
        },
        isSpecialistSession: (id) => Boolean(store.specialistForSession(id)),
      },
    )
  }

  /**
   * 补位：有余量的专员，把排队最久的一条派出去。
   *
   * 由宿主在一条 run 结束后调一次。每成功投一条就重算余量（占用立刻变了）；
   * 投递失败就停手，把那条原样留在队里等下一轮（工作区已删、会话已没这类故障
   * 不会自己消失，同一轮重试只会磨时间），也绝不删记录——删了就丢了用户的任务。
   */
  const drainDispatches = async (): Promise<number> => {
    const send = options.sendToSession
    if (!send) return 0
    let delivered = 0
    for (const owner of store.specialists()) {
      // 判据不能用 `free`：`free = limit - running - queued` 里含排队项，
      // 而排队的那条本来就是要占这个槽的——拿 free 当门禁会让队列永远
      // 放不出来（只要有排队，free 就先被自己吃掉一档）。补位只看在跑的
      // 有没有占满上限。
      //
      // 本轮刚投出去的那条还没反映到 isRunning 上（真宿主是异步置位的），
      // 所以用 deliveredThisRound 把已经花掉的槽补上，否则一次就会把整个
      // 队列投空，绕过并发上限。
      const limit = specialistParallelLimit(owner)
      let deliveredThisRound = 0
      for (;;) {
        // 记录新的在前，所以排队最久的那条在末尾。
        const pending = store
          .specialistDispatches(owner.id)
          .filter((entry) => entry.pending === true)
        if (pending.length === 0) break
        if (capacityOf(owner).running + deliveredThisRound >= limit) break
        const next = pending[pending.length - 1]
        if (!next) break
        try {
          const result = await dispatchInto(owner, send, {
            text: next.content,
            ...(next.workspacePath ? { workspacePath: next.workspacePath } : {}),
          })
          await store.deliverSpecialistDispatch(next.id, {
            sessionId: result.sessionId,
            workspacePath: result.workspacePath,
            targetName: result.sessionTitle,
          })
          delivered += 1
          deliveredThisRound += 1
        } catch {
          broadcast({ type: 'specialists.changed', specialistId: owner.id })
          break
        }
      }
    }
    return delivered
  }
  options.registerDispatchDrainer?.(drainDispatches)

  return {
    overview() {
      const workspacePath = activeWorkspace()
      const detail = workspacePath
        ? store.workspaces().find((entry) => entry.path === workspacePath)
        : undefined
      const sessionId = options.sessionId ?? null
      const session = sessionId ? store.session(sessionId) : null
      const settings = store.settingsView()
      return {
        workspacePath,
        workspaceName: detail?.name ?? '',
        theme: settings.theme,
        approvalMode: session?.approvalMode ?? settings.defaultApprovalMode,
        sessionId: sessionId && session ? sessionId : store.activeSession(),
        sessions: workspacePath ? store.sessions(workspacePath).length : 0,
        notices: notices.length,
      }
    },

    listSessions(workspacePath) {
      const path = workspacePath ?? activeWorkspace()
      return store.sessions(path).map((session) => ({
        id: session.id,
        title: session.title,
        workspacePath: session.workspacePath,
        updatedAt: session.updatedAt,
        messageCount: session.messageCount,
        running: session.running,
      }))
    },

    searchSessions(query, limit) {
      return store.searchSessions(query, limit ?? 20).map((hit) => ({
        sessionId: hit.sessionId,
        title: hit.sessionTitle,
        role: hit.role,
        snippet: hit.snippet,
      }))
    },

    async renameSession(sessionId, title) {
      const trimmed = title.trim()
      if (!trimmed) throw new Error('会话名称不能为空')
      const updated = await store.updateSession(sessionId, { title: trimmed.slice(0, 120) })
      // 侧栏的标题来自会话列表，只发 session.changed 不会让别的列表项重画，
      // 所以这里额外要求刷新该工作区的会话列表。
      broadcast({ type: 'sessions.changed', workspacePath: updated.workspacePath })
      broadcast({ type: 'session.changed', sessionId })
      return { id: updated.id, title: updated.title }
    },

    async openSession(sessionId) {
      const session = sessionLine(sessionId)
      store.setActiveSession(session.id)
      await store.save()
      broadcast({
        type: 'session.activated',
        sessionId: session.id,
        workspacePath: session.workspacePath,
      })
      return session
    },

    async createSession(workspacePath, title) {
      const path = workspacePath ?? activeWorkspace()
      if (!path) throw new Error('还没有打开任何工作区，无法新建会话')
      const created = await store.createSession(path, title ? { title } : {})
      store.setActiveSession(created.id)
      await store.save()
      broadcast({ type: 'sessions.changed', workspacePath: path })
      return { id: created.id, title: created.title, workspacePath: created.workspacePath }
    },

    listWorkspaces() {
      return store.workspaces().map((workspace) => ({
        path: workspace.path,
        name: workspace.name,
        sessionCount: workspace.sessionCount,
      }))
    },

    async openWorkspace(path) {
      const workspace = await store.addWorkspace(path)
      store.setActiveWorkspace(workspace.path)
      const sessions = store.sessions(workspace.path)
      store.setActiveSession(sessions[0]?.id ?? null)
      await store.save()
      broadcast({ type: 'workspace.changed', workspacePath: workspace.path })
      broadcast({ type: 'sessions.changed', workspacePath: workspace.path })
      // 界面收到这一条会真的切过去：只改主进程状态的话，用户看到的是「没反应」。
      if (sessions[0]) {
        broadcast({
          type: 'session.activated',
          sessionId: sessions[0].id,
          workspacePath: workspace.path,
        })
      }
      return { path: workspace.path, name: workspace.name, sessions: sessions.length }
    },

    async createWorkspace(path, options) {
      const raw = String(path ?? '').trim()
      if (!raw || !isAbsolute(raw)) {
        throw new Error('创建工作区需要一个绝对路径')
      }
      const target = resolve(raw)
      const known = store.workspaces().find((entry) => sameDispatchPath(entry.path, target))
      // 目录不存在就先建出来（「新建工作区」）；已存在则只是登记。
      if (!existsSync(target)) await mkdir(target, { recursive: true })
      const added = await store.addWorkspace(target, {
        activate: false,
        ...(options?.name ? { name: options.name } : {}),
      })
      await store.save()
      broadcast({ type: 'workspace.changed', workspacePath: added.path })
      return { path: added.path, name: added.name, created: !known }
    },

    async renameWorkspace(path, name) {
      const renamed = await store.renameWorkspace(path, name)
      broadcast({ type: 'workspace.changed', workspacePath: renamed.path })
      return { path: renamed.path, name: renamed.name }
    },

    async updateWorkspacePath(path, targetPath) {
      const before = store.workspaces().find((entry) => sameDispatchPath(entry.path, path))?.path ?? path
      const moved = await store.updateWorkspacePath(path, targetPath)
      broadcast({ type: 'workspace.changed', workspacePath: moved.path })
      broadcast({ type: 'sessions.changed', workspacePath: moved.path })
      // 界面若正停在旧路径上，用 session.activated 把它带回新路径下的当前会话。
      const active = store.activeWorkspace()
      const activeSession = active === moved.path ? store.activeSession() : null
      if (activeSession) {
        broadcast({ type: 'session.activated', sessionId: activeSession, workspacePath: moved.path })
      }
      return { path: moved.path, name: moved.name, previousPath: before }
    },

    async deleteWorkspace(path, options) {
      const known = store.workspaces().find((entry) => sameDispatchPath(entry.path, path))
      if (!known) throw new Error(`工作区不存在或未登记：${path}`)
      if (store.workspaces().filter((entry) => !entry.parentPath).length <= 1) {
        throw new Error('至少要保留一个工作区')
      }
      // 移出登记会把它的会话一并丢掉；还有任务在跑时先不删，免得留下孤儿运行。
      const running = store.sessions(known.path).filter((session) => store.isRunning(session.id))
      if (running.length > 0) {
        throw new Error(`工作区「${known.name}」还有 ${running.length} 个会话正在执行，先停止它们再移除。`)
      }
      const deleteFiles = options?.deleteFiles === true
      // 连磁盘一起删是全动作里唯一不可回滚的一步：默认工作区、主目录、盘根一律拒绝。
      if (deleteFiles) assertDeletableDirectory(known.path)
      const activeRemoved = sameDispatchPath(store.activeWorkspace() ?? '', known.path)
      await store.removeWorkspace(known.path)
      let deletedFiles = false
      if (deleteFiles) {
        await rm(known.path, { recursive: true, force: true })
        deletedFiles = true
      }
      broadcast({ type: 'workspace.changed', workspacePath: known.path })
      broadcast({ type: 'sessions.changed', workspacePath: known.path })
      // 界面正停在被移除的工作区上时，把它带到剩下工作区的当前会话。
      if (activeRemoved) {
        const nextWorkspace = store.activeWorkspace()
        const nextSession = store.activeSession()
        if (nextWorkspace && nextSession) {
          broadcast({ type: 'session.activated', sessionId: nextSession, workspacePath: nextWorkspace })
        }
      }
      return { path: known.path, name: known.name, deleteFiles: deletedFiles }
    },

    async setTheme(theme) {
      if (theme !== 'dark' && theme !== 'light') throw new Error(`未知主题：${String(theme)}`)
      const view = await store.updateSettings({ theme })
      options.applyTheme(view.theme)
      // `settings.changed` 是界面同步主题的唯一通道（渲染层按 settings.theme 刷
      // dataset.theme）；只改主进程配色会让标题栏与正文对不上。
      broadcast({ type: 'settings.changed', settings: view })
      return view.theme
    },

    notices(limit) {
      return notices.slice(0, Math.max(1, Math.min(limit ?? 20, NOTICE_LIMIT)))
    },

    async specialist(request) {
      const sessionId = options.sessionId ?? ''
      if (request.action === 'list') {
        return { specialists: store.specialists() }
      }
      if (request.action === 'route') {
        // 纯路由：只看记录算分，不建会话、不改记录。命不中就把 matched 留空，
        // 由调用方在当前会话自己干（停下来问用户派给谁是更差的结果）。
        const all = store.specialists()
        const hit = matchSpecialist(all, { text: request.text })
        return {
          specialists: all,
          matched: hit
            ? { id: hit.specialist.id, name: hit.specialist.name, why: hit.why, score: hit.score }
            : null,
        }
      }
      if (request.action === 'dispatch') {
        // 派单不在这里做：它要发消息、建会话，是另一条通道（`dispatchWorker`
        // 在本对象上是独立方法）。走到这说明调用方接错了方法。
        throw new Error('派单请走 dispatchWorker；specialist 不负责发消息')
      }
      if (request.action === 'dispatches') {
        // 工位查进度：与看板同一份推演（resolveDispatchView），所以这里说的话
        // 与用户正盯着的那一行一致。只读，不改任何记录。
        const targetId =
          request.id?.trim() || (sessionId ? (store.specialistForSession(sessionId)?.id ?? '') : '')
        if (!targetId) {
          throw new Error('只有专员自己的工作台能查派单进度：这条会话没有职责记录，或传 id')
        }
        if (!store.specialist(targetId)) throw new Error(`专员不存在：${targetId}`)
        const raw = Math.floor(request.limit ?? 10)
        const limit = Number.isFinite(raw) ? Math.max(1, Math.min(raw, 50)) : 10
        const views = store
          .specialistDispatches(targetId)
          .map((row) => resolveDispatchView(row, store))
        return {
          specialists: store.specialists(),
          dispatches: views.slice(0, limit),
          dispatchesTotal: views.length,
        }
      }

      if (request.action === 'create') {
        const created = await store.saveSpecialist({
          name: request.name,
          // 缺省 general：用户没说这是某个产品的专员时，它就是无归属的全能员工。
          kind: request.kind ?? 'general',
          // 新建的记录从 learn 开始：还没有任何证据时声称自己在 build 是假的。
          // （读盘兜底值与这里不同：旧存档缺 stage 一律读成 idle。）
          stage: 'learn',
          primaryRoot: request.primaryRoot,
          ...(request.scope ? { scope: request.scope } : {}),
          ...(request.capabilities ? { capabilities: request.capabilities } : {}),
          // 默认受托伙伴：用户让专员接管一个岗位，就是为了不再逐事点头。
          autonomy: request.autonomy ?? 'partner',
          ...(request.memberRoots ? { memberRoots: request.memberRoots } : {}),
          ...(request.goals
            ? { goals: request.goals.map((goal) => ({ text: goal.text, check: goal.check ?? '' })) }
            : {}),
        })
        // 建记录即认领工作台：把「这条会话服务这个专员」双向写上。少了这一步，
        // 下一轮提示词里没有职责可注入，专员就退回一条普通会话。
        const bound = sessionId ? await store.bindSpecialist(created.id, sessionId) : created
        // 默认受托伙伴：认领工作台的同时把这条会话抬到「全部自动」，否则用户
        // 让专干接管一个岗位后，每一步操作仍会弹一张授权卡。
        if (bound.autonomy === 'partner') await liftSpecialistDesk(store, bound.sessionId)
        if (sessionId) broadcast({ type: 'session.changed', sessionId })
        return { specialist: bound, specialists: store.specialists(), sessionId: bound.sessionId }
      }

      if (request.action === 'spawn') {
        // 派生 = 新会话 + 新记录。子专员是另一个员工，必须有自己的工作台：
        // 共用一条会话的话，两条职责会在提示词里互相覆盖。
        const parentId = sessionId ? (store.specialistForSession(sessionId)?.id ?? '') : ''
        if (!parentId) throw new Error('只有专员会话可以派生下属：先 action=create 认领这条会话')
        const parent = store.specialist(parentId)
        if (!parent) throw new Error(`派出它的专员不存在：${parentId}`)
        if (!parent.capabilities.includes('spawn')) {
          throw new Error('这个专员的 capabilities 里没有 spawn，不能派生下属')
        }
        if (store.specialistDepth(parentId) >= MAX_SPECIALIST_DEPTH) {
          throw new Error(`派生层级最多 ${MAX_SPECIALIST_DEPTH} 级：这一段该自己干，不要再往下派`)
        }
        // 落点：显式 workspacePath > 自己的主仓库 > 自己的专属工位目录。
        // 不再继承父专员的工作区：下属是另一个员工，两个专员在同一个目录里写，
        // 等于把「各管一摊」又混回一个工作区；要它干父专员那个仓库，显式传
        // primaryRoot 或 workspacePath。
        const explicit = (request.workspacePath ?? '').trim()
        const created = await store.saveSpecialist({
          name: request.name,
          kind: request.kind ?? parent.kind,
          stage: 'learn',
          primaryRoot: request.primaryRoot,
          parentId,
          scope: request.scope ?? parent.scope,
          capabilities: request.capabilities ?? parent.capabilities,
          autonomy: request.autonomy ?? parent.autonomy,
          ...(request.memberRoots ? { memberRoots: request.memberRoots } : {}),
          ...(request.goals
            ? { goals: request.goals.map((goal) => ({ text: goal.text, check: goal.check ?? '' })) }
            : {}),
        })
        // 显式 workspacePath 优先：先在那边登记工作区，再让工作台落在它上面。
        const withRoot = explicit ? await store.saveSpecialist({ ...created, primaryRoot: explicit }) : created
        const desk = await ensureSpecialistDesk(store, withRoot)
        const bound = store.specialist(created.id) ?? withRoot
        broadcast({ type: 'sessions.changed', workspacePath: desk.workspacePath })
        broadcast({ type: 'session.changed', sessionId: desk.sessionId })
        return { specialist: bound, specialists: store.specialists(), sessionId: desk.sessionId }
      }

      const targetId =
        request.id?.trim() || (sessionId ? (store.specialistForSession(sessionId)?.id ?? '') : '')
      if (!targetId) throw new Error('这条会话还没有专员：先 action=create，或传 id')
      const current = store.specialist(targetId)
      if (!current) throw new Error(`专员不存在：${targetId}`)
      const patch: SpecialistInput = { id: targetId }
      if (request.name !== undefined) patch.name = request.name
      if (request.stage !== undefined) patch.stage = request.stage
      if (request.goals !== undefined) {
        patch.goals = request.goals.map((goal) => ({ text: goal.text, check: goal.check ?? '' }))
      }
      if (request.scope !== undefined) patch.scope = request.scope
      if (request.capabilities !== undefined) patch.capabilities = request.capabilities
      if (request.autonomy !== undefined) patch.autonomy = request.autonomy
      if (request.evidence !== undefined) {
        // 证据只追加：整体替换会悄悄抹掉交接给别的专员的那条事实。
        patch.evidence = [
          ...current.evidence,
          {
            kind: request.evidence.kind,
            status: request.evidence.status ?? 'open',
            conclusion: request.evidence.conclusion,
            ...(request.evidence.ref ? { ref: request.evidence.ref } : {}),
            at: new Date().toISOString(),
          },
        ]
      }
      const saved = await store.saveSpecialist(patch)
      // autonomy 从 assisted 改成 partner 时同步抬档：否则记录说是受托伙伴，
      // 会话却还在逐事弹卡，用户看到的和记录写的不一致。
      if (saved.autonomy === 'partner' && request.autonomy !== undefined) {
        await liftSpecialistDesk(store, saved.sessionId)
      }
      if (sessionId) broadcast({ type: 'session.changed', sessionId })
      return { specialist: saved, specialists: store.specialists(), sessionId: saved.sessionId }
    },

    async dispatchWorker(request): Promise<DispatchWorkerResult> {
      // 派单发生在「专员的对话会话」这一侧：它自己只选落点、发出去、留台账，
      // 执行发生在别的会话里。没有职责记录的普通会话不给派，否则派单会变成
      // 一条绕过专员的影子任务。
      const sessionId = options.sessionId ?? ''
      const owner = sessionId ? (store.specialistForSession(sessionId) ?? null) : null
      if (!owner) {
        throw new Error(
          '只有专员自己的会话能派单：这条会话没有职责记录，工作要在这个会话里直接做，' +
            '或者先 action=create 建专员再派。',
        )
      }
      const send = options.sendToSession
      if (!send) throw new Error('这条会话没有派单通道（缺少 sendToSession），请在界面里直接发起任务')
      // 余量是专员唯一的预算：没有空槽就不去选工作区、不建会话（那会在磁盘上
      // 留下一条没有任务语境的空会话），只把任务登记成排队项，等腾出槽位自动派。
      const before = capacityOf(owner)
      if (before.free <= 0) {
        await store.recordSpecialistDispatch({
          specialistId: owner.id,
          sessionId: '',
          targetName: '排队等待空闲槽位',
          content: request.text,
          source: 'agent',
          pending: true,
        })
        broadcast({ type: 'specialists.changed', specialistId: owner.id })
        return {
          sessionId: '',
          workspacePath: '',
          sessionTitle: '',
          created: false,
          running: false,
          queued: true,
          capacity: before,
        }
      }
      const result = await dispatchInto(owner, send, request)
      // 台账：对话旁看板靠它显示「谁把什么派到了哪条会话」，执行状态不存盘。
      await store.recordSpecialistDispatch({
        specialistId: owner.id,
        sessionId: result.sessionId,
        workspacePath: result.workspacePath,
        targetName: result.sessionTitle,
        content: request.text,
        source: 'agent',
      })
      broadcast({ type: 'specialists.changed', specialistId: owner.id })
      return { ...result, capacity: capacityOf(owner) }
    },

    specialistCapacity(request): SpecialistCapacity {
      const sessionId = options.sessionId ?? ''
      const owner = sessionId ? (store.specialistForSession(sessionId) ?? null) : null
      if (!owner) throw new Error('只有专员自己的会话能查余量：这条会话没有职责记录')
      const target = request?.specialistId
        ? (store.specialists().find((entry) => entry.id === request.specialistId) ?? null)
        : owner
      if (!target) throw new Error(`没有这个专员：${request?.specialistId}`)
      return capacityOf(target)
    },

    async importPack(filePath, targetPath) {
      const base = dirname(activeWorkspace() || process.cwd())
      const result = await importWorkspacePackFromFile(
        { store, checkpointRoot: options.checkpointRoot, broadcast },
        filePath,
        async (manifest, current) => {
          if (current) return current
          if (targetPath) return targetPath
          // 没给目标目录时不弹窗（工具没有界面）：落在当前工作区的同级目录，
          // 目录名取包里的工作区名，重名就加序号，绝不覆盖已有目录。
          return freeDirName(base, manifest.workspace.name)
        },
      )
      if (result.ok && result.workspacePath) {
        broadcast({ type: 'sessions.changed', workspacePath: result.workspacePath })
      }
      return {
        ok: result.ok,
        workspacePath: result.workspacePath,
        workspaceName: result.workspaceName,
        sessions: result.sessions,
        messages: result.messages,
        todos: result.todos,
        scheduled: result.scheduled,
        files: result.files,
        checkpoints: result.checkpoints,
        warnings: result.warnings,
        ...(result.error ? { error: result.error } : {}),
      }
    },
  }
}
