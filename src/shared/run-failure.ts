import type { RunStatus } from './types'

/**
 * What a failed run's error means for the next step. Created because the
 * recovery bar said the same sentence ("从上次中断的地方继续") for a wrong API
 * key, a network drop and an exhausted step budget, and 28% of runs ended on
 * that line with no hint about which one had happened.
 *
 * Single source of truth for the provider-failure wording as well: the agent
 * loop uses `fatalProviderText` to stop auto-continue on errors that replaying
 * cannot fix, the renderer uses the same function through `classifyRunFailure`
 * to say what to change. Two regexes would drift apart.
 */
export type RunFailureKind =
  /** Wrong key, empty balance, unavailable model: user must change a setting. */
  | 'config'
  /** The step budget ran out; the work that is left is in the plan. */
  | 'budget'
  /** Network drop, provider 5xx, timeout: retrying is reasonable. */
  | 'network'
  /** Anything else, including runs that were interrupted by the user. */
  | 'unknown'

/** Provider statuses that no amount of retrying changes. */
export const FATAL_PROVIDER_STATUS: ReadonlySet<number> = new Set([401, 402, 403])

/**
 * 余额为 0 的两套措辞。中英文都要认，因为这批记录里两种语言各占一半：
 *
 *   `[1113] 余额不足或无可用资源包,请充值。`（Zhipu，中文，2 次）
 *   `Your credit balance is running low …, please recharge immediately`
 *   （Moonshot，英文，4 次，同样是 429）
 *
 * 英文那句原先不在词表里，于是被当成普通限流继续重试：充值才能解决的事，
 * 重放只会再撞一次。英文只在 `credit balance` 后面跟着 low/insufficient 这类
 * 词时才算，避免 `credit` 出现在别处（如账单说明）时误判。
 */
const BALANCE_PATTERN =
  /insufficient balance|balance is (?:running )?low|credit balance[^.!?\n]{0,40}(?:running )?low|余额不足|无可用资源包|请充值|please recharge/i

/**
 * Wording for the same class of failures when a relay or an OpenAI-compatible
 * endpoint answers 200/400 while the account or the model id is the problem.
 * Deliberately narrow: `fetch failed`, timeouts and 429 are retryable.
 */
export const FATAL_PROVIDER_PATTERN = new RegExp(
  `${BALANCE_PATTERN.source}|model denied|access to model|not have access to (?:the )?model|model not found|no such model|model (?:id )?does not exist|rejected the api key|invalid api key|incorrect api key|unauthorized`,
  'i',
)

/**
 * Network-class wording: retryable, so it must never match the fatal test.
 *
 * `stream failed` / `terminated` are the wording an aborted provider stream
 * leaves behind (this machine recorded `DeepSeek stream failed: terminated` 8
 * times in 25 hours). They used to fall through to `unknown`, so the recovery
 * bar could not say that continuing is safe and the same failure kept arriving
 * unclassified. The fatal test runs first, so a 401/402/403 that also mentions
 * a dropped stream still resolves to `config`.
 */
const RETRYABLE_PATTERN =
  /fetch failed|network|socket hang up|econnreset|econnrefused|etimedout|eai_again|enotfound|timeout|timed out|aborted|service unavailable|bad gateway|gateway timeout|stream failed|terminated/i

/**
 * 额度用尽与瞬时限流是同一个 429 的两种含义，实测两条都出现过：
 *
 *   `[1302] 您的账户已达到速率限制，请您控制请求频率`  —— 放慢就能过，重试有意义；
 *   `[1308] 已达到 5 小时的使用上限。您的限额将在 … 重置` —— 重置前每次重试都是 429。
 *
 * 后者原先落在可重试类里，于是额度耗尽后自动续跑仍会拉起下一轮，用 1 步、0 token
 * 连撞十几次。只认「上限 + 重置 / 用量」这类措辞：瞬时限流的文案里没有这些词。
 * 英文的 `quota` 必须与 exceed/insufficient 之类搭配，且要求它是完整单词，
 * 这样 `rate limit` 与 `quotation` 都不会被读成账户额度。
 *
 * 同一个 429 还可能藏第三种含义：Zhipu 余额为 0 时返回
 * `[1113] 余额不足或无可用资源包,请充值。`（本机 runs 记录里出现 2 次）。
 * 那是充钱才能解决的事，按限流重试只会再撞一次，所以归在 `FATAL_PROVIDER_PATTERN`
 * 的余额分支而不是这里。
 */
