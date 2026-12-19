import { describe, expect, it, vi } from 'vitest'
import {
  clipReportText,
  dispatchReportMessage,
  reportableDispatches,
  type DispatchReportInput,
} from '../src/main/agent/dispatch-monitor'
import { AgentRunner } from '../src/main/agent/runner'
import type { Store } from '../src/main/store'
import type { SpecialistDispatch, RunStatus } from '../src/shared/types'

function dispatch(overrides: Partial<SpecialistDispatch> = {}): SpecialistDispatch {
  return {
    id: 'd1',
    specialistId: 'sp-1',
    sessionId: 's-worker',
    workspacePath: 'E:/repo',
    hostId: '',
    targetName: '仓库工作区',
    content: '统计源码行数并给出分目录结论',
    source: 'agent',
    createdAt: '2026-12-11T10:00:00.000Z',
    ...overrides,
  }
}

describe('reportableDispatches', () => {
  it('只挑落点就是这条会话、已投递且还没回报过的记录', () => {
    const list = [
      dispatch({ id: 'ours' }),
      dispatch({ id: 'other-session', sessionId: 's-other' }),
      dispatch({ id: 'queued', sessionId: '', pending: true }),
      dispatch({ id: 'already', reportedAt: '2026-12-11T10:05:00.000Z' }),
    ]
    expect(reportableDispatches(list, 's-worker').map((entry) => entry.id)).toEqual(['ours'])
  })

  it('会话 id 为空时不回报任何记录', () => {
    expect(reportableDispatches([dispatch()], '  ')).toEqual([])
  })

  it('同一条会话上的多条派单都要回报', () => {
    const list = [dispatch({ id: 'a' }), dispatch({ id: 'b' })]
    expect(reportableDispatches(list, 's-worker')).toHaveLength(2)
  })

  it('带 hostId 的远程派单不在本地汇报：它的会话 id 是另一台机器上的', () => {
    const list = [
      dispatch({ id: 'local' }),
      dispatch({ id: 'remote', hostId: 'mac-mini-dev', targetName: 'mac-mini-dev' }),
    ]
    expect(reportableDispatches(list, 's-worker').map((entry) => entry.id)).toEqual(['local'])
  })
})

describe('clipReportText', () => {
  it('短文本原样保留，只压掉首尾空白', () => {
    expect(clipReportText('  结论 42 行  ', 100)).toBe('结论 42 行')
  })

  it('超长时截断并加省略号', () => {
    const text = 'x'.repeat(50)
    const clipped = clipReportText(text, 10)
    expect(clipped).toHaveLength(10)
    expect(clipped.endsWith('…')).toBe(true)
  })
})

describe('dispatchReportMessage', () => {
  const base: DispatchReportInput = {
    dispatch: dispatch(),
    outcome: 'completed',
    answer: '统计完成：src 下 12 个文件，共 3400 行。',
    sessionTitle: '统计源码行数',
  }

  it('带上会话标题、落点与结果原文，并要求不要再派一次', () => {
    const message = dispatchReportMessage(base)
    expect(message).toContain('统计源码行数')
    expect(message).toContain('s-worker')
    expect(message).toContain('E:/repo')
    expect(message).toContain('3400 行')
    expect(message).toContain('finished (completed)')
    expect(message).toMatch(/do not dispatch it again/i)
    expect(message).toMatch(/Report this outcome to the user/i)
  })

  it('没有回答文字时明说这一轮没产出，而不是留空', () => {
    const message = dispatchReportMessage({ ...base, answer: '   ' })
    expect(message).toContain('no written answer')
  })

  it('失败时带错误原因，并要求先用平实的话说明失败', () => {
    const message = dispatchReportMessage({
      ...base,
      outcome: 'failed',
      error: '模型侧错误：余额不足',
    })
    expect(message).toContain('finished (failed)')
    expect(message).toContain('余额不足')
    expect(message).toMatch(/Tell the user what failed/i)
  })

  it('会话已改名时用新标题，拿不到标题才退回派单记录的名字', () => {
    expect(dispatchReportMessage({ ...base, sessionTitle: '新标题' })).toContain('新标题')
    expect(
      dispatchReportMessage({ ...base, sessionTitle: '', dispatch: dispatch({ targetName: '工作区甲' }) }),
    ).toContain('工作区甲')
  })

  it('超长结果被截断，任务正文也不会整段塞进汇报', () => {
    const message = dispatchReportMessage({
      ...base,
      answer: 'y'.repeat(5000),
      dispatch: dispatch({ content: 'z'.repeat(2000) }),
    })
    expect(message).toContain('…')
    expect(message.length).toBeLessThan(2200)
  })
})

