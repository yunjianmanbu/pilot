/**
 * 侧栏「专员 / 普通工作区」筛选的回归测试。
 *
 * 背景：存在专员之后，侧栏把专员工位会话和普通工作区会话混在同一个列表里，
 * 用户想「只看专员派了什么、只看自己的项目」时没法分辨。筛选加在
 * `buildSessionGroups` 的 `kind` 上，判据只有一条：这条会话的 id 是否在
 * `specialistSessionIds` 里——归属由主进程给，渲染层不重新推断。
 *
 * 第二条更要紧：只看专员时不能补空组。不然筛选后列出一堆「没有任何专员会话的
 * 普通工作区」，看起来像筛选没生效。
 */
import { describe, expect, it } from 'vitest'
import type { SessionSummary, WorkspaceSummary } from '../src/shared/types'
import {
  buildSessionGroups,
  nextSessionKind,
  SESSION_KIND_TABS,
} from '../src/renderer/src/sidebar-groups'

function workspace(path: string): WorkspaceSummary {
  return {
    path,
    name: path.split(/[\\/]/).filter(Boolean).pop() ?? path,
    sessionCount: 0,
  } as WorkspaceSummary
}

function session(id: string, workspacePath: string): SessionSummary {
  return {
    id,
    title: `会话 ${id}`,
    workspacePath,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-03T00:00:00.000Z',
    running: false,
  } as SessionSummary
}

const DESK = 'E:\\code\\agent\\manbu-agent-workspace'
const OTHER = 'E:\\code\\agent\\other-workspace'

const WORKSPACES = [workspace(DESK), workspace(OTHER)]
/** `desk-1` 是专员工位，`work-1` 是普通会话。 */
const SESSIONS = [session('desk-1', DESK), session('work-1', DESK), session('work-2', OTHER)]
const SPECIALIST_IDS = new Set(['desk-1'])

function ids(kind: 'all' | 'specialist' | 'normal'): string[] {
  const groups = buildSessionGroups({
    sessions: SESSIONS,
    workspaces: WORKSPACES,
    kind,
    specialistSessionIds: SPECIALIST_IDS,
  })
  return groups.flatMap((group) => group.sessions.map((entry) => entry.id)).sort()
}

describe('buildSessionGroups: 按会话类别筛选', () => {
  it('不传 kind 时不做任何裁剪', () => {
    expect(ids('all')).toEqual(['desk-1', 'work-1', 'work-2'])
  })

  it('只看专员：只剩专员工位会话', () => {
    expect(ids('specialist')).toEqual(['desk-1'])
  })

  it('只看普通工作区：专员工位会话被排除', () => {
    expect(ids('normal')).toEqual(['work-1', 'work-2'])
  })

  it('没有专员时，"普通" 一个都不漏', () => {
    const groups = buildSessionGroups({
      sessions: SESSIONS,
      workspaces: WORKSPACES,
      kind: 'normal',
      specialistSessionIds: new Set<string>(),
    })
    expect(groups.flatMap((group) => group.sessions)).toHaveLength(3)
  })

  it('只看专员时不补空组：普通工作区不该出现在结果里', () => {
    const groups = buildSessionGroups({
      sessions: SESSIONS,
      workspaces: WORKSPACES,
      kind: 'specialist',
      specialistSessionIds: SPECIALIST_IDS,
    })
    expect(groups.map((group) => group.path)).toEqual([DESK])
  })

  it('"普通" 仍然补空组：项目目录要一直看得见', () => {
    const empty = workspace('E:\\code\\agent\\idle-workspace')
    const groups = buildSessionGroups({
      sessions: SESSIONS,
      workspaces: [...WORKSPACES, empty],
      kind: 'normal',
      specialistSessionIds: SPECIALIST_IDS,
    })
    expect(groups.some((group) => group.path === empty.path)).toBe(true)
  })

  it('类别筛选与搜索叠加时两者都要满足', () => {
    const groups = buildSessionGroups({
      sessions: SESSIONS,
      workspaces: WORKSPACES,
      kind: 'specialist',
      specialistSessionIds: SPECIALIST_IDS,
      query: 'work-1',
    })
    expect(groups.flatMap((group) => group.sessions)).toHaveLength(0)
  })
})

/**
 * 三档在界面上是 tab（`role="tablist"`），键盘语义得跟上：方向键在组内
 * 移动并选中，两端回绕；非方向键不接管。
 */
describe('类别 tab 的方向键', () => {
  it('顺序是 全部 → 专员 → 标准', () => {
    expect(SESSION_KIND_TABS).toEqual(['all', 'specialist', 'normal'])
  })

  it('右方向键前进一档，末档绕回第一档', () => {
    expect(nextSessionKind('all', 'ArrowRight')).toBe('specialist')
    expect(nextSessionKind('specialist', 'ArrowRight')).toBe('normal')
    expect(nextSessionKind('normal', 'ArrowRight')).toBe('all')
  })

  it('左方向键后退一档，首档绕到末档', () => {
    expect(nextSessionKind('normal', 'ArrowLeft')).toBe('specialist')
    expect(nextSessionKind('specialist', 'ArrowLeft')).toBe('all')
    expect(nextSessionKind('all', 'ArrowLeft')).toBe('normal')
  })

  it('非方向键不接管，交给浏览器默认行为', () => {
    expect(nextSessionKind('all', 'Tab')).toBeNull()
    expect(nextSessionKind('all', 'Enter')).toBeNull()
    expect(nextSessionKind('all', 'ArrowUp')).toBeNull()
  })
})
