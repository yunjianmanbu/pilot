// open-session：一次把本会话在各平台绑定的账号窗口全开出来。
//
// 营销场景里一篇内容要同时发小红书、抖音、公众号，逐个 open 既要模型记住
// 每个平台的端口，也容易漏开一个。这里的用例锁住三件事：没有绑定就明确
// 要求先确认（不猜号）、每个平台一个端口、被别的会话占着的那个要单独报出来
// 而不是把整次调用判失败。
import { describe, expect, it } from 'vitest'
import { runBrowserAccountTool } from '../src/main/agent/tools/browser'
import { BROWSER_ACCOUNT } from '../src/main/agent/tools/spec'
import type { ToolHost } from '../src/main/agent/tools/spec'
import type {
  AccountChoice,
  BrowserAccount,
  BrowserAccountLease,
  BrowserAccountView,
  BrowserLeaseResult,
  BrowserOpenResult,
} from '../src/shared/browser-accounts'

let counter = 0

function account(over: Partial<BrowserAccountView> = {}): BrowserAccountView {
  counter += 1
  const platform = over.platform ?? 'xiaohongshu'
  return {
    id: `${platform}-${counter}`,
    platform,
    platformLabel: platform === 'xiaohongshu' ? '小红书' : platform === 'douyin' ? '抖音' : platform,
    label: `号${counter}`,
    browser: 'edge',
    profileDir: `E:/tmp/profiles/${platform}-${counter}`,
    port: 9330 + counter,
    loginUrl: 'https://example.test/',
    notes: '',
    sessions: [],
    createdAt: '2026-03-01T00:00:00.000Z',
    lastOpenedAt: '',
    authState: 'unknown',
    authCheckedAt: '',
    authAccountName: '',
    lease: null,
    running: false,
    owned: true,
    profileExists: true,
    ...over,
  }
}

interface Harness {
  host: ToolHost
  opened: string[]
  leaseCalls: Array<{ accountId: string; sessionId: string; takeOver?: boolean }>
}

/**
 * 只实现 open-session 用得到的那几个成员：snapshot 给出绑定关系，
 * acquireLease 决定谁占着窗口，open 记下真的开了谁。
 */
function harness(
  accounts: BrowserAccountView[],
  options: { busy?: Record<string, BrowserAccountLease>; sessionId?: string | null } = {},
): Harness {
  const opened: string[] = []
  const leaseCalls: Harness['leaseCalls'] = []
  const sessionId = options.sessionId === undefined ? 's1' : options.sessionId
  const host = {
    sessionId: sessionId ?? undefined,
    browserAccounts: {
      snapshot: async () => ({
        accounts,
        browsers: [{ kind: 'edge', label: 'Edge', path: 'C:/edge/msedge.exe' }],
        profileRoot: 'E:/tmp/profiles',
        importable: [],
      }),
      acquireLease: async (
        accountId: string,
        holder: string,
        leaseOptions: { takeOver?: boolean } = {},
      ): Promise<BrowserLeaseResult> => {
        leaseCalls.push({ accountId, sessionId: holder, ...leaseOptions })
        const busy = options.busy?.[accountId]
        if (busy && !leaseOptions.takeOver) return { ok: false, holder: busy }
        return {
          ok: true,
          lease: busy ?? { sessionId: holder, since: '2026-03-01T08:00:00.000Z' },
          previous: busy ?? null,
        }
      },
      open: async (accountId: string): Promise<BrowserOpenResult> => {
        const found = accounts.find((item) => item.id === accountId)
        if (!found) throw new Error(`没有这个账号：${accountId}`)
        opened.push(accountId)
        return {
          account: found,
          outcome: {
            state: 'started',
            port: found.port,
            executable: 'C:/edge/msedge.exe',
            profileDir: found.profileDir,
          },
        }
      },
      resolve: (async () => ({ status: 'unbound' }) as unknown as AccountChoice) as never,
      close: async () => false,
      save: async () => ({}) as BrowserAccount,
      remove: async () => undefined,
      bind: async () => null,
      check: async () => {
        throw new Error('not used')
      },
      releaseLease: async () => true,
    },
  } as unknown as ToolHost
  return { host, opened, leaseCalls }
}

