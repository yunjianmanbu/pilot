import { describe, expect, it } from 'vitest'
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
