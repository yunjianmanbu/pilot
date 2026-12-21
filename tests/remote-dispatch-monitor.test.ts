// 远程派单回执：派到另一台电脑上的任务结束以后，结论要自动回到专员的工位会话。
//
// 四块判据分开验：
// 1. `parseRemoteSessionProbe`：对端会话快照怎么读（在不在、跑没跑、上一轮结果、回答）；
// 2. `settleRemoteDispatch`：五态终态 completed / failed / stopped / lost / timeout；
// 3. `pendingRemoteDispatches`：哪几条台账需要查；
// 4. `RemoteDispatchWatcher.tick`：查、投、失败下一轮再试（终态都要投，不静默）。
import { describe, expect, it } from 'vitest'
import {
  REMOTE_DISPATCH_TIMEOUT_MS,
  RemoteDispatchWatcher,
  isRemoteSessionMissing,
  parseRemoteSessionProbe,
  pendingRemoteDispatches,
  remoteOutcomeNote,
  settleRemoteDispatch,
  toRemoteDispatchStatus,
  type RemoteDispatchReport,
} from '../src/main/agent/remote-dispatch-monitor'
import type { RunStatus, SpecialistDispatch } from '../src/shared/types'

function dispatch(overrides: Partial<SpecialistDispatch> = {}): SpecialistDispatch {
  return {
    id: 'd1',
    specialistId: 'sp-001',
    sessionId: 'remote-s-worker',
    workspacePath: 'E:/repo',
    hostId: 'mac-mini-dev',
    targetName: 'mac-mini-dev',
    content: '把构建脚本改好',
    source: 'agent',
    // 相对当前时间，避免写死日期过了 24 小时超时阈值后把「还在跑」的用例判成 timeout。
    createdAt: new Date(Date.now() - 60_000).toISOString(),
    ...overrides,
  }
}

/** 快照默认是「跑完了、有回答」，按需覆盖。 */
function probeSession(overrides: {
  exists?: boolean
  running?: boolean
  queueCount?: number
  paused?: boolean
  lastRunStatus?: RunStatus | string
  messages?: unknown[]
  title?: string
}): unknown {
  if (overrides.exists === false) return {}
  return {
    session: {
      id: 'remote-s-worker',
      title: overrides.title ?? '夜间构建',
      running: overrides.running ?? false,
      paused: overrides.paused,
      queueCount: overrides.queueCount ?? 0,
      ...(overrides.lastRunStatus ? { lastRunStatus: overrides.lastRunStatus } : {}),
      messages: overrides.messages ?? [
        { role: 'user', content: '把构建脚本改好' },
        { role: 'tool', content: 'tool output' },
        { role: 'assistant', content: '已经改完并跑了构建，产物 42 字节。' },
      ],
    },
    activeRun: overrides.running ? { runId: 'run-1' } : null,
  }
}

