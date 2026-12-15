/**
 * 工具调用参数（`tool_calls[].function.arguments`）的解析与「没解析出来」的判据。
 *
 * 参数是一个 JSON 字符串。模型输出撞到输出上限时，这个字符串就是半截 JSON。
 * 判据单独放一处，是因为三层都要回答同一个问题：
 * - model 层解析失败时不能直接丢掉这次调用，要把原文交给工具层；
 * - loop 层要在执行前认出「参数根本没解析出来」，否则工具只会回一句
 *   `items must contain at least one batch with a content string` 这类假错误，
 *   模型据此以为自己字段名写错，于是写一份同样超长的参数再试一次；
 * - 工具层自己要能说清「是截断，不是缺字段」。
 *
 * 2026-12-09 江南金租「系统优化02」就是这样空转的：一次 7 批计划超出输出上限，
 * 连续 6 次被截断，模型每次都以为是 schema 问题，40 步全部烧在 plan_batches 上。
 */

export const UNPARSED_ARGUMENTS_KEY = '_raw'

export function parseToolArguments(raw: string): Record<string, unknown> {
  if (!raw.trim()) return {}
  try {
    const parsed = JSON.parse(raw) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    // Surface invalid JSON to the tool layer instead of dropping the call.
  }
  return { [UNPARSED_ARGUMENTS_KEY]: raw }
}

/** 参数没解析出来时返回原始文本（可能是空串），正常参数返回 null。 */
export function unparsedArguments(
  args: Record<string, unknown> | undefined | null,
): string | null {
  if (!args) return null
  const raw = args[UNPARSED_ARGUMENTS_KEY]
  return typeof raw === 'string' ? raw : null
}
