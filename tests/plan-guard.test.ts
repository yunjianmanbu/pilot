import { describe, expect, it } from 'vitest'
import {
  REMOVAL_GAP_SHOWN,
  SCALE_WORDS,
  checkPlanUpdate,
  parsePlanItems,
  removalGapNotice,
} from '../src/shared/plan-guard'
import { isLargeRequest, shouldRequirePlan } from '../src/main/agent/runner'

// 这一组针对的是一次真实会话：plan.goal 被模型自己改写 5 次，从「把原型页面
// 分批落到可存取数据库的真实实现上」收缩成「把内容页视觉改成原型 v6 视觉」，
// 然后它照着改写后的目标干到底。判据全部基于两次提交的计划本身，不需要语义理解。

describe('removalGapNotice', () => {
  it('names the dropped items once and returns the keys that were announced', () => {
    const notice = removalGapNotice(['实现客户管理', '实现合同管理'], new Set())
    expect(notice?.added).toEqual(['实现客户管理', '实现合同管理'])
    expect(notice?.keys).toEqual(['实现客户管理', '实现合同管理'])
    expect(notice?.text).toContain('「实现客户管理」、')
    expect(notice?.text).toContain('已放弃')
  })

  it('never repeats an item that was already announced', () => {
    const announced = new Set<string>()
    const first = removalGapNotice(['实现客户管理'], announced)
    expect(first).not.toBeNull()
    for (const key of first?.keys ?? []) announced.add(key)
    // 同一条目在下一版计划里又消失一次（守卫拒稿后的重试）不再问第二遍
    expect(removalGapNotice([' 实现客户管理 '], announced)).toBeNull()
    // 但同一批里新出现的条目照常问，且不与已提醒过的混在一起
    const next = removalGapNotice(['实现客户管理', '实现合同管理'], announced)
    expect(next?.added).toEqual(['实现合同管理'])
  })

  it('reports the count instead of listing every item beyond the cap', () => {
    const items = Array.from({ length: REMOVAL_GAP_SHOWN + 3 }, (_, index) => `条目${index + 1}`)
    const notice = removalGapNotice(items, new Set())
    expect(notice?.added).toHaveLength(REMOVAL_GAP_SHOWN + 3)
    expect(notice?.text).toContain(`等 ${REMOVAL_GAP_SHOWN + 3} 条`)
    expect(notice?.text).not.toContain(`条目${REMOVAL_GAP_SHOWN + 1}`)
  })

  it('returns null when nothing was dropped', () => {
    expect(removalGapNotice([], new Set())).toBeNull()
    expect(removalGapNotice(['  ', ''], new Set())).toBeNull()
  })
})

describe('parsePlanItems', () => {
  it('keeps the same shape the update_plan tool accepts', () => {
    const items = parsePlanItems([
      { text: '  实现登录  ', status: 'done' },
      { text: '', status: 'pending' },
      { text: '补测试', status: 'whatever' },
      'not-an-object',
    ])
    expect(items).toEqual([
      { text: '实现登录', status: 'done' },
      { text: '补测试', status: 'pending' },
    ])
  })

  it('caps the list like the tool does', () => {
    const many = Array.from({ length: 20 }, (_, index) => ({
      text: `任务${index + 1}`,
      status: 'pending',
    }))
    expect(parsePlanItems(many).length).toBeLessThan(20)
  })
})

