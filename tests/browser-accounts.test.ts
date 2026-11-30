import { describe, expect, it } from 'vitest'
import {
  FIRST_ACCOUNT_PORT,
  makeAccountId,
  normalizePlatform,
  nextAccountPort,
  platformLabelOf,
  resolveAccount,
  describeChoice,
  sessionAmbiguities,
  type BrowserAccount,
} from '../src/shared/browser-accounts'

function account(over: Partial<BrowserAccount> = {}): BrowserAccount {
  return {
    id: 'xiaohongshu-a',
    platform: 'xiaohongshu',
    platformLabel: '小红书',
    label: '账号A',
    browser: 'edge',
    profileDir: 'C:/profiles/a',
    port: 9335,
    loginUrl: '',
    notes: '',
    sessions: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    lastOpenedAt: '',
    authState: 'unknown',
    authCheckedAt: '',
    authAccountName: '',
    lease: null,
    ...over,
  }
}

describe('平台归一', () => {
  it('中文名、大小写、空格都归到同一个 slug', () => {
    expect(normalizePlatform('小红书')).toBe('xiaohongshu')
    expect(normalizePlatform(' XIAOHONGSHU ')).toBe('xiaohongshu')
    expect(normalizePlatform('抖音')).toBe('douyin')
  })

  it('不认识的平台保留可读 slug，非法字符被替换', () => {
    expect(normalizePlatform('My Site')).toBe('my-site')
    expect(normalizePlatform('   ')).toBe('')
  })

  it('平台名有兜底，不会显示空字符串', () => {
    expect(platformLabelOf('xiaohongshu')).toBe('小红书')
    expect(platformLabelOf('something-new')).toBe('something-new')
  })
})

describe('端口分配', () => {
  it('从 9335 往上找空位，跳过已占用', () => {
    expect(nextAccountPort([])).toBe(FIRST_ACCOUNT_PORT)
    expect(nextAccountPort([9335, 9336])).toBe(9337)
    expect(nextAccountPort([9336])).toBe(9335)
  })

  it('账号 id 带平台短名，且不重复', () => {
    // 不靠抽样碰运气：把已生成的 id 一直交给生成器，它必须自己避开重复。
    const ids: string[] = []
    for (let i = 0; i < 200; i += 1) ids.push(makeAccountId('小红书', Math.random, ids))
    expect(new Set(ids).size).toBe(200)
    expect(ids[0]?.startsWith('xiaohongshu-')).toBe(true)
  })

  it('抽到的 id 已被占用时重抽，不会覆盖已有账号', () => {
    // 固定随机源先吐一个撞车的值，再吐一个空位；旧实现会把别人的 id 再发一次。
    const stream = [0.5, 0.25]
    let index = 0
    const random = (): number => stream[index++] ?? 0.75
    const first = makeAccountId('小红书', random)
    const second = makeAccountId('小红书', random, [first])
    expect(second).not.toBe(first)
    expect(second.startsWith('xiaohongshu-')).toBe(true)
  })

  it('随机源一直吐同一个值时退回更长后缀，仍不重复', () => {
    const same = (): number => 0.5
    const first = makeAccountId('小红书', same)
    const second = makeAccountId('小红书', same, [first])
    expect(second).not.toBe(first)
    expect(second.startsWith('xiaohongshu-')).toBe(true)
  })
})

