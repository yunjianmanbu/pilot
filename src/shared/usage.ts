import type { AgentUsage } from './types'

/** A finite, non-negative token count. Provider fields are untrusted input. */
export function tokenCount(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : 0
}

/**
 * One canonical usage shape for both wire protocols.
 *
 * OpenAI's prompt_tokens includes cached input. Anthropic's input_tokens does
 * not: cache_read_input_tokens and cache_creation_input_tokens are separate
 * buckets. The protocol adapters add those buckets before reaching this type,
 * so promptTokens is always the complete input and totalTokens = input + output.
 */
export function normalizeUsage(usage: AgentUsage): AgentUsage {
  const promptTokens = tokenCount(usage.promptTokens)
  const completionTokens = tokenCount(usage.completionTokens)
  const cacheHitTokens = usage.cacheHitTokens === undefined ? undefined : tokenCount(usage.cacheHitTokens)
  const cacheMissTokens = usage.cacheMissTokens === undefined && cacheHitTokens !== undefined
    ? Math.max(0, promptTokens - cacheHitTokens - tokenCount(usage.cacheCreationTokens))
    : usage.cacheMissTokens === undefined ? undefined : tokenCount(usage.cacheMissTokens)
  const cacheCreationTokens = usage.cacheCreationTokens === undefined ? undefined : tokenCount(usage.cacheCreationTokens)
  return {
    promptTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens,
    ...(cacheHitTokens !== undefined ? { cacheHitTokens } : {}),
    ...(cacheMissTokens !== undefined ? { cacheMissTokens } : {}),
    ...(cacheCreationTokens !== undefined ? { cacheCreationTokens } : {}),
  }
}

/** Null when the sample is not comparable; never silently clamps a bad ratio. */
export function cacheHitPercent(promptTokens: number, cacheHitTokens: number): number | null {
  const prompt = tokenCount(promptTokens)
  const hit = tokenCount(cacheHitTokens)
  if (prompt <= 0 || hit <= 0 || hit > prompt) return null
  return Math.round((hit / prompt) * 100)
}
