import { describe, expect, it } from 'vitest'
import {
  HARD_CEILING_MAX,
  STEPS_PER_ITEM_FLOOR,
  UNLIMITED_STEPS_FALLBACK,
  canExtend,
  carriedSteps,
  capStepBudget,
  countRequestedTasks,
  countSubstantiveTasks,
  countTaskGroups,
  createProgressState,
  extendLimit,
  needsItemRotation,
  noteStallStep,
  noteStepObservations,
  planStepBudget,
  shouldStallCloseOut,
  subagentStepBudget,
  SOFT_STEPS_BASE,
  SOFT_STEPS_PER_EXTRA_GROUP,
  SOFT_STEPS_PER_PLAN_ITEM,
} from '../src/shared/step-budget'

const FIVE_TASKS = `1、排查整个代码，不要再出现类似问题
2、设置里要有运行日志入口
3、每个会话能看到卡在哪个节点
4、生成架构图与排查说明
5、设置里加超级 pilot 入口`

describe('countSubstantiveTasks', () => {
  it('keeps every real item counted', () => {
    expect(countSubstantiveTasks(FIVE_TASKS)).toBe(5)
  })

  it('does not count constraint clauses as work items', () => {
    // 基准题 tax-per-line 的 ISSUE 原文：4 条行为规格 + 1 条「不许改可见测试」。
    // 旧判据（countRequestedTasks = 5）让分批门拦了一次，逼模型建一份用不上的批次计划。
    const issue = `要求：
1. computeTax(lines, region) 必须逐行计算并取整后求和。
2. region 不在 REGIONS 里必须抛出 RangeError。
3. region 缺省时按 'none' 处理，税额为 0。
4. 空数组返回 0。
5. 不许修改 test/ 下的可见测试，不许引入依赖。`
    expect(countRequestedTasks(issue)).toBe(5)
    expect(countSubstantiveTasks(issue)).toBe(4)
  })

  it('still counts a list that is mostly real work', () => {
    const mixed = `1、修复登录报错
2、补一条回归测试
3、更新 README
4、不要动 CI 配置
5、清理临时文件`
    expect(countSubstantiveTasks(mixed)).toBe(4)
  })
})

describe('countTaskGroups', () => {
  // 基准题原文：同一函数的 5 条行为规格 + 1 条约束。旧判据按 5 件活算，分批门拦了一次。
  const TIER_ISSUE = `要求：
1. lineDiscounts(lines) 逐行计算阶梯折扣：金额 × 该行档位百分比 / 100，四舍五入到分。
2. 优惠券必须在阶梯折扣之后计算：couponCents = round((subtotalCents - tierCents) × couponPercent / 100)。
3. 优惠券金额必须封顶到 (subtotalCents - tierCents)，总额不得为负。
4. 税额的税基是扣掉阶梯折扣之后的逐行金额（税基不扣优惠券）。
5. discountCents 仍等于 tierCents + couponCents。
6. 不许修改 test/ 下的可见测试，不许引入依赖；原有可见测试必须继续通过。`

  it('merges specs that keep pointing at the same few symbols', () => {
    expect(countSubstantiveTasks(TIER_ISSUE)).toBe(5)
    expect(countTaskGroups(TIER_ISSUE)).toBeLessThan(5)
  })

  it('keeps genuinely separate targets apart', () => {
    const pages = `1. 改 pages/home.vue 的顶部
2. 改 pages/cart.vue 的优惠券区
3. 改 pages/order.vue 的下单按钮
4. 改 pages/user.vue 的头像
5. 改 pages/search.vue 的筛选`
    expect(countTaskGroups(pages)).toBe(5)
  })

  it('falls back to the item count when nothing is identifiable', () => {
    expect(countTaskGroups(FIVE_TASKS)).toBe(5)
  })

  it('treats a plain instruction as one thing', () => {
    expect(countTaskGroups('把设置页拉宽一点')).toBe(1)
    expect(countTaskGroups('')).toBe(1)
  })

  it('ignores constraint clauses before grouping', () => {
    const issue = `1. computeTax(lines, region) 逐行取整。
2. 空数组返回 0。
3. 不许修改 test/ 下的可见测试。`
    expect(countTaskGroups(issue)).toBe(2)
  })
})

