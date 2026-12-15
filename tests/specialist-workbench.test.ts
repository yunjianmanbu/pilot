/**
 * 专员资源调度台的模型层：范围怎么算成可派活的行，一条任务怎么真的发出去。
 *
 * 这两件事都在界面上「看起来对」但很容易错在不可见的地方：
 * 范围是 `selected` 时多列一个工作区，用户就会把活派到没授权的地方；
 * 并发派单里一条失败若吞掉整批，用户看到的是「点了全部启动，只有一条动了」。
 * 所以这里只测纯逻辑（不发真请求、不渲染组件），模型被改错时先红在测试里。
 */
import { describe, expect, it } from 'vitest'
import type {
  RemoteHostView,
  ScheduledTask,
  ScheduledTaskGroup,
  Specialist,
  TodoGroup,
  TodoItem,
  WorkspaceSummary,
} from '../src/shared/types'
import {
  buildProgressReport,
  dispatchWorkbenchTask,
  dispatchWorkbenchTasks,
  scheduleWhenText,
  targetLabel,
  taskStatusLabel,
  workbenchRemoteHosts,
  workbenchSchedules,
  workbenchTodos,
  workbenchWorkspaces,
  type WorkbenchApi,
  type WorkbenchTarget,
} from '../src/renderer/src/components/specialist-workbench-model'

const DESK = 'E:/docs/Pilot/specialists/spec-1'

/** 只填被测函数读到的字段：其余按类型补空，改动范围收窄在这里。 */
function specialist(patch: Partial<Specialist> = {}): Specialist {
  return {
    id: 'spec-1',
    name: '支付专员',
    kind: 'general',
    primaryRoot: '',
    memberRoots: [],
    keywords: [],
    capabilities: [],
    autonomy: 'partner',
    scope: 'all',
    workspacePaths: [],
    remoteScope: 'all',
    remoteHostIds: [],
    goals: [],
    systemPrompt: '',
    createdAt: '',
    updatedAt: '',
    ...patch,
  } as Specialist
}

function workspace(path: string, name = path.split('/').pop() ?? path, sessionCount = 0): WorkspaceSummary {
  return { path, name, sessionCount } as WorkspaceSummary
}

function host(id: string, deviceName = id, state: RemoteHostView['state'] = 'online'): RemoteHostView {
  return { id, deviceName, state, kind: 'desktop' } as RemoteHostView
}

const WORKSPACES = [
  workspace('E:/code/a', 'a', 3),
  workspace('E:/code/b', 'b', 1),
  workspace(DESK, 'spec-1', 2),
]

describe('workbenchWorkspaces：范围三档', () => {
  it('all 列出当前全部工作区，且工位永远在清单里', () => {
    const rows = workbenchWorkspaces(specialist(), WORKSPACES, DESK)
    expect(rows.map((row) => row.path).sort()).toEqual(
      [DESK, 'E:/code/a', 'E:/code/b'].sort(),
    )
    expect(rows.every((row) => row.outsideList === false)).toBe(true)
    expect(rows.find((row) => row.path === DESK)?.isDesk).toBe(true)
  })

  it('selected 只认清单，工位不在清单里也照样可用', () => {
    const rows = workbenchWorkspaces(
      specialist({ scope: 'selected', workspacePaths: ['E:/code/b'] }),
      WORKSPACES,
      DESK,
    )
    expect(rows.map((row) => row.path).sort()).toEqual([DESK, 'E:/code/b'].sort())
    // 工位是「范围之外也永远可用」的那条例外，和 resource-gate 同一语义。
    expect(rows.find((row) => row.path === DESK)?.isDesk).toBe(true)
    expect(rows.some((row) => row.path === 'E:/code/a')).toBe(false)
  })

  it('roots 只认主仓库 + 成员仓库', () => {
    const rows = workbenchWorkspaces(
      specialist({ scope: 'roots', primaryRoot: 'E:/code/a', memberRoots: ['E:/code/b'] }),
      WORKSPACES,
      DESK,
    )
    expect(rows.map((row) => row.path).sort()).toEqual([DESK, 'E:/code/a', 'E:/code/b'].sort())
  })

  it('清单里有但当前工作区列表里没有的，标 outsideList 并保留路径', () => {
    const rows = workbenchWorkspaces(
      specialist({ scope: 'selected', workspacePaths: ['E:/code/已移除'] }),
      WORKSPACES,
      DESK,
    )
    const row = rows.find((entry) => entry.path === 'E:/code/已移除')
    expect(row).toBeDefined()
    expect(row?.outsideList).toBe(true)
    // 拿不到名字时退回路径，界面不会出现空标题。
    expect(row?.name).toBe('E:/code/已移除')
  })

  it('没有工位记录（旧存档）时不凭空造一行', () => {
    const rows = workbenchWorkspaces(specialist(), WORKSPACES, null)
    expect(rows.some((row) => row.isDesk)).toBe(false)
    expect(rows).toHaveLength(WORKSPACES.length)
  })
})