describe('checkPlanUpdate', () => {
  const base = {
    goal: '把原型整个项目的页面分批落到真实实现上',
    items: [
      { text: '搭数据库表', status: 'done' },
      { text: '实现登录', status: 'done' },
      { text: '实现客户管理', status: 'pending' },
      { text: '实现合同管理', status: 'pending' },
    ],
  }

  it('allows the first plan: nothing can be narrowed yet', () => {
    expect(checkPlanUpdate(null, base)).toEqual({ ok: true })
  })

  // 早期版本这里是拒绝，并把缺失条目的全文写进理由让模型照抄。真实会话证明会卡死：
  // 上下文压缩后模型没有原文，只能猜，一次会话里 update_plan 连错 15 次后放弃写面板。
  // 现在由代码按原文补回，提交照常放行。
  it('restores a dropped done item instead of rejecting the submission', () => {
    const verdict = checkPlanUpdate(base, {
      goal: base.goal,
      items: [
        { text: '搭数据库表', status: 'done' },
        { text: '实现客户管理', status: 'in_progress' },
        { text: '实现合同管理', status: 'pending' },
        { text: '实现报表', status: 'pending' },
        { text: '实现客户导入', status: 'pending' },
      ],
    })
    expect(verdict.ok).toBe(true)
    if (verdict.ok) {
      expect(verdict.repair?.restored.map((item) => item.text)).toEqual(['实现登录'])
      expect(
        verdict.repair?.items
          .filter((item) => item.status === 'done')
          .map((item) => item.text),
      ).toEqual(['搭数据库表', '实现登录'])
    }
  })

  it('turns a done item handed back as pending into done again', () => {
    const verdict = checkPlanUpdate(base, {
      goal: base.goal,
      items: [
        { text: '搭数据库表', status: 'done' },
        { text: '实现登录', status: 'pending' },
        { text: '实现客户管理', status: 'pending' },
        { text: '实现合同管理', status: 'pending' },
      ],
    })
    expect(verdict.ok).toBe(true)
    if (verdict.ok) {
      expect(verdict.repair?.revertedToDone).toBe(1)
      expect(verdict.repair?.items.find((item) => item.text === '实现登录')?.status).toBe('done')
    }
  })

  it('accepts a done item that only gained an explanation', () => {
    const verdict = checkPlanUpdate(base, {
      goal: base.goal,
      items: [
        { text: '搭数据库表', status: 'done' },
        { text: '实现登录（含验证码）', status: 'done' },
        { text: '实现客户管理', status: 'pending' },
        { text: '实现合同管理', status: 'pending' },
      ],
    })
    expect(verdict).toEqual({ ok: true })
  })

  // 换批次时只写当前这一批是合法写法（真实会话里 9 条计划常写成 1-2 条）。
  // 条目减少不再拒绝，只把没再出现的未开始条目记进通知。
  it('allows a shorter plan and reports the pending items that vanished', () => {
    const verdict = checkPlanUpdate(base, {
      goal: base.goal,
      items: [
        { text: '搭数据库表', status: 'done' },
        { text: '实现登录', status: 'done' },
      ],
    })
    expect(verdict.ok).toBe(true)
    if (verdict.ok) {
      expect(verdict.repair?.removedPending).toEqual(['实现客户管理', '实现合同管理'])
    }
  })

  it('rejects replacing a whole-project goal with a visual-only goal', () => {
    const verdict = checkPlanUpdate(base, {
      goal: '把内容页视觉改成原型 v6 视觉',
      items: base.items,
    })
    expect(verdict.ok).toBe(false)
    if (!verdict.ok) expect(verdict.reason).toContain('规模限定')
  })

  it('allows a goal rewrite that keeps the scale wording', () => {
    const verdict = checkPlanUpdate(base, {
      goal: '把原型整个项目的页面分批落到真实实现上（先做客户与合同两个模块）',
      items: base.items,
    })
    expect(verdict).toEqual({ ok: true })
  })

  it('does not treat a missing goal as narrowing', () => {
    const verdict = checkPlanUpdate(base, { goal: '', items: base.items })
    expect(verdict).toEqual({ ok: true })
  })

  // 真实卡死现场：上下文压缩后模型手里没有自己上次提交的原文，只能照理由里的
  // 摘录猜，猜不对就反复被拒，最后放弃写计划面板。所以补回的文字必须整段照抄原文。
  it('restores the whole original text, not a truncated excerpt', () => {
    const long = '建立 B02 三批计划（B02-1 后端/B02-2 PC 两页/B02-3 端到端验收）'
    const verdict = checkPlanUpdate(
      { goal: base.goal, items: [{ text: long, status: 'done' }] },
      { goal: base.goal, items: [{ text: '建立 B03 三批计划', status: 'done' }] },
    )
    expect(verdict.ok).toBe(true)
    if (verdict.ok) {
      expect(verdict.repair?.restored.map((item) => item.text)).toEqual([long])
      expect(verdict.repair?.items.at(-1)?.text).toBe(long)
    }
  })

  // 补回项不能把本次提交的新计划挤掉：12 条上限下，多条补回合成一条。
  it('merges several restored items into one when the list is near its limit', () => {
    const previous = {
      goal: base.goal,
      items: [
        { text: '搭数据库表', status: 'done' },
        { text: '实现登录', status: 'done' },
      ],
    }
    const next = {
      goal: base.goal,
      items: Array.from({ length: 12 }, (_, index) => ({ text: `新任务 ${index + 1}`, status: 'pending' })),
    }
    const verdict = checkPlanUpdate(previous, next)
    expect(verdict.ok).toBe(true)
    if (verdict.ok) {
      expect(verdict.repair?.restored.length).toBe(2)
      expect(verdict.repair?.items.length).toBe(12)
      const restored = verdict.repair!.items.at(-1)!
      expect(restored.status).toBe('done')
      expect(restored.text).toContain('搭数据库表')
      expect(restored.text).toContain('实现登录')
      // 挤掉的只能是末尾未开始的条目，已完成一条不丢。
      expect(verdict.repair?.dropped).toBe(1)
    }
  })

  // items 上限 12 条：旧条目占满时模型只能合并。不给合并通道就是物理上无解。
  it('accepts merging several done items into one longer item', () => {
    const verdict = checkPlanUpdate(
      {
        goal: base.goal,
        items: [
          { text: '搭数据库表', status: 'done' },
          { text: '实现登录', status: 'done' },
          { text: '实现客户管理', status: 'done' },
        ],
      },
      {
        goal: base.goal,
        items: [
          // 原文整段并进一条，条目数从 3 降到 1（超过三分之一），但是合并不是删活。
          {
            text: 'B01 三件（搭数据库表 / 实现登录 / 实现客户管理）',
            status: 'done',
          },
        ],
      },
    )
    expect(verdict).toEqual({ ok: true })
  })

  // 曾经这条会拒（「条目数减到三分之二以下」），但它误伤最常见的合法写法：换批次时
  // 只写当前批。现在改成放行 + 通知里点名被换掉的未开始条目，避免静默缩水。
  it('lets a shorter plan through when nothing was merged, listing what it dropped', () => {
    const verdict = checkPlanUpdate(
      {
        goal: base.goal,
        items: [
          { text: '搭数据库表', status: 'done' },
          { text: '实现登录', status: 'done' },
          { text: '实现客户管理', status: 'pending' },
          { text: '实现合同管理', status: 'pending' },
        ],
      },
      {
        goal: base.goal,
        items: [
          { text: '搭数据库表', status: 'done' },
          { text: '实现登录', status: 'done' },
        ],
      },
    )
    expect(verdict.ok).toBe(true)
    if (verdict.ok) {
      expect(verdict.repair?.removedPending).toEqual(['实现客户管理', '实现合同管理'])
    }
  })

  // B02→B03 这种换批次推进，goal 自然只写当前批；拿旧 goal 当锚点会误判成收窄。
  it('anchors scale on the user wording, not on the previous goal', () => {
    const previous = { goal: 'B02：整个项目后端骨架落地', items: base.items }
    const next = { goal: 'B03：营销活动模块', items: base.items }
    expect(checkPlanUpdate(previous, next, { userScale: false })).toEqual({ ok: true })
    const escalated = checkPlanUpdate(previous, next, { userScale: true })
    // 目标写了批次范围（B03）就是推进，不是把整摊活缩成局部：放行并留一条提示。
    expect(escalated.ok).toBe(true)
    if (escalated.ok) expect(escalated.note).toContain('批次范围')
  })

  // 同一条路径上真该拦还是得拦：intent 里没有批次范围也没有规模词。
  it('still rejects a visual-only goal when nothing marks a batch', () => {
    const previous = { goal: 'B02：整个项目后端骨架落地', items: base.items }
    const verdict = checkPlanUpdate(
      previous,
      { goal: '把内容页视觉改成原型 v6 视觉', items: base.items },
      { userScale: true },
    )
    expect(verdict.ok).toBe(false)
    if (!verdict.ok) expect(verdict.reason).toContain('用户这轮的指令')
  })
})

