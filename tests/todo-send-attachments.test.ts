/**
 * 待办发送时的附件透传：`pilot:todo-send` 必须把待办行上的图片/参照交给 runner。
 *
 * 界面上的表现是用户看见「1 张图」，点发送却只发出去一句纯文字任务。
 * 这条链路跨了 ipc → runner 两层，静态读代码容易看漏，所以在 handler 这一层钉住。
 */
import { describe, expect, it, vi } from 'vitest'
import type { IpcContext } from '../src/main/ipc-context'
import { registerWorkIpc } from '../src/main/ipc/work'

const IMAGE = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

function harness(todo: Record<string, unknown>): {
  call: (channel: string, ...args: unknown[]) => Promise<unknown>
  sendMessage: ReturnType<typeof vi.fn>
  markTodoSent: ReturnType<typeof vi.fn>
} {
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  const sendMessage = vi.fn(async () => ({ queued: true }))
  const markTodoSent = vi.fn(async () => todo)
  const ctx = {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(channel, handler)
    },
    store: {
      todo: () => todo,
      todos: () => [todo],
      markTodoSent,
      addTodo: vi.fn(),
      updateTodo: vi.fn(),
      removeTodo: vi.fn(),
      setTodoPriority: vi.fn(),
      clearSentTodos: vi.fn(),
      favoriteFiles: vi.fn(),
    },
    runner: {
      sendMessage,
      activeRun: () => undefined,
      removeQueueItem: vi.fn(),
      insertQueueItem: vi.fn(),
      updateQueueItem: vi.fn(),
      convertQueueItemToTodo: vi.fn(),
    },
    emitTodos: vi.fn(),
  } as unknown as IpcContext
  registerWorkIpc(ctx)
  return {
    call: async (channel, ...args) => {
      const handler = handlers.get(channel)
      if (!handler) throw new Error(`未注册的通道：${channel}`)
      return handler(...args)
    },
    sendMessage,
    markTodoSent,
  }
}

describe('pilot:todo-send 的附件', () => {
  it('把待办行上的图片与参照一起交给 runner', async () => {
    const { call, sendMessage } = harness({
      id: 't1',
      status: 'pending',
      text: '看这张截图里的按钮',
      images: [IMAGE],
      references: ['src/renderer/src/components/Sidebar.tsx'],
    })

    await call('pilot:todo-send', 's1', 't1')

    expect(sendMessage).toHaveBeenCalledTimes(1)
    const [, text, delivery, options] = sendMessage.mock.calls[0] as unknown as [
      string,
      string,
      string,
      { images?: string[]; references?: string[] },
    ]
    expect(text).toBe('看这张截图里的按钮')
    expect(delivery).toBe('queue')
    expect(options.images).toEqual([IMAGE])
    expect(options.references).toEqual(['src/renderer/src/components/Sidebar.tsx'])
  })

  it('全部发送时同样带上每条待办自己的图片', async () => {
    const { call, sendMessage } = harness({
      id: 't1',
      status: 'pending',
      text: '第二张截图',
      images: [IMAGE],
    })

    await call('pilot:todos-send-all', 's1')

    expect(sendMessage).toHaveBeenCalledTimes(1)
    const options = (sendMessage.mock.calls[0] as unknown as unknown[])[3] as {
      images?: string[]
    }
    expect(options.images).toEqual([IMAGE])
  })
})