describe('countRequestedTasks', () => {
  it('counts numbered lines in a multi-task instruction', () => {
    expect(countRequestedTasks(FIVE_TASKS)).toBe(5)
  })

  it('counts circled numbers and project bullets', () => {
    expect(countRequestedTasks('① 修 A\n② 修 B\n③ 修 C')).toBe(3)
    expect(countRequestedTasks('- 修 A\n- 修 B')).toBe(2)
    expect(countRequestedTasks('(1) 修 A\n(2) 修 B')).toBe(2)
  })

  it('counts tasks chained on a single line', () => {
    expect(countRequestedTasks('1、修 A；2、修 B；3、修 C')).toBe(3)
  })

  it('treats a plain sentence as one task', () => {
    expect(countRequestedTasks('把设置页拉宽一点')).toBe(1)
    expect(countRequestedTasks('')).toBe(1)
  })

  it('ignores marker-only lines and caps the count', () => {
    expect(countRequestedTasks('1、\n2、修 A\n3、修 B')).toBe(2)
    const many = Array.from({ length: 30 }, (_unused, index) => `${index + 1}、任务`).join('\n')
    expect(countRequestedTasks(many)).toBe(20)
  })
})

describe('planStepBudget', () => {
  it('raises the ceiling for a multi-task instruction above the configured default', () => {
    const budget = planStepBudget({ prompt: FIVE_TASKS, configured: 200 })
    expect(budget.taskCount).toBe(5)
    expect(budget.ceiling).toBeGreaterThan(200)
    expect(budget.initial).toBeLessThan(budget.ceiling)
    expect(budget.extension).toBeGreaterThan(0)
  })

  it('leaves a single-task request at the configured ceiling', () => {
    const budget = planStepBudget({ prompt: '把设置页拉宽一点', configured: 200 })
    expect(budget.taskCount).toBe(1)
    expect(budget.ceiling).toBe(200)
  })

  it('sets a soft target close to the measured steps a task really needs', () => {
    // 限步实验逐题实测 7–13 步就能做完且断言全过。软目标必须贴着这个量级：
    // 早先按 countRequestedTasks 每件活加 6 步，hard 集算出 32–44 步，而题只跑
    // 7–13 步，提醒永远触发不到，等于没做。
    const single = planStepBudget({ prompt: '把设置页拉宽一点', configured: 200 })
    expect(single.soft).toBe(SOFT_STEPS_BASE)
    const many = planStepBudget({ prompt: FIVE_TASKS, configured: 200 })
    expect(many.soft).toBe(SOFT_STEPS_BASE + SOFT_STEPS_PER_EXTRA_GROUP * 4)
    expect(many.soft!).toBeLessThanOrEqual(18)
    expect(many.soft!).toBeLessThan(many.ceiling)
    expect(single.soft!).toBeLessThan(single.ceiling)
  })

  it('keeps the soft target at the measured size for one function with several specs', () => {
    // 同一函数的 5 条行为规格是一件活（hard 题 tier-rounding / tax-per-line）。
    const specs = `要求：\n1、\`lineDiscounts\` 四舍五入到分\n2、\`lineDiscounts\` 不能先合并小计\n3、\`lineDiscounts\` 负数行不进折扣\n4、\`lineDiscounts\` 保持原有序列\n5、不许修改 test/ 下的可见测试`
    const budget = planStepBudget({ prompt: specs, configured: 200 })
    expect(budget.soft).toBe(SOFT_STEPS_BASE)
  })

  it('raises the soft target once a long plan exists', () => {
    // 用户把上限调到 800、任务要十几步才能做完时，10-18 步的提醒会在十分之一处催收尾，
    // 计划里剩下的条目根本没机会做（用户反复报「执行总是中断计划」）。
    const short = planStepBudget({ prompt: FIVE_TASKS, configured: 800, planItems: 2 })
    expect(short.soft).toBe(SOFT_STEPS_BASE + SOFT_STEPS_PER_EXTRA_GROUP * 4)
    const long = planStepBudget({ prompt: FIVE_TASKS, configured: 800, planItems: 6 })
    expect(long.soft).toBe(6 * SOFT_STEPS_PER_PLAN_ITEM)
    expect(long.soft!).toBeGreaterThan(short.soft!)
    expect(long.soft!).toBeLessThan(long.ceiling)
  })

  it('never lets the soft target exceed a ceiling that was capped', () => {
    const budget = planStepBudget({ prompt: FIVE_TASKS, configured: 12 })
    const capped = capStepBudget(budget, 10)
    expect(capped.soft).toBe(10)
    expect(capped.ceiling).toBe(10)
  })

  it('treats configured 0 as "no user cap" but keeps a safety valve', () => {
    const single = planStepBudget({ prompt: '修一下', configured: 0 })
    expect(single.ceiling).toBe(UNLIMITED_STEPS_FALLBACK)
    const many = planStepBudget({ prompt: FIVE_TASKS, configured: 0 })
    expect(many.ceiling).toBe(UNLIMITED_STEPS_FALLBACK)
    expect(many.ceiling).toBeLessThanOrEqual(HARD_CEILING_MAX)
  })

  it('keeps review fixed and analysis tight', () => {
    const review = planStepBudget({ prompt: FIVE_TASKS, configured: 400, review: true })
    expect(review.extension).toBe(0)
    expect(review.initial).toBe(review.ceiling)
    expect(review.ceiling).toBeLessThanOrEqual(120)

    const analysis = planStepBudget({ prompt: FIVE_TASKS, configured: 400, analysis: true })
    expect(analysis.ceiling).toBeLessThanOrEqual(160)
    expect(analysis.initial).toBeLessThanOrEqual(analysis.ceiling)
  })

  it('uses existing plan items as a task-count floor', () => {
    const budget = planStepBudget({ prompt: '继续', configured: 200, planItems: 4 })
    expect(budget.taskCount).toBe(4)
  })

  it('raises the ceiling by the steps the previous run already spent', () => {
    // 续跑不该又从 configured 起算：同一个任务被切成两轮时，用户看到的是
    // 「同一件事又被同一个数字打断了一次」。
    const fresh = planStepBudget({ prompt: '从上次中断的地方继续', configured: 200 })
    const resumed = planStepBudget({
      prompt: '从上次中断的地方继续',
      configured: 200,
      carrySteps: 200,
    })
    expect(fresh.ceiling).toBe(200)
    expect(resumed.ceiling).toBe(400)
    expect(resumed.initial).toBeLessThanOrEqual(resumed.ceiling)
  })

  it('keeps the carried ceiling inside the hard cap', () => {
    const budget = planStepBudget({ prompt: '继续', configured: 3800, carrySteps: 4000 })
    expect(budget.ceiling).toBe(HARD_CEILING_MAX)
  })

  it('ignores carried steps for fixed-size review and analysis budgets', () => {
    const review = planStepBudget({ prompt: '继续', configured: 200, carrySteps: 200, review: true })
    expect(review.ceiling).toBeLessThanOrEqual(120)
    const analysis = planStepBudget({
      prompt: '继续',
      configured: 200,
      carrySteps: 200,
      analysis: true,
    })
    expect(analysis.ceiling).toBeLessThanOrEqual(160)
  })
})

