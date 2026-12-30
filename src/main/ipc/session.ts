// 会话、消息、运行控制、搜索、文件与文档、记忆、知识与检查点。
// 由 index.ts 的 registerIpc 机械搬出：只把 handle 换成 ctx.handle，其余语句逐字保留。
import type { IpcContext } from '../ipc-context'
import { app, BrowserWindow, dialog, nativeImage, session, shell } from 'electron'
import { writeFile, stat } from 'node:fs/promises'
import { collectSessionArtifacts } from '../agent/artifacts'
import { collectSessionLinks } from '../../shared/session-links'
import { buildSessionReport } from '../agent/session-report'
import {
  capRunMessages,
  dialogueAfterStream,
  dialogueAroundStream,
  dialoguePage,
  dialoguePageAfter,
  dialoguePageAround,
  diskTailPage,
  runMessages,
} from '../session-page'
import { isDocumentWindowContents, openDocumentWindow, switchDocumentTab, closeDocumentTab, documentTabsFor } from '../document-window'
import { previewRootFor } from '../preview-root'
import { setUnreadCount } from '../unread-badge'
import { join } from 'node:path'
import { globalMemoryService } from '../global-memory-service'
import { knowledgePairsFor } from '../search'
import { listDirectory, MAX_UPLOAD_BYTES, previewFile, resolveExisting } from '../workspace'
import { renderDocumentPdf } from '../office-render'
import { explainOpenError, openFileInBrowser } from '../browser-open'
import { listSessionChanges, revertSessionFile } from '../changes'
import { browserAccountService } from '../browser/service'
import { localizeChanges, localizeMain } from '../localize'
import { parseUploadBatch } from '../../shared/uploads'
import { normalizeCheckpointScope } from '../../shared/checkpoint-ignore'
import type {
  ApprovalMode,
  CheckpointRestoreMode,
  CheckpointScope,
  MessageDelivery,
  MessageOptions,
  MessageSearchFilter,
  Session,
  SessionPage,
  SessionPageOptions,
  StoredMessage,
} from '../../shared/types'

