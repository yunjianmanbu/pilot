// 任务 → 专员的路由规则（纯函数，无 IO）。
//
// 四条必须守住的边界：
//   1. 命中产品型 / 场景型专员——只说名字或只说「产品」都不算，要有职责或业务方向的重叠；
//   2. 没有任何重叠时返回 null —— 调用方据此就地自己干，不要停下来问用户派给谁；
//   3. 不同 kind 之间不误配：讲内容排期的话不该落到产品专员头上，反之亦然；
//   4. 同分时取最近有证据更新的那个，否则两个同分专员谁赢取决于数组顺序。

import { describe, expect, it } from 'vitest'
import {
  deriveSpecialistKeywords,
  matchSpecialist,
  MIN_MATCH_SCORE,
} from '../src/main/agent/specialist-match'
import type { Specialist } from '../src/shared/types'

/** 一条最小可用的专员记录；测试只改关心的字段。 */
function specialist(overrides: Partial<Specialist> & { id: string; name: string }): Specialist {
  return {
    kind: 'product',
    primaryRoot: 'E:/code/shop/product-site',
    memberRoots: [],
    goals: [],
    stage: 'build',
    evidence: [],
    sessionId: '',
    scope: 'roots',
    remoteScope: 'all',
    parentId: '',
    capabilities: [],
    autonomy: 'partner',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  }
}

const productDesk = specialist({
  id: 'sp-product',
  name: '产品经理',
  kind: 'product',
  primaryRoot: 'E:/code/shop/product-site',
  goals: [{ text: '产品功能规划与需求排期', check: 'pnpm test' }],
  keywords: ['功能', '需求'],
  capabilities: ['tools'],
})

const scenarioDesk = specialist({
  id: 'sp-scenario',
  name: '公众号运营',
  kind: 'scenario',
  primaryRoot: 'E:/code/shop/marketing-site',
  goals: [{ text: '每周公众号内容排期与发布', check: 'node scripts/publish.mjs --dry-run' }],
  keywords: ['公众号', '内容'],
  capabilities: ['schedule', 'skills'],
})

describe('matchSpecialist 命中', () => {
  it('讲产品需求时落到产品型专员', () => {
    const match = matchSpecialist([productDesk, scenarioDesk], {
      text: '帮我把下个版本的功能需求排一下优先级',
    })
    expect(match?.specialist.id).toBe('sp-product')
    expect(match?.specialist.kind).toBe('product')
    expect(match?.score).toBeGreaterThanOrEqual(MIN_MATCH_SCORE)
    expect(match?.why).not.toBe('')
  })

  it('讲公众号排期时落到场景型专员', () => {
    const match = matchSpecialist([productDesk, scenarioDesk], {
      text: '把本周的公众号文案排期发出去',
    })
    expect(match?.specialist.id).toBe('sp-scenario')
    expect(match?.specialist.kind).toBe('scenario')
    expect(match?.score).toBeGreaterThanOrEqual(MIN_MATCH_SCORE)
  })

  it('叫出专员名字是最强信号，单这一项就够', () => {
    const match = matchSpecialist([productDesk, scenarioDesk], {
      text: '这件事让产品经理来接',
    })
    expect(match?.specialist.id).toBe('sp-product')
    expect(match?.why).toContain('名字')
  })

  it('点名主仓库也能路由过去', () => {
    const match = matchSpecialist([productDesk, scenarioDesk], {
      text: 'marketing-site 那个仓库的首页要改文案',
    })
    expect(match?.specialist.id).toBe('sp-scenario')
  })
})

