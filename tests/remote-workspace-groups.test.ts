import { describe, expect, it } from 'vitest'
import { buildRemoteWorkspaceGroups } from '../src/renderer/src/remote-workspace-groups'
import type { RemoteSessionSummary } from '../src/shared/types'

/**
 * 远程会话按工作区分组，是为了让侧栏那一段与本地同形。
 *
 * 这些断言只碰纯函数：分组的对错过去靠「看侧栏对不对」，而错法（同名工作区
 * 串组、任务目录自成一组的碎组、空的组头名）都要连上一台远程电脑才看得见。
 */

function remote(overrides: Partial<RemoteSessionSummary> = {}): RemoteSessionSummary {
  return {
    id: 'r-1',
    title: '远程会话',
    workspacePath: 'E:\\code\\pilot',
    workspaceName: 'pilot',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    running: false,
    paused: false,
    canContinue: false,
    ...overrides,
  } as RemoteSessionSummary
}

describe('buildRemoteWorkspaceGroups', () => {
  it('收成一个工作区组，组内按更新时间倒序', () => {
    const groups = buildRemoteWorkspaceGroups([
      remote({ id: 'old', updatedAt: '2026-01-01T00:00:00.000Z' }),
      remote({ id: 'new', updatedAt: '2026-01-05T00:00:00.000Z' }),
      remote({ id: 'mid', updatedAt: '2026-01-03T00:00:00.000Z' }),
    ])
    expect(groups).toHaveLength(1)
    expect(groups[0]?.name).toBe('pilot')
    expect(groups[0]?.sessions.map((item) => item.id)).toEqual(['new', 'mid', 'old'])
  })

  it('不同工作区分开，最近有会话的组在前', () => {
    const groups = buildRemoteWorkspaceGroups([
      remote({
        id: 'a',
        workspacePath: 'E:\\code\\agent',
        workspaceName: 'agent',
        updatedAt: '2026-01-01T00:00:00.000Z',
      }),
      remote({
        id: 'b',
        workspacePath: 'E:\\code\\pilot',
        workspaceName: 'pilot',
        updatedAt: '2026-02-01T00:00:00.000Z',
      }),
    ])
    expect(groups.map((group) => group.name)).toEqual(['pilot', 'agent'])
  })

  it('路径分隔符与大小写不同也算同一个工作区', () => {
    const groups = buildRemoteWorkspaceGroups([
      remote({ id: 'a', workspacePath: 'E:\\Code\\Pilot' }),
      remote({ id: 'b', workspacePath: 'e:/code/pilot/' }),
    ])
    expect(groups).toHaveLength(1)
    expect(groups[0]?.sessions).toHaveLength(2)
  })

  it('任务目录挂回主工作区，不会每建一个任务就多一个组', () => {
    const groups = buildRemoteWorkspaceGroups([
      remote({ id: 'a', workspacePath: 'E:\\code\\pilot' }),
      remote({
        id: 'b',
        workspacePath: 'E:\\code\\pilot\\TASK-20260101-1',
        parentWorkspacePath: 'E:\\code\\pilot',
      } as Partial<RemoteSessionSummary>),
    ])
    expect(groups).toHaveLength(1)
    expect(groups[0]?.path).toBe('E:\\code\\pilot')
    expect(groups[0]?.sessions).toHaveLength(2)
  })

  it('组名取远端给的 workspaceName，缺了退回目录名', () => {
    const groups = buildRemoteWorkspaceGroups([
      remote({ id: 'a', workspacePath: 'E:\\code\\pilot', workspaceName: '' }),
      remote({ id: 'b', workspacePath: 'E:\\code\\site', workspaceName: '官网' }),
    ])
    const names = groups.map((group) => group.name).sort()
    expect(names).toEqual(['pilot', '官网'])
  })

  it('空清单不产出组头', () => {
    expect(buildRemoteWorkspaceGroups([])).toEqual([])
  })
})
