import { describe, expect, it } from 'vitest'
import type { ApprovalRequest, Session, StoredMessage } from '../src/shared/types'
import {
  buildObserverBrief,
  buildObserverContext,
  OBSERVER_SYSTEM_PROMPT,
  observerBriefText,
} from '../src/main/observer'

// 观察者在任务等用户授权时提问：材料里必须带上「正在等哪一步授权」，
// 否则模型只能照着旧步骤说「任务在跑」，用户看到的就像在复述简报。

function message(partial: Partial<StoredMessage> & Pick<StoredMessage, 'id' | 'role'>): StoredMessage {
  return {
    content: '',
    createdAt: '2026-01-01T00:00:00.000Z',
    ...partial,
  } as StoredMessage
}

function runningSession(messages: StoredMessage[]): Session {
  return {
    id: 'sess-1',
    title: '打本地安卓包',
    workspacePath: 'C:/work/demo',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    messages,
    queue: [],
    todos: [],
    approvalMode: 'auto',
    running: true,
    paused: false,
    canContinue: false,
    runInstruction: '打本地安卓包',
    runStartedAt: '2026-01-01T00:00:00.000Z',
  } as unknown as Session
}

function approval(patch: Partial<ApprovalRequest> = {}): ApprovalRequest {
  return {
    callId: 'call-1',
    runId: 'run-1',
    sessionId: 'sess-1',
    tool: 'run_command',
    risk: 'exec',
    arguments: { command: 'gradlew', args: ['assembleRelease'] },
    reason: '权限分类器建议确认：会联网下载依赖',
    ...patch,
  } as ApprovalRequest
}

const messages: StoredMessage[] = [
  message({ id: 'u1', role: 'user', content: '打本地安卓包', runId: 'run-1' }),
  message({
    id: 'a1',
    role: 'assistant',
    content: '',
    runId: 'run-1',
    toolCalls: [
      {
        id: 'call-1',
        name: 'run_command',
        arguments: { command: 'gradlew', args: ['assembleRelease'] },
      },
    ],
  } as unknown as StoredMessage),
]

describe('观察者简报带上待授权操作', () => {
  it('runner 有待批调用时，简报列出这一步和原因', () => {
    const brief = buildObserverBrief(
      runningSession(messages),
      Date.parse('2026-01-01T00:00:30.000Z'),
      [approval()],
    )
    expect(brief.approvals).toHaveLength(1)
    expect(brief.approvals[0]?.tool).toBe('run_command')
    expect(brief.approvals[0]?.target).toContain('gradlew assembleRelease')
    expect(brief.signals.some((signal) => signal.kind === 'approval')).toBe(true)
    const text = observerBriefText(brief)
    expect(text).toContain('正在等用户授权的操作')
    expect(text).toContain('会联网下载依赖')
  })

  it('没有待批调用时不出现授权段，信号里也没有 approval', () => {
    const brief = buildObserverBrief(
      runningSession(messages),
      Date.parse('2026-01-01T00:00:30.000Z'),
      [],
    )
    expect(brief.approvals).toEqual([])
    expect(brief.signals.some((signal) => signal.kind === 'approval')).toBe(false)
    expect(observerBriefText(brief)).not.toContain('正在等用户授权')
  })

  it('只取本会话的待批调用，其他会话的不混进来', () => {
    const brief = buildObserverBrief(
      runningSession(messages),
      Date.parse('2026-01-01T00:00:30.000Z'),
      [approval({ sessionId: 'other-session' })],
    )
    expect(brief.approvals).toEqual([])
  })

  it('观察者范围材料同样带上待批调用；工作区列表里该会话标为等待授权', () => {
    const session = runningSession(messages)
    const asked = buildObserverContext(
      session,
      'session',
      undefined,
      Date.parse('2026-01-01T00:00:30.000Z'),
      [approval()],
    )
    expect(asked.text).toContain('正在等用户授权的操作')
    const workspace = buildObserverContext(
      session,
      'workspace',
      { path: 'C:/work/demo', sessions: [session] },
      Date.parse('2026-01-01T00:00:30.000Z'),
      [approval()],
    )
    expect(workspace.text).toContain('[等待授权]')
  })

  it('系统提示词要求直接陈述任务此刻状态，不用「根据简报」转述', () => {
    expect(OBSERVER_SYSTEM_PROMPT).toContain('最新快照')
    expect(OBSERVER_SYSTEM_PROMPT).toContain('不要用「根据简报」')
  })
})