describe('parseRemoteSessionProbe', () => {
  it('不在跑、队列空、最后一条回答在用户消息之后：这一轮跑完了', () => {
    const probe = parseRemoteSessionProbe(probeSession({}))
    expect(probe).toEqual({
      exists: true,
      running: false,
      queued: false,
      paused: false,
      answered: true,
      answer: '已经改完并跑了构建，产物 42 字节。',
      title: '夜间构建',
    })
  })

  it('读出对端上一轮的结果 lastRunStatus，脏值不当结论', () => {
    expect(parseRemoteSessionProbe(probeSession({ lastRunStatus: 'failed' }))?.lastRunStatus).toBe(
      'failed',
    )
    expect(
      parseRemoteSessionProbe(probeSession({ lastRunStatus: 'weird-value' }))?.lastRunStatus,
    ).toBeUndefined()
  })

  it('回包是对象但没有 session（或 session 为 null）：这条会话在对方机器上已经不存在', () => {
    expect(parseRemoteSessionProbe(probeSession({ exists: false }))?.exists).toBe(false)
    expect(parseRemoteSessionProbe({ session: null })?.exists).toBe(false)
  })

  it('回包不是对象时什么都不说（null），不能误判成会话丢失', () => {
    expect(parseRemoteSessionProbe(null)).toBeNull()
    expect(parseRemoteSessionProbe('oops')).toBeNull()
  })

  it('还在跑（或有活跃 run）不算完成', () => {
    const probe = parseRemoteSessionProbe(probeSession({ running: true }))
    expect(probe?.running).toBe(true)
    expect(probe?.answered).toBe(false)
  })

  it('队列非空不算完成：刚派出去时对端还在排队，最后一条 assistant 是上一轮的', () => {
    const probe = parseRemoteSessionProbe(probeSession({ queueCount: 1 }))
    expect(probe?.queued).toBe(true)
    expect(probe?.answered).toBe(false)
  })

  it('暂停（paused 或 lastRunStatus=paused）时读成 paused，不算结束', () => {
    expect(parseRemoteSessionProbe(probeSession({ paused: true }))?.paused).toBe(true)
    expect(parseRemoteSessionProbe(probeSession({ lastRunStatus: 'paused' }))?.paused).toBe(true)
  })

  it('只有用户消息、还没出回答时不算完成', () => {
    const probe = parseRemoteSessionProbe(
      probeSession({
        messages: [
          { role: 'assistant', content: '上一轮的结论' },
          { role: 'user', content: '把构建脚本改好' },
        ],
      }),
    )
    expect(probe?.answered).toBe(false)
  })

  it('回答是多模态片段数组时只取文字部分', () => {
    const probe = parseRemoteSessionProbe(
      probeSession({
        messages: [
          { role: 'user', content: '把构建脚本改好' },
          {
            role: 'assistant',
            content: [
              { type: 'text', text: '改完了' },
              { type: 'image', data: 'xxx' },
            ],
          },
        ],
      }),
    )
    expect(probe?.answer).toBe('改完了')
    expect(probe?.answered).toBe(true)
  })
})

describe('settleRemoteDispatch：五态终态', () => {
  const createdAt = '2026-12-16T10:00:00.000Z'
  const now = Date.parse(createdAt) + 60_000

  it('上一轮 completed 结算为 completed', () => {
    const probe = parseRemoteSessionProbe(probeSession({ lastRunStatus: 'completed' }))
    expect(settleRemoteDispatch(probe!, createdAt, now)).toBe('completed')
  })

  it('上一轮 failed / max_steps 结算为 failed', () => {
    expect(
      settleRemoteDispatch(
        parseRemoteSessionProbe(probeSession({ lastRunStatus: 'failed' }))!,
        createdAt,
        now,
      ),
    ).toBe('failed')
    expect(
      settleRemoteDispatch(
        parseRemoteSessionProbe(probeSession({ lastRunStatus: 'max_steps' }))!,
        createdAt,
        now,
      ),
    ).toBe('failed')
  })

  it('上一轮 cancelled / interrupted 结算为 stopped', () => {
    expect(
      settleRemoteDispatch(
        parseRemoteSessionProbe(probeSession({ lastRunStatus: 'cancelled' }))!,
        createdAt,
        now,
      ),
    ).toBe('stopped')
    expect(
      settleRemoteDispatch(
        parseRemoteSessionProbe(probeSession({ lastRunStatus: 'interrupted' }))!,
        createdAt,
        now,
      ),
    ).toBe('stopped')
  })

  it('对端没有这条会话就是 lost（不管过了多久）', () => {
    const probe = parseRemoteSessionProbe(probeSession({ exists: false }))
    expect(settleRemoteDispatch(probe!, createdAt, now)).toBe('lost')
  })

  it('还没出结论（在跑 / 排队 / 暂停 / 没回答）在 24 小时内不结算', () => {
    const running = parseRemoteSessionProbe(probeSession({ running: true }))
    const paused = parseRemoteSessionProbe(probeSession({ paused: true }))
    const waiting = parseRemoteSessionProbe(
      probeSession({ messages: [{ role: 'user', content: '把构建脚本改好' }] }),
    )
    expect(settleRemoteDispatch(running!, createdAt, now)).toBeNull()
    expect(settleRemoteDispatch(paused!, createdAt, now)).toBeNull()
    expect(settleRemoteDispatch(waiting!, createdAt, now)).toBeNull()
  })

  it('从 createdAt 起满 24 小时还没有结论就结算为 timeout', () => {
    expect(REMOTE_DISPATCH_TIMEOUT_MS).toBe(24 * 60 * 60 * 1000)
    const running = parseRemoteSessionProbe(probeSession({ running: true }))
    expect(settleRemoteDispatch(running!, createdAt, now)).toBeNull()
    expect(settleRemoteDispatch(running!, createdAt, Date.parse(createdAt) + REMOTE_DISPATCH_TIMEOUT_MS)).toBe(
      'timeout',
    )
    expect(
      settleRemoteDispatch(
        running!,
        createdAt,
        Date.parse(createdAt) + REMOTE_DISPATCH_TIMEOUT_MS - 1,
      ),
    ).toBeNull()
  })

  it('超时的会话就算已经跑完，也先按对端的结论走 completed（结论优先于超时）', () => {
    const done = parseRemoteSessionProbe(probeSession({ lastRunStatus: 'completed' }))
    expect(
      settleRemoteDispatch(done!, createdAt, Date.parse(createdAt) + REMOTE_DISPATCH_TIMEOUT_MS * 3),
    ).toBe('completed')
  })

  it('每种非 completed 结论都有一句给专员看的简短说明', () => {
    for (const outcome of ['failed', 'stopped', 'lost', 'timeout'] as const) {
      expect(remoteOutcomeNote(outcome).length).toBeGreaterThan(5)
    }
    expect(remoteOutcomeNote('completed')).toBe('')
  })

  it('结算结论映射到「派给远程 Pilot」台账的状态', () => {
    expect(toRemoteDispatchStatus('completed')).toBe('done')
    expect(toRemoteDispatchStatus('failed')).toBe('failed')
    expect(toRemoteDispatchStatus('stopped')).toBe('stopped')
    expect(toRemoteDispatchStatus('lost')).toBe('lost')
    expect(toRemoteDispatchStatus('timeout')).toBe('timeout')
  })

  it('对端报「会话不存在」才算丢失；断线、忙不算', () => {
    expect(isRemoteSessionMissing(new Error('会话不存在'))).toBe(true)
    expect(isRemoteSessionMissing(new Error('Session not found'))).toBe(true)
    expect(isRemoteSessionMissing(new Error('offline'))).toBe(false)
    expect(isRemoteSessionMissing('timeout')).toBe(false)
  })
})