describe('isLargeRequest', () => {
  it('recognises the wording that started the drift', () => {
    expect(isLargeRequest('我要求1:1完全按照原型效果落地')).toBe(true)
    expect(isLargeRequest('请根据最新原型落地整个项目并本地启动我看下效果')).toBe(true)
    expect(isLargeRequest('把全部页面都做成真实可用的')).toBe(true)
    expect(isLargeRequest('按一比一还原原型')).toBe(true)
  })

  it('stays quiet for a single narrow change', () => {
    expect(isLargeRequest('把标题改成蓝色')).toBe(false)
    expect(isLargeRequest('运行 pnpm test')).toBe(false)
  })

  it('does not read acceptance or data wording as a whole-project request', () => {
    // 基准集 7 道题的 ISSUE 末句原文：这里的「全部」限定的是验收范围。
    // 旧判据（任一规模词即命中）把 7/7 都当成整摊活，5 道题上自拦 10 次。
    expect(isLargeRequest('验收由隐藏测试判定，全部用例通过才算解决。')).toBe(false)
    expect(isLargeRequest('`totalCents` 全部取原值的相反数。')).toBe(false)
    expect(isLargeRequest('序列化时保留全部结算字段：region、lines。')).toBe(false)
  })

  it('still recognises the real request when acceptance wording is mixed in', () => {
    expect(isLargeRequest('把整个系统的所有页面全部改造一遍，全部用例必须通过。')).toBe(true)
    expect(isLargeRequest('把全部页面都做成真实可用的，最后跑一遍测试。')).toBe(true)
  })

  it('shares the scale vocabulary with the plan guard', () => {
    expect(SCALE_WORDS.test('整个项目')).toBe(true)
    expect(SCALE_WORDS.test('1:1')).toBe(true)
  })
})

