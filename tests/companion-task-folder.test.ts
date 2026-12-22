/**
 * 任务目录（TASK-*）在手机端要归到主工作区。
 *
 * 桌面端在默认工作区里新建任务时会建 `TASK-时间-标题` 子文件夹，并把它登记成
 * 带 parentPath 的子工作区。`sessions.list` 若把子工作区也遍历一遍，同一个任务
 * 会列两次，`workspaceName` 还是任务目录名，手机端就把任务目录当成独立工作区。
 */
import { describe, expect, it } from 'vitest'
import { getSession, listSessions } from '../src/main/companion/handlers/views'
import type { CompanionServer } from '../src/main/companion/server'
import type { Session, SessionSummary, StoredMessage, WorkspaceSummary } from '../src/shared/types'

const ROOT = 'C:\\Users\\me\\Documents\\Pilot'
const TASK = `${ROOT}\\TASK-20261222-1430-整理日志`

const workspaces = [
  {
    path: ROOT,
    name: 'Pilot 工作区',
    addedAt: '2026-12-01T00:00:00.000Z',
    lastOpenedAt: '2026-12-22T08:00:00.000Z',
    sessionCount: 2,
    hasMemory: false,
  },
  {
    path: TASK,
    name: 'TASK-20261222-1430-整理日志',
    addedAt: '2026-12-22T08:00:00.000Z',
    lastOpenedAt: '2026-12-22T08:00:00.000Z',
    sessionCount: 1,
    hasMemory: false,
    parentPath: ROOT,
  },
] as WorkspaceSummary[]

function summary(
  id: string,
  workspacePath: string,
  updatedAt: string,
  parentWorkspacePath?: string,
): SessionSummary & { workspaceName: string } {
  return {
    id,
    title: id,
    workspacePath,
    ...(parentWorkspacePath ? { parentWorkspacePath } : {}),
    // 旧电脑端的回包里任务会话带的是任务目录名，新逻辑要把它覆盖成主工作区名。
    workspaceName: parentWorkspacePath ? workspacePath.split('\\').pop() : 'Pilot 工作区',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt,
    running: false,
    paused: false,
    canContinue: false,
    messageCount: 0,
    queueCount: 0,
    todoCount: 0,
    approvalMode: 'manual',
    sessionModelId: '',
    plan: null,
  } as unknown as SessionSummary & { workspaceName: string }
}

const plain = summary('plain', ROOT, '2026-12-22T09:00:00.000Z')
const task = summary('task', TASK, '2026-12-22T10:00:00.000Z', ROOT)

function hostOf(): CompanionServer {
  return {
    options: {
      store: {
        workspaces: () => workspaces,
        // 与真 Store 一样：按主工作区取会话时把任务目录下的会话一起返回。
        sessions: (path: string) => (path === ROOT ? [plain, task] : path === TASK ? [task] : []),
        session: () => ({ ...task, messages: [], queue: [], todos: [] }) as unknown as Session,
        phoneRoots: () => [ROOT],
      },
      runner: {
        isRunning: () => false,
        pendingApprovalList: () => [],
        activeRun: () => null,
      },
    },
    phoneSafeMessages: (messages: StoredMessage[]) => messages,
  } as unknown as CompanionServer
}

describe('手机端任务目录归到主工作区', () => {
  it('sessions.list 不重复列出任务会话，也不把任务目录当成工作区名', () => {
    const data = listSessions(hostOf())

    expect(data.sessions.map((session) => session.id)).toEqual(['task', 'plain'])
    expect(data.sessions.find((session) => session.id === 'task')?.workspaceName).toBe('Pilot 工作区')
    expect(data.sessions.find((session) => session.id === 'plain')?.workspaceName).toBe('Pilot 工作区')
  })

  it('sessions.list 只回传主工作区，任务目录不作为独立工作区下发', () => {
    const data = listSessions(hostOf())

    expect(data.workspaces.map((workspace) => workspace.path)).toEqual([ROOT])
    expect(data.workspaces[0]?.name).toBe('Pilot 工作区')
  })

  it('sessions.get 的工作区名取主工作区，会话本身保留任务目录路径', () => {
    const data = getSession(hostOf(), { sessionId: 'task', limit: 10 })

    expect(data.workspaceName).toBe('Pilot 工作区')
    expect(data.session.workspacePath).toBe(TASK)
    expect(data.session.parentWorkspacePath).toBe(ROOT)
  })
})