describe('workbenchRemoteHosts：远程范围', () => {
  const hosts = [host('h1', '工作室'), host('h2', '家里')]

  it('all 返回全部主机', () => {
    expect(workbenchRemoteHosts(specialist(), hosts)).toEqual({ hosts, outside: [] })
  })

  it('selected 只返回清单里的，缺失的 id 落到 outside 而不是被丢掉', () => {
    const result = workbenchRemoteHosts(
      specialist({ remoteScope: 'selected', remoteHostIds: ['h2', 'h9'] }),
      hosts,
    )
    expect(result.hosts.map((entry) => entry.id)).toEqual(['h2'])
    // 通道还没接上时列表可能为空，但「已授权过」这件事必须还能被看到和取消。
    expect(result.outside).toEqual(['h9'])
  })
})

describe('dispatchWorkbenchTask：三条发送路径', () => {
  function fakeApi(overrides: Partial<WorkbenchApi> = {}): WorkbenchApi & { calls: string[] } {
    const calls: string[] = []
    return {
      calls,
      createSession: async (workspacePath: string) => {
        calls.push(`createSession:${workspacePath}`)
        return { id: `sess-${workspacePath}` }
      },
      sendMessage: async (sessionId: string, content: string) => {
        calls.push(`sendMessage:${sessionId}:${content}`)
        return {}
      },
      createRemoteSession: async (hostId: string, workspacePath: string) => {
        calls.push(`createRemoteSession:${hostId}:${workspacePath}`)
        return { sessionId: `remote-${hostId}`, workspacePath }
      },
      sendRemoteMessage: async (hostId: string, sessionId: string, content: string) => {
        calls.push(`sendRemoteMessage:${hostId}:${sessionId}:${content}`)
        return {}
      },
      ...overrides,
    }
  }

  it('本机工作区：新建一条会话再发，返回这条会话与其工作区', async () => {
    const api = fakeApi()
    const target: WorkbenchTarget = { kind: 'local', path: 'E:/code/a', name: 'a' }
    const sent = await dispatchWorkbenchTask(api, { text: '修导出', target })
    expect(sent).toEqual({ sessionId: 'sess-E:/code/a', workspacePath: 'E:/code/a' })
    expect(api.calls).toEqual([
      'createSession:E:/code/a',
      'sendMessage:sess-E:/code/a:修导出',
    ])
  })

  it('远程主机：在对端建会话再发，hostId 一路带过去', async () => {
    const api = fakeApi()
    const target: WorkbenchTarget = {
      kind: 'remote',
      hostId: 'h2',
      hostName: '家里',
      path: 'D:/work/x',
      name: 'x',
    }
    const sent = await dispatchWorkbenchTask(api, { text: '跑测试', target })
    expect(sent).toEqual({ sessionId: 'remote-h2', workspacePath: 'D:/work/x' })
    expect(api.calls).toEqual([
      'createRemoteSession:h2:D:/work/x',
      'sendRemoteMessage:h2:remote-h2:跑测试',
    ])
  })

  it('专员工位：在工位目录另开一条会话，对话会话保持空闲', async () => {
    const api = fakeApi()
    const desk = { sessionId: 'desk-sess', workspacePath: 'E:/desk/spec-1' }
    const sent = await dispatchWorkbenchTask(api, { text: '整理待办', target: { kind: 'desk' } }, desk)
    expect(sent).toEqual({ sessionId: 'sess-E:/desk/spec-1', workspacePath: 'E:/desk/spec-1' })
    expect(api.calls).toEqual([
      'createSession:E:/desk/spec-1',
      'sendMessage:sess-E:/desk/spec-1:整理待办',
    ])
    // 关键：一次都不能往对话会话（desk-sess）里发，否则长任务会把对话堵住。
    expect(api.calls.some((call) => call.includes('desk-sess'))).toBe(false)
  })

  it('工位还没有目录时明确拒绝，而不是发到一条不存在的会话上', async () => {
    const api = fakeApi()
    await expect(
      dispatchWorkbenchTask(api, { text: 'x', target: { kind: 'desk' } }, null),
    ).rejects.toThrow()
    expect(api.calls).toEqual([])
  })
})

