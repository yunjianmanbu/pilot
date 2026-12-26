import './locale-zh.mjs'
import { describe, expect, it } from 'vitest'
import {
  balanceRowText,
  balanceSummary,
  planRemainingPercent,
  planResetText,
  planWindowSummary,
} from '../src/renderer/src/components/BillingPanel'
import type { ModelBalanceState } from '../src/shared/types'

/**
 * GLM Coding Plan 没有现金余额，只有两个配额窗口（5 小时滚动窗口 + 每周额度）。
 * 摘要行与费用卡片读的都是这里导出的格式化函数：剩下的百分比按 100-used 算，
 * 归零时显示「已用完」而不是「剩余 0%」，重置时间按当前时刻算成人话。
 */
function planState(overrides: Partial<ModelBalanceState> = {}): ModelBalanceState {
  return {
    ok: true,
    available: true,
    entries: [],
    plan: {
      planName: 'pro',
      windows: [
        { window: 'five_hour', usedPercent: 0 },
        { window: 'weekly', usedPercent: 100, resetsAt: new Date(1_800_000_000_000).toISOString() },
      ],
    },
    source: 'https://open.bigmodel.cn/api/monitor/usage/quota/limit',
    fetchedAt: '2026-12-22T00:00:00.000Z',
    ...overrides,
  }
}

describe('套餐额度摘要', () => {
  it('剩余百分比取整并夹在 0–100 之间', () => {
    expect(planRemainingPercent(0)).toBe(100)
    expect(planRemainingPercent(100)).toBe(0)
    expect(planRemainingPercent(33.4)).toBe(67)
    expect(planRemainingPercent(200)).toBe(0)
    expect(planRemainingPercent(Number.NaN)).toBe(100)
  })

  it('窗口文案区分未用完与已用完', () => {
    expect(planWindowSummary({ window: 'five_hour', usedPercent: 0 })).toBe('5 小时剩余 100%')
    expect(planWindowSummary({ window: 'weekly', usedPercent: 100 })).toBe('每周已用完')
    expect(planWindowSummary({ window: 'five_hour', usedPercent: 25 })).toBe('5 小时剩余 75%')
  })

  it('重置时间按要求的人话格式给出，已过期说「即将重置」', () => {
    const reset = new Date(Date.UTC(2026, 11, 22, 0, 0, 0))
    const window = { window: 'weekly' as const, usedPercent: 100, resetsAt: reset.toISOString() }
    expect(planResetText(window, reset.getTime() - 90 * 60_000)).toBe('1 小时 30 分钟后重置')
    expect(planResetText(window, reset.getTime() - 3 * 24 * 3_600_000)).toBe('3 天后重置')
    expect(planResetText(window, reset.getTime() + 30_000)).toBe('即将重置')
    expect(planResetText({ window: 'five_hour', usedPercent: 0 })).toBe('')
  })

  it('balanceSummary 优先展示套餐额度，而不是报「不支持」', () => {
    const summary = balanceSummary(planState())
    expect(summary).toContain('5 小时剩余 100%')
    expect(summary).toContain('每周已用完')
    expect(summary).not.toContain('不支持')
  })

  it('没有套餐时仍按现金余额摘要', () => {
    const cash = planState({
      plan: undefined,
      entries: [
        { currency: 'CNY', totalBalance: '13.04', grantedBalance: '0', toppedUpBalance: '13.04' },
      ],
    })
    expect(balanceSummary(cash)).toContain('13.04')
  })

  it('列表折叠行失败时只给短句，不带服务商返回的长解释', () => {
    const failed = planState({
      ok: false,
      available: false,
      plan: undefined,
      error: 'unsupported',
      errorDetail:
        'DashScope 的 sk- API Key 不提供余额接口；请在阿里云费用中心查看，或使用具有 bss:QueryAccountBalance 权限的 RAM AccessKey。',
    })
    expect(balanceRowText(failed)).toBe('不支持余额查询')
    // 完整解释仍保留给 title 悬停与费用卡片
    expect(balanceSummary(failed)).toContain('DashScope')
  })
})
