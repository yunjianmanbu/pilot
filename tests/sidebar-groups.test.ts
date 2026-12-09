/**
 * 侧栏「按工作区分组」的回归测试。
 *
 * 事故现场：`Pilot Dev` 数据目录里有 29 个工作区，但侧栏只显示 1 组——
 * 分组完全由会话派生，没有会话的工作区（28 个）不出现，`LocalSectionHead`
 * 还把它算成「1 工作区」。用户看到的就是「有的工作区没加载到左侧列表」。
 *
 * 第二条：会话为 0 时整块退化成一句「还没有会话」，连工作区都不列。
 */
import { describe, expect, it } from 'vitest'
import type { SessionSummary, WorkspaceSummary } from '../src/shared/types'
import { buildSessionGroups, groupPathOf, projectName } from '../src/renderer/src/sidebar-groups'
import { missingWorkspaceGroups, workspaceKey } from '../src/renderer/src/session-merge'

function workspace(path: string, extra: Partial<WorkspaceSummary> = {}): WorkspaceSummary {
  return {
    path,
    name: projectName(path),
    sessionCount: 0,
    ...extra,
  } as WorkspaceSummary
}

function session(
  id: string,
  workspacePath: string,
  extra: Partial<SessionSummary> = {},
): SessionSummary {
  return {
    id,
    title: `会话 ${id}`,
    workspacePath,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-03T00:00:00.000Z',
    running: false,
    ...extra,
  } as SessionSummary
}

/** 复刻真实数据目录的形状：29 个工作区，只有 1 个有会话。 */
const PATHS = [
  'E:\\code\\CMCC\\jiangnanjinzu-workspace',
  'E:\\code\\agent\\manbu-agent-workspace',
  'E:\\code\\agent\\zhua-zhua-workspace',
  'E:\\code\\CMCC\\parking-diversion-workspace',
  'E:\\code\\CMCC\\常慧链源码',
  'E:\\code\\agent\\guoxue-workspace',
  'E:\\code\\agent\\health-tool-workspace',
  'E:\\code\\agent\\manbu-toolbox-workspace',
  'E:\\code\\CMCC\\ruan-yan-workspace',
  'E:\\code\\CMCC\\工作日志',
  'E:\\code\\CMCC\\edu-vote',
  'E:\\code\\db-share',
  'E:\\code\\CMCC',
  'E:\\code\\CMCC\\xiaofang-workspace',
  'E:\\code\\CMCC\\xiaoban-workspace',
  'E:\\code\\tooth',
  'E:\\code\\agent\\doctor-workspace',
  'E:\\code\\agent\\购物攻略',
  'E:\\code\\CMCC\\wujinrenbao-workspace',
  'E:\\code\\agent\\旅游攻略',
  'E:\\code\\agent\\embeddedmeng-workspace',
  'E:\\code\\agent\\pilot-link-workspace',
  'E:\\code\\agent\\desk-workspace',
  'E:\\code\\agent\\note-workspace',
  'E:\\code\\agent\\sheet-workspace',
  'E:\\code\\agent\\slide-workspace',
  'E:\\code\\agent\\pdf-workspace',
  'E:\\code\\agent\\media-workspace',
  'E:\\code\\agent\\web-workspace',
]

const WORKSPACES = PATHS.map((path) => workspace(path))

describe('buildSessionGroups: 工作区不会因为没会话就从侧栏消失', () => {
  it('29 个工作区、1 个会话时，仍然出 29 组，其中 28 组为空', () => {
    const groups = buildSessionGroups({
      sessions: [session('a', PATHS[0]!)],
      workspaces: WORKSPACES,
    })
    expect(groups).toHaveLength(29)
    expect(groups.filter((group) => group.sessions.length === 0)).toHaveLength(28)
    // 有会话的那组排在最前（按最近更新），空组按名字排。
    expect(groups[0]!.key).toBe(workspaceKey(PATHS[0]!))
    expect(groups[0]!.sessions.map((entry) => entry.id)).toEqual(['a'])
  })

  it('一个会话都没有时，工作区照样全部出行（首屏 / 新建安装的场景）', () => {
    const groups = buildSessionGroups({ sessions: [], workspaces: WORKSPACES })
    expect(groups).toHaveLength(29)
    expect(groups.every((group) => group.sessions.length === 0)).toBe(true)
  })

  it('任务目录（带 parentPath）不额外占一组，会话挂在父工作区下', () => {
    const parent = 'E:\\code\\CMCC'
    const taskDir = 'E:\\code\\CMCC\\TASK-20261203-001646'
    const groups = buildSessionGroups({
      sessions: [
        session('t1', taskDir, { parentWorkspacePath: parent }),
        // 兄弟工作区也是独立的一组，不能被前缀吞掉。
        session('s1', 'E:\\code\\CMCC\\jiangnanjinzu-workspace'),
      ],
      workspaces: [
        workspace(parent),
        workspace(taskDir, { parentPath: parent }),
        workspace('E:\\code\\CMCC\\jiangnanjinzu-workspace'),
      ],
    })
    expect(groups.map((group) => group.key).sort()).toEqual(
      [workspaceKey(parent), workspaceKey('E:\\code\\CMCC\\jiangnanjinzu-workspace')].sort(),
    )
    const parentGroup = groups.find((group) => group.key === workspaceKey(parent))!
    expect(parentGroup.sessions.map((entry) => entry.id)).toEqual(['t1'])
  })

  it('搜索时只补命中的空工作区，不让无关空组占位置', () => {
    const groups = buildSessionGroups({
      sessions: [],
      workspaces: WORKSPACES,
      query: 'zhua',
    })
    expect(groups).toHaveLength(1)
    expect(groups[0]!.name).toBe('zhua-zhua-workspace')
  })

  it('按工作区筛选时只留选中的那个', () => {
    const groups = buildSessionGroups({
      sessions: [],
      workspaces: WORKSPACES,
      project: PATHS[1]!,
    })
    expect(groups).toHaveLength(1)
    expect(groups[0]!.key).toBe(workspaceKey(PATHS[1]!))
  })

  it('「只看运行中」不凭空多出空组', () => {
    const groups = buildSessionGroups({
      sessions: [session('r', PATHS[0]!, { running: true })],
      workspaces: WORKSPACES,
      runningOnly: true,
    })
    expect(groups).toHaveLength(1)
    expect(groups[0]!.sessions).toHaveLength(1)
  })
})

describe('missingWorkspaceGroups: 补齐口径', () => {
  it('已经出现过的工作区不重复补', () => {
    const missing = missingWorkspaceGroups(
      new Set([workspaceKey(PATHS[0]!)]),
      WORKSPACES,
    )
    expect(missing).toHaveLength(28)
    expect(missing.every((entry) => entry.key !== workspaceKey(PATHS[0]!))).toBe(true)
  })

  it('斜杠与大小写不同但指向同一目录时不补出重复组', () => {
    const missing = missingWorkspaceGroups(
      new Set([workspaceKey('e:/code/cmcc/jiangnanjinzu-workspace/')]),
      [workspace('E:\\code\\CMCC\\jiangnanjinzu-workspace')],
    )
    expect(missing).toHaveLength(0)
  })
})

describe('groupPathOf: 会话归属哪个分组', () => {
  it('任务目录会话挂回主工作区', () => {
    expect(
      groupPathOf(
        session('t', 'E:\\code\\CMCC\\TASK-1', { parentWorkspacePath: 'E:\\code\\CMCC' }),
      ),
    ).toBe('E:\\code\\CMCC')
  })
})