describe('dispatchWorkbenchTasks：并发与失败隔离', () => {
  it('三条任务同时对不同目标发出，一条失败不拖累其余两条', async () => {
    const started: string[] = []
    const api: WorkbenchApi = {
      createSession: async (workspacePath: string) => {
        started.push(workspacePath)
        return { id: `sess-${workspacePath}` }
      },
      sendMessage: async (sessionId: string) => {
        if (sessionId === 'sess-E:/code/b') throw new Error('目标工作区不可写')
        return {}
      },
      createRemoteSession: async (hostId: string) => {
        started.push(hostId)
        return { sessionId: `remote-${hostId}`, workspacePath: 'D:/x' }
      },
      sendRemoteMessage: async () => ({}),
    }

    const outcomes = await dispatchWorkbenchTasks(api, [
      { text: '一', target: { kind: 'local', path: 'E:/code/a', name: 'a' } },
      { text: '二', target: { kind: 'local', path: 'E:/code/b', name: 'b' } },
      { text: '三', target: { kind: 'remote', hostId: 'h1', hostName: '工作室', path: 'D:/x', name: 'x' } },
    ])

    expect(outcomes).toHaveLength(3)
    expect(outcomes.map((outcome) => outcome.ok)).toEqual([true, false, true])
    // 失败那条要把原因交回界面，而不是一句「失败」。
    expect(outcomes[1]?.ok === false && outcomes[1].error).toContain('不可写')
    // 三条都真的启动过：并发派单不能因为前一条慢就跳过后面。
    expect(started.sort()).toEqual(['E:/code/a', 'E:/code/b', 'h1'].sort())
  })

  it('空列表返回空结果，不抛错', async () => {
    const api: WorkbenchApi = {
      createSession: async () => ({ id: 'x' }),
      sendMessage: async () => ({}),
      createRemoteSession: async () => ({ sessionId: 'x', workspacePath: 'x' }),
      sendRemoteMessage: async () => ({}),
    }
    expect(await dispatchWorkbenchTasks(api, [])).toEqual([])
  })
})

describe('targetLabel', () => {
  it('三类目标各说清发到哪里', () => {
    expect(targetLabel({ kind: 'desk' })).toBe('专员工位')
    expect(targetLabel({ kind: 'local', path: 'E:/code/a', name: 'a' })).toBe('本机 · a')
    expect(
      targetLabel({ kind: 'remote', hostId: 'h1', hostName: '工作室', path: 'D:/x', name: 'x' }),
    ).toBe('工作室 · x')
  })
})

describe('taskStatusLabel', () => {
  it('已派发的再看会话是否在跑，其余看自己的状态', () => {
    expect(taskStatusLabel('queued')).toBe('排队中')
    expect(taskStatusLabel('starting')).toBe('启动中')
    expect(taskStatusLabel('failed')).toBe('失败')
    expect(taskStatusLabel('sent', true)).toBe('运行中')
    expect(taskStatusLabel('sent', false)).toBe('已跑完')
    // 还没有会话状态（刚发出去、轮询未回）时不能冒充「已跑完」。
    expect(taskStatusLabel('sent', undefined)).toBe('已派发')
  })
})

describe('buildProgressReport', () => {
  it('把每条任务的机器与会话带上，专员才能接着盯', () => {
    const report = buildProgressReport([
      {
        text: '修导出',
        target: { kind: 'local', path: 'E:/code/a', name: 'a' },
        status: 'sent',
        running: true,
        sessionId: 'sess-1',
      },
      {
        text: '重跑迁移',
        target: { kind: 'remote', hostId: 'h2', hostName: '家里', path: 'D:/x', name: 'x' },
        status: 'failed',
        error: '主机离线',
      },
    ])
    expect(report).toContain('2 条任务')
    expect(report).toContain('运行中')
    expect(report).toContain('本机 · a')
    expect(report).toContain('sess-1')
    expect(report).toContain('家里 · x')
    expect(report).toContain('失败：主机离线')
    // 只调度与汇报：不能让专员把活接过来自己干。
    expect(report).toContain('不要自己动手执行')
    expect(report.split('\n')).toHaveLength(3)
  })

  it('没有派出任何东西时不生成消息', () => {
    expect(buildProgressReport([])).toBe('')
  })
})

function todo(id: string, text: string, patch: Partial<TodoItem> = {}): TodoItem {
  return {
    id,
    sessionId: 'sess-a',
    text,
    status: 'pending',
    source: 'user',
    createdAt: '2026-01-01T00:00:00.000Z',
    ...patch,
  } as TodoItem
}