describe('shouldRequirePlan on whole-project wording', () => {
  it('requires a plan for the instruction that used to skip the gate', () => {
    // 旧词表只有「依次/全部/重构…」，这句一条都不命中，oneShot 也不匹配
    // （「请根据」后面不是动词），于是 requirePlan=false，计划门从未启用。
    expect(shouldRequirePlan('请根据最新原型落地整个项目并本地启动我看下效果')).toBe(true)
    expect(shouldRequirePlan('我要求1:1完全按照原型效果落地')).toBe(true)
  })

  it('keeps short one-shot commands frictionless', () => {
    expect(shouldRequirePlan('运行 pnpm test')).toBe(false)
  })

  it('treats 然后 / 接着 / 最后 / 同时 as single-task narration, not a scale word', () => {
    // 5 任务评测里每条提示都因这些自然连接词命中计划门（20/20，空转 15 步），
    // 它们表达先后顺序而非多步规模；长度与多行兜底仍在。
    expect(shouldRequirePlan('先看下代码然后修好它')).toBe(false)
    expect(shouldRequirePlan('把导入功能修复，接着补一个测试')).toBe(false)
    expect(shouldRequirePlan('改完导出，最后跑一遍测试')).toBe(false)
    expect(shouldRequirePlan('把两个问题同时修掉')).toBe(false)
    expect(shouldRequirePlan('改完然后跑测试'.repeat(30))).toBe(true)
  })
})