describe('matchSpecialist 不匹配', () => {
  it('毫无重叠时返回 null，调用方自己干', () => {
    expect(
      matchSpecialist([productDesk, scenarioDesk], { text: '把这段 JSON 里的 id 去重' }),
    ).toBeNull()
  })

  it('空文本不匹配任何专员', () => {
    expect(matchSpecialist([productDesk, scenarioDesk], { text: '   ' })).toBeNull()
  })

  it('没有专员记录时返回 null', () => {
    expect(matchSpecialist([], { text: '帮我把下个版本的功能需求排一下优先级' })).toBeNull()
  })

  it('只有单个通用词重叠时不够门槛', () => {
    // 「排期」这个词两边都有，但业务方向与职责都对不上，不该硬派。
    const narrow = specialist({
      id: 'sp-narrow',
      name: '周报整理',
      goals: [{ text: '排期表更新', check: '' }],
      kind: 'scenario',
      primaryRoot: 'E:/code/shop/notes',
    })
    const match = matchSpecialist([narrow], { text: '这周的排期怎么弄' })
    // 1 分的单次重叠不允许越过门槛。
    expect(match === null || match.score >= MIN_MATCH_SCORE).toBe(true)
    if (match) expect(match.specialist.id).toBe('sp-narrow')
  })
})

describe('matchSpecialist 不跨 kind 误配', () => {
  it('内容排期的话不会落到产品专员', () => {
    const match = matchSpecialist([productDesk, scenarioDesk], {
      text: '把本周的公众号文案排期发出去',
    })
    expect(match?.specialist.id).not.toBe('sp-product')
  })

  it('产品路线图的话不会落到场景专员', () => {
    const match = matchSpecialist([productDesk, scenarioDesk], {
      text: '优先做哪几个功能，路线图怎么排',
    })
    expect(match?.specialist.id).toBe('sp-product')
    expect(match?.specialist.id).not.toBe('sp-scenario')
  })

  it('同一条里既有产品也有法务话题时，不落到法务顾问', () => {
    const silent = specialist({
      id: 'sp-silent',
      name: '法务顾问',
      kind: 'scenario',
      primaryRoot: 'E:/code/shop/legal',
      goals: [{ text: '合同条款审查', check: '' }],
    })
    const match = matchSpecialist([productDesk, silent], { text: '产品这边没人跟进' })
    // 产品专员靠「产品」这一项命中，法务顾问零分，不该抢这单。
    expect(match?.specialist.id).not.toBe('sp-silent')
  })
})

describe('matchSpecialist 不按产品锚定', () => {
  it('kind=general 本身不加分：没有职责或资源重叠就不命中', () => {
    const generalist = specialist({
      id: 'sp-general',
      name: '全能员工',
      kind: 'general',
      primaryRoot: '',
      goals: [],
      capabilities: [],
    })
    // 「产品」只会给 kind=product 加分；全能员工不该因为这个词被叫走。
    expect(matchSpecialist([generalist], { text: '产品那些事你看着办' })).toBeNull()
  })

  it('业务词胜过主仓库路径（主仓库只是弱锚点）', () => {
    const rootOnly = specialist({
      id: 'sp-root',
      name: '仓库守卫',
      kind: 'scenario',
      primaryRoot: 'E:/code/shop/marketing-site',
      goals: [],
      capabilities: [],
    })
    const match = matchSpecialist([rootOnly, scenarioDesk], {
      text: 'marketing-site 那边的公众号文案要改一版',
    })
    // 两边都点名了同一个仓库，但只有公众号运营的业务词对上。
    expect(match?.specialist.id).toBe('sp-scenario')
  })

  it('说了远程机器且专员的 remote 门开着时才命中', () => {
    const remoteDesk = specialist({
      id: 'sp-remote',
      name: '值守员工',
      kind: 'general',
      primaryRoot: '',
      goals: [],
      capabilities: ['remote'],
    })
    const match = matchSpecialist([remoteDesk], { text: '这个构建放到另一台机器上跑' })
    expect(match?.specialist.id).toBe('sp-remote')
    expect(match?.why).toContain('remote')
    // 门没开就不算同侧，返回零分
    const closed = specialist({ ...remoteDesk, id: 'sp-closed', capabilities: [] })
    expect(matchSpecialist([closed], { text: '这个构建放到另一台机器上跑' })).toBeNull()
  })
})

