/**
 * `sessions.list` 回包的形状收窄。
 *
 * 这条测试守的就是「远程会话没有工作区」那个缺口：渲染层以前自己猜形状，
 * 把对端明明给了的 `workspaceName` 丢掉。收窄放在主进程之后，四种来源都要
 * 能给出一个字面量名字——对端字段、对端工作区表、路径末段、兜底文案。
 */
import { describe, expect, it } from 'vitest'
import {
  normalizeCreatedSession,
  normalizeHostSnapshot,
  normalizeWorkspace,
  normalizeWorkspaceSnapshot,
  workspaceNameFromPath,
} from '../src/main/remote/remote-shape'

describe('remote-shape', () => {
  it('keeps the workspace name the peer sent', () => {
    const snapshot = normalizeHostSnapshot({
      sessions: [{ id: 's-1', workspacePath: 'E:\\code\\pilot-link', workspaceName: 'pilot-link' }],
      workspaces: [],
      roots: [],
    })
    expect(snapshot.sessions[0]?.workspaceName).toBe('pilot-link')
  })

  it('falls back to the peer workspace table when the field is missing', () => {
    const snapshot = normalizeHostSnapshot({
      sessions: [{ id: 's-1', workspacePath: 'E:\\code\\pilot' }],
      workspaces: [{ path: 'E:\\code\\pilot', name: '桌面端' }],
    })
    expect(snapshot.sessions[0]?.workspaceName).toBe('桌面端')
  })

  it('falls back to the last path segment, POSIX and Windows alike', () => {
    const snapshot = normalizeHostSnapshot({
      sessions: [
        { id: 'a', workspacePath: '/home/me/manbu-agent-workspace' },
        { id: 'b', workspacePath: 'E:\\code\\agent\\manbu-agent-workspace\\' },
      ],
    })
    expect(snapshot.sessions.map((session) => session.workspaceName).sort()).toEqual([
      'manbu-agent-workspace',
      'manbu-agent-workspace',
    ])
  })

  it('never leaves the workspace name empty', () => {
    const snapshot = normalizeHostSnapshot({ sessions: [{ id: 'a' }] })
    expect(snapshot.sessions[0]?.workspacePath).toBe('')
    expect(snapshot.sessions[0]?.workspaceName).toBe('未命名工作区')
  })

  it('drops sessions without an id, de-duplicates, and sorts newest first', () => {
    const snapshot = normalizeHostSnapshot({
      sessions: [
        { id: 'old', workspacePath: 'E:\\a', updatedAt: '2026-01-01T00:00:00.000Z' },
        { title: '没有编号' },
        { id: 'old', workspacePath: 'E:\\a', updatedAt: '2026-01-01T00:00:00.000Z' },
        { id: 'new', workspacePath: 'E:\\a', updatedAt: '2026-02-01T00:00:00.000Z' },
      ],
    })
    expect(snapshot.sessions.map((session) => session.id)).toEqual(['new', 'old'])
  })

  it('tolerates a broken payload instead of crashing the sidebar', () => {
    for (const raw of [null, undefined, 42, 'text', []]) {
      const snapshot = normalizeHostSnapshot(raw)
      expect(snapshot.sessions).toEqual([])
      expect(snapshot.workspaces).toEqual([])
      expect(snapshot.roots).toEqual([])
    }
  })

  it('trims trailing slashes and rejects a workspace without a path', () => {
    expect(workspaceNameFromPath('E:\\code\\agent\\')).toBe('agent')
    expect(workspaceNameFromPath('/srv/site/')).toBe('site')
    expect(normalizeWorkspace({ name: '没有路径' })).toBeNull()
    expect(normalizeWorkspace({ path: 'E:\\code\\x' })).toEqual({ path: 'E:\\code\\x', name: 'x' })
  })

  it('normalizes the workspace-only snapshot used for new remote sessions', () => {
    const snapshot = normalizeWorkspaceSnapshot({
      workspaces: [
        { path: 'E:\\code\\pilot', name: '桌面端', sessionCount: 3 },
        { path: 'E:\\code\\pilot', name: '重复' },
      ],
      roots: ['E:\\code', 7],
    })
    expect(snapshot.workspaces).toHaveLength(1)
    expect(snapshot.workspaces[0]?.sessionCount).toBe(3)
    expect(snapshot.roots).toEqual(['E:\\code'])
  })

  it('gives a newly created remote session its workspace name', () => {
    const created = normalizeCreatedSession(
      { session: { id: 's-9', workspacePath: 'E:\\code\\pilot-link' } },
      [{ path: 'E:\\code\\pilot-link', name: '移动端' }],
    )
    expect(created).toEqual({
      sessionId: 's-9',
      workspacePath: 'E:\\code\\pilot-link',
      workspaceName: '移动端',
    })
  })

  it('refuses a created session without an id', () => {
    expect(() => normalizeCreatedSession({ session: {} })).toThrow('新建会话')
  })
})
