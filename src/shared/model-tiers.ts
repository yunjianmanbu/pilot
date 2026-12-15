/**
 * 档位：把「多大预算办这件事」收成三个固定预设。
 *
 * 为什么只调预算、不绑定模型：用户自带 key 时，模型名由他自己选，
 * 强行把某个档位钉在某个型号上，等于替用户判断「你的 key 只配干这个」——
 * 实际结果是他觉得订阅版比自己配 key 更弱。档位只决定
 * 「能做多少步、看多少上下文、一次能写多长」，真正跑哪个模型仍然由
 * 设置里的模型资源决定，两边走同一条链路。
 *
 * 三个数值必须同时满足 `shared/modelLimits.ts` 与 `shared/step-budget.ts`
 * 的范围约束（tests/model-tiers.test.ts 断言这一点）：设置层会 clamp，
 * 越界的预设在这里看着对、写进设置却变成另一个数。
 */

export type ModelTierId = 'fast' | 'standard' | 'deep'

export interface ModelTierPreset {
  id: ModelTierId
  /** 步数软上限；0 表示不限（运行仍受 HARD_CEILING_MAX 约束）。 */
  maxSteps: number
  /** 上下文预算，请求时还会按模型真实窗口再收敛一次。 */
  maxContextTokens: number
  /** 单次输出上限，同样会按模型上限收敛。 */
  maxOutputTokens: number
}

/**
 * 三档的取舍：
 * - 快速：够答一个问题、改一处小地方，不为长上下文付钱；
 * - 标准：默认值，与历史上「开箱即用」的数值一致（200 步 / 20 万上下文）；
 * - 深度：长文档、大重构，允许更长上下文与更多步数。
 */
export const MODEL_TIER_PRESETS: readonly ModelTierPreset[] = [
  { id: 'fast', maxSteps: 60, maxContextTokens: 64_000, maxOutputTokens: 4_096 },
  { id: 'standard', maxSteps: 200, maxContextTokens: 200_000, maxOutputTokens: 16_384 },
  { id: 'deep', maxSteps: 400, maxContextTokens: 1_000_000, maxOutputTokens: 16_000 },
]

export const MODEL_TIER_IDS: readonly ModelTierId[] = MODEL_TIER_PRESETS.map((tier) => tier.id)

/** 生效中的预算三元组；只包含档位会改写的三个设置项。 */
export interface TierBudget {
  maxSteps: number
  maxContextTokens: number
  maxOutputTokens: number
}

export function isModelTierId(value: unknown): value is ModelTierId {
  return typeof value === 'string' && (MODEL_TIER_IDS as readonly string[]).includes(value)
}

export function modelTierPreset(id: ModelTierId): ModelTierPreset {
  return MODEL_TIER_PRESETS.find((tier) => tier.id === id) ?? MODEL_TIER_PRESETS[1]!
}

/** 档位对应的预算；返回副本，调用方可以直接写进设置草稿。 */
export function tierBudget(id: ModelTierId): TierBudget {
  const preset = modelTierPreset(id)
  return {
    maxSteps: preset.maxSteps,
    maxContextTokens: preset.maxContextTokens,
    maxOutputTokens: preset.maxOutputTokens,
  }
}

/**
 * 反查当前设置属于哪一档。
 *
 * 只有三元组**完全一致**才算命中：用户手动把步数从 200 改成 220 之后，
 * 界面上继续显示「标准」会让人以为还在预设范围内，实际已经不是了。
 * 这时返回 null，由界面显示「自定义」。
 */
export function detectModelTier(budget: Partial<TierBudget> | null | undefined): ModelTierId | null {
  if (!budget) return null
  const hit = MODEL_TIER_PRESETS.find(
    (tier) =>
      budget.maxSteps === tier.maxSteps &&
      budget.maxContextTokens === tier.maxContextTokens &&
      budget.maxOutputTokens === tier.maxOutputTokens,
  )
  return hit ? hit.id : null
}
