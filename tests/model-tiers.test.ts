import { describe, expect, it } from 'vitest'
import {
  HARD_CEILING_MAX,
  normalizeConfiguredSteps,
} from '../src/shared/step-budget'
import {
  SETTING_CONTEXT_MAX,
  SETTING_CONTEXT_MIN,
  SETTING_OUTPUT_MAX,
  SETTING_OUTPUT_MIN,
} from '../src/shared/modelLimits'
import {
  MODEL_TIER_PRESETS,
  detectModelTier,
  isModelTierId,
  tierBudget,
} from '../src/shared/model-tiers'

/**
 * 档位只改预算，不改模型。
 *
 * 这里锁定的是「预设写进设置后不会被 clamp 成另一个数」以及「反查只在
 * 三元组完全一致时命中」——前者会让界面承诺的档位与实际预算不一致，
 * 后者会让用户手改一个数值后仍看到「标准」。
 */
describe('model tier presets', () => {
  it('stays inside the ranges the settings layer accepts', () => {
    for (const tier of MODEL_TIER_PRESETS) {
      // 步数：0 表示不限，其余必须落在 1..HARD_CEILING_MAX。
      const steps = normalizeConfiguredSteps(tier.maxSteps, 200)
      expect(steps, `${tier.id} maxSteps`).toBe(tier.maxSteps)
      expect(tier.maxSteps).toBeLessThanOrEqual(HARD_CEILING_MAX)
      expect(tier.maxContextTokens).toBeGreaterThanOrEqual(SETTING_CONTEXT_MIN)
      expect(tier.maxContextTokens).toBeLessThanOrEqual(SETTING_CONTEXT_MAX)
      expect(tier.maxOutputTokens).toBeGreaterThanOrEqual(SETTING_OUTPUT_MIN)
      expect(tier.maxOutputTokens).toBeLessThanOrEqual(SETTING_OUTPUT_MAX)
    }
  })

  it('orders the tiers: quick is the cheapest, deep the widest', () => {
    const [fast, standard, deep] = MODEL_TIER_PRESETS
    expect(fast!.maxSteps).toBeLessThan(standard!.maxSteps)
    expect(standard!.maxSteps).toBeLessThan(deep!.maxSteps)
    expect(fast!.maxContextTokens).toBeLessThan(standard!.maxContextTokens)
    expect(standard!.maxContextTokens).toBeLessThan(deep!.maxContextTokens)
  })

  it('hands out copies so a caller cannot mutate the preset table', () => {
    const budget = tierBudget('fast')
    budget.maxSteps = 9_999
    expect(tierBudget('fast').maxSteps).toBe(MODEL_TIER_PRESETS[0]!.maxSteps)
  })

  it('recognises a tier only when all three numbers match', () => {
    expect(detectModelTier(tierBudget('standard'))).toBe('standard')
    const edited = { ...tierBudget('standard'), maxSteps: 220 }
    expect(detectModelTier(edited)).toBeNull()
    expect(detectModelTier(null)).toBeNull()
  })

  it('rejects unknown ids instead of silently falling back', () => {
    expect(isModelTierId('deep')).toBe(true)
    expect(isModelTierId('custom')).toBe(false)
    expect(isModelTierId(3)).toBe(false)
  })
})
