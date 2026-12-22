import { beforeEach, describe, expect, it } from 'vitest'
import type { BrowserAccountsSnapshot } from '../src/shared/browser-accounts'
import {
  clearAccountsSnapshot,
  clearSessionResources,
  readAccountsSnapshot,
  readSessionResources,
  writeSessionResources,
} from '../src/renderer/src/session-resources-cache'
import {
  invalidateResourceLoads,
  loadAccountsSnapshot,
  loadSessionResource,
  nextKnowledgeLimit,
  prefetchSessionResources,
  resourceLoadsInFlight,
  RESOURCE_PAIR_LIMIT,
  RESOURCE_PAIR_MAX,
} from '../src/renderer/src/session-resources-load'

// 「打开抽屉就有数字、但不要每次重算」靠两件事：命中缓存不发 IPC；未命中时
// 抽屉与 App 的预取共用同一个请求。这里钉住的是后者的两条边界——去重与作废。

const calls: string[] = []

function installPilot(): void {
  const link = {
    url: 'https://a.example/docs',
    host: 'a.example',
    role: 'assistant' as const,
    messageId: 'm1',
    createdAt: '2026-01-01T00:00:00.000Z',
    context: '看这里',
    count: 1,
  }
  const snapshot: BrowserAccountsSnapshot = {
    accounts: [],
    browsers: [],
    profileRoot: 'C:/profiles',
    importable: [],
  }
  const pilot = {
    sessionLinks: async (sessionId: string) => {
      calls.push(`links:${sessionId}`)
      return [link]
    },
    toolsCatalog: async (sessionId: string) => {
      calls.push(`tools:${sessionId}`)
      return []
    },
    listTools: async (workspacePath: string) => {
      calls.push(`dynamic:${workspacePath}`)
      return []
    },
    knowledgePairs: async (sessionId: string) => {
      calls.push(`knowledge:${sessionId}`)
      return { pairs: [], total: 7 }
    },
    getSessionArtifacts: async (sessionId: string) => {
      calls.push(`artifacts:${sessionId}`)
      return []
    },
    browserAccounts: {
      list: async () => {
        calls.push('accounts')
        return snapshot
      },
    },
  }
  ;(globalThis as unknown as { window: unknown }).window = { pilot }
}

const ctx = { sessionId: 's1', resourceVersion: 'v1', workspacePath: 'w1' }

beforeEach(() => {
  calls.length = 0
  clearSessionResources()
  clearAccountsSnapshot()
  invalidateResourceLoads()
  installPilot()
})

describe('session resource loading', () => {
  it('answers from the cache without an IPC call', async () => {
    writeSessionResources('s1', 'v1', {
      links: [
        {
          url: 'https://b.example',
          host: 'b.example',
          role: 'user',
          messageId: 'm2',
          createdAt: '2026-01-02T00:00:00.000Z',
          context: '看这里',
          count: 1,
        },
      ],
    })
    const links = await loadSessionResource('links', ctx)
    expect(links[0]?.host).toBe('b.example')
    expect(calls).toEqual([])
  })

  it('sends one request when the drawer and the prefetch ask for the same kind', async () => {
    // 抽屉打开的那一刻，App 的预取通常还在飞：两边必须拿到同一个 Promise。
    const [first, second] = await Promise.all([
      loadSessionResource('links', ctx),
      loadSessionResource('links', ctx),
    ])
    expect(calls).toEqual(['links:s1'])
    expect(first).toBe(second)
    expect(readSessionResources('s1', 'v1')?.links).toHaveLength(1)
  })

  it('drops an in-flight result once the cache has been invalidated', async () => {
    const pending = loadSessionResource('links', ctx)
    expect(resourceLoadsInFlight()).toBe(1)
    // 用户在抽屉里点了刷新：这次请求回来时已经不代表当前会话了。
    clearSessionResources('s1')
    invalidateResourceLoads()
    await pending
    expect(readSessionResources('s1', 'v1')?.links).toBeUndefined()
  })

  it('prefetches every kind once, then serves the next open from the cache', async () => {
    prefetchSessionResources(ctx)
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(calls.sort()).toEqual(['artifacts:s1', 'dynamic:w1', 'knowledge:s1', 'links:s1', 'tools:s1'])
    calls.length = 0
    prefetchSessionResources(ctx)
    await Promise.resolve()
    expect(calls).toEqual([])
    expect(readSessionResources('s1', 'v1')?.knowledge?.total).toBe(7)
  })
})

// 「记录」标签页默认只取最近 60 轮（计数用 total）：以前 216 轮的会话只显示
// 157–216，既没提示也没入口，看起来就像记录显示不全。这里钉住翻页判断。
describe('knowledge pair paging', () => {
  it('asks for 60 more rounds while earlier ones are still hidden', () => {
    expect(nextKnowledgeLimit(RESOURCE_PAIR_LIMIT, 216)).toEqual({ hidden: 156, nextLimit: 120 })
    expect(nextKnowledgeLimit(180, 216)).toEqual({ hidden: 36, nextLimit: 240 })
  })

  it('stops once every round is loaded', () => {
    expect(nextKnowledgeLimit(216, 216)).toEqual({ hidden: 0, nextLimit: null })
    expect(nextKnowledgeLimit(0, 0)).toEqual({ hidden: 0, nextLimit: null })
  })

  it('never asks past the main-process cap of 500 rounds', () => {
    expect(nextKnowledgeLimit(480, 900)).toEqual({ hidden: 420, nextLimit: RESOURCE_PAIR_MAX })
    expect(nextKnowledgeLimit(RESOURCE_PAIR_MAX, 900)).toEqual({ hidden: 400, nextLimit: null })
  })
})

describe('accounts snapshot loading', () => {
  it('probes the account library once even when two callers ask together', async () => {
    // App 的预热与抽屉首开经常在同一个瞬间要这份数字：只探一次端口。
    const [first, second] = await Promise.all([loadAccountsSnapshot(), loadAccountsSnapshot()])
    expect(calls).toEqual(['accounts'])
    expect(first).toBe(second)
    // 拉到之后写进时间窗，下一次（关掉抽屉又打开）不再探。
    expect(readAccountsSnapshot()?.accounts).toEqual([])
    calls.length = 0
    await loadAccountsSnapshot()
    expect(calls).toEqual([])
  })

  it('does not write an account probe that was invalidated mid-flight', async () => {
    const pending = loadAccountsSnapshot()
    expect(resourceLoadsInFlight()).toBe(1)
    invalidateResourceLoads()
    await pending
    expect(readAccountsSnapshot()).toBeNull()
  })
})