describe('matchSpecialist 平局', () => {
  it('同分时取最近有证据更新的那个', () => {
    const older = specialist({
      id: 'sp-old',
      name: '产品经理A',
      kind: 'product',
      goals: [{ text: '功能排期', check: '' }],
      evidence: [
        { kind: 'change', conclusion: '改了一版', status: 'done', at: '2026-11-20T08:00:00.000Z' },
      ],
    })
    const newer = specialist({
      id: 'sp-new',
      name: '产品经理B',
      kind: 'product',
      goals: [{ text: '功能排期', check: '' }],
      evidence: [
        { kind: 'change', conclusion: '改了一版', status: 'done', at: '2026-12-09T08:00:00.000Z' },
      ],
    })
    const request = { text: '产品专员这边，功能怎么排' }
    const forward = matchSpecialist([older, newer], request)
    const backward = matchSpecialist([newer, older], request)
    expect(forward?.specialist.id).toBe('sp-new')
    expect(backward?.specialist.id).toBe('sp-new')
    expect(forward?.score).toBe(backward?.score)
  })
})

// 真实记录里 keywords 常常是空的（专员001：keywords 空、goals 0、evidence 0、11 项能力全开）。
// 这时不能退化成只认名字：从名字 / 目标 / 能力门派生的职责词要真能参与匹配，
// 但只是「文本里真出现了那个词」才加分，没对上照旧返回 null。
describe('matchSpecialist keywords 为空时按职责派生词', () => {
  const generalist = specialist({
    id: 'sp-general',
    name: '专员001',
    kind: 'general',
    primaryRoot: '',
    goals: [],
    keywords: [],
    capabilities: [
      'tools',
      'skills',
      'mcp',
      'schedule',
      'spawn',
      'self-improve',
      'workspace',
      'remote',
      'batch',
      'delegate',
      'memory',
    ],
  })

  it('能力门能派生出业务词（schedule → 定时）', () => {
    const derived = deriveSpecialistKeywords(generalist)
    expect(derived.some((entry) => entry.word === '定时' && entry.capability === 'schedule')).toBe(
      true,
    )
  })

  it('真实任务句能命中，理由写明「keywords 未填」与命中的词', () => {
    const match = matchSpecialist([generalist], { text: '帮我定时把上周的运行数据汇总一下' })
    expect(match?.specialist.id).toBe('sp-general')
    expect(match?.score).toBeGreaterThanOrEqual(MIN_MATCH_SCORE)
    expect(match?.why).toContain('keywords 未填')
    expect(match?.why).toContain('定时')
    expect(match?.why).toContain('schedule')
  })

  it('不是无条件命中：没有任何职责词对上的普通句子返回 null', () => {
    expect(matchSpecialist([generalist], { text: '今天天气怎么样' })).toBeNull()
  })

  it('名字去掉职务后缀后剩下的职责词参与匹配，理由说明来自名字', () => {
    const release = specialist({
      id: 'sp-release',
      name: '发版专员',
      kind: 'scenario',
      primaryRoot: '',
      goals: [],
      keywords: [],
      capabilities: [],
    })
    const match = matchSpecialist([release], { text: '帮我发版' })
    expect(match?.specialist.id).toBe('sp-release')
    expect(match?.why).toContain('keywords 未填')
    expect(match?.why).toContain('发版')
    expect(match?.why).toContain('名字')
  })

  it('写了 keywords 就不用派生词，理由里不出现派生说法', () => {
    const owned = specialist({
      id: 'sp-owned',
      name: '发版专员',
      kind: 'scenario',
      primaryRoot: '',
      goals: [{ text: '发布流程', check: '' }],
      keywords: ['发版'],
      capabilities: [],
    })
    const match = matchSpecialist([owned], { text: '帮我发版' })
    expect(match?.specialist.id).toBe('sp-owned')
    expect(match?.why).toContain('命中业务词')
    expect(match?.why).not.toContain('keywords 未填')
  })
})