export function registerSessionIpc(ctx: IpcContext): void {
  /** 账号库是会话资源的一部分：会话删除、副本继承都要动它。 */
  const browserAccounts = (): ReturnType<typeof browserAccountService> =>
    browserAccountService(app.getPath('userData'))


  /**
   * 拖拽或粘贴来的文件。渲染进程能拿到磁盘路径的（拖拽、资源管理器复制）
   * 只传路径，主进程自己复制；拿不到路径的（剪贴板里的虚拟文件）才传字节。
   */
  ctx.handle('pilot:upload-files', async (workspacePath: unknown, input: unknown) => {
    const requested = typeof workspacePath === 'string' ? workspacePath.trim() : ''
    if (!requested) throw new Error('当前会话没有工作区，无法上传文件')
    const known = ctx.store.workspaces().find((entry) => ctx.pathKey(entry.path) === ctx.pathKey(requested))
    if (!known) throw new Error('文件只能上传到已经打开的工作区')
    return ctx.importUploadBatch(known.path, parseUploadBatch(input))
  })


  /**
   * 粘贴进来的图片没有磁盘文件：先解成位图，再走和「图片」按钮同一套压缩，
   * 这样两条链路的体积上限与失败文案不会分叉。
   */
  ctx.handle('pilot:paste-image', async (input: unknown) => {
    const record = input && typeof input === 'object' ? (input as Record<string, unknown>) : {}
    const data = record.data
    if (!(data instanceof ArrayBuffer) && !ArrayBuffer.isView(data)) {
      throw new Error('剪贴板里没有可用的图片')
    }
    const bytes = ctx.uploadBytes(data as ArrayBuffer | Uint8Array)
    if (bytes.length === 0) throw new Error('剪贴板里没有可用的图片')
    if (bytes.length > MAX_UPLOAD_BYTES) throw new Error('图片太大，请压缩后再添加')
    const image = nativeImage.createFromBuffer(bytes)
    if (image.isEmpty()) throw new Error('无法识别剪贴板里的图片')
    return ctx.encodeMessageImage(image)
  })


  ctx.handle('pilot:session-model', async (sessionId: string, modelId: string) => {
    const updated = await ctx.store.setSessionModel(sessionId, modelId)
    // 只影响下一次请求；运行中的任务保持已经开始的这一轮。
    ctx.broadcast({ type: 'session.changed', sessionId })
    return updated
  })


  ctx.handle('pilot:sessions-list', (workspacePath: string) => ctx.store.sessions(workspacePath))

  ctx.handle('pilot:session-get', (sessionId: string) => ctx.store.session(sessionId))

  ctx.handle(
    'pilot:session-page',
    async (
      sessionId: string,
      before?: string,
      limit?: number,
      options?: SessionPageOptions,
    ): Promise<SessionPage | null> => {
      // 未加载过的会话直接从转写文件读一页（尾部倒着读、或从 `after` 往后流式读）：
      // `ctx.store.session()` 会把整份转写同步读进内存，247 MB 的会话要卡住主进程
      // 约 2 秒，点会话、翻页、跳搜索命中都会跟着「卡死」。
      if (!ctx.store.bodyLoaded(sessionId)) {
        const head = ctx.store.sessionHead(sessionId)
        if (!head) return null
        if (options?.after) {
          const cursor = dialogueAfterStream(options.after, limit)
          await ctx.store.streamMessages(sessionId, (message) => cursor.visit(message))
          return cursor.page(head) ?? diskTailPage(ctx.store, head, limit, true)
        }
        return diskTailPage(ctx.store, head, limit, Boolean(options?.dialogue), before)
      }
      const session = ctx.store.session(sessionId)
      if (!session) return null
      // A dialogue page leaves execution steps out; the reader loads a run on
      // demand instead of dragging every old tool call into the window.
      if (options?.after) return dialoguePageAfter(session, options.after, limit)
      return options?.dialogue ? dialoguePage(session, before, limit) : ctx.sessionPage(session, before, limit)
    },
  )

  ctx.handle(
    'pilot:session-process',
    async (sessionId: string, runId: string, limit?: number): Promise<StoredMessage[]> => {
      // 未加载的会话从磁盘流式挑出这一轮：展开一条旧执行步骤不该把整份转写拉进内存。
      if (!ctx.store.bodyLoaded(sessionId)) {
        if (!ctx.store.sessionHead(sessionId)) return []
        const found: StoredMessage[] = []
        await ctx.store.streamMessages(sessionId, (message) => {
          if (message.runId !== runId) return
          found.push(message)
          // 只留最后 2000 条：一轮再长，capRunMessages 也只要尾部那几百条。
          if (found.length > 2_000) found.shift()
        })
        return capRunMessages(found, limit)
      }
      const session = ctx.store.session(sessionId)
      if (!session) return []
      return runMessages(session.messages, runId, limit)
    },
  )

  ctx.handle(
    'pilot:session-around',
    async (
      sessionId: string,
      messageId: string,
      limit?: number,
      options?: SessionPageOptions,
    ): Promise<SessionPage | null> => {
      // 搜索命中跳转：未加载的会话异步逐行读转写，只留命中附近一页正文（含每轮的
      // 执行步骤摘要）。把整份转写 hydrate 进主进程会同步卡住约 2 秒，这就是用户
      // 点一下搜索结果整个界面卡死的根因。
      if (options?.dialogue && !ctx.store.bodyLoaded(sessionId)) {
        const head = ctx.store.sessionHead(sessionId)
        if (!head) return null
        const cursor = dialogueAroundStream(messageId, limit)
        await ctx.store.streamMessages(sessionId, (message) => cursor.visit(message))
        // 命中已经不在转写里（被改/删过）：退回最新一页正文。
        return cursor.page(head) ?? diskTailPage(ctx.store, head, limit, true)
      }
      const session = ctx.store.session(sessionId)
      if (!session) return null
      // 搜索命中跳转用正文窗口：不把整条转写（含工具输出）拉进渲染进程。
      return options?.dialogue
        ? dialoguePageAround(session, messageId, limit)
        : ctx.sessionPageAround(session, messageId, limit)
    },
  )

  ctx.handle(
    'pilot:search',
    (query: string, limit?: number, filter?: MessageSearchFilter) =>
      ctx.store.searchSessions(query, limit, filter),
  )

  ctx.handle('pilot:knowledge-pairs', (sessionId: string, query?: string, limit?: number) => {
    const session = ctx.store.session(sessionId)
    if (!session) throw new Error('Session not found')
    // Desktop and the local browser console both read this over IPC/loopback:
    // no relay frame budget, so return the replies whole instead of the 3.2k
    // clipped copy the phone page gets.
    return knowledgePairsFor(session.messages, typeof query === 'string' ? query : '', limit, {
      clip: false,
    })
  })

  ctx.handle('pilot:session-links', (sessionId: string) => {
    const session = ctx.store.session(sessionId)
    if (!session) throw new Error('Session not found')
    return collectSessionLinks(session.messages)
  })

  ctx.handle('pilot:session-transcript', (sessionId: string): string => {
    const session = ctx.store.session(sessionId)
    if (!session) throw new Error('Session not found')
    return ctx.transcriptText(session.messages)
  })

  /**
   * 会话报告：拿最新一轮 run 的统计 + 这一轮的消息，拼成人读的 Markdown。
   * 没有 run 记录时返回 null，界面显示「这一轮还没有可报告的运行」而不是编一份。
   */
  const sessionReportOf = (sessionId: string) => {
    const target = ctx.store.session(sessionId)
    if (!target) throw new Error('Session not found')
    const runs = ctx.store
      .runs(target.workspacePath)
      .filter((run) => run.sessionId === sessionId)
      .sort((a, b) => a.startedAt.localeCompare(b.startedAt))
    const run = runs[runs.length - 1]
    if (!run) return null
    // 只取这一轮的消息：更早的轮次会混进别人的写文件记录。
    const messages = target.messages.filter((message) => message.runId === run.id)
    return buildSessionReport({
      run,
      messages,
      ...(target.title ? { sessionTitle: target.title } : {}),
    })
  }

  ctx.handle('pilot:session-report', (sessionId: string) => sessionReportOf(sessionId))

  /**
   * 把报告存成 Markdown 文件。默认落在工作区根、文件名取报告标题；
   * 用户取消或没有可报告的运行都返回 null，界面据此不提示成功。
   */
  ctx.handle('pilot:session-report-save', async (sessionId: string) => {
    const target = ctx.store.session(sessionId)
    if (!target) throw new Error('Session not found')
    const report = sessionReportOf(sessionId)
    if (!report) return null
    const base = report.title.replace(/[\\/:*?"<>|\r\n]+/g, '-').trim().slice(0, 80) || 'session-report'
    const picked = await dialog.showSaveDialog({
      title: 'Save session report',
      defaultPath: join(target.workspacePath, `${base}.md`),
      filters: [{ name: 'Markdown', extensions: ['md'] }],
    })
    if (picked.canceled || !picked.filePath) return null
    await writeFile(picked.filePath, report.markdown, 'utf8')
    return picked.filePath
  })

  ctx.handle('pilot:session-activate', async (sessionId: string) => {
    if (!ctx.store.session(sessionId)) return
    ctx.store.setActiveSession(sessionId)
    await ctx.store.save()
  })

  /**
   * 一轮跑完但用户没在看它：侧栏留一枚应用内提醒（不弹框、不发系统通知）。
   * 与手机端 `unreadSessions` 同一套语义，标记落在会话分片里，冷启动仍在。
   */
  ctx.handle('pilot:session-unread-mark', async (sessionId: string, failed: boolean) => {
    await ctx.store.markSessionUnread(sessionId, Boolean(failed))
    // 返回落盘后的工作区：调用方要用它刷新「真正属于该会话」的那份列表。
    // 一次后台运行未必属于当前打开的工作区，按当前工作区刷就会刷错地方（徽标不出现）。
    return ctx.store.session(sessionId)?.workspacePath
  })

  /** 用户打开该会话：提醒就此消失（没有标记就不写盘）。 */
  ctx.handle('pilot:session-unread-clear', async (sessionId: string) => {
    await ctx.store.clearSessionUnread(sessionId)
  })

  /**
   * 渲染层汇总的「跑完待查看」条数。
   *
   * 计数只能在渲染层算——它才看得见全部工作区的会话列表与远程会话；主进程拿到数
   * 只负责画：窗口标题前缀、托盘提示、窗口不在前台时闪一下任务栏。都不弹框。
   */
  ctx.handle('pilot:unread-count', (count: number) => {
    setUnreadCount(count)
  })

  ctx.handle('pilot:session-create', async (workspacePath: string) => {
    const created = await ctx.store.createSession(workspacePath)
    return created
  })

  ctx.handle('pilot:session-delete', async (sessionId: string) => {
    if (ctx.runner.isRunning(sessionId)) await ctx.runner.cancelRun(sessionId)
    await ctx.store.deleteSession(sessionId)
    await ctx.checkpoints.removeSession(sessionId)
    // 账号绑定属于会话资源，但由 store.onSessionsDropped 统一释放（同一回调
    // 也盖住手机端删会话、移除工作区与会话超上限敦古），这里不重复调用。
  })

  ctx.handle(
    'pilot:session-update',
    async (
      sessionId: string,
      input: { title?: string; approvalMode?: ApprovalMode; favorite?: boolean },
    ) => {
      const updated = await ctx.store.updateSession(sessionId, input)
      if (input.approvalMode) ctx.runner.setApprovalMode(sessionId, updated.approvalMode)
      return updated
    },
  )

  // 会话收藏是跨工作区的汇总视图：单条收藏态由 session-update 的 favorite 写入。
  ctx.handle('pilot:favorite-sessions', () => ctx.store.favoriteSessions())


  ctx.handle(
    'pilot:message-send',
    (sessionId: string, content: string, delivery: MessageDelivery, options?: MessageOptions) =>
      ctx.runner.sendMessage(sessionId, content, delivery, options),
  )

  ctx.handle('pilot:run-cancel', (sessionId: string) => ctx.runner.cancelRun(sessionId))

  ctx.handle('pilot:run-pause', (sessionId: string) => ctx.runner.pauseRun(sessionId))

  ctx.handle('pilot:run-continue', (sessionId: string) => ctx.runner.continueRun(sessionId))

  ctx.handle('pilot:message-edit', (sessionId: string, messageId: string, content: string) =>
    ctx.runner.editMessage(sessionId, messageId, content),
  )

  ctx.handle('pilot:message-delete', (sessionId: string, messageId: string) =>
    ctx.runner.deleteMessage(sessionId, messageId),
  )

  ctx.handle('pilot:run-regenerate', (sessionId: string) => ctx.runner.regenerate(sessionId))

  ctx.handle('pilot:run-retry', (sessionId: string) => ctx.runner.retryRun(sessionId))

  ctx.handle(
    'pilot:approval-decide',
    (callId: string, approved: boolean, reason?: string, remember?: boolean) =>
      ctx.runner.decideApproval(callId, approved, reason, remember === true),
  )


  ctx.handle('pilot:session-fork', async (sessionId: string) => {
    if (ctx.runner.isRunning(sessionId)) {
      throw new Error('请先等待当前任务结束（或暂停）再创建副本')
    }
    const fork = await ctx.store.forkSession(sessionId)
    // 副本接着用同一批平台账号：每平台仍只一个，原会话的绑定不受影响。
    await browserAccounts().store.inheritSessions(sessionId, fork.id)
    return fork
  })

  ctx.handle('pilot:session-artifacts', (sessionId: string) => {
    const session = ctx.store.session(sessionId)
    if (!session) throw new Error('Session not found')
    return collectSessionArtifacts(session.messages)
  })

  ctx.handle('pilot:changes-list', async (sessionId: string) => {
    const session = ctx.store.session(sessionId)
    if (!session) throw new Error('Session not found')
    return localizeChanges(await listSessionChanges(session, ctx.checkpoints), ctx.store.uiLocale())
  })

  // 长驻进程：它们的生命周期是 Pilot 的，不属于某一轮对话，所以不走
  // session.changed，而是自己的两个通道 + `process.changed` 事件。
  ctx.handle('pilot:processes-list', (sessionId?: string) => ctx.runner.listProcesses(sessionId))

  ctx.handle('pilot:processes-stop', async (processId: string, sessionId?: string) => {
    const remaining = await ctx.runner.stopProcess(processId, sessionId)
    const label = ctx.store.uiLocale() === 'en' ? 'closed' : '已关闭'
    ctx.broadcast({
      type: 'notice',
      level: 'info',
      message: `进程 ${processId} ${label}，并已通知智能体。`,
    })
    return remaining
  })

  ctx.handle('pilot:processes-output', (processId: string, tailLines?: number) =>
    ctx.runner.processOutput(processId, tailLines),
  )

  ctx.handle('pilot:change-revert', async (sessionId: string, path: string) => {
    const session = ctx.store.session(sessionId)
    if (!session) throw new Error('Session not found')
    if (ctx.runner.isRunning(sessionId)) throw new Error('请先等待当前任务结束或暂停后再撤销')
    const result = await revertSessionFile(session, ctx.checkpoints, path)
    ctx.broadcast({ type: 'session.changed', sessionId })
    return result
  })

  // 行级评论：读、增、删三个通道。改变时广播 session.changed，手机端与
  // 另一个窗口也会拿到新的评论列表（它们都走同一条详情通道）。
  ctx.handle('pilot:change-comments-list', (sessionId: string) =>
    ctx.store.changeComments(sessionId),
  )

  ctx.handle(
    'pilot:change-comment-add',
    async (
      sessionId: string,
      input: {
        path: string
        line: string
        side: 'add' | 'del' | 'ctx'
        occurrence: number
        text: string
      },
    ) => {
      if (!input || typeof input !== 'object') throw new Error('评论参数无效')
      const comment = await ctx.store.addChangeComment(sessionId, input)
      ctx.broadcast({ type: 'session.changed', sessionId })
      return comment
    },
  )

  ctx.handle('pilot:change-comment-remove', async (sessionId: string, commentId: string) => {
    await ctx.store.removeChangeComment(sessionId, commentId)
    ctx.broadcast({ type: 'session.changed', sessionId })
  })

  ctx.handle('pilot:checkpoints-list', async (sessionId: string) => {
    const list = await ctx.checkpoints.list(sessionId)
    const locale = ctx.store.uiLocale()
    return list.map((checkpoint) => ({
      ...checkpoint,
      label: localizeMain(checkpoint.label, locale),
    }))
  })

  ctx.handle(
    'pilot:checkpoint-preview',
    async (
      workspacePath: string,
      // 设置页拿还没保存的草稿来算「切到仅源码会少存多少」，所以这两项可以从
      // 调用方来；省略时用已保存的设置，其它调用方（打开工作区提示）不变。
      options?: { ignore?: readonly string[]; scope?: CheckpointScope },
    ) => {
      if (!ctx.store.workspaces().some((entry) => entry.path === workspacePath)) {
        throw new Error('Workspace not found')
      }
      const stored = ctx.store.settings()
      const ignore = Array.isArray(options?.ignore)
        ? options.ignore.filter((entry): entry is string => typeof entry === 'string')
        : stored.checkpointIgnore
      return ctx.checkpoints.preview({
        workspacePath,
        ignore,
        scope: normalizeCheckpointScope(options?.scope ?? stored.checkpointScope),
      })
    },
  )

  ctx.handle('pilot:checkpoint-create', async (sessionId: string, label?: string) => {
    const session = ctx.store.session(sessionId)
    if (!session) throw new Error('Session not found')
    if (ctx.runner.isRunning(sessionId)) throw new Error('请先等待当前任务结束或暂停后再创建回退点')
    const english = ctx.store.uiLocale() === 'en'
    return ctx.checkpoints.create({
      sessionId,
      workspacePath: session.workspacePath,
      label:
        label?.trim() ||
        (english
          ? `Manual snapshot ${new Date().toLocaleString('en-US')}`
          : `手动快照 ${new Date().toLocaleString('zh-CN')}`),
      messageCount: session.messages.length,
      trigger: 'manual',
      retention: ctx.store.settings().checkpointRetention,
      maxBytes: ctx.store.settings().checkpointMaxBytes,
      ignore: ctx.store.settings().checkpointIgnore,
      scope: ctx.store.settings().checkpointScope,
    })
  })

  ctx.handle(
    'pilot:checkpoint-restore',
    async (sessionId: string, checkpointId: string, mode: CheckpointRestoreMode) => {
      if (ctx.runner.isRunning(sessionId)) {
        throw new Error('请先等待当前任务结束或暂停后再回退')
      }
      const result = await ctx.checkpoints.restore(sessionId, checkpointId, mode)
      ctx.broadcast({ type: 'session.changed', sessionId })
      return result
    },
  )

  ctx.handle(
    'pilot:memory-add',
    async (path: string, content: string, scope?: 'global' | 'project') => {
      if (scope === 'global') {
        const entry = await globalMemoryService(app.getPath('userData')).add(content, 'user')
        ctx.broadcast({ type: 'memory.changed', workspacePath: path })
        return { ...entry, scope: 'global' as const }
      }
      const entry = await ctx.store.addMemory(path, content, 'user')
      ctx.broadcast({ type: 'memory.changed', workspacePath: path })
      return entry
    },
  )

  ctx.handle(
    'pilot:memory-delete',
    async (path: string, memoryId: string, scope?: 'global' | 'project') => {
      if (scope === 'global') {
        await globalMemoryService(app.getPath('userData')).remove(memoryId)
      } else {
        await ctx.store.deleteMemory(path, memoryId)
      }
      ctx.broadcast({ type: 'memory.changed', workspacePath: path })
    },
  )

  ctx.handle('pilot:run-reflect', async (sessionId: string, runId: string) => {
    const session = ctx.store.session(sessionId)
    if (!session) throw new Error('Session not found')
    const entries = await ctx.runner.evolution.reflect(session.workspacePath, runId, true)
    if (entries.length > 0) {
      ctx.broadcast({ type: 'memory.changed', workspacePath: session.workspacePath })
    }
    return entries
  })


  ctx.handle('pilot:files-list', async (path: string, directory: string) => {
    await resolveExisting(path, '.')
    return listDirectory(path, directory || '.')
  })

  ctx.handle('pilot:file-preview', async (path: string, file: string) => {
    await resolveExisting(path, '.')
    return previewFile(path, file)
  })

  ctx.handle('pilot:file-reveal', async (path: string, file: string) => {
    const target = await resolveExisting(path, file)
    shell.showItemInFolder(target)
  })

  /**
   * Hand one workspace file to the system application: the escape hatch for a
   * document the in-app preview cannot draw (.doc, .xls, an encrypted PDF, a
   * 64 MB scan). The path is resolved inside the open workspace first, so the
   * OS never receives a path the file browser could not have reached.
   */
  ctx.handle('pilot:file-open', async (path: string, file: string) => {
    const target = await resolveExisting(path, file)
    const error = await shell.openPath(target)
    if (error) throw new Error(error)
  })

  /**
   * Hand a workspace file to the system browser, not to its default handler.
   *
   * `.html` is the case this exists for: `openPath` follows the user's file
   * association, which may be an editor, while a page that only looks wrong in
   * the sandboxed in-app frame needs a real browser origin. The file URL goes
   * through `openExternal` so Windows/macOS pick the default browser; the path
   * is jail-checked first, so this cannot become an arbitrary-file opener.
   *
   * 交接本身放在 `openFileInBrowser`：`openExternal` 在 Windows 上会对网络盘、
   * OneDrive 占位文件等真实存在的文件返回 0x2「系统找不到指定的文件」，那条路
   * 失败时要退回关联程序，否则用户只看到一句英文系统错误，以为按钮坏了。
   */
  ctx.handle('pilot:file-open-browser', async (path: string, file: string) => {
    const target = await resolveExisting(path, file)
    const locale = ctx.store.uiLocale()
    const outcome = await openFileInBrowser(
      {
        openExternal: (url) => shell.openExternal(url),
        openPath: (candidate) => shell.openPath(candidate),
        exists: (candidate) => stat(candidate).then(() => true, () => false),
      },
      target,
    )

    if (!outcome.ok) {
      // 只记相对路径与系统原因：绝对路径不进日志，诊断包才不会变成路径清单。
      ctx.appLog?.write({
        area: 'files',
        event: 'open-in-browser.failed',
        level: 'warn',
        detail: { file, reason: outcome.reason, vanished: outcome.vanished },
      })
      throw new Error(
        outcome.vanished
          ? `${localizeMain('这个文件在打开前已经被移走或删除，刷新文件列表后再试', locale)}（${file}）`
          : `${localizeMain(explainOpenError(outcome.reason), locale)}（${file}）。${localizeMain('可点「在文件夹中显示」后手动打开', locale)}`,
      )
    }

    if (outcome.via === 'associated-app') {
      // 中文路径直接走关联程序是正常路径，不报 warn；只有浏览器那条路真失败过
      // 才记 warn，否则日志里全是假警报。
      ctx.appLog?.write({
        area: 'files',
        event: 'open-in-browser.associated-app',
        level: outcome.browserError ? 'warn' : 'info',
        detail: { file, browserError: outcome.browserError ?? '' },
      })
    }
  })

  /**
   * Draw an Office document the way its own application draws it.
   *
   * The in-app parsers recover text and nothing else, which is not enough to
   * judge a layout before editing it. This channel converts the file with the
   * bundled LibreOffice (an installed LibreOffice is the fallback) and returns
   * the PDF bytes; the renderer paints them with the PDF pager it already uses,
   * so no new protocol or web preferences are involved. A local WPS / Microsoft
   * Office is never driven from here: opening with the system application stays
   * the user's own explicit action.
   *
   * File access stays behind `resolveExisting`, exactly like `pilot:file-open`:
   * only a path the workspace jail allows can reach an office application.
   */
  ctx.handle('pilot:file-render', async (path: string, file: string) => {
    const target = await resolveExisting(path, file)
    return renderDocumentPdf(target)
  })


  /**
   * Open one file in its own window. The workspace still has to be one the user
   * opened, and the path is resolved (and jail-checked) before a window exists.
   *
   * 用 `previewRootFor` 而不是 `resolveExisting` 判根：收藏的文件可能属于**另一个**
   * 工作区，那种根也必须放行（它同样只来自用户打开过的工作区或收藏条目）。
   */
  ctx.handle('pilot:doc-open', async (workspace: string, file: string) => {
    const root = await previewRootFor(ctx.store, workspace)
    if (!root) throw new Error('This file is outside the open workspace')
    await resolveExisting(root, file)
    openDocumentWindow({
      workspace: root,
      relativePath: file,
      preload: join(__dirname, '../preload/index.js'),
      theme: ctx.store.settingsView().theme,
    })
  })

  /**
   * 挡不住的旧标签下标由纯函数拦下：越界就保持原状，不会把预览关掉。
   *
   * 这三个通道不接收 `IpcMainInvokeEvent`：`ctx.handle` 只把业务参数交给
   * handler（发送者由 `assertTrustedSender` 单独校验），在同一时刻只存在一个
   * 文档窗口的前提下，「当前窗口」就是身份。旧写法把 event 当第一个参数，
   * 拿到的却是业务参数，结果切换与关闭全变成无声的空操作。
   */
  ctx.handle('pilot:doc-tabs', () => {
    return documentTabsFor(null)
  })

  ctx.handle('pilot:doc-tab-activate', (index: number) => {
    return switchDocumentTab(null, index)
  })

  ctx.handle('pilot:doc-tab-close', (index: number) => {
    return closeDocumentTab(null, index)
  })

  /** What a standalone document window needs to paint itself like the app. */
  ctx.handle('pilot:doc-state', () => {
    const settings = ctx.store.settingsView()
    return {
      theme: settings.theme,
      fontSize: settings.fontSize,
      locale: ctx.store.uiLocale(),
      version: app.getVersion(),
      platform: process.platform,
    }
  })

  ctx.handle('pilot:doc-close', () => {
    const focused = BrowserWindow.getFocusedWindow()
    if (focused && isDocumentWindowContents(focused.webContents.id)) focused.close()
  })
}