describe('open-session 一次开齐本会话的账号', () => {
  it('没有绑定任何账号时直接要求先确认，不打开任何窗口', async () => {
    const xhs = account()
    const { host, opened } = harness([{ ...xhs, sessions: ['other'] }])
    const result = await runBrowserAccountTool(BROWSER_ACCOUNT, { action: 'open-session' }, host)
    expect(result?.ok).toBe(false)
    expect(result?.error).toContain('本会话还没绑定任何账号')
    // 关键：不能因为「平台只有一个账号」就替用户挑一个开起来。
    expect(opened).toEqual([])
  })

  it('每个平台各开一个窗口，端口按平台给出', async () => {
    const xhs = account({ platform: 'xiaohongshu', port: 9335, sessions: ['s1'] })
    const dy = account({ platform: 'douyin', port: 9336, sessions: ['s1'] })
    // 别的会话绑的账号不属于本次调用。
    const other = account({ platform: 'weibo', port: 9337, sessions: ['s9'] })
    const { host, opened } = harness([xhs, dy, other])

    const result = await runBrowserAccountTool(BROWSER_ACCOUNT, { action: 'open-session' }, host)
    expect(result?.ok).toBe(true)
    expect(opened.sort()).toEqual([xhs.id, dy.id].sort())
    expect(result?.metadata).toMatchObject({
      opened: 2,
      failed: 0,
      ports: { xiaohongshu: 9335, douyin: 9336 },
    })
    expect(result?.output).toContain('本会话共绑定 2 个账号，已开 2 个窗口')
  })

  it('被别的会话占着的账号单独跳过，其余照开，不整次失败', async () => {
    const xhs = account({ platform: 'xiaohongshu', port: 9335, sessions: ['s1'] })
    const dy = account({ platform: 'douyin', port: 9336, sessions: ['s1'] })
    const holder: BrowserAccountLease = { sessionId: 's2', since: '2026-03-01T07:30:00.000Z' }
    const { host, opened } = harness([xhs, dy], { busy: { [xhs.id]: holder } })

    const result = await runBrowserAccountTool(BROWSER_ACCOUNT, { action: 'open-session' }, host)
    // 一个开成、一个被占：结果是「部分成功」，要如实报出来而不是谎报成功。
    expect(result?.ok).toBe(false)
    expect(opened).toEqual([dy.id])
    expect(result?.output).toContain('跳过：会话 s2')
    expect(result?.metadata).toMatchObject({ opened: 1, failed: 1 })
  })

  it('takeOver=true 时才抢占用中的窗口', async () => {
    const xhs = account({ platform: 'xiaohongshu', sessions: ['s1'] })
    const holder: BrowserAccountLease = { sessionId: 's2', since: '2026-03-01T07:30:00.000Z' }
    const { host, opened, leaseCalls } = harness([xhs], { busy: { [xhs.id]: holder } })

    const result = await runBrowserAccountTool(
      BROWSER_ACCOUNT,
      { action: 'open-session', takeOver: true },
      host,
    )
    expect(result?.ok).toBe(true)
    expect(opened).toEqual([xhs.id])
    expect(leaseCalls[0]).toMatchObject({ accountId: xhs.id, sessionId: 's1', takeOver: true })
  })

  it('宿主没有会话 id 时说清楚原因，而不是开一个不属于任何会话的窗口', async () => {
    const xhs = account({ sessions: ['s1'] })
    const { host, opened } = harness([xhs], { sessionId: null })
    await expect(
      runBrowserAccountTool(BROWSER_ACCOUNT, { action: 'open-session' }, host),
    ).rejects.toThrow('当前宿主没有会话 id')
    expect(opened).toEqual([])
  })
})
