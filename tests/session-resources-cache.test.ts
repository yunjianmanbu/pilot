import { beforeEach, describe, expect, it } from 'vitest'
import type { BrowserAccountView, BrowserAccountsSnapshot } from '../src/shared/browser-accounts'
import {
  ACCOUNTS_SNAPSHOT_TTL_MS,
  clearAccountsSnapshot,
  clearSessionResources,
  invalidateSessionResources,
  peekAccountsSnapshot,
  readAccountsSnapshot,
  readSessionResources,
  sessionResourceCacheSize,
  writeAccountsSnapshot,
  writeSessionResources,
} from '../src/renderer/src/session-resources-cache'

// 抽屉关掉再打开不重算，全靠这份组件外的缓存。这里钉住三条边界：
// 只有「同一个会话版本」才算命中、四类并行写入不能互相覆盖、账号快照按时间窗失效。

beforeEach(() => {
  clearSessionResources()
  clearAccountsSnapshot()
})

describe('session resource snapshots', () => {
  it('answers from the cache while the session version is unchanged', () => {
    writeSessionResources('s1', 'v1', {
      links: [
        {
          url: 'https://a.example/docs',
          host: 'a.example',
          role: 'assistant',
          messageId: 'm1',
          createdAt: '2026-01-01T00:00:00.000Z',
          context: '看这里',
          count: 1,
        },
      ],
    })
    expect(readSessionResources('s1', 'v1')?.links?.[0]?.host).toBe('a.example')
  })

  it('drops the whole snapshot once the session changed', () => {
    writeSessionResources('s1', 'v1', { links: [] })
    expect(readSessionResources('s1', 'v2')).toBeNull()
    // 作废后再按旧版本读也拿不到：那份数据不能用于任何判断。
    expect(readSessionResources('s1', 'v1')).toBeNull()
    expect(sessionResourceCacheSize()).toBe(0)
  })

  it('keeps the four parallel categories from overwriting each other', () => {
    writeSessionResources('s1', 'v1', { links: [] })
    writeSessionResources('s1', 'v1', { tools: [] })
    writeSessionResources('s1', 'v1', { knowledge: { pairs: [], total: 7 } })
    writeSessionResources('s1', 'v1', { artifacts: [] })
    const snapshot = readSessionResources('s1', 'v1')
    expect(snapshot?.links).toEqual([])
    expect(snapshot?.tools).toEqual([])
    expect(snapshot?.knowledge?.total).toBe(7)
    expect(snapshot?.artifacts).toEqual([])
  })

  it('rebuilds instead of merging when the version changed mid-flight', () => {
    writeSessionResources('s1', 'v1', { links: [] })
    writeSessionResources('s1', 'v2', { tools: [] })
    const snapshot = readSessionResources('s1', 'v2')
    expect(snapshot?.tools).toEqual([])
    // v1 的链接已属上一版会话，不能被继承到 v2。
    expect(snapshot?.links).toBeUndefined()
  })

  it('invalidates only the named categories', () => {
    writeSessionResources('s1', 'v1', { links: [], tools: [], artifacts: [] })
    invalidateSessionResources('s1', ['tools'])
    const snapshot = readSessionResources('s1', 'v1')
    expect(snapshot?.tools).toBeUndefined()
    expect(snapshot?.links).toEqual([])
    expect(snapshot?.artifacts).toEqual([])
  })

  it('ignores calls without a session id', () => {
    writeSessionResources(null, 'v1', { links: [] })
    expect(readSessionResources(null, 'v1')).toBeNull()
    expect(sessionResourceCacheSize()).toBe(0)
  })

  it('clears one session or all of them', () => {
    writeSessionResources('s1', 'v1', { links: [] })
    writeSessionResources('s2', 'v1', { links: [] })
    clearSessionResources('s1')
    expect(readSessionResources('s1', 'v1')).toBeNull()
    expect(readSessionResources('s2', 'v1')?.links).toEqual([])
    clearSessionResources()
    expect(sessionResourceCacheSize()).toBe(0)
  })

  it('evicts the least recently read session beyond eight', () => {
    for (let index = 1; index <= 8; index += 1) {
      writeSessionResources(`s${index}`, 'v1', { links: [] })
    }
    // 读一次 s1 把它挪到队尾，被淘汰的应该是 s2。
    expect(readSessionResources('s1', 'v1')?.links).toEqual([])
    writeSessionResources('s9', 'v1', { links: [] })
    expect(sessionResourceCacheSize()).toBe(8)
    expect(readSessionResources('s2', 'v1')).toBeNull()
    expect(readSessionResources('s1', 'v1')?.links).toEqual([])
    expect(readSessionResources('s9', 'v1')?.links).toEqual([])
  })
})

describe('accounts snapshot window', () => {
  function account(id: string): BrowserAccountView {
    return {
      id,
      platform: 'xiaohongshu',
      platformLabel: '小红书',
      label: '测试号',
      browser: 'chrome',
      profileDir: 'C:/profiles/x',
      port: 9300,
      loginUrl: 'https://www.xiaohongshu.com',
      notes: '',
      sessions: ['s1'],
      createdAt: '2026-01-01T00:00:00.000Z',
      lastOpenedAt: '2026-01-01T00:00:00.000Z',
      authState: 'unknown',
      authCheckedAt: '',
      authAccountName: '',
      lease: null,
      running: false,
      owned: false,
      profileExists: true,
    }
  }

  function snapshot(id: string): BrowserAccountsSnapshot {
    return { accounts: [account(id)], browsers: [], profileRoot: 'C:/profiles', importable: [] }
  }

  it('serves the snapshot inside the window without another probe', () => {
    writeAccountsSnapshot(snapshot('a1'), 1_000)
    expect(readAccountsSnapshot(1_000 + ACCOUNTS_SNAPSHOT_TTL_MS - 1)?.accounts[0]?.id).toBe('a1')
  })

  it('stops serving it once the window passed, so a reopen probes again', () => {
    writeAccountsSnapshot(snapshot('a1'), 1_000)
    expect(readAccountsSnapshot(1_000 + ACCOUNTS_SNAPSHOT_TTL_MS + 1)).toBeNull()
  })

  it('forgets the snapshot when a binding changed', () => {
    writeAccountsSnapshot(snapshot('a1'), 1_000)
    clearAccountsSnapshot()
    expect(readAccountsSnapshot(1_000)).toBeNull()
  })

  it('still hands back the last snapshot after the window passed', () => {
    writeAccountsSnapshot(snapshot('a1'), 1_000)
    // 过期只说明「该重拉了」：抽屉打开那一刻先把这个旧值顶上去，不显示空白。
    expect(readAccountsSnapshot(1_000 + ACCOUNTS_SNAPSHOT_TTL_MS + 1)).toBeNull()
    expect(peekAccountsSnapshot()?.accounts[0]?.id).toBe('a1')
    clearAccountsSnapshot()
    expect(peekAccountsSnapshot()).toBeNull()
  })
})
