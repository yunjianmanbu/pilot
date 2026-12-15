import { describe, expect, it } from 'vitest'
import type { MemoryEntry } from '../src/shared/types'
import {
  ACCOUNT_STATE_TEXT,
  accountState,
  describeLink,
  excerpt,
  filterFavoriteSessions,
  queryPairs,
  readResourcesExpanded,
  RESOURCE_TABS,
  RESOURCES_EXPANDED_KEY,
  sessionAccountGroups,
  sessionMemories,
  systemFolderTarget,
  unboundSessionAccounts,
  workspaceLabel,
  writeResourcesExpanded,
  type ResourcePrefsStorage,
} from '../src/renderer/src/session-resources'

// 会话资源抽屉里七类资源共用同一套列表/预览结构，这里钉住的是纯函数的边界：
// 坏 URL 不能抛错、查询参数要能拆成可读的键值、摘录必须是一行，账号要按平台收敛。

describe('session resource tabs', () => {
  it('keeps the categories in the order the panel renders them', () => {
    expect(RESOURCE_TABS).toEqual([
      'files',
      'links',
      'tools',
      'knowledge',
      'memory',
      'artifacts',
      'accounts',
      // 收藏是唯一跨会话的一类，排在最后：切会话时这一格的数字不变。
      'favorites',
    ])
  })
})

describe('session favorites', () => {
  const rows = [
    { id: 'a', title: '体检报告解读', workspacePath: 'E:\\code\\patient-intake' },
    { id: 'b', title: '修一个表格 bug', workspacePath: '/home/me/manbu-agent-workspace' },
  ]

  it('项目名只取路径末段，Windows 与 POSIX 分隔符都认', () => {
    expect(workspaceLabel('E:\\code\\patient-intake')).toBe('patient-intake')
    expect(workspaceLabel('/home/me/manbu-agent-workspace/')).toBe('manbu-agent-workspace')
    expect(workspaceLabel('')).toBe('')
  })

  it('搜索同时命中标题与项目名，空关键词返回全部', () => {
    expect(filterFavoriteSessions(rows, '')).toHaveLength(2)
    expect(filterFavoriteSessions(rows, '体检').map((row) => row.id)).toEqual(['a'])
    // 只记得项目名也要找得到：收藏是跨工作区的
    expect(filterFavoriteSessions(rows, 'manbu').map((row) => row.id)).toEqual(['b'])
    expect(filterFavoriteSessions(rows, '不存在的词')).toEqual([])
  })
})

describe('session account grouping', () => {
  const account = (
    id: string,
    platform: string,
    platformLabel: string,
    sessions: string[],
  ) => ({ id, platform, platformLabel, sessions })

  const accounts = [
    account('a1', 'xiaohongshu', '小红书', ['s1']),
    account('a2', 'douyin', '抖音', ['s1']),
    account('a3', 'xiaohongshu', '小红书', ['s2']),
  ]

  it('only shows the accounts bound to this session, grouped per platform', () => {
    const groups = sessionAccountGroups(accounts, 's1')
    expect(groups.map((group) => group.platform)).toEqual(['douyin', 'xiaohongshu'])
    expect(groups.flatMap((group) => group.accounts.map((item) => item.id))).toEqual(['a2', 'a1'])
  })

  it('keeps a leftover second account of the same platform in one group', () => {
    const groups = sessionAccountGroups(
      [...accounts, account('a4', 'xiaohongshu', '小红书', ['s1'])],
      's1',
    )
    const xhs = groups.find((group) => group.platform === 'xiaohongshu')
    expect(xhs?.accounts.map((item) => item.id)).toEqual(['a1', 'a4'])
  })

  it('returns nothing without a session, so the empty state shows', () => {
    expect(sessionAccountGroups(accounts, null)).toEqual([])
    expect(sessionAccountGroups(accounts, '')).toEqual([])
  })

  it('offers the accounts that are in the library but not bound to this session', () => {
    expect(unboundSessionAccounts(accounts, 's1').map((item) => item.id)).toEqual(['a3'])
  })

  it('puts the accounts nobody owns first, then groups by platform name', () => {
    const pool = [
      account('x1', 'xiaohongshu', '小红书', ['s9']),
      account('d1', 'douyin', '抖音', ['s2']),
      account('x2', 'xiaohongshu', '小红书', []),
    ]
    expect(unboundSessionAccounts(pool, 's1').map((item) => item.id)).toEqual(['x2', 'd1', 'x1'])
  })

  it('lists nothing without a session, matching the grouped view', () => {
    expect(unboundSessionAccounts(accounts, null)).toEqual([])
    expect(unboundSessionAccounts(accounts, undefined)).toEqual([])
  })
})