function todoGroup(
  sessionId: string,
  workspacePath: string,
  todos: TodoItem[],
  sessionTitle = sessionId,
): TodoGroup {
  return { sessionId, sessionTitle, workspacePath, sessionUpdatedAt: '', todos }
}

function task(patch: Partial<ScheduledTask> & { id: string }): ScheduledTask {
  return {
    sessionId: 'sess-a',
    content: '做事',
    kind: 'daily',
    timeOfDay: '09:00',
    nextRunAt: '2026-01-02T01:00:00.000Z',
    enabled: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    ...patch,
  } as ScheduledTask
}

function scheduleGroup(
  sessionId: string,
  workspacePath: string,
  tasks: ScheduledTask[],
  sessionTitle = sessionId,
): ScheduledTaskGroup {
  return { sessionId, sessionTitle, workspacePath, sessionUpdatedAt: '', tasks }
}

describe('workbenchTodos：只认专员名下的待办', () => {
  const owner = { specialistId: 'spec-1', deskSessionId: 'sess-desk' }

  it('普通工作区会话的待办一条都不进工作台，哪怕它就落在专员的工作区里', () => {
    const view = workbenchTodos(
      [
        todoGroup('sess-a', 'E:/code/a', [todo('t1', '别人的待办')]),
        todoGroup('sess-desk', DESK, [todo('t2', '专员自己的', { specialistId: 'spec-1' })]),
      ],
      owner,
    )
    expect(view.rows.map((row) => row.id)).toEqual(['t2'])
    expect(view.pending).toBe(1)
    expect(view.sessions).toBe(1)
  })

  it('只取 pending：已发送的那条已经变成对话，不再列', () => {
    const view = workbenchTodos(
      [
        todoGroup('sess-desk', DESK, [
          todo('t1', '修导出', { specialistId: 'spec-1' }),
          todo('t2', '已经发出去了', { specialistId: 'spec-1', status: 'sent' }),
        ]),
      ],
      owner,
    )
    expect(view.rows.map((row) => row.text)).toEqual(['修导出'])
    expect(view.pending).toBe(1)
  })

  it('别的专员的待办不串到这边来', () => {
    const view = workbenchTodos(
      [todoGroup('sess-desk', DESK, [todo('t1', '别的人的活', { specialistId: 'spec-2' })])],
      owner,
    )
    expect(view.rows).toEqual([])
    expect(view.pending).toBe(0)
  })

  it('记在工位会话上但没带归属标记的旧数据不认（归属只认字段）', () => {
    const view = workbenchTodos([todoGroup('sess-desk', DESK, [todo('t1', '旧数据')])], owner)
    expect(view.rows).toEqual([])
  })

  it('记在专员名下的，跨会话跨工作区都照收，工位上的标 onDesk', () => {
    const view = workbenchTodos(
      [
        todoGroup('sess-desk', DESK, [todo('t1', '工位上的', { specialistId: 'spec-1' })]),
        todoGroup('sess-x', 'E:/code/x', [todo('t2', '执行会话里的', { specialistId: 'spec-1' })]),
      ],
      owner,
    )
    expect(view.rows.map((row) => row.id).sort()).toEqual(['t1', 't2'])
    expect(view.rows.find((row) => row.id === 't1')?.onDesk).toBe(true)
    expect(view.rows.find((row) => row.id === 't2')?.onDesk).toBe(false)
    expect(view.sessions).toBe(2)
  })

  it('排序：优先级高的在前，同优先级新的在上', () => {
    const view = workbenchTodos(
      [
        todoGroup('sess-desk', DESK, [
          todo('t1', '低', { specialistId: 'spec-1', priority: 'low' }),
          todo('t2', '高', { specialistId: 'spec-1', priority: 'high' }),
          todo('t3', '普通新的', {
            specialistId: 'spec-1',
            createdAt: '2026-02-01T00:00:00.000Z',
          }),
          todo('t4', '普通旧的', { specialistId: 'spec-1' }),
        ]),
      ],
      owner,
    )
    expect(view.rows.map((row) => row.id)).toEqual(['t2', 't3', 't4', 't1'])
  })

  it('超过上限只摆前几条，剩下的是 hidden 而不是悄悄丢掉', () => {
    const many = Array.from({ length: 7 }, (_, index) =>
      todo(`t${index}`, `第 ${index} 件`, { specialistId: 'spec-1' }),
    )
    const view = workbenchTodos([todoGroup('sess-desk', DESK, many)], owner, 5)
    expect(view.rows).toHaveLength(5)
    expect(view.pending).toBe(7)
    expect(view.hidden).toBe(2)
  })

  it('一条都没有时是 0，不是 undefined', () => {
    expect(workbenchTodos([], owner)).toEqual({ rows: [], pending: 0, sessions: 0, hidden: 0 })
  })
})