/**
 * 接线层：runner 收尾时到底有没有把结果投回专员工位会话。
 *
 * 判据与文案在上面测过，这里测的是「谁在什么时候调用它、投给谁、报几次」——
 * 这层错了，专员拿不到结果，用户看到的就是「派出去没下文」。
 */
function fakeStore(seed: SpecialistDispatch[], deskSessionId: string) {
  const list = seed.map((entry) => ({ ...entry }))
  const reported: string[] = []
  const store = {
    // runner 构造时会订阅会话回收，假 store 只需给出这两个空壳。
    settings: () => ({ reapSessionProcesses: false }),
    onSessionsDropped: () => undefined,
    specialistForSession: (id: string) => (id === deskSessionId ? { id: 'sp-1' } : null),
    specialistDispatches: () => list,
    specialist: (id: string) => (id === 'sp-1' ? { id, sessionId: deskSessionId } : null),
    session: (id: string) => ({ id, title: '执行会话甲' }),
    markSpecialistDispatchReported: async (id: string) => {
      reported.push(id)
      const hit = list.find((entry) => entry.id === id)
      if (hit) hit.reportedAt = '2026-12-11T11:00:00.000Z'
      return true
    },
  } as unknown as Store
  return { store, list, reported }
}

function runnerFor(store: Store) {
  const runner = new AgentRunner(store, () => undefined)
  const sendMessage = vi.spyOn(runner, 'sendMessage').mockResolvedValue({ queued: true })
  const report = (sessionId: string, status: RunStatus, answer: string) =>
    (
      runner as unknown as {
        reportDispatches: (id: string, s: RunStatus, a: string) => Promise<void>
      }
    ).reportDispatches(sessionId, status, answer)
  return { runner, sendMessage, report }
}

describe('runner 收尾回报派单结果', () => {
  const seed = [
    dispatch({ id: 'ours' }),
    dispatch({ id: 'already', reportedAt: '2026-12-11T10:30:00.000Z' }),
    dispatch({ id: 'queued', sessionId: '', pending: true }),
    dispatch({ id: 'other', sessionId: 's-other' }),
  ]

  it('把结果作为 queue 消息投回专员工位，只报还没回报过的那一条', async () => {
    const { store, reported } = fakeStore(seed, 's-desk')
    const { sendMessage, report } = runnerFor(store)

    await report('s-worker', 'completed', '源码共 12.3 万行，分 6 个目录')

    expect(sendMessage).toHaveBeenCalledTimes(1)
    const [target, message, delivery] = sendMessage.mock.calls[0] ?? []
    expect(target).toBe('s-desk')
    // queue 而不是 insert：专员可能正在跟用户说话，这条汇报排在那轮之后。
    expect(delivery).toBe('queue')
    expect(String(message)).toContain('[dispatch result]')
    expect(String(message)).toContain('12.3 万行')
    expect(reported).toEqual(['ours'])
  })

  it('同一条派单不会报第二次（reportedAt 已经落下）', async () => {
    const { store } = fakeStore(seed, 's-desk')
    const { sendMessage, report } = runnerFor(store)

    await report('s-worker', 'completed', '第一次结果')
    await report('s-worker', 'completed', '又一次结果')

    expect(sendMessage).toHaveBeenCalledTimes(1)
  })

  it('暂停或中途取消不回报：任务还没结束，报了会让专员重派一遍', async () => {
    const { store, reported } = fakeStore(seed, 's-desk')
    const { sendMessage, report } = runnerFor(store)

    await report('s-worker', 'paused', '还没跑完')

    expect(sendMessage).not.toHaveBeenCalled()
    expect(reported).toEqual([])
  })

  it('专员工位自己的会话跑完不回报，否则它收到自己的消息', async () => {
    const { store, reported } = fakeStore(seed, 's-desk')
    const { sendMessage, report } = runnerFor(store)

    await report('s-desk', 'completed', '专员自己的回答')

    expect(sendMessage).not.toHaveBeenCalled()
    expect(reported).toEqual([])
  })
})
