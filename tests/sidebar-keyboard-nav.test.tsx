/**
 * 侧栏会话列表的上下键切换。
 *
 * 背景：选中一条会话后想接着看下一条，此前只能再去点一次鼠标。键盘路径做成
 * 两个纯函数（顺序、落点）加一个 DOM 锚点（`data-session-id`），这样列表的
 * 折叠状态、头尾边界都能直接用数据断言，不用起界面。
 *
 * 两条容易写错的判据：
 * 1. 折叠起来的组不能进顺序——按一下方向键跳到看不见的会话上，看起来就是「卡住了」；
 * 2. 焦点不在会话行上时不接管——聊天输入框的上下键是翻指令历史（composer.tsx），
 *    被侧栏抢走就等于删掉了那个功能。
 */
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { SessionSummary, WorkspaceSummary } from '../src/shared/types'
import { SessionRow } from '../src/renderer/src/components/SessionRow'
import {
  buildSessionGroups,
  keyboardSessionOrder,
  nextSessionId,
} from '../src/renderer/src/sidebar-groups'

function workspace(path: string): WorkspaceSummary {
  return {
    path,
    name: path.split(/[\\/]/).filter(Boolean).pop() ?? path,
    sessionCount: 0,
  } as WorkspaceSummary
}

function session(id: string, workspacePath: string, updatedAt: string): SessionSummary {
  return {
    id,
    title: `会话 ${id}`,
    workspacePath,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt,
    running: false,
  } as SessionSummary
}

const DESK = 'E:\\code\\agent\\manbu-agent-workspace'
const OTHER = 'E:\\code\\agent\\other-workspace'

/** 两个工作区，DESK 组里两条会话且更新更近（所以排在上面）。 */
const SESSIONS = [
  session('desk-new', DESK, '2026-12-03T02:00:00.000Z'),
  session('desk-old', DESK, '2026-12-03T01:00:00.000Z'),
  session('other-1', OTHER, '2026-12-02T00:00:00.000Z'),
]

const GROUPS = buildSessionGroups({
  sessions: SESSIONS,
  workspaces: [workspace(DESK), workspace(OTHER)],
})

describe('keyboardSessionOrder: 上下键用的行顺序', () => {
  it('与屏幕顺序一致（组按最新排序，组内同理）', () => {
    expect(keyboardSessionOrder(GROUPS, new Set(), false)).toEqual([
      'desk-new',
      'desk-old',
      'other-1',
    ])
  })

  it('折叠的组不进顺序：看不见的会话按不出来', () => {
    const deskKey = GROUPS[0]?.key ?? ''
    expect(keyboardSessionOrder(GROUPS, new Set([deskKey]), false)).toEqual(['other-1'])
  })

  it('搜索或筛选强制展开时，折叠状态不算数', () => {
    const deskKey = GROUPS[0]?.key ?? ''
    expect(keyboardSessionOrder(GROUPS, new Set([deskKey]), true)).toHaveLength(3)
  })
})

describe('nextSessionId: 上下键的落点', () => {
  const order = ['a', 'b', 'c']

  it('向下走一格、向上走一格', () => {
    expect(nextSessionId(order, 'a', 'ArrowDown')).toBe('b')
    expect(nextSessionId(order, 'b', 'ArrowUp')).toBe('a')
  })

  it('到头就停：不循环，也不跳回另一头', () => {
    expect(nextSessionId(order, 'c', 'ArrowDown')).toBeNull()
    expect(nextSessionId(order, 'a', 'ArrowUp')).toBeNull()
  })

  it('还没选中会话时落到第一条（按上也是，不跳到最底部）', () => {
    expect(nextSessionId(order, null, 'ArrowDown')).toBe('a')
    expect(nextSessionId(order, null, 'ArrowUp')).toBe('a')
  })

  it('当前会话不在顺序里（被折叠或被筛掉）时落第一条', () => {
    expect(nextSessionId(order, 'gone', 'ArrowDown')).toBe('a')
  })

  it('不接别的按键，也不在空列表上动作', () => {
    expect(nextSessionId(order, 'a', 'Enter')).toBeNull()
    expect(nextSessionId(order, 'a', 'ArrowLeft')).toBeNull()
    expect(nextSessionId([], null, 'ArrowDown')).toBeNull()
  })
})

describe('SessionRow: 键盘导航的 DOM 锚点', () => {
  const row = SESSIONS[0] as SessionSummary

  it('本地会话行带上 data-session-id', () => {
    const html = renderToStaticMarkup(
      <SessionRow session={row} active={false} dataSessionId={row.id} onSelect={() => {}} />,
    )
    expect(html).toContain(`data-session-id="${row.id}"`)
    expect(html).toContain('class="session-main"')
  })

  it('远程会话行不带：键盘切换不会把焦点抢到另一个分区', () => {
    const html = renderToStaticMarkup(
      <SessionRow session={row} active={false} remote onSelect={() => {}} />,
    )
    expect(html).not.toContain('data-session-id')
  })
})