describe('accountState', () => {
  const base = { running: false, owned: false, profileExists: true }

  it('lets another session\'s lease win over every other state', () => {
    expect(accountState({ ...base, lease: { sessionId: 'other' } }, 'mine')).toBe('busy-elsewhere')
    // 自己持有租约不算「被别人占着」。
    expect(accountState({ ...base, lease: { sessionId: 'mine' } }, 'mine')).toBe('waiting')
  })

  it('separates never-opened from waiting and from a foreign window on the port', () => {
    expect(accountState({ ...base, profileExists: false })).toBe('uninitialized')
    expect(accountState(base)).toBe('waiting')
    expect(accountState({ running: true, owned: false, profileExists: true })).toBe('port-taken')
    expect(accountState({ running: true, owned: true, profileExists: true })).toBe('open')
  })

  it('has a label for every state', () => {
    const states = ['busy-elsewhere', 'waiting', 'uninitialized', 'open', 'port-taken'] as const
    for (const state of states) expect(ACCOUNT_STATE_TEXT[state].length).toBeGreaterThan(0)
  })
})

describe('describeLink', () => {
  it('splits an ordinary https url into scheme, host, path, query and hash', () => {
    const parts = describeLink('https://developer.mozilla.org/en-US/docs/Web/API?q=a#top')
    expect(parts.scheme).toBe('https')
    expect(parts.host).toBe('developer.mozilla.org')
    expect(parts.path).toBe('/en-US/docs/Web/API')
    expect(parts.query).toBe('q=a')
    expect(parts.hash).toBe('top')
  })

  it('keeps a mangled link renderable instead of throwing', () => {
    const parts = describeLink('not a url at all')
    expect(parts.scheme).toBe('')
    expect(parts.host).toBe('')
    expect(parts.path).toBe('not a url at all')
    expect(parts.query).toBe('')
    expect(parts.hash).toBe('')
  })

  it('survives an empty string', () => {
    expect(() => describeLink('')).not.toThrow()
    expect(describeLink('').path).toBe('')
  })

  it('drops the www. prefix so the host column stays short', () => {
    expect(describeLink('https://www.example.com/a').host).toBe('example.com')
  })
})

describe('expanded preference', () => {
  function fakeStore(seed: Record<string, string> = {}): ResourcePrefsStorage & {
    rows: Record<string, string>
  } {
    const rows = { ...seed }
    return {
      rows,
      getItem: (key) => rows[key] ?? null,
      setItem: (key, value) => {
        rows[key] = value
      },
    }
  }

  it('defaults to the 920px drawer when nothing was stored', () => {
    expect(readResourcesExpanded(fakeStore())).toBe(false)
  })

  it('round-trips a choice through the same key the panel writes', () => {
    const store = fakeStore()
    writeResourcesExpanded(true, store)
    expect(store.rows[RESOURCES_EXPANDED_KEY]).toBe('1')
    expect(readResourcesExpanded(store)).toBe(true)
    writeResourcesExpanded(false, store)
    expect(readResourcesExpanded(store)).toBe(false)
  })

  it('treats a sandbox without local storage as「没记住」instead of throwing', () => {
    expect(readResourcesExpanded(null)).toBe(false)
    expect(() => writeResourcesExpanded(true, null)).not.toThrow()
  })

  it('survives a store that refuses to read or write', () => {
    const hostile = {
      getItem: () => {
        throw new Error('SecurityError')
      },
      setItem: () => {
        throw new Error('QuotaExceededError')
      },
    }
    expect(readResourcesExpanded(hostile)).toBe(false)
    expect(() => writeResourcesExpanded(true, hostile)).not.toThrow()
  })
})

