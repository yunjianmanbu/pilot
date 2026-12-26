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
import type { RunEvent } from '../../shared/types'
import type { Store } from '../store'
import { observeEvents } from '../diagnostics'
import { importWorkspacePackFromFile } from '../workspace-pack-import'
import type { PilotAppHost } from './tools/spec'

/** 两个路径是否指向同一个目录（Windows 上盘符与目录名大小写不敏感）。 */
function sameDispatchPath(left: string, right: string): boolean {
  if (!left || !right) return false
  const a = resolve(left)
  const b = resolve(right)
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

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
  const sessionLine = (sessionId: string | null): { id: string; title: string; workspacePath: string } => {
    const session = sessionId ? store.session(sessionId) : null
    if (!session) throw new Error(`会话不存在：${sessionId ?? '(空)'}`)
    return { id: session.id, title: session.title, workspacePath: session.workspacePath }
  }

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
