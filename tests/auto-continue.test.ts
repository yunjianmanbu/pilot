import { describe, expect, it } from 'vitest'
import {
  continuationFacts,
  shouldAutoContinue,
  type AutoContinueInput,
} from '../src/main/agent/auto-continue'

/**
 * 自动续跑的收尾判据。
 *
 * 只认「这一轮确实没跑完」：中途失败、撞上单轮步数上限。
 *
 * 正常完成一律不续跑 —— 这条是被实际误触发逼出来的：计划里还留着几项未验证时，
 * 旧判据会在一轮已经交付完整汇报之后再发一条「继续完成当前计划中尚未完成的条目」，
 * 用户读到的「结束了」被新一轮执行覆盖，同一段结论再讲一遍。
 */
const base: AutoContinueInput = {
  finalStatus: 'failed',
  analysisRun: false,
  fatalError: false,
  aborted: false,
  tokenLimit: false,
}

describe('continuationFacts', () => {
  it('uses the persisted controlReason and counts only automatic continuations', () => {
    expect(continuationFacts({ control: true, controlReason: 'step-limit' }, 2)).toEqual({
      continuationReason: 'step-limit',
      continuationAttempt: 2,
    })
    expect(continuationFacts({ control: true, controlReason: 'failure' }, 0)).toEqual({
      continuationReason: 'failure',
    })
    expect(continuationFacts(null, 3)).toEqual({})
    expect(continuationFacts({ control: false, controlReason: 'failure' } as never, 1)).toEqual({})
  })
})

describe('shouldAutoContinue', () => {
  it('keeps retrying a failed run and a step-capped run', () => {
    expect(shouldAutoContinue({ ...base, finalStatus: 'failed' })).toBe(true)
    expect(shouldAutoContinue({ ...base, finalStatus: 'max_steps' })).toBe(true)
  })

  it('never continues a run that finished, no matter what the plan still holds', () => {
    // 计划状态已经不是入参：完成＝结束，这条断言就是当初误触发的那次事故。
    expect(shouldAutoContinue({ ...base, finalStatus: 'completed' })).toBe(false)
    expect(shouldAutoContinue({ ...base, finalStatus: 'paused' })).toBe(false)
    expect(
      shouldAutoContinue({ ...base, finalStatus: 'completed', analysisRun: true }),
    ).toBe(false)
  })

  it('skips a read-only analysis run that hit the step cap', () => {
    expect(shouldAutoContinue({ ...base, finalStatus: 'max_steps', analysisRun: true })).toBe(false)
  })

  it('does not replay a run the user stopped', () => {
    expect(shouldAutoContinue({ ...base, aborted: true })).toBe(false)
    expect(shouldAutoContinue({ ...base, finalStatus: 'interrupted', aborted: true })).toBe(false)
  })

  it('does not replay conditions where a retry cannot change the outcome', () => {
    // 错 key / 零余额 / 模型不可用：重放只会再花同一笔并再失败一次。
    expect(shouldAutoContinue({ ...base, fatalError: true })).toBe(false)
    // 上下文超限：再续一次还是同一个上限。
    expect(shouldAutoContinue({ ...base, tokenLimit: true })).toBe(false)
  })
})