describe('该用哪个账号', () => {
  it('点名账号就用手点的那个', () => {
    const a = account()
    const b = account({ id: 'xiaohongshu-b', label: '账号B' })
    const choice = resolveAccount([a, b], { accountId: 'xiaohongshu-b', sessionId: 's1' })
    expect(choice.status).toBe('ok')
    if (choice.status !== 'ok') throw new Error('expected ok')
    expect(choice.account.id).toBe('xiaohongshu-b')
    expect(choice.auto).toBe(false)
  })

  it('点名的账号不存在就报错，不悄悄换号', () => {
    const choice = resolveAccount([account()], { accountId: 'nope', sessionId: 's1' })
    expect(choice.status).toBe('unknown-account')
  })

  it('点名的账号平台不符就报错', () => {
    const choice = resolveAccount([account()], { accountId: 'xiaohongshu-a', platform: '抖音' })
    expect(choice.status).toBe('platform-mismatch')
  })

  it('本会话只绑一个就自动用', () => {
    const a = account({ sessions: ['s1'] })
    const b = account({ id: 'xiaohongshu-b', label: '账号B' })
    const choice = resolveAccount([a, b], { platform: '小红书', sessionId: 's1' })
    expect(choice.status).toBe('ok')
    if (choice.status !== 'ok') throw new Error('expected ok')
    expect(choice.account.id).toBe(a.id)
  })

  it('本会话绑了多个同平台账号 → 要求选择，候选只含本会话绑定的', () => {
    const a = account({ sessions: ['s1'] })
    const b = account({ id: 'xiaohongshu-b', label: '账号B', sessions: ['s1'] })
    const c = account({ id: 'xiaohongshu-c', label: '账号C', sessions: ['s2'] })
    const choice = resolveAccount([a, b, c], { platform: 'xiaohongshu', sessionId: 's1' })
    expect(choice.status).toBe('choose')
    if (choice.status !== 'choose') throw new Error('expected choose')
    expect(choice.reason).toBe('session-multiple')
    expect(choice.candidates.map((item) => item.id)).toEqual([a.id, b.id])
  })

  it('本会话没绑但平台只有一个 → 自动用', () => {
    const choice = resolveAccount([account()], { platform: '小红书', sessionId: 's9' })
    expect(choice.status).toBe('ok')
    if (choice.status !== 'ok') throw new Error('expected ok')
    expect(choice.auto).toBe(true)
  })

  it('开了「必须显式绑定」后，平台只有一个号也要先问', () => {
    const choice = resolveAccount([account()], {
      platform: '小红书',
      sessionId: 's9',
      requireExplicitBind: true,
    })
    expect(choice.status).toBe('choose')
    if (choice.status !== 'choose') throw new Error('expected choose')
    expect(choice.reason).toBe('unbound-single')
    expect(choice.candidates.map((item) => item.id)).toEqual(['xiaohongshu-a'])
    expect(describeChoice(choice)).toContain('必须先选定账号')
  })

  it('开了「必须显式绑定」也不影响会话已有绑定和点名开号', () => {
    const bound = resolveAccount([account({ sessions: ['s1'] })], {
      platform: '小红书',
      sessionId: 's1',
      requireExplicitBind: true,
    })
    expect(bound.status).toBe('ok')

    const explicit = resolveAccount([account()], {
      accountId: 'xiaohongshu-a',
      sessionId: 's1',
      requireExplicitBind: true,
    })
    expect(explicit.status).toBe('ok')
    if (explicit.status !== 'ok') throw new Error('expected ok')
    expect(explicit.auto).toBe(false)
  })

  it('本会话没绑且平台有多个 → 要求选择', () => {
    const choice = resolveAccount(
      [account({ sessions: ['s2'] }), account({ id: 'xiaohongshu-b', label: '账号B', sessions: ['s3'] })],
      { platform: '小红书', sessionId: 's1' },
    )
    expect(choice.status).toBe('choose')
    if (choice.status !== 'choose') throw new Error('expected choose')
    expect(choice.reason).toBe('unbound-multiple')
    expect(choice.candidates).toHaveLength(2)
  })

  it('不同平台的账号不会互相干扰', () => {
    const xhs = account({ sessions: ['s1'] })
    const dy = account({ id: 'douyin-a', platform: 'douyin', platformLabel: '抖音', sessions: ['s1'] })
    const choice = resolveAccount([xhs, dy], { platform: '抖音', sessionId: 's1' })
    expect(choice.status).toBe('ok')
    if (choice.status !== 'ok') throw new Error('expected ok')
    expect(choice.account.id).toBe('douyin-a')
  })

  it('平台没有任何账号时明确说没有', () => {
    const choice = resolveAccount([account()], { platform: '抖音', sessionId: 's1' })
    expect(choice.status).toBe('none')
  })
})

describe('判定结果的说明文案', () => {  it('要求选择时把候选账号和 id 都写出来', () => {
    const choice = resolveAccount(
      [account({ sessions: ['s1'] }), account({ id: 'xiaohongshu-b', label: '账号B', sessions: ['s1'] })],
      { platform: '小红书', sessionId: 's1' },
    )
    const text = describeChoice(choice)
    expect(text).toContain('请先确认这次用哪一个')
    expect(text).toContain('账号A')
    expect(text).toContain('xiaohongshu-b')
  })

  it('没有账号时提示先登记', () => {
    expect(describeChoice({ status: 'none', platform: 'douyin' })).toContain('还没有登记')
  })
})

describe('会话内的同平台歧义', () => {
  it('同平台绑两个才报歧义，一个不报', () => {
    const one = [account({ sessions: ['s1'] })]
    expect(sessionAmbiguities(one, 's1')).toEqual([])

    const two = [
      account({ sessions: ['s1'] }),
      account({ id: 'xiaohongshu-b', label: '账号B', sessions: ['s1'] }),
    ]
    const ambiguous = sessionAmbiguities(two, 's1')
    expect(ambiguous).toHaveLength(1)
    expect(ambiguous[0]?.platform).toBe('xiaohongshu')
    expect(ambiguous[0]?.platformLabel).toBe('小红书')
    expect(ambiguous[0]?.accounts).toHaveLength(2)
  })

  it('不同平台各自只绑一个是正常状态，不报歧义', () => {
    const list = [
      account({ sessions: ['s1'] }),
      account({ id: 'douyin-a', platform: 'douyin', platformLabel: '抖音', sessions: ['s1'] }),
    ]
    expect(sessionAmbiguities(list, 's1')).toEqual([])
  })

  it('不算进未绑本会话的账号，也不在多账号绑定时看漏平台', () => {
    const list = [
      account({ sessions: ['s1'] }),
      account({ id: 'xiaohongshu-b', label: '账号B', sessions: ['s1'] }),
      account({ id: 'xiaohongshu-c', label: '账号C', sessions: ['s2'] }),
      account({ id: 'douyin-a', platform: 'douyin', platformLabel: '抖音', sessions: ['s1'] }),
      account({ id: 'douyin-b', platform: 'douyin', platformLabel: '抖音', sessions: ['s1'] }),
      account({ id: 'douyin-c', platform: 'douyin', platformLabel: '抖音', sessions: ['s1'] }),
    ]
    const ambiguous = sessionAmbiguities(list, 's1')
    expect(ambiguous.map((group) => group.platform)).toEqual(['douyin', 'xiaohongshu'])
    expect(ambiguous[0]?.accounts.map((item) => item.id)).toEqual(['douyin-a', 'douyin-b', 'douyin-c'])
    expect(ambiguous[1]?.accounts.map((item) => item.id)).toEqual(['xiaohongshu-a', 'xiaohongshu-b'])
  })

  it('没有会话 id 时不报歧义（新建空会话不该被提醒）', () => {
    expect(sessionAmbiguities([account({ sessions: ['s1'] })], undefined)).toEqual([])
  })
})
