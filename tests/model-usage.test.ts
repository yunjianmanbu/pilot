import { describe, expect, it } from 'vitest'
import { openAiUsage } from '../src/main/agent/model'
import { cacheHitPercent, normalizeUsage } from '../src/shared/usage'

describe('normalizeUsage', () => {
  it('derives total tokens and leaves cache writes outside cache hits and misses', () => {
    expect(normalizeUsage({
      promptTokens: 145,
      completionTokens: 5,
      totalTokens: 999,
      cacheHitTokens: 30,
      cacheCreationTokens: 15,
    })).toEqual({
      promptTokens: 145,
      completionTokens: 5,
      totalTokens: 150,
      cacheHitTokens: 30,
      cacheMissTokens: 100,
      cacheCreationTokens: 15,
    })
  })

  it('normalizes provider number fields without inventing cache information', () => {
    expect(normalizeUsage({
      promptTokens: Number.NaN,
      completionTokens: -4,
      totalTokens: Number.POSITIVE_INFINITY,
    })).toEqual({ promptTokens: 0, completionTokens: 0, totalTokens: 0 })
  })
})

describe('openAiUsage', () => {
  it('keeps DeepSeek usage as reported: prompt_tokens already contains the hit', () => {
    const usage = openAiUsage({
      prompt_tokens: 1_000,
      completion_tokens: 10,
      prompt_cache_hit_tokens: 900,
      prompt_cache_miss_tokens: 100,
    })
    expect(usage).toMatchObject({ promptTokens: 1_000, cacheHitTokens: 900, cacheMissTokens: 100 })
    expect(cacheHitPercent(usage.promptTokens, usage.cacheHitTokens ?? 0)).toBe(90)
  })

  it('reads cached_tokens as a subset when it fits inside prompt_tokens (OpenAI shape)', () => {
    const usage = openAiUsage({
      prompt_tokens: 1_000,
      completion_tokens: 10,
      prompt_tokens_details: { cached_tokens: 300 },
    })
    expect(usage).toMatchObject({ promptTokens: 1_000, cacheHitTokens: 300, cacheMissTokens: 700 })
  })

  // 实测 GLM 的 prompt_tokens 只含未命中部分：cached 会大于它。子集不可能大于
  // 全集，这个守恒关系就是唯一能从数值上分辨两种口径的证据。
  it('adds cached_tokens back when it exceeds prompt_tokens (GLM shape)', () => {
    const usage = openAiUsage({
      prompt_tokens: 381_127,
      completion_tokens: 20,
      prompt_tokens_details: { cached_tokens: 11_567_232 },
    })
    expect(usage).toMatchObject({
      promptTokens: 11_948_359,
      cacheHitTokens: 11_567_232,
      cacheMissTokens: 381_127,
    })
    expect(cacheHitPercent(usage.promptTokens, usage.cacheHitTokens ?? 0)).toBe(97)
  })

  it('never derives a negative miss count', () => {
    const usage = openAiUsage({ prompt_tokens: 10, prompt_tokens_details: { cached_tokens: 50 } })
    expect(usage.cacheMissTokens).toBe(10)
    expect(usage.promptTokens).toBe(60)
  })

  it('invents no cache fields when the provider reports none', () => {
    const usage = openAiUsage({ prompt_tokens: 40, completion_tokens: 2 })
    expect(usage.cacheHitTokens).toBeUndefined()
    expect(usage.cacheMissTokens).toBeUndefined()
  })
})

describe('cacheHitPercent', () => {
  it('reports comparable cache ratios', () => {
    expect(cacheHitPercent(1_300, 400)).toBe(31)
    expect(cacheHitPercent(100, 0)).toBeNull()
    expect(cacheHitPercent(0, 0)).toBeNull()
  })

  it('rejects inconsistent samples rather than clamping them to 100', () => {
    expect(cacheHitPercent(500, 900)).toBeNull()
    expect(cacheHitPercent(Number.NaN, 10)).toBeNull()
  })
})
