import { describe, expect, it } from 'vitest'
import { buildExplorePrompt } from '../src/main/agent/explore'
import { buildSystemPrompt, thinkingLanguageGuard } from '../src/main/agent/prompt'
import { buildReviewSystemPrompt } from '../src/main/agent/review'
import { buildPrompt as buildSubagentPrompt } from '../src/main/agent/subagent'

/**
 * 偶发的「中文模式里出现英文或日文思考」有两个来源，单靠「用中文思考」这句
 * 指令压不住：工具输出是英文时代码会跟着切成英文，CJK 模型还会整段漂到日文。
 * 因此四处提示词必须带上同一条加固子句，且例句不能反过来禁止目标语言。
 */
describe('thinkingLanguageGuard', () => {
  it('forbids drifting into another language for a single step', () => {
    const zh = thinkingLanguageGuard('zh-CN')
    expect(zh).toContain('Do not switch thinking to another language')
    expect(zh).toContain('restate it in Simplified Chinese')
    // 英文与日文是实际观察到的两种漂移，必须点名。
    expect(zh).toContain('English')
    expect(zh).toContain('Japanese')
  })

  it('never tells an English UI not to think in English', () => {
    const en = thinkingLanguageGuard('en')
    expect(en).toContain('restate it in English')
    expect(en).not.toContain('not English')
    expect(en).toContain('not Simplified Chinese')
  })

  it('defaults to the app Chinese default when the locale is unknown', () => {
    expect(thinkingLanguageGuard(undefined)).toContain('restate it in Simplified Chinese')
  })
})

/**
 * 思考语言强制现在是设置项「思考强制用界面语言」，默认关、由模型自选。
 * 关时四处提示词都不下发任何思考语言规则（实测强制会多花约 55% 成本且判分不变，
 * 见 `tmp/bench/summary-gap-review.md` §5）；打开时四处都要带上同一条加固子句。
 */
describe('every prompt that can show a thinking block', () => {
  const guard = thinkingLanguageGuard('zh-CN')
  const base = {
    root: '/repo',
    topLevel: 'src',
    memory: [],
    profile: null,
    globalProfile: null,
    globalInstructions: [],
    locale: 'zh-CN' as const,
    projectInstructions: [],
    skills: [],
    plan: null,
    selfUpdate: false,
  }
  const reviewInput = {
    scope: { roots: [{ name: 'primary', path: '/repo' }], sessions: 'workspace' as const },
    primaryRoot: '/repo',
    topLevel: 'src',
    plan: null,
    locale: 'zh-CN' as const,
  }

  it('sends no thinking-language rule by default, so the model picks its own language', () => {
    const prompt = buildSystemPrompt(base)
    expect(prompt).not.toContain(guard)
    expect(prompt).not.toContain('reasoning/thinking block')
    expect(prompt).not.toContain("this turn's thinking stays in")
    expect(buildSubagentPrompt('explore', '/repo', 'look', undefined, false, 'zh-CN')).not.toContain(
      guard,
    )
    expect(buildExplorePrompt('/repo', 'find tests', undefined, 'zh-CN')).not.toContain(guard)
    expect(buildReviewSystemPrompt(reviewInput)).not.toContain(guard)
  })

  it('carries the guard in the main run prompt when forced', () => {
    const prompt = buildSystemPrompt({ ...base, forceThinkingLocale: true })
    expect(prompt).toContain(guard)
  })

  it('repeats the thinking language at the end of the prompt when forced', () => {
    // 规则在开头，但模型跑到十几步后会漂移；末尾再收一次，位置最靠近下一步。
    const prompt = buildSystemPrompt({ ...base, forceThinkingLocale: true })
    expect(prompt.trimEnd().endsWith('this turn\'s thinking stays in Simplified Chinese.')).toBe(true)
  })

  it('carries the guard in the subagent prompt when forced', () => {
    expect(
      buildSubagentPrompt('explore', '/repo', 'look', undefined, false, 'zh-CN', false, false, true),
    ).toContain(guard)
  })

  it('carries the guard in the explore prompt when forced', () => {
    expect(
      buildExplorePrompt('/repo', 'find tests', undefined, 'zh-CN', false, false, true),
    ).toContain(guard)
  })

  it('carries the guard in the review prompt when forced', () => {
    const prompt = buildReviewSystemPrompt({ ...reviewInput, forceThinkingLocale: true })
    expect(prompt).toContain(guard)
  })
})