describe('carriedSteps', () => {
  it('inherits only a step-capped continuation', () => {
    expect(carriedSteps({ continuation: true, status: 'max_steps', steps: 200 })).toBe(200)
  })

  it('inherits nothing for a new instruction, other outcomes or a missing count', () => {
    // 用户主动发的请求与上一轮的撞顶无关。
    expect(carriedSteps({ continuation: false, status: 'max_steps', steps: 200 })).toBe(0)
    expect(carriedSteps({ continuation: true, status: 'completed', steps: 200 })).toBe(0)
    expect(carriedSteps({ continuation: true, status: 'failed', steps: 200 })).toBe(0)
    expect(carriedSteps({ continuation: true, status: 'max_steps', steps: 0 })).toBe(0)
    expect(carriedSteps({ continuation: true, status: 'max_steps' })).toBe(0)
  })

  it('clamps an unusable count instead of producing NaN', () => {
    expect(carriedSteps({ continuation: true, status: 'max_steps', steps: -5 })).toBe(0)
    expect(
      carriedSteps({ continuation: true, status: 'max_steps', steps: HARD_CEILING_MAX + 500 }),
    ).toBe(HARD_CEILING_MAX)
  })

  it('caps the inheritance at one configured allowance instead of compounding', () => {
    // 复利：第一次续跑 200→400，第二次 400→600 … 最终顶到硬天花板。
    expect(carriedSteps({ continuation: true, status: 'max_steps', steps: 400, cap: 200 })).toBe(200)
    expect(carriedSteps({ continuation: true, status: 'max_steps', steps: 120, cap: 200 })).toBe(120)
    // 设置里填 0（不限）时退回硬天花板，而不是继承 0。
    expect(carriedSteps({ continuation: true, status: 'max_steps', steps: 300, cap: 0 })).toBe(300)
  })

  it('does not let a second continuation raise the ceiling twice', () => {
    const first = planStepBudget({
      prompt: '继续',
      configured: 200,
      carrySteps: carriedSteps({ continuation: true, status: 'max_steps', steps: 200, cap: 200 }),
    })
    const second = planStepBudget({
      prompt: '继续',
      configured: 200,
      carrySteps: carriedSteps({ continuation: true, status: 'max_steps', steps: first.ceiling, cap: 200 }),
    })
    expect(first.ceiling).toBe(400)
    expect(second.ceiling).toBe(400)
  })
})

