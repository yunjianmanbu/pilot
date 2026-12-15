// 待办、计划任务、待办队列与快捷命令。
// 由 index.ts 的 registerIpc 机械搬出：只把 handle 换成 ctx.handle，其余语句逐字保留。
import type { IpcContext } from '../ipc-context'
import type { FavoriteFileInput, QuickCommandInput, ScheduledTaskInput, TodoPriority } from '../../shared/types'
import type { BatchPlanInput } from '../../shared/types'
import type { BatchController } from '../agent/batches'
import { resolveExisting } from '../workspace'

export function registerWorkIpc(ctx: IpcContext): void {

  ctx.handle('pilot:queue-remove', (sessionId: string, taskId: string) =>
    ctx.runner.removeQueueItem(sessionId, taskId),
  )

  ctx.handle('pilot:queue-insert', (sessionId: string, taskId: string) =>
    ctx.runner.insertQueueItem(sessionId, taskId),
  )

  ctx.handle(
    'pilot:queue-update',
    (
      sessionId: string,
      taskId: string,
      content: string,
      attachments?: { images?: unknown; references?: unknown },
    ) => ctx.runner.updateQueueItem(sessionId, taskId, content, attachments),
  )

  ctx.handle('pilot:queue-to-todo', (sessionId: string, taskId: string) =>
    ctx.runner.convertQueueItemToTodo(sessionId, taskId),
  )

  ctx.handle('pilot:quick-commands-list', () => ctx.store.quickCommands())
  ctx.handle('pilot:quick-commands-save', (items: QuickCommandInput[]) =>
    ctx.store.saveQuickCommands(items),
  )

  /**
   * 收藏的文件：跨会话、跨重启的用户数据，落在 store 里而不是只放界面状态。
   * 新增时先 `resolveExisting` 确认文件真的在工作区里存在——收藏一个拼错的
   * 或已被删除的路径，点开只会得到一条报错。
   */
  ctx.handle('pilot:favorite-files', () => ctx.store.favoriteFiles())

  ctx.handle('pilot:favorite-add', async (input: FavoriteFileInput) => {
    const workspace = typeof input?.workspace === 'string' ? input.workspace : ''
    const path = typeof input?.path === 'string' ? input.path : ''
    if (!workspace || !path) throw new Error('missing workspace or path')
    await resolveExisting(workspace, path)
    return ctx.store.addFavoriteFile({
      workspace,
      path: path.replace(/\\/g, '/'),
      ...(typeof input?.name === 'string' && input.name ? { name: input.name } : {}),
    })
  })

  ctx.handle('pilot:favorite-remove', (id: string) => ctx.store.removeFavoriteFile(id))

  ctx.handle('pilot:scheduled-list', (sessionId: string) => ctx.store.scheduledTasks(sessionId))

  ctx.handle('pilot:scheduled-all', () => ctx.store.allScheduledTaskGroups())

  ctx.handle(
    'pilot:scheduled-add',
    async (sessionId: string, input: ScheduledTaskInput) => {
      const task = await ctx.store.addScheduledTask(sessionId, input)
      ctx.emitScheduled(sessionId)
      return task
    },
  )

  ctx.handle(
    'pilot:scheduled-update',
    async (
      sessionId: string,
      taskId: string,
      input: Partial<ScheduledTaskInput> & { enabled?: boolean },
    ) => {
      const task = await ctx.store.updateScheduledTask(sessionId, taskId, input)
      ctx.emitScheduled(sessionId)
      return task
    },
  )

  ctx.handle('pilot:scheduled-remove', async (sessionId: string, taskId: string) => {
    await ctx.store.removeScheduledTask(sessionId, taskId)
    ctx.emitScheduled(sessionId)
  })

  ctx.handle('pilot:todos-list', (sessionId: string) => ctx.store.todos(sessionId))

  ctx.handle('pilot:todos-all', () => ctx.store.allTodos())

  ctx.handle(
    'pilot:todo-add',
    async (
      sessionId: string,
      text: string,
      clientId?: string,
      priority?: TodoPriority,
      attachments?: { images?: unknown; references?: unknown },
    ) => {
      const todo = await ctx.store.addTodo(sessionId, text, 'user', clientId, priority, attachments)
      ctx.emitTodos(sessionId)
      return todo
    },
  )

  ctx.handle(
    'pilot:todo-update',
    async (
      sessionId: string,
      todoId: string,
      text: string,
      priority?: TodoPriority,
      attachments?: { images?: unknown; references?: unknown },
    ) => {
      const todo = await ctx.store.updateTodo(sessionId, todoId, text, priority, attachments)
      ctx.emitTodos(sessionId)
      return todo
    },
  )

  ctx.handle(
    'pilot:todo-priority',
    async (sessionId: string, todoId: string, priority: TodoPriority) => {
      const todo = await ctx.store.setTodoPriority(sessionId, todoId, priority)
      ctx.emitTodos(sessionId)
      return todo
    },
  )

  ctx.handle('pilot:todo-remove', async (sessionId: string, todoId: string) => {
    await ctx.store.removeTodo(sessionId, todoId)
    ctx.emitTodos(sessionId)
  })

  ctx.handle('pilot:todos-clear-sent', async (sessionId: string) => {
    await ctx.store.clearSentTodos(sessionId)
    ctx.emitTodos(sessionId)
  })

  ctx.handle('pilot:todo-send', async (sessionId: string, todoId: string) => {
    const todo = ctx.store.todo(sessionId, todoId)
    if (!todo) throw new Error('待办不存在')
    if (todo.status === 'sent') throw new Error('该待办已发送')
    // 待办带回图片/参照时一起发出去：以前只发 todo.text，图只存在于待办行上，
    // 用户看到「2 张图」却拿到一条纯文字任务。
    const result = await ctx.runner.sendMessage(sessionId, todo.text, 'queue', {
      images: todo.images,
      references: todo.references,
    })
    const updated = await ctx.store.markTodoSent(
      sessionId,
      todoId,
      ctx.runner.activeRun(sessionId)?.runId,
    )
    ctx.emitTodos(sessionId)
    return { ...result, todo: updated ?? todo }
  })

  ctx.handle('pilot:todos-send-all', async (sessionId: string) => {
    const pending = ctx.store
      .todos(sessionId)
      .filter((todo) => todo.status === 'pending')
      .reverse()
    let sent = 0
    let failed = 0
    for (const todo of pending) {
      try {
        await ctx.runner.sendMessage(sessionId, todo.text, 'queue', {
          images: todo.images,
          references: todo.references,
        })
        await ctx.store.markTodoSent(sessionId, todo.id, ctx.runner.activeRun(sessionId)?.runId)
        sent += 1
      } catch {
        failed += 1
      }
    }
    ctx.emitTodos(sessionId)
    return { sent, failed }
  })


  ctx.handle(
    'pilot:todo-to-schedule',
    async (sessionId: string, todoId: string, input: ScheduledTaskInput) => {
      const task = await ctx.store.convertTodoToSchedule(sessionId, todoId, input)
      ctx.emitScheduled(sessionId)
      ctx.emitTodos(sessionId)
      return task
    },
  )

  ctx.handle('pilot:scheduled-to-todo', async (sessionId: string, taskId: string) => {
    const todo = await ctx.store.convertScheduledTaskToTodo(sessionId, taskId)
    ctx.emitScheduled(sessionId)
    ctx.emitTodos(sessionId)
    return todo
  })

  /**
   * 分批计划：写、启动、重试、跳过、停、清。
   *
   * 驱动都在主进程（BatchController 自己发下一批），所以这几个频道只改盘上
   * 状态并返回最新计划；界面永远不靠「本地计时器 + 继续按钮」推下一批。
   */
  const batches = (): BatchController => {
    const controller = ctx.batches
    if (!controller) throw new Error('分批任务还没有就绪')
    return controller
  }

  ctx.handle('pilot:batches-list', (sessionId: string) => batches().list(sessionId))
  ctx.handle('pilot:batches-save', (sessionId: string, input: BatchPlanInput) =>
    batches().save(sessionId, input),
  )
  ctx.handle('pilot:batches-start', (sessionId: string) => batches().startNext(sessionId))
  ctx.handle('pilot:batch-retry', (sessionId: string, batchId: string) =>
    batches().retry(sessionId, batchId),
  )
  ctx.handle('pilot:batch-skip', (sessionId: string, batchId: string) =>
    batches().skip(sessionId, batchId),
  )
  ctx.handle('pilot:batches-stop', (sessionId: string) => batches().stop(sessionId))
  ctx.handle('pilot:batches-auto', (sessionId: string, autoAdvance: boolean) =>
    batches().setAutoAdvance(sessionId, autoAdvance),
  )
  ctx.handle('pilot:batches-clear', async (sessionId: string) => {
    await batches().clear(sessionId)
  })
}