export const QUOTA_EXHAUSTED_PATTERN =
  /额度[^。！!]{0,8}(?:上限|用尽|用完|耗尽)|(?:使用|用量)上限|限额将在|限额已|(?:exceed|insufficient|exhaust|used up|run out of)[^.!?。]{0,24}\bquota\b|\bquota\b[^.!?。]{0,24}(?:exceed|insufficient|exhaust|used up|reached)|usage limit|weekly limit|monthly limit|daily limit|5[\s-]?hour(?:ly)? limit/i

/** The status `friendlyHttpError` writes into the text: `… failed (403): …`. */
const STATUS_IN_TEXT = /\(([1-9][0-9]{2})\)/

/**
 * True when the wording says the account, key or model id is the problem.
 * Only the first `(NNN)` counts: a long message that merely quotes some other
 * status later stays retryable, which is the safe direction.
 */
export function fatalProviderText(text: string | null | undefined): boolean {
  if (!text) return false
  if (FATAL_PROVIDER_PATTERN.test(text)) return true
  // 额度用尽也属于「重放不会变好」：等重置或换模型才有用。
  if (QUOTA_EXHAUSTED_PATTERN.test(text)) return true
  const status = Number(STATUS_IN_TEXT.exec(text)?.[1] ?? 0)
  return FATAL_PROVIDER_STATUS.has(status)
}

/**
 * Which setting a `config` failure asks the user to change. A 28%-of-runs
 * failure rate with one generic recovery line was the original complaint; the
 * bar could say *what* was wrong but not *what to do*, so the same three
 * sentences were retyped in the agent loop's notice.
 */
export type FailureAction = 'key' | 'balance' | 'model' | 'quota' | 'config'

/**
 * The single Chinese wording for each action. The renderer translates it
 * through `t()`; the agent loop puts it straight into the notice. Keeping one
 * table means a new provider status only has to be classified once.
 */
export const FAILURE_ACTION_TEXT: Record<FailureAction, string> = {
  key: '在设置里换一个有效的 API Key，然后继续。',
  balance: '账户余额不足，充值后再继续；重试不会改变结果。',
  model: '账号无权使用这个模型，在设置里换模型或申请权限后再继续。',
  quota: '模型额度已用尽，等额度重置或换模型后再继续；现在重试不会改变结果。',
  config: '检查模型名称、API Key 与账户余额，改好后再继续。',
}

/**
 * Narrow a fatal failure to the setting to fix, or `null` when replaying may
 * still work. Only consulted for `config`-class text, so a 429 or a timeout
 * never turns into "change your API key".
 */
export function failureAction(error?: string | null): FailureAction | null {
  if (!fatalProviderText(error)) return null
  const text = error ?? ''
  // Provider 统一用 429 表达额度用尽，所以这一项要在状态判定之前。
  if (QUOTA_EXHAUSTED_PATTERN.test(text)) return 'quota'
  const status = Number(STATUS_IN_TEXT.exec(text)?.[1] ?? 0)
  if (status === 401) return 'key'
  if (status === 402) return 'balance'
  if (status === 403) return 'model'
  if (/rejected the api key|invalid api key|incorrect api key|unauthorized/i.test(text)) {
    return 'key'
  }
  if (BALANCE_PATTERN.test(text)) return 'balance'
  if (/model denied|access to model|not have access to (?:the )?model/i.test(text)) return 'model'
  // 400 + "model does not exist" and anything else the fatal test caught: the
  // user still has to check the model name and the key, so give the generic fix.
  return 'config'
}

/**
 * Classify one finished run so the UI can name the cause and the action.
 *
 * Order matters: a fatal provider error is reported as `config` even when the
 * run also hit the step cap, because the cap was a consequence of retrying a
 * request that could never succeed. An explicit step-limit status outranks the
 * network test (`max_steps` runs usually end on a normal response).
 */
export function classifyRunFailure(
  status: RunStatus | null | undefined,
  error?: string | null,
): RunFailureKind {
  if (fatalProviderText(error)) return 'config'
  if (status === 'max_steps') return 'budget'
  if (status === 'failed' && error && RETRYABLE_PATTERN.test(error)) return 'network'
  return 'unknown'
}
