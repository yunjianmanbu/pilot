// 会话级跨工作区授权：用户「用一句话授权」这条通道。
//
// 起因是「我也有访问其他工作区的需求」：给每条会话长期勾一个设置太重，忘收回就是
// 长期开口。所以授权改由用户在对话里说一句完成，只对本会话、本进程有效。
//
// 这里的断言只落在判据与记账（`workspace-grant.ts`）以及它与工具边界的联动：
// 授权后放行、撤销后立刻恢复隔离、否定句不授权、闲聊不授权。

import { beforeEach, describe, expect, it } from 'vitest'
import {
  addGrant,
  clearGrants,
  grantRoots,
  readWorkspaceGrant,
} from '../src/main/agent/workspace-grant'
import {
  requireOwnCommand,
  requireOwnWorkspace,
} from '../src/main/agent/workspace-boundary'
import type { ToolHost } from '../src/main/agent/tools/spec'

const OWN = 'E:\\code\\CMCC\\工作日志'
const OTHER = 'E:\\code\\CMCC\\jiangnanjinzu-workspace'
const THIRD = 'E:\\code\\agent\\manbu-agent-workspace'
const SESSION = 'session-1'

const CANDIDATES = [
  { path: OWN, name: '工作日志' },
  { path: OTHER, name: 'jiangnanjinzu-workspace' },
  { path: THIRD, name: 'manbu-agent-workspace' },
]

function host(): ToolHost {
  return {
    root: OWN,
    sessionId: SESSION,
    workspaces: () => CANDIDATES,
    crossWorkspaceRoots: () => grantRoots(SESSION),
  } as ToolHost
}

beforeEach(() => {
  clearGrants(SESSION)
})

describe('readWorkspaceGrant', () => {
  it('点名已注册工作区就算授权', () => {
    expect(readWorkspaceGrant('允许你访问 jiangnanjinzu-workspace', CANDIDATES)).toEqual({
      action: 'grant',
      roots: [OTHER],
    })
    expect(readWorkspaceGrant('我授权你读工作日志那边的文件', CANDIDATES)).toEqual({
      action: 'grant',
      roots: [OWN],
    })
  })

  it('直接写绝对路径也认（那个工作区还没注册时同样可用）', () => {
    const command = readWorkspaceGrant('允许你访问 E:\\code\\CMCC\\other-project', CANDIDATES)
    expect(command?.action).toBe('grant')
    expect(command?.roots).toEqual(['E:\\code\\CMCC\\other-project'])
  })

  it('否定句一律不授权', () => {
    for (const text of [
      '不要访问 jiangnanjinzu-workspace',
      '不允许你去 manbu-agent-workspace',
      '不需要授权工作日志',
    ]) {
      expect(readWorkspaceGrant(text, CANDIDATES)).toBeNull()
    }
  })

  it('撤销意图优先于授权动词', () => {
    expect(readWorkspaceGrant('撤销跨工作区授权', CANDIDATES)).toEqual({
      action: 'revoke',
      roots: [],
    })
    expect(readWorkspaceGrant('取消访问 jiangnanjinzu-workspace 的授权', CANDIDATES)?.action).toBe(
      'revoke',
    )
  })

  it('闲聊、没点名的授权、只提工作区名字都不动边界', () => {
    for (const text of [
      '这个功能做得怎么样',
      '允许你继续',
      '工作日志里的日报还没写完',
      '你可以看一下这段代码',
    ]) {
      expect(readWorkspaceGrant(text, CANDIDATES)).toBeNull()
    }
  })
})

describe('授权记账', () => {
  it('重复授权同一个根不重复记录，大小写与斜杠不同也算同一个', () => {
    addGrant(SESSION, [OTHER])
    addGrant(SESSION, ['e:/code/cmcc/JIANGNANJINZU-WORKSPACE/'])
    expect(grantRoots(SESSION)).toEqual([OTHER])
  })

  it('非绝对路径不进账本', () => {
    addGrant(SESSION, ['jiangnanjinzu-workspace', '', '../x'])
    expect(grantRoots(SESSION)).toEqual([])
  })

  it('撤销后立刻清空', () => {
    addGrant(SESSION, [OTHER, THIRD])
    expect(grantRoots(SESSION)).toHaveLength(2)
    expect(clearGrants(SESSION)).toHaveLength(2)
    expect(grantRoots(SESSION)).toEqual([])
  })

  it('授权只影响收到这句话的那条会话', () => {
    addGrant(SESSION, [OTHER])
    expect(grantRoots('session-2')).toEqual([])
  })
})

describe('授权与工具边界的联动', () => {
  it('未授权时跨区被拒，授权后放行，撤销后又拒', () => {
    expect(() => requireOwnWorkspace(host(), OTHER)).toThrow(/跨工作区访问被拒绝/)
    expect(() => requireOwnCommand(host(), `cd "${OTHER}" && ls`)).toThrow(/跨工作区访问被拒绝/)

    addGrant(SESSION, [OTHER])

    expect(() => requireOwnWorkspace(host(), OTHER)).not.toThrow()
    expect(() => requireOwnCommand(host(), `cd "${OTHER}" && ls`)).not.toThrow()

    clearGrants(SESSION)

    expect(() => requireOwnWorkspace(host(), OTHER)).toThrow(/跨工作区访问被拒绝/)
  })

  it('授权一个父根时，根内的另一个工作区一起放行', () => {
    addGrant(SESSION, ['E:\\code'])
    expect(() => requireOwnWorkspace(host(), OTHER)).not.toThrow()
    expect(() => requireOwnWorkspace(host(), THIRD)).not.toThrow()
    // 没注册成工作区的散目录本来就不在这条边界的管辖范围内。
    expect(() => requireOwnWorkspace(host(), 'E:\\code2\\另一个项目')).not.toThrow()
  })

  it('同意授权自己所在的工作区不改变任何行为', () => {
    addGrant(SESSION, [OWN])
    expect(() => requireOwnWorkspace(host(), OWN)).not.toThrow()
    expect(() => requireOwnWorkspace(host(), OTHER)).toThrow(/跨工作区访问被拒绝/)
  })
})
