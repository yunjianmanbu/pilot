/**
 * DeepSeek V4 thinking effort.
 *
 * DeepSeek V4 reasons by default (`thinking` is on unless the request turns it
 * off) and accepts `reasoning_effort: "low" | "high" | "max"` on the
 * OpenAI-compatible endpoint. `default` keeps the field out of the request so
 * the provider's own default applies (DeepSeek V4 defaults to `high`).
 *
 * Dependency-free and shared: the settings dialog reads the same list as the
 * model client.
 */
export type ReasoningEffort = 'default' | 'low' | 'high' | 'max'

export const REASONING_EFFORTS: readonly ReasoningEffort[] = ['default', 'low', 'high', 'max']

export function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return typeof value === 'string' && (REASONING_EFFORTS as readonly string[]).includes(value)
}

export function normalizeReasoningEffort(
  value: unknown,
  fallback: ReasoningEffort = 'default',
): ReasoningEffort {
  return isReasoningEffort(value) ? value : fallback
}

/** The value sent as OpenAI `reasoning_effort`, or undefined for the provider default. */
export function reasoningEffortParam(
  value: ReasoningEffort | null | undefined,
): 'low' | 'high' | 'max' | undefined {
  return value === 'low' || value === 'high' || value === 'max' ? value : undefined
}
