// 会话级跨工作区授权的意图识别（`workspace-grant.ts`）。
//
// 判据交给会话模型读用户的这句话，不是关键字表：同一件事有无数种说法，本地正则
// 只认有限几种，换个说法就悄悄失效。这里的断言只落在「模型的结论如何收敛成可用
// 授权」：只能点名已注册工作区或原句里出现过的绝对路径；撤销不携带根；模型失败
// 或输出无法解析时当「不改边界」。

import { describe, expect, it } from 'vitest'
import {
  parseWorkspaceGrantIntent,
  recognizeWorkspaceGrant,
} from '../src/main/agent/workspace-grant'
import type { ModelClient, ModelRequest } from '../src/main/agent/loop/types'

const OWN = 'E:\\code\\CMCC\\工作日志'
const OTHER = 'E:\\code\\CMCC\\jiangnanjinzu-workspace'
const THIRD = 'E:\\code\\agent\\manbu-agent-workspace'

const CANDIDATES = [
  { path: OWN, name: '工作日志' },
  { path: OTHER, name: 'jiangnanjinzu-workspace' },
  { path: THIRD, name: 'manbu-agent-workspace' },
]

function verdict(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    action: 'none',
    workspaces: [],
    paths: [],
    reason: '',
    ...overrides,
  })
}

function client(content: string, requests: ModelRequest[] = []): ModelClient {
  return {
    complete: async (request) => {
      requests.push(request)
      return { content, toolCalls: [] }
    },
  }
}

describe('parseWorkspaceGrantIntent', () => {
  it('授权意图点名已注册工作区时，收敛成那个工作区', () => {
    const content = verdict({
      action: 'grant',
      workspaces: ['jiangnanjinzu-workspace'],
      reason: '用户允许访问该工作区',
    })
    expect(parseWorkspaceGrantIntent(content, '那个地方你也帮着看看', CANDIDATES)).toEqual({
      action: 'grant',
      roots: [OTHER],
      reason: '用户允许访问该工作区',
    })
  })

  it('用户原句里写出的绝对路径可以授权', () => {
    const content = verdict({
      action: 'grant',
      paths: ['E:\\code\\CMCC\\other-project'],
    })
    expect(
      parseWorkspaceGrantIntent(content, '允许你访问 E:\\code\\CMCC\\other-project', CANDIDATES)
        ?.roots,
    ).toEqual(['E:\\code\\CMCC\\other-project'])
  })

  it('模型凭空给的路径不认：原句没出现过这个绝对路径', () => {
    const content = verdict({ action: 'grant', paths: ['E:\\code\\CMCC\\other-project'] })
    expect(parseWorkspaceGrantIntent(content, '你看着办吧', CANDIDATES)).toBeNull()
  })

  it('模型编造的工作区名不认：不在注册表里', () => {
    const content = verdict({ action: 'grant', workspaces: ['不存在的项目'] })
    expect(parseWorkspaceGrantIntent(content, '都交给你了', CANDIDATES)).toBeNull()
  })

  it('撤销意图不携带根', () => {
    expect(
      parseWorkspaceGrantIntent(
        verdict({ action: 'revoke', workspaces: ['工作日志'] }),
        '撤销跨工作区授权',
        CANDIDATES,
      ),
    ).toEqual({ action: 'revoke', roots: [], reason: '' })
  })

  it('none 与无法解析的输出都不改变边界', () => {
    const text = '允许你访问 jiangnanjinzu-workspace'
    expect(parseWorkspaceGrantIntent(verdict(), text, CANDIDATES)).toBeNull()
    expect(parseWorkspaceGrantIntent('我觉得可以', text, CANDIDATES)).toBeNull()
    expect(parseWorkspaceGrantIntent('', text, CANDIDATES)).toBeNull()
  })
})

describe('recognizeWorkspaceGrant', () => {
  it('把原话与已注册工作区一起交给模型，按它的结论返回意图', async () => {
    const requests: ModelRequest[] = []
    const intent = await recognizeWorkspaceGrant({
      client: client(verdict({ action: 'grant', workspaces: ['manbu-agent-workspace'] }), requests),
      text: 'manbu 那边也归你管',
      candidates: CANDIDATES,
      granted: [],
    })
    expect(intent?.roots).toEqual([THIRD])
    expect(requests).toHaveLength(1)
    const first = requests[0]
    if (!first) throw new Error('model was not called')
    const prompt = first.messages.map((entry) => entry.content).join('\n')
    expect(prompt).toContain('manbu-agent-workspace')
    expect(prompt).toContain('manbu 那边也归你管')
    expect(first.temperature).toBe(0)
  })

  it('模型调用失败时当「不改边界」，不抛错', async () => {
    const failing: ModelClient = {
      complete: async () => {
        throw new Error('network down')
      },
    }
    await expect(
      recognizeWorkspaceGrant({
        client: failing,
        text: '允许你访问 jiangnanjinzu-workspace',
        candidates: CANDIDATES,
        granted: [],
      }),
    ).resolves.toBeNull()
  })

  it('空消息不发模型请求', async () => {
    const requests: ModelRequest[] = []
    await expect(
      recognizeWorkspaceGrant({
        client: client(verdict(), requests),
        text: '   ',
        candidates: CANDIDATES,
        granted: [],
      }),
    ).resolves.toBeNull()
    expect(requests).toHaveLength(0)
  })

  it('提示词把「请求去看另一个工作区」归为请求而不是授权', async () => {
    const requests: ModelRequest[] = []
    await recognizeWorkspaceGrant({
      client: client(verdict(), requests),
      text: '帮我看下 jiangnanjinzu-workspace 这个工作区里有什么',
      candidates: CANDIDATES,
      granted: [],
    })
    const first = requests[0]
    if (!first) throw new Error('model was not called')
    const system = first.messages.map((entry) => entry.content).join('\n')
    expect(system).toMatch(/is a request, not permission: it must be "none"/)
  })
})
