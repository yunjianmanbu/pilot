/**
 * 分批工具放开默认下发前后的三道入口守卫。
 *
 * `plan_batches` 曾经默认下发，后来被收进延迟组；放开之后必须同时守住三件事，
 * 否则小任务与只读分析会重新出现「建了分批计划却只做一轮」的形态：
 *   1. 单批不是分批：新建 1 批被拒，`append=true` 补 1 批不受限；
 *   2. 小任务软门在 loop 层拦一次（见 loop-batch-gate.test.ts）；
 *   3. 只读分析与评审不下发 `plan_batches`；
 * 另加一条：它真的回到默认集合里了（不是还挂在延迟组里）。
 */
import { describe, expect, it } from 'vitest'
import { runPlanTool } from '../src/main/agent/tools/plan'
import { PLAN_BATCHES } from '../src/main/agent/tools/spec'
import { pilotTools, type ToolHost } from '../src/main/agent/tools'
import { filterDeferredTools } from '../src/main/agent/tools/groups'
import { dropBatchToolForReadOnly } from '../src/main/agent/runner'
import type { BatchPlan, BatchPlanInput } from '../src/shared/types'

const signal = new AbortController().signal

function fakePlan(count: number): BatchPlan {
  return {
    items: Array.from({ length: count }, (_, index) => ({
      id: `b-${index + 1}`,
      index: index + 1,
      title: `第 ${index + 1} 批`,
      content: `做第 ${index + 1} 件事`,
      status: 'pending',
    })),
    startOnSettle: true,
    autoAdvance: true,
  } as unknown as BatchPlan
}

function host(calls: BatchPlanInput[] = []): ToolHost {
  return {
    root: 'E:/tmp/batch-guards',
    planBatches: async (input: BatchPlanInput) => {
      calls.push(input)
      return { plan: fakePlan(input.items.length), started: false }
    },
  } as unknown as ToolHost
}

describe('分批工具的入口守卫', () => {
  it('新建单批计划被拒并指向 update_plan，host 根本没被调用', async () => {
    const calls: BatchPlanInput[] = []
    await expect(
      runPlanTool(PLAN_BATCHES, { items: [{ content: '把标题改成蓝色' }] }, host(calls), signal),
    ).rejects.toThrow(/update_plan/)
    expect(calls).toHaveLength(0)
  })

  it('两批及以上照常保存', async () => {
    const calls: BatchPlanInput[] = []
    const result = await runPlanTool(
      PLAN_BATCHES,
      { items: [{ content: '第一次' }, { content: '第二次' }] },
      host(calls),
      signal,
    )
    expect(result?.ok).toBe(true)
    expect(calls).toHaveLength(1)
    // 工具输出列出清单文件路径与各批标题，模型不用凭记忆罗列批次
    expect(String(result?.output)).toContain('Full checklist file: .pilot/batches/plan.md (2 batch(es)):')
    expect(String(result?.output)).toContain('  1. 第 1 批')
    expect(String(result?.output)).toContain('  2. 第 2 批')
  })

  it('append=true 往已有计划补 1 批不被单批守卫拦下', async () => {
    const calls: BatchPlanInput[] = []
    await runPlanTool(
      PLAN_BATCHES,
      { items: [{ content: '补一批' }], append: true },
      host(calls),
      signal,
    )
    expect(calls).toHaveLength(1)
    expect(calls[0]?.append).toBe(true)
  })

  it('append=true + 空 items + startNow=true 只改待起飞标记，host 收到空 items 与 startOnSettle', async () => {
    const calls: BatchPlanInput[] = []
    const hostWithPlan = {
      root: 'E:/tmp/batch-guards',
      planBatches: async (input: BatchPlanInput) => {
        calls.push(input)
        return { plan: fakePlan(4), started: false }
      },
    } as unknown as ToolHost
    const result = await runPlanTool(
      PLAN_BATCHES,
      { items: [], append: true, startNow: true },
      hostWithPlan,
      signal,
    )
    expect(result?.ok).toBe(true)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ items: [], append: true, startOnSettle: true })
    expect(String(result?.output)).toContain('4 batch')
  })

  it('append=true + 空 items 但没有已有计划：报错而不是新建空计划', async () => {
    const calls: BatchPlanInput[] = []
    await expect(
      runPlanTool(
        PLAN_BATCHES,
        { items: [], append: true, startNow: true },
        host(calls),
        signal,
      ),
    ).rejects.toThrow(/没有已有分批计划可更新/)
  })

  it('items 为空且没带 startNow 时仍按原报错拒绝', async () => {
    const calls: BatchPlanInput[] = []
    await expect(
      runPlanTool(PLAN_BATCHES, { items: [], append: true }, host(calls), signal),
    ).rejects.toThrow(/items must contain at least one batch/)
    expect(calls).toHaveLength(0)
  })

  it('plan_batches 在 plan 延迟组里：默认不下发，解锁 plan 组后才拿到', () => {
    const offered = filterDeferredTools(pilotTools, new Set()).map((tool) => tool.name)
    expect(offered).not.toContain(PLAN_BATCHES)
    const unlocked = filterDeferredTools(pilotTools, new Set(['plan'])).map((tool) => tool.name)
    expect(unlocked).toContain(PLAN_BATCHES)
  })

  it('只读分析与评审不下发 plan_batches，普通 run 不受影响', () => {
    const readOnly = dropBatchToolForReadOnly(pilotTools, true).map((tool) => tool.name)
    const normal = dropBatchToolForReadOnly(pilotTools, false).map((tool) => tool.name)
    expect(readOnly).not.toContain(PLAN_BATCHES)
    expect(normal).toContain(PLAN_BATCHES)
  })
})
