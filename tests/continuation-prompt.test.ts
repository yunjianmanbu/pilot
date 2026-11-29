import { describe, expect, it } from 'vitest'
import {
  CONTINUE_PROMPT,
  PLAN_CONTINUE_PROMPT,
  continuationPrompt,
} from '../src/main/agent/continuation-prompt'
import { countRequestedTasks } from '../src/shared/step-budget'

describe('continuationPrompt', () => {
  it('returns the base prompt unchanged when nothing is known', () => {
    expect(continuationPrompt(CONTINUE_PROMPT)).toBe(CONTINUE_PROMPT)
    expect(continuationPrompt(CONTINUE_PROMPT, { steps: 0, openItems: 0 })).toBe(CONTINUE_PROMPT)
  })

  it('reports a step-capped previous run and the next plan item', () => {
    const prompt = continuationPrompt(CONTINUE_PROMPT, {
      steps: 201,
      status: 'max_steps',
      openItems: 2,
      nextItem: '3、修 Sheet 定时任务闪退',
    })
    expect(prompt.startsWith(CONTINUE_PROMPT)).toBe(true)
    expect(prompt).toContain('上一轮用了 201 步后被单轮步数上限切开')
    expect(prompt).toContain('计划里还剩 2 项，下一项是「修 Sheet 定时任务闪退」')
    expect(prompt).toContain('不要重读')
  })

  it('keeps the task counter at one so the prompt cannot inflate the budget', () => {
    const prompt = continuationPrompt(PLAN_CONTINUE_PROMPT, {
      steps: 120,
      status: 'completed',
      openItems: 1,
      nextItem: '1、补测试并跑 typecheck',
    })
    // 提示里带编号会被 countRequestedTasks 当成分项列表，一轮小续跑会被抬成几条任务。
    expect(prompt.includes('\n')).toBe(false)
    expect(countRequestedTasks(prompt)).toBe(1)
    expect(prompt).toContain('上一轮已经用掉 120 步')
    expect(prompt).toContain('下一项是「补测试并跑 typecheck」')
  })

  it('drops an unusable step count instead of printing a non-number', () => {
    const prompt = continuationPrompt(CONTINUE_PROMPT, { steps: Number.NaN, openItems: 1 })
    expect(prompt).not.toContain('NaN')
    expect(prompt).toContain('计划里还剩 1 项')
  })

  it('truncates a very long plan item', () => {
    const prompt = continuationPrompt(CONTINUE_PROMPT, {
      openItems: 1,
      nextItem: 'x'.repeat(200),
    })
    expect(prompt).toContain('xxxx')
    expect(prompt.length).toBeLessThan(CONTINUE_PROMPT.length + 160)
  })
})