describe('workbenchSchedules：只认专员名下的定时任务', () => {
  const owner = { specialistId: 'spec-1', deskSessionId: 'sess-desk' }

  it('没派给它的任务一律不列，哪怕会话就在它的工作区里', () => {
    const view = workbenchSchedules(
      [
        scheduleGroup('sess-a', 'E:/code/a', [task({ id: 'k1', content: '别人的活' })]),
        scheduleGroup('sess-desk', DESK, [
          task({ id: 'k2', content: '专员自己的', specialistId: 'spec-1' }),
        ]),
      ],
      owner,
    )
    expect(view.rows.map((row) => row.id)).toEqual(['k2'])
    expect(view.rows[0]?.onDesk).toBe(true)
  })

  it('派给本专员的哪怕落在别的会话、别的目录也归它管', () => {
    const view = workbenchSchedules(
      [
        scheduleGroup('sess-x', 'E:/code/x', [
          task({ id: 'k1', content: '派到执行会话的', specialistId: 'spec-1' }),
        ]),
      ],
      owner,
    )
    expect(view.rows.map((row) => row.id)).toEqual(['k1'])
    expect(view.rows[0]?.onDesk).toBe(false)
  })

  it('别的专员名下的不串过来', () => {
    const view = workbenchSchedules(
      [scheduleGroup('sess-a', 'E:/code/a', [task({ id: 'k1', specialistId: 'spec-2' })])],
      owner,
    )
    expect(view.rows).toEqual([])
    expect(view.total).toBe(0)
  })

  it('排序：启用中的在前，其次下一次触发时间早的', () => {
    const view = workbenchSchedules(
      [
        scheduleGroup('sess-desk', DESK, [
          task({ id: 'later', content: '晚点', specialistId: 'spec-1', nextRunAt: '2026-02-01T01:00:00.000Z' }),
          task({ id: 'soon', content: '马上', specialistId: 'spec-1', nextRunAt: '2026-01-05T01:00:00.000Z' }),
          task({
            id: 'paused',
            content: '暂停了',
            specialistId: 'spec-1',
            enabled: false,
            nextRunAt: '2026-01-03T01:00:00.000Z',
          }),
        ]),
      ],
      owner,
    )
    expect(view.rows.map((row) => row.id)).toEqual(['soon', 'later', 'paused'])
    expect(view.total).toBe(3)
  })

  it('超过上限只摆前几条，剩下的是 hidden', () => {
    const tasks = Array.from({ length: 6 }, (_, index) =>
      task({
        id: `k${index}`,
        content: `第 ${index} 件`,
        specialistId: 'spec-1',
        nextRunAt: `2026-01-0${index + 1}T01:00:00.000Z`,
      }),
    )
    const view = workbenchSchedules([scheduleGroup('sess-desk', DESK, tasks)], owner)
    expect(view.rows).toHaveLength(5)
    expect(view.total).toBe(6)
    expect(view.hidden).toBe(1)
  })
})

describe('scheduleWhenText：「什么时候跑」写成人话', () => {
  it('四种周期各写各的，不拿日期冒充规律', () => {
    expect(scheduleWhenText(task({ id: 'k1', kind: 'daily', timeOfDay: '09:00' }))).toBe('每天 09:00')
    expect(scheduleWhenText(task({ id: 'k2', kind: 'interval', intervalMinutes: 60 }))).toBe('每 60 分钟')
    expect(scheduleWhenText(task({ id: 'k3', kind: 'watch' }))).toBe('文件变化时执行')
    expect(scheduleWhenText(task({ id: 'k4', kind: 'cron', cron: '0 9 * * 1-5' }))).toContain('09:00')
  })

  it('一次性的写出具体时刻', () => {
    const text = scheduleWhenText(
      task({ id: 'k5', kind: 'once', nextRunAt: '2026-01-02T01:00:00.000Z' }),
    )
    expect(text).toContain('执行一次')
  })

  it('一次性的没有可用时间时不编个日期出来', () => {
    expect(scheduleWhenText(task({ id: 'k6', kind: 'once', nextRunAt: '' }))).toBe('一次')
  })
})