describe('queryPairs', () => {
  it('turns a query string into decoded key/value pairs', () => {
    expect(queryPairs('a=1&b=hello%20world')).toEqual([
      { key: 'a', value: '1' },
      { key: 'b', value: 'hello world' },
    ])
  })

  it('accepts the leading question mark describeLink strips', () => {
    expect(queryPairs('?a=1')).toEqual([{ key: 'a', value: '1' }])
  })

  it('returns nothing when there are no parameters', () => {
    expect(queryPairs('')).toEqual([])
  })

  it('shows a bare flag as an empty value rather than dropping it', () => {
    expect(queryPairs('flag')).toEqual([{ key: 'flag', value: '' }])
  })

  it('turns a plus into a space, as form encoding means it', () => {
    expect(queryPairs('q=a+b')).toEqual([{ key: 'q', value: 'a b' }])
  })

  it('does not throw on broken percent-encoding', () => {
    expect(() => queryPairs('a=%E0%A4%A')).not.toThrow()
  })
})

describe('excerpt', () => {
  it('collapses newlines and repeated spaces into one line', () => {
    expect(excerpt('第一行\n\n第二行   结尾')).toBe('第一行 第二行 结尾')
  })

  it('truncates at the limit and marks the cut', () => {
    const text = 'a'.repeat(200)
    const line = excerpt(text, 20)
    expect(line.length).toBe(21)
    expect(line.endsWith('…')).toBe(true)
  })

  it('leaves a short line untouched', () => {
    expect(excerpt('  短句  ')).toBe('短句')
  })
})

function memory(id: string, extra: Partial<MemoryEntry> = {}): MemoryEntry {
  return {
    id,
    content: `记忆 ${id}`,
    source: 'agent',
    createdAt: '2026-01-01T00:00:00.000Z',
    ...extra,
  }
}

describe('systemFolderTarget', () => {
  it('opens the workspace root when nothing is selected', () => {
    expect(systemFolderTarget({ tab: 'files', cwd: '.' })).toEqual({ mode: 'open', path: '.' })
    // 其他分类没有选中文件这一说，同样落到工作区根目录。
    expect(systemFolderTarget({ tab: 'tools', cwd: 'pilot/docs' })).toEqual({
      mode: 'open',
      path: '.',
    })
  })

  it('opens the folder the file tree has entered', () => {
    expect(systemFolderTarget({ tab: 'files', cwd: 'pilot/docs' })).toEqual({
      mode: 'open',
      path: 'pilot/docs',
    })
  })

  it('reveals the selected file inside its own folder', () => {
    expect(
      systemFolderTarget({ tab: 'files', cwd: 'pilot/docs', filePath: 'pilot/docs/readme.md' }),
    ).toEqual({ mode: 'reveal', path: 'pilot/docs/readme.md' })
    expect(
      systemFolderTarget({ tab: 'artifacts', cwd: 'pilot/docs', artifactPath: 'src/main.ts' }),
    ).toEqual({ mode: 'reveal', path: 'src/main.ts' })
  })
})

describe('sessionMemories', () => {
  it('returns nothing without a session', () => {
    expect(sessionMemories([memory('a')], null)).toEqual([])
  })

  it('lists what the prompt carried in the recorded order', () => {
    const rows = sessionMemories([memory('a'), memory('b')], { id: 's1', memoryIds: ['b', 'a'] })
    expect(rows.map((row) => row.entry.id)).toEqual(['b', 'a'])
    expect(rows.every((row) => row.injected)).toBe(true)
  })

  it('drops ids the workspace store no longer holds', () => {
    const rows = sessionMemories([memory('a')], { id: 's1', memoryIds: ['gone', 'a'] })
    expect(rows.map((row) => row.entry.id)).toEqual(['a'])
  })

  it('appends what this session wrote but never re-read, newest first', () => {
    const rows = sessionMemories(
      [
        memory('a'),
        memory('old', { sessionId: 's1', createdAt: '2026-01-01T00:00:00.000Z' }),
        memory('new', { sessionId: 's1', createdAt: '2026-02-01T00:00:00.000Z' }),
        memory('other', { sessionId: 's2' }),
      ],
      { id: 's1', memoryIds: ['a'] },
    )
    expect(rows.map((row) => row.entry.id)).toEqual(['a', 'new', 'old'])
    expect(rows[0]?.written).toBe(false)
    expect(rows[1]?.injected).toBe(false)
  })

  it('counts an entry once even when it was written and injected', () => {
    const rows = sessionMemories([memory('a', { sessionId: 's1' })], {
      id: 's1',
      memoryIds: ['a'],
    })
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ injected: true, written: true })
  })
})