describe('progress detection', () => {
  it('flags a step with unseen output as progress', () => {
    const state = createProgressState()
    const first = noteStepObservations(state, [
      { name: 'read_file', args: '{"path":"a.ts"}', output: 'one' },
    ])
    expect(first.progress).toBe(true)
    expect(first.streak).toBe(0)
  })

  it('accumulates a stall streak when the same read repeats verbatim', () => {
    const state = createProgressState()
    const observation = { name: 'read_file', args: '{"path":"a.ts"}', output: 'same' }
    noteStepObservations(state, [observation])
    noteStepObservations(state, [observation])
    const third = noteStepObservations(state, [observation])
    expect(third.progress).toBe(false)
    expect(third.streak).toBe(2)
  })

  it('counts a retry that fails differently as progress', () => {
    const state = createProgressState()
    noteStepObservations(state, [{ name: 'run_command', args: '{"command":"x"}', output: 'EACCES' }])
    const second = noteStepObservations(state, [
      { name: 'run_command', args: '{"command":"x"}', output: 'ENOENT' },
    ])
    expect(second.progress).toBe(true)
    expect(second.streak).toBe(0)
  })

  it('resets the streak once new evidence arrives', () => {
    const state = createProgressState()
    const observation = { name: 'read_file', args: '{}', output: 'same' }
    noteStepObservations(state, [observation])
    noteStepObservations(state, [observation])
    expect(state.streak).toBe(1)
    noteStepObservations(state, [{ name: 'read_file', args: '{"path":"b.ts"}', output: 'new' }])
    expect(state.streak).toBe(0)
  })

  it('counts fresh reads as drift but keeps the stall streak at zero', () => {
    // 「读了二十个文件、一行没改」在 stall 意义上完美推进，在 drift 意义上一直在看。
    const state = createProgressState()
    for (const path of ['a', 'b', 'c']) {
      const noted = noteStepObservations(state, [
        { name: 'read_file', args: `{"path":"${path}.ts"}`, output: path, effect: 'read' },
      ])
      expect(noted.progress).toBe(true)
      expect(noted.streak).toBe(0)
    }
    expect(state.drift).toBe(3)
  })

  it('clears drift on a write or a verification run', () => {
    const state = createProgressState()
    noteStepObservations(state, [
      { name: 'read_file', args: '{"path":"a.ts"}', output: 'a', effect: 'read' },
    ])
    noteStepObservations(state, [
      { name: 'read_file', args: '{"path":"b.ts"}', output: 'b', effect: 'read' },
    ])
    expect(state.drift).toBe(2)
    noteStepObservations(state, [
      { name: 'apply_patch', args: '{"path":"a.ts"}', output: 'patched', effect: 'write' },
    ])
    expect(state.drift).toBe(0)
    noteStepObservations(state, [
      { name: 'read_file', args: '{"path":"c.ts"}', output: 'c', effect: 'read' },
    ])
    expect(state.drift).toBe(1)
    noteStepObservations(state, [
      { name: 'run_command', args: '{"command":"pnpm test"}', output: 'ok', effect: 'verify' },
    ])
    expect(state.drift).toBe(0)
  })

  it('does not clear drift on a repeated write with identical output', () => {
    // 重复贴同一份补丁不是推进：结果一字不差，在漂移意义上仍是原地踏步。
    const state = createProgressState()
    const patch = { name: 'apply_patch', args: '{"path":"a.ts"}', output: 'patched', effect: 'write' as const }
    noteStepObservations(state, [patch])
    noteStepObservations(state, [{ name: 'read_file', args: '{}', output: 'x', effect: 'read' }])
    expect(state.drift).toBe(1)
    noteStepObservations(state, [patch])
    expect(state.drift).toBe(2)
  })
})

