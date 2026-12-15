import { describe, expect, it } from 'vitest'
import { clearFinishedSessions } from '../src/main/companion/handlers/views'
import type { CompanionServer } from '../src/main/companion/server'
import type { Session } from '../src/shared/types'

// 手机上「清空」现在只清本地的提醒标记，电脑端一条记录都不删。
// 但已经发出去的 1.4.1 版手机端仍会调 sessions.clearFinished，
// 所以这个方法留作兼容闸门：回执里 deleted 恒为 0、deletedIds 恒为空，
// 传上来的 id 一律计入 skipped。真删会话只走 sessions.delete（会话行长按删除）。

function session(id: string, patch: Partial<Session> = {}): Session {
  return {
    id,
    title: id,
    workspacePath: 'E:/work',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    running: false,
    paused: false,
    messageCount: 0,
    queueCount: 0,
    todoCount: 0,
    approvalMode: 'manual',
    sessionModelId: '',
    messages: [],
    queue: [],
    todos: [],
    ...patch,
  } as Session
}

function hostOf(rows: Session[], running: string[] = []) {
  const deleted: string[] = []
  const checkpoints: string[] = []
  const notified: unknown[] = []
  const byId = new Map(rows.map((row) => [row.id, row]))
  const host = {
    options: {
      store: {
        session: (id: string) => byId.get(id) ?? null,
        deleteSession: async (id: string) => {
          deleted.push(id)
          byId.delete(id)
        },
      },
      runner: { isRunning: (id: string) => running.includes(id) },
      checkpoints: {
        removeSession: async (id: string) => {
          checkpoints.push(id)
        },
      },
    },
    notify: (event: unknown) => {
      notified.push(event)
    },
  } as unknown as CompanionServer
  return { host, deleted, checkpoints, notified }
}

describe('companion sessions.clearFinished', () => {
  it('never deletes a session, even the idle ones the phone thinks are finished', async () => {
    const { host, deleted, checkpoints, notified } = hostOf([
      session('done-1'),
      session('done-2'),
      session('busy'),
      session('paused', { paused: true }),
      session('queued', { queueCount: 2 }),
    ], ['busy'])

    const result = await clearFinishedSessions(host, {
      sessionIds: ['done-1', 'busy', 'paused', 'queued', 'done-2', 'missing'],
    })

    expect(result).toEqual({ deleted: 0, skipped: 6, deletedIds: [] })
    expect(deleted).toEqual([])
    // 回退点也不能被顺手清掉：记录还在，点开旧会话仍能回退。
    expect(checkpoints).toEqual([])
    expect(notified).toEqual([])
  })

  it('counts duplicate ids once, so the phone shows a believable number', async () => {
    const { host, deleted } = hostOf([session('a')])
    const result = await clearFinishedSessions(host, { sessionIds: ['a', 'a', 'a'] })
    expect(result).toEqual({ deleted: 0, skipped: 1, deletedIds: [] })
    expect(deleted).toEqual([])
  })

  it('ignores blank ids and still reports only real session ids', async () => {
    const { host, deleted } = hostOf([session('a'), session('b')])
    const result = await clearFinishedSessions(host, { sessionIds: ['a', '  ', 'b'] })
    expect(result).toEqual({ deleted: 0, skipped: 2, deletedIds: [] })
    expect(deleted).toEqual([])
  })

  it('rejects a request without an id list', async () => {
    const { host } = hostOf([session('a')])
    await expect(clearFinishedSessions(host, {})).rejects.toThrow('缺少要清空的任务')
  })
})
