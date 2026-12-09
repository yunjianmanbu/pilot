/**
 * 侧栏会话消失的回归测试。
 *
 * 场景：工作区列表里同时有父目录和子目录两个独立工作区
 * （`E:\code\CMCC` 与 `E:\code\CMCC\jiangnanjinzu-workspace`）。
 * 刷新父工作区时若按路径前缀清旧行，会把子工作区的会话一起删掉，而
 * `listSessions(父)` 又不返回它们 —— 侧栏那一组会话成片消失。
 *
 * 要换掉的只有两种行：本工作区自己的，和它下面 TASK-* 任务目录的
 * （`parentWorkspacePath === 该工作区`）。
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import type { SessionSummary, WorkspaceSummary } from '../src/shared/types'
import {
  missingWorkspaceGroups,
  replaceWorkspaceSessions,
  workspaceKey,
} from '../src/renderer/src/session-merge'

const PARENT = 'E:\\code\\CMCC'
const SIBLING = 'E:\\code\\CMCC\\jiangnanjinzu-workspace'
const TASK_DIR = 'E:\\code\\CMCC\\TASK-20261203-001646'

function summary(id: string, workspacePath: string, parentWorkspacePath?: string): SessionSummary {
  return {
    id,
    title: id,
    workspacePath,
    ...(parentWorkspacePath ? { parentWorkspacePath } : {}),
    createdAt: '2026-12-02T09:00:00.000Z',
    updatedAt: '2026-12-02T09:00:00.000Z',
  } as SessionSummary
}

describe('刷新一个工作区的会话', () => {
  it('父工作区刷新不带走子目录里独立工作区的会话', () => {
    const previous = [
      summary('cmcc-old', PARENT),
      summary('jn-old', SIBLING),
      summary('jn-2', SIBLING),
    ]
    const fresh = [summary('cmcc-new', PARENT)]

    const next = replaceWorkspaceSessions(previous, PARENT, fresh)

    expect(next.map((s: SessionSummary) => s.id).sort()).toEqual(['cmcc-new', 'jn-2', 'jn-old'])
    expect(next.filter((s: SessionSummary) => s.workspacePath === SIBLING)).toHaveLength(2)
  })

  it('父工作区返回空列表时子工作区会话仍在', () => {
    const previous = [summary('cmcc-old', PARENT), summary('jn-old', SIBLING)]

    const next = replaceWorkspaceSessions(previous, PARENT, [])

    expect(next.map((s: SessionSummary) => s.id)).toEqual(['jn-old'])
  })

  it('任务目录会话被换掉而不是叠加成两行', () => {
    const previous = [
      summary('task-1', TASK_DIR, PARENT),
      summary('jn-old', SIBLING),
    ]
    const fresh = [summary('task-1', TASK_DIR, PARENT)]

    const next = replaceWorkspaceSessions(previous, PARENT, fresh)

    expect(next.filter((s: SessionSummary) => s.id === 'task-1')).toHaveLength(1)
    expect(next.map((s: SessionSummary) => s.id).sort()).toEqual(['jn-old', 'task-1'])
  })

  it('刷新子工作区不动父工作区自己的会话', () => {
    const previous = [summary('cmcc-old', PARENT), summary('jn-old', SIBLING)]

    const next = replaceWorkspaceSessions(previous, SIBLING, [summary('jn-new', SIBLING)])

    expect(next.map((s: SessionSummary) => s.id).sort()).toEqual(['cmcc-old', 'jn-new'])
  })

  it('兄弟工作区之间互不影响：CMCC 下多个独立工作区各留各的', () => {
    const sibling2 = 'E:\\code\\CMCC\\xiaofang-workspace'
    const previous = [
      summary('a', SIBLING),
      summary('b', sibling2),
      summary('c', PARENT),
    ]

    const next = replaceWorkspaceSessions(previous, PARENT, [summary('c2', PARENT)])

    expect(next.map((s: SessionSummary) => s.id).sort()).toEqual(['a', 'b', 'c2'])
  })
})

function workspace(
  path: string,
  name: string,
  parentPath?: string,
): WorkspaceSummary {
  return {
    path,
    name,
    addedAt: '2026-01-01T00:00:00.000Z',
    lastOpenedAt: '2026-01-01T00:00:00.000Z',
    sessionCount: 0,
    hasMemory: false,
    ...(parentPath ? { parentPath } : {}),
  }
}

describe('侧栏补齐没有会话的工作区', () => {
  it('没有会话的工作区也返回，不会因为会话为空而消失', () => {
    const missing = missingWorkspaceGroups(
      new Set(),
      [workspace(PARENT, 'CMCC')],
    )
    expect(missing.map((entry) => entry.path)).toEqual([PARENT])
  })

  it('已经在列表里的工作区不重复补，比较键忽略斜杠与大小写', () => {
    const missing = missingWorkspaceGroups(
      new Set([workspaceKey('e:/code/cmcc/')]),
      [workspace(PARENT, 'CMCC')],
    )
    expect(missing).toEqual([])
  })

  it('任务目录（带 parentPath）不算项目，不单独占一行', () => {
    const missing = missingWorkspaceGroups(
      new Set(),
      [workspace(PARENT, 'CMCC'), workspace(TASK_DIR, 'TASK-1', PARENT)],
    )
    expect(missing.map((entry) => entry.path)).toEqual([PARENT])
  })

  it('按工作区筛选时只补选中的那个', () => {
    const missing = missingWorkspaceGroups(
      new Set(),
      [workspace(PARENT, 'CMCC'), workspace(SIBLING, 'jiangnanjinzu')],
      { projectKey: workspaceKey(SIBLING) },
    )
    expect(missing.map((entry) => entry.path)).toEqual([SIBLING])
  })

  it('搜索时只补名字或路径命中的空工作区', () => {
    const list = [workspace(PARENT, 'CMCC'), workspace(SIBLING, 'jiangnanjinzu')]
    expect(
      missingWorkspaceGroups(new Set(), list, { needle: 'jiangnan' }).map(
        (entry) => entry.path,
      ),
    ).toEqual([SIBLING])
    expect(missingWorkspaceGroups(new Set(), list, { needle: 'zzz' })).toEqual([])
  })

  /**
   * 首屏是对所有工作区并发刷新（`Promise.all`），谁后完成谁最后写清单。
   * 父工作区会话更多、通常更晚返回，旧实现会在这个时候把子工作区的行删掉，
   * 于是用户看到的就是「有的工作区没加载出来」。两种顺序都得全在。
   */
  it('父/子工作区两种刷新顺序下都不丢组', () => {
    const parentDoneLast = replaceWorkspaceSessions(
      replaceWorkspaceSessions([], SIBLING, [summary('c1', SIBLING)]),
      PARENT,
      [summary('p1', PARENT)],
    )
    expect(parentDoneLast.map((s: SessionSummary) => s.id).sort()).toEqual([
      'c1',
      'p1',
    ])

    const childDoneLast = replaceWorkspaceSessions(
      replaceWorkspaceSessions([], PARENT, [summary('p1', PARENT)]),
      SIBLING,
      [summary('c1', SIBLING)],
    )
    expect(childDoneLast.map((s: SessionSummary) => s.id).sort()).toEqual([
      'c1',
      'p1',
    ])
  })
})

/**
 * 真正修好的是「刷新时用哪个函数」，不是函数本身。上一版只写了
 * `replaceWorkspaceSessions` 和它的测试，App.tsx 里还在用字符串前缀过滤，
 * 于是测试全绿、界面照样丢组。这里钉住调用点。
 */
describe('刷新会话的调用点接线', () => {
  const app = readFileSync(
    path.join(__dirname, '..', 'src', 'renderer', 'src', 'App.tsx'),
    'utf8',
  )

  it('refreshSessions 用 replaceWorkspaceSessions 换掉本工作区的行', () => {
    expect(app).toContain(
      'replaceWorkspaceSessions(previous, workspacePath, list)',
    )
  })

  it('不再用路径前缀判断哪些会话属于该工作区', () => {
    expect(app).not.toContain('entry.workspacePath.startsWith(')
  })
})