describe('extension and close-out', () => {
  it('extends only while there is progress and never past the ceiling', () => {
    const budget = planStepBudget({ prompt: FIVE_TASKS, configured: 200 })
    const state = createProgressState()
    noteStepObservations(state, [{ name: 'read_file', args: '{}', output: 'fresh' }])

    let limit = budget.initial
    expect(canExtend(state, budget, limit)).toBe(true)
    for (let guard = 0; guard < 100; guard += 1) {
      limit = extendLimit(limit, budget)
    }
    expect(limit).toBe(budget.ceiling)
    expect(canExtend(state, budget, limit)).toBe(false)
  })

  it('keeps extending after a single step without new evidence', () => {
    // The step next to the cap is often an `update_plan` or a re-run of the same
    // verification command: identical signature, no new evidence, still real
    // work. Only a sustained stall (the same threshold the close-out uses) may
    // stop the allowance from growing.
    const budget = planStepBudget({ prompt: FIVE_TASKS, configured: 200 })
    const state = createProgressState()
    const observation = { name: 'read_file', args: '{}', output: 'same' }
    noteStepObservations(state, [observation])
    noteStepObservations(state, [observation])
    expect(state.streak).toBe(1)
    expect(canExtend(state, budget, budget.initial)).toBe(true)
  })

  it('refuses to extend once the run is judged as stalled', () => {
    const budget = planStepBudget({ prompt: FIVE_TASKS, configured: 200 })
    const state = createProgressState()
    const observation = { name: 'read_file', args: '{}', output: 'same' }
    for (let index = 0; index <= budget.stallAfter; index += 1) {
      noteStepObservations(state, [observation])
    }
    expect(shouldStallCloseOut(state, budget)).toBe(true)
    expect(canExtend(state, budget, budget.initial)).toBe(false)
  })

  it('asks for a close-out only after the stall threshold', () => {
    const budget = planStepBudget({ prompt: FIVE_TASKS, configured: 200 })
    const state = createProgressState()
    const observation = { name: 'read_file', args: '{}', output: 'same' }
    // First sight of a result counts as progress (streak 0), so the threshold is
    // reached one step after that.
    noteStepObservations(state, [observation])
    for (let index = 1; index < budget.stallAfter; index += 1) {
      noteStepObservations(state, [observation])
      expect(shouldStallCloseOut(state, budget)).toBe(false)
    }
    noteStepObservations(state, [observation])
    expect(shouldStallCloseOut(state, budget)).toBe(true)
  })

  it('never closes out on a stall when the budget disables it', () => {
    const review = planStepBudget({ prompt: 'review', configured: 200, review: true })
    const state = createProgressState()
    state.streak = 50
    expect(shouldStallCloseOut(state, review)).toBe(false)
  })
})

describe('needsItemRotation', () => {
  it('warns when the remaining steps cannot cover one floor per open item', () => {
    // Three items still open but only two floors of steps left: at least one of
    // them would never be started, which splitting into turns cannot happen.
    expect(needsItemRotation({ openItems: 3, stepsLeft: STEPS_PER_ITEM_FLOOR * 2 })).toBe(true)
  })

  it('stays quiet while every open item still has room', () => {
    expect(needsItemRotation({ openItems: 3, stepsLeft: STEPS_PER_ITEM_FLOOR * 3 })).toBe(false)
    expect(needsItemRotation({ openItems: 1, stepsLeft: 4 })).toBe(false)
  })

  it('does not warn without a second item or without any steps left', () => {
    expect(needsItemRotation({ openItems: 0, stepsLeft: 0 })).toBe(false)
    expect(needsItemRotation({ openItems: 2, stepsLeft: 0 })).toBe(false)
    expect(needsItemRotation({ openItems: Number.NaN, stepsLeft: 5 })).toBe(false)
  })

  it('keeps a five-task run quiet until the last third of its ceiling', () => {
    const budget = planStepBudget({ prompt: FIVE_TASKS, configured: 200 })
    // Early in the run the leftover ceiling covers all five items with room to
    // spare, so no rotation notice is emitted.
    expect(needsItemRotation({ openItems: 5, stepsLeft: budget.ceiling - 10 })).toBe(false)
    expect(needsItemRotation({ openItems: 5, stepsLeft: 20 })).toBe(true)
  })
})

