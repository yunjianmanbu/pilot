import { describe, expect, it } from 'vitest'
import {
  shouldMarkUnread,
  unreadSignalForRunStatus,
  type MarkUnreadContext,
} from '../src/renderer/src/unread-signal'

/**
 * 「跑完了但人没看」的判定。
 *
 * 这两条判定错了，症状是用户直接反馈过的那种：任务跑完完全没感知（提醒永远
 * 不出现），或者在用户正盯着输出时每次收尾都冒一条（提醒变成噪音）。
 */

function ctx(overrides: Partial<MarkUnreadContext> = {}): MarkUnreadContext {
  return {
    sessionId: 'session-a',
    activeSessionId: 'session-b',
    view: 'chat',
    focused: true,
    ...overrides,
  }
}

describe('unreadSignalForRunStatus', () => {
  it('正常跑完留「已完成待查看」', () => {
    expect(unreadSignalForRunStatus('completed')).toBe('completed')
  })

  it('被步数或 token 预算截断的算失败待查看：任务其实没做完', () => {
    expect(unreadSignalForRunStatus('max_steps')).toBe('failed')
    expect(unreadSignalForRunStatus('token_limit')).toBe('failed')
  })

  it('用户自己停的不留提醒：暂停有常驻徽标，取消是他按的', () => {
    expect(unreadSignalForRunStatus('paused')).toBeNull()
    expect(unreadSignalForRunStatus('cancelled')).toBeNull()
  })
})

describe('shouldMarkUnread', () => {
  it('窗口在后台：无论看的是哪个会话都要提醒', () => {
    expect(shouldMarkUnread(ctx({ focused: false, activeSessionId: 'session-a' }))).toBe(true)
  })

  it('停在非对话页（待办 / 演进 / 模型）：人在别处，回来才看结果', () => {
    expect(shouldMarkUnread(ctx({ view: 'todos', activeSessionId: 'session-a' }))).toBe(true)
    expect(shouldMarkUnread(ctx({ view: 'memory', activeSessionId: 'session-a' }))).toBe(true)
  })

  it('前台、对话页、正是这个会话：人就看着，不标', () => {
    expect(shouldMarkUnread(ctx({ activeSessionId: 'session-a' }))).toBe(false)
  })

  it('前台看的是别的会话：B 跑完仍要提醒（模拟「在看 A 时 B 完成」）', () => {
    expect(shouldMarkUnread(ctx({ activeSessionId: 'session-b' }))).toBe(true)
  })

  it('没有打开的会话：提醒', () => {
    expect(shouldMarkUnread(ctx({ activeSessionId: null }))).toBe(true)
  })
})
