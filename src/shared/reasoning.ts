/**
 * DeepSeek V4 thinking effort.
 *
 * DeepSeek V4 reasons by default (`thinking` is on unless the request turns it
 * off) and accepts `reasoning_effort: "low" | "high" | "max"` on the
 * OpenAI-compatible endpoint. `default` keeps the field out of the request so
 * the provider's own default applies (DeepSeek V4 defaults to `high`).
 *
 * 不提供「完全关闭思考」档（曾试过 `off` → `thinking: { type: 'disabled' }`）：
 * 实测它确实把 reasoning token 归零（long 题集输出 3,042–3,788，成本降约 38%），
 * 但那是把思考整个拿掉，不是 opencode 的做法。opencode 的请求体同样不带
 * `thinking` / `reasoning_effort`（模型 deepseek-flash 相同），由模型自己决定哪几步
 * 思考——那正是 `default` 的行为。所以档位只保留 default/low/high/max。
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