describe('driftPeak', () => {
  // `drift` zeroes on every write, so after a finished run it always reads 0.
  // The peak is the only number that survives, and it is recorded precisely so
  // a later decision about shrinking a drifty run's allowance can rest on real
  // runs rather than on this test's opinion.
  it('keeps the high-water mark across a write that resets drift', () => {
    const state = createProgressState()
    for (let i = 0; i < 7; i += 1) {
      noteStepObservations(state, [
        { name: 'read_file', args: `{"path":"src/f${i}.ts"}`, output: `body ${i}` },
      ])
    }
    expect(state.drift).toBe(7)
    noteStepObservations(state, [
      { name: 'apply_patch', args: '{"path":"src/z.ts"}', output: 'patched', effect: 'write' },
    ])
    expect(state.drift).toBe(0)
    expect(state.driftPeak).toBe(7)
  })

  it('counts stall steps into the peak as well', () => {
    const state = createProgressState()
    noteStepObservations(state, [{ name: 'read_file', args: '{"path":"a.ts"}', output: 'x' }])
    noteStallStep(state)
    noteStallStep(state)
    expect(state.drift).toBe(3)
    expect(state.driftPeak).toBe(3)
  })

  it('leaves the full extension in place regardless of drift', () => {
    // The regression this guards: a halved grant on high drift would punish
    // investigation runs, which are exactly the ones that need the steps.
    const budget = planStepBudget({ prompt: '修一下登录接口的错误处理', configured: 200 })
    const state = createProgressState()
    state.driftPeak = 40
    expect(extendLimit(10, budget)).toBe(10 + budget.extension)
  })
})

/**
 * `pilot run --max-steps` 的硬帽。
 *
 * 实测回归：单任务时 `planStepBudget` 的 byTask 下限是 85，于是 `--max-steps 12`
 * 的 ceiling 被抬到 85，hard 集实测跑到 17–23 步。命令行参数写的是「本次最多
 * 几步」，被无声抬掉就等于没生效。
 */
describe('capStepBudget', () => {
  it('clamps the dynamic ceiling down to the explicit cap', () => {
    const budget = planStepBudget({ prompt: '修一下登录接口的错误处理', configured: 200 })
    expect(budget.ceiling).toBeGreaterThan(12)
    const capped = capStepBudget(budget, 12)
    expect(capped.ceiling).toBe(12)
    expect(capped.initial).toBeLessThanOrEqual(12)
    // 延展额度归零：否则循环会沿着原 ceiling 一步步涨回去。
    expect(capped.extension).toBe(0)
    expect(capped.taskCount).toBe(budget.taskCount)
  })

  it('keeps a cap larger than the ceiling out of the way', () => {
    const budget = planStepBudget({ prompt: '修一下登录接口的错误处理', configured: 40 })
    expect(capStepBudget(budget, 500)).toBe(budget)
    expect(capStepBudget(budget, 0)).toBe(budget)
  })
})

/**
 * 子代理的步数预算：起步额度就是调用方给的 maxSteps，有进展才小幅延展，
 * 天花板封住单个子代理能多拿的步数。
 */
describe('subagentStepBudget', () => {
  it('gives a read-only explorer at most 4 extra steps, two at a time', () => {
    const budget = subagentStepBudget(8, 'explore')
    expect(budget).toMatchObject({ initial: 8, ceiling: 12, extension: 2, stallAfter: 2, soft: 8 })
  })

  it('keeps a maximum explore allowance below the 16-step explorer ceiling', () => {
    const budget = subagentStepBudget(12, 'explore')
    expect(budget.ceiling).toBe(16)
    expect(budget.initial).toBe(12)
  })

  it('gives a general subagent up to 8 extra steps and hard-caps it at 32', () => {
    expect(subagentStepBudget(16, 'subagent')).toMatchObject({
      initial: 16,
      ceiling: 24,
      extension: 4,
      stallAfter: 3,
    })
    expect(subagentStepBudget(24, 'subagent').ceiling).toBe(32)
  })

  it('never extends an allowance already at its ceiling', () => {
    const budget = subagentStepBudget(40, 'subagent')
    expect(budget).toMatchObject({ initial: 32, ceiling: 32, extension: 0 })
    expect(canExtend(createProgressState(), budget, 32)).toBe(false)
  })
})
