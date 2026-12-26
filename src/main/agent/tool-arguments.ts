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
  const repaired = repairToolArguments(raw)
  if (repaired) return repaired
  return { [UNPARSED_ARGUMENTS_KEY]: raw }
}

/** 解析失败的原文；能解析时返回空串。 */
export function argumentsParseError(raw: string): string {
  try {
    JSON.parse(raw)
    return ''
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

/**
 * 报错形态是「输出被上限截断」还是「JSON 本身写残了一个字符」。
 *
 * 2026-12-24 cov10 实测：5 次参数解析失败里 5 次都是后者——模型在收尾处多打了
 * 一个 `}` 或 `)`（`…c.lines()})` + `"}` + `]}`），全部字符都已生成、输出没到上限，
 * 却被统一报成“cut off at its limit”，模型于是把探针改短重发，ledger-reconcile 一轮
 * 连撞 3 次。
 */
export function looksTruncatedJson(raw: string): boolean {
  if (!raw.trim()) return false
  return /Unexpected end|Unterminated string|end of JSON input/i.test(argumentsParseError(raw))
}

/**
 * 一只多余括号的修复：只删掉报错位置（或前一位）的一个 `}` / `)` 再重解。
 * 不猜结构、不补字符，删完仍不是合法 JSON 就当作未解析，交给上层报错。
 */
function repairToolArguments(raw: string): Record<string, unknown> | null {
  if (looksTruncatedJson(raw)) return null
  const message = argumentsParseError(raw)
  if (!message) return null
  // cov13 event-replay：整段 JSON 已经写完，后面又多挂了 `}` / `]` / `)`（一次两三个）。
  // Node 的报错是 `Unexpected non-whitespace character after JSON at position N`，
  // 前缀 raw.slice(0, N) 就是完整对象；只有剩下的字符全是多余的闭括号时才接受。
  const trailing = /after JSON at position (\d+)/i.exec(message)
  if (trailing) {
    const end = Number(trailing[1])
    const rest = raw.slice(end).trim()
    if (rest && /^[}\])]+$/.test(rest)) {
      try {
        const parsed = JSON.parse(raw.slice(0, end)) as unknown
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>
        }
      } catch {
        // fall through to the single-bracket repair below
      }
    }
  }
  const match = /at position (\d+)/.exec(message)
  if (!match) return null
  const at = Number(match[1])
  for (const index of [at, at - 1]) {
    if (index < 0 || index >= raw.length) continue
    if (raw[index] !== '}' && raw[index] !== ')') continue
    const candidate = raw.slice(0, index) + raw.slice(index + 1)
    try {
      const parsed = JSON.parse(candidate) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>
      }
    } catch {
      // try the next position
    }
  }
  return null
}

/** 参数没解析出来时返回原始文本（可能是空串），正常参数返回 null。 */
export function unparsedArguments(
  args: Record<string, unknown> | undefined | null,
): string | null {
  if (!args) return null
  const raw = args[UNPARSED_ARGUMENTS_KEY]
  return typeof raw === 'string' ? raw : null
}