describe('pendingRemoteDispatches', () => {
  it('只挑带 hostId、已投递、还没回报、且有会话 id 的记录', () => {
    const list = [
      dispatch({ id: 'ours' }),
      dispatch({ id: 'local', hostId: '' }),
      dispatch({ id: 'queued', pending: true }),
      dispatch({ id: 'already', reportedAt: '2026-12-16T10:05:00.000Z' }),
      dispatch({ id: 'no-session', sessionId: '' }),
    ]
    expect(pendingRemoteDispatches(list).map((entry) => entry.id)).toEqual(['ours'])
  })
})

describe('RemoteDispatchWatcher', () => {
  function watcherFor(options: {
    dispatches: SpecialistDispatch[]
    probe?: unknown
    requestError?: Error
    deliverResult?: boolean
  }): {
    watcher: RemoteDispatchWatcher
    requests: Array<{ hostId: string; method: string; params?: Record<string, unknown> }>
    delivered: Array<{ dispatch: SpecialistDispatch; report: RemoteDispatchReport }>
    requested: string[]
  } {
    const requests: Array<{ hostId: string; method: string; params?: Record<string, unknown> }> = []
    const delivered: Array<{ dispatch: SpecialistDispatch; report: RemoteDispatchReport }> = []
    const requested: string[] = []
    const watcher = new RemoteDispatchWatcher({
      dispatches: () => options.dispatches,
      request: async (hostId, method, params) => {
        requests.push({ hostId, method, ...(params ? { params } : {}) })
        requested.push(hostId)
        if (options.requestError) throw options.requestError
        return options.probe ?? probeSession({})
      },
      deliver: async (entry, report) => {
        delivered.push({ dispatch: entry, report })
        const ok = options.deliverResult ?? true
        if (ok) entry.reportedAt = '2026-12-16T10:10:00.000Z'
        return ok
      },
    })
    return { watcher, requests, delivered, requested }
  }

  it('跑完了就投一次：文案用会话标题，正文截到回执上限', async () => {
    const { watcher, requests, delivered, requested } = watcherFor({
      dispatches: [dispatch({})],
    })
    expect(await watcher.tick()).toBe(1)
    expect(requests).toEqual([
      { hostId: 'mac-mini-dev', method: 'sessions.get', params: { sessionId: 'remote-s-worker' } },
    ])
    expect(requested).toEqual(['mac-mini-dev'])
    expect(delivered).toHaveLength(1)
    expect(delivered[0]?.report).toEqual({
      outcome: 'completed',
      answer: '已经改完并跑了构建，产物 42 字节。',
      sessionTitle: '夜间构建',
    })
  })

  it.each([
    ['failed', 'failed'],
    ['cancelled', 'stopped'],
    ['interrupted', 'stopped'],
  ] as const)('上一轮 %s 也要回投（%s），不静默', async (lastRunStatus, outcome) => {
    const { watcher, delivered } = watcherFor({
      dispatches: [dispatch({})],
      probe: probeSession({ lastRunStatus }),
    })
    expect(await watcher.tick()).toBe(1)
    expect(delivered).toHaveLength(1)
    expect(delivered[0]?.report.outcome).toBe(outcome)
    // 没有回答时回执正文用一句简短结论，不能是空串。
    expect(delivered[0]?.report.answer.length).toBeGreaterThan(5)
  })

  it('对端已经没有这条会话：按 lost 回投，不静默标掉', async () => {
    const { watcher, delivered } = watcherFor({
      dispatches: [dispatch({})],
      probe: probeSession({ exists: false }),
    })
    expect(await watcher.tick()).toBe(1)
    expect(delivered[0]?.report.outcome).toBe('lost')
    expect(delivered[0]?.report.answer).toContain('不存在')
  })

  it('对端报「会话不存在」这样的错误也按 lost 回投', async () => {
    const { watcher, delivered } = watcherFor({
      dispatches: [dispatch({})],
      requestError: new Error('会话不存在'),
    })
    expect(await watcher.tick()).toBe(1)
    expect(delivered[0]?.report.outcome).toBe('lost')
  })

  it('已经回报过的记录不再查', async () => {
    const { watcher, requests, delivered } = watcherFor({
      dispatches: [dispatch({ reportedAt: '2026-12-16T10:05:00.000Z' })],
    })
    expect(await watcher.tick()).toBe(0)
    expect(requests).toEqual([])
    expect(delivered).toEqual([])
  })

  it('对端还在跑时不投', async () => {
    const { watcher, delivered } = watcherFor({
      dispatches: [dispatch({})],
      probe: probeSession({ running: true }),
    })
    expect(await watcher.tick()).toBe(0)
    expect(delivered).toEqual([])
  })

  it('对端请求失败（断线这类）时这一轮跳过，不抛错也不标掉', async () => {
    const entry = dispatch({})
    const { watcher, delivered } = watcherFor({
      dispatches: [entry],
      requestError: new Error('offline'),
    })
    expect(await watcher.tick()).toBe(0)
    expect(delivered).toEqual([])
    expect(entry.reportedAt).toBeUndefined()
  })

  it('投递失败时不标 reportedAt，下一轮还能再试', async () => {
    const entry = dispatch({})
    const failing = watcherFor({ dispatches: [entry], deliverResult: false })
    expect(await failing.watcher.tick()).toBe(0)
    expect(entry.reportedAt).toBeUndefined()

    // 同一个条目（没标掉）下一轮再查再投
    const retry = watcherFor({ dispatches: [entry] })
    expect(await retry.watcher.tick()).toBe(1)
    expect(retry.delivered).toHaveLength(1)
  })

  it('会话标题为空时退回派单记录里的主机名', async () => {
    const { watcher, delivered } = watcherFor({
      dispatches: [dispatch({ targetName: 'mac-mini-dev' })],
      probe: probeSession({ title: '' }),
    })
    await watcher.tick()
    expect(delivered[0]?.report.sessionTitle).toBe('mac-mini-dev')
  })

  it('多条远程派单各自查各自的主机', async () => {
    const { watcher, requested, delivered } = watcherFor({
      dispatches: [
        dispatch({ id: 'a', hostId: 'mac-mini-dev', sessionId: 's-a' }),
        dispatch({ id: 'b', hostId: 'win-build', sessionId: 's-b' }),
      ],
    })
    expect(await watcher.tick()).toBe(2)
    expect(requested).toEqual(['mac-mini-dev', 'win-build'])
    expect(delivered).toHaveLength(2)
  })
})
