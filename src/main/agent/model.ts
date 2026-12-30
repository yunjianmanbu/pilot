import { isEmptyAssistant, pairToolResults } from './message-guard'
import {
  ANTHROPIC_VERSION,
  anthropicModelsUrl,
  anthropicMessagesUrl,
  anthropicStopReason,
  buildAnthropicBody,
  isAnthropicEndpoint,
} from './anthropic'
import { fitMessages, messagesTokens } from './context'
import { parseToolArguments } from './tool-arguments'
import type { AgentMessage, AgentToolDefinition, AgentUsage, ToolCall } from '../../shared/types'
import { effectiveOutputTokens } from '../../shared/modelLimits'
import { providerLabel, rejectsCustomTemperature } from '../../shared/provider'
import { reasoningEffortParam, type ReasoningEffort } from '../../shared/reasoning'
import { FATAL_PROVIDER_STATUS, fatalProviderText } from '../../shared/run-failure'
import { normalizeUsage, tokenCount } from '../../shared/usage'
import type { ModelClient, ModelRequest, ModelResponse } from './loop'

export interface DeepSeekConfig {
  apiKey: string
  baseUrl: string
  model: string
  maxOutputTokens: number
  temperature: number
  /** OpenAI `reasoning_effort`; omitted (provider default) when undefined or `default`. */
  reasoningEffort?: ReasoningEffort
}

export class ModelError extends Error {
  readonly status: number | null
  /**
   * 流在收到一半时中断，中断前已经拿到的量。
   *
   * 目前这些内容全部丢弃：不续写、不重试，只报一句 terminated。保留它只为观测——
   * 没有这份数据，「保住部分结果能省多少」只能靠猜。日志侧写成 `textChars` /
   * `reasoningChars` / `toolCalls`，避开 `app-log` 会把 `content`、`message`
   * 整段替换成 <redacted> 的键名规则。
   */
  partial?: {
    textChars: number
    reasoningChars: number
    toolCalls: number
    finishReason: string | null
    attempts: number
  }

  constructor(message: string, status: number | null = null) {
    super(message)
    this.name = 'ModelError'
    this.status = status
  }
}

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, '') || 'https://api.deepseek.com'
}

function endpoint(baseUrl: string, path: string): string {
  return `${normalizeBaseUrl(baseUrl)}${path}`
}

interface OpenAIToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

type OpenAIContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } }

type OpenAIMessage =
  | { role: 'system' | 'user'; content: string | OpenAIContentPart[] }
  | { role: 'assistant'; content: string | null; tool_calls?: OpenAIToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string }

function toOpenAIContent(message: AgentMessage): string | OpenAIContentPart[] {
  if (!message.images || message.images.length === 0) return message.content
  const parts: OpenAIContentPart[] = []
  if (message.content.trim()) parts.push({ type: 'text', text: message.content })
  for (const url of message.images) {
    parts.push({ type: 'image_url', image_url: { url } })
  }
  return parts
}

/**
 * A model turn that carried only reasoning ends up as an assistant message with
 * no content and no tool calls. Sending it makes the provider reject the whole
 * request (see `isEmptyAssistant`), which poisons every later turn of a session.
 */
function toOpenAIMessages(messages: AgentMessage[]): OpenAIMessage[] {
  // Pairing repair happens here, on the one path every request takes, so an
  // interrupted run or a compacted transcript cannot send an assistant turn
  // whose tool_calls have no results (see `pairToolResults`).
  const paired = pairToolResults(messages).messages
  const result: OpenAIMessage[] = []
  for (const message of paired) {
    if (isEmptyAssistant(message)) continue
    result.push(toOpenAIMessage(message))
  }
  return result
}

function toOpenAIMessage(message: AgentMessage): OpenAIMessage {
  if (message.role === 'assistant') {
    return {
      role: 'assistant',
      content: message.content || null,
      ...(message.toolCalls && message.toolCalls.length > 0
        ? {
            tool_calls: message.toolCalls.map((call) => ({
              id: call.id,
              type: 'function' as const,
              function: {
                name: call.name,
                arguments: JSON.stringify(call.arguments ?? {}),
              },
            })),
          }
        : {}),
    }
  }
  if (message.role === 'tool') {
    return {
      role: 'tool',
      tool_call_id: message.toolCallId ?? '',
      content: message.content,
    }
  }
  return {
    role: message.role,
    content:
      message.role === 'user' ? toOpenAIContent(message) : message.content,
  }
}

function toOpenAITools(tools: AgentToolDefinition[]): Array<{
  type: 'function'
  function: { name: string; description: string; parameters: Record<string, unknown> }
}> {
  return tools.map((tool) => ({
    type: 'function' as const,
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema,
    },
  }))
}

function parseArguments(raw: string): Record<string, unknown> {
  // 判据在 tool-arguments 里：loop 层与工具层要用同一个键名认出「参数被截断」。
  return parseToolArguments(raw)
}

/**
 * True when replaying the run cannot possibly succeed: the key is wrong or out
 * of balance, or the account is not allowed to use that model.
 *
 * Auto-continue used to treat these like a dropped connection, so every retry
 * re-sent the same prompt, failed the same way and burned another run. The
 * caller uses this to stop after one attempt and tell the user which setting
 * to change instead.
 *
 * The loop turns a `ModelError` into its message string before the runner sees
 * it, so the status is read back out of the wording as well as the instance.
 * The wording test lives in `shared/run-failure.ts`: the renderer classifies
 * the same error for the recovery bar and both must agree.
 */
/**
 * 有些网关把错误当成 HTTP 200 返回。智谱的 `/api/anthropic/chat/completions`
 * 就是这种：状态码 200，body 是 `{"code":500,"msg":"404 NOT_FOUND"}`。
 * 之前这种情况会解析不出一条 SSE 事件，于是 `complete()` 得到空内容、空工具调用，
 * 上层当成「模型这次没说话」，用户看到的就是「一直不回复」而又没有任何报错。
 *
 * 这个函数同时兜住另一种合法情况：端点忽略了 `stream:true`，直接回完整的 JSON。
 * 那样也解析不到事件，但内容是可用的，不该报错。
 */
export function nonStreamResult(
  text: string,
):
  | { content: string; reasoning: string; toolCalls: Array<{ id: string; name: string; input: unknown }> }
  | { error: string }
  | null {
  const trimmed = text.trim()
  if (!trimmed) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    if (/^<(!doctype|html)/i.test(trimmed)) return { error: 'the endpoint returned an HTML page' }
    return { error: trimmed.slice(0, 240) }
  }
  const bag = parsed as {
    choices?: Array<{ message?: { content?: unknown; reasoning_content?: unknown } }>
    content?: Array<{ type?: string; text?: unknown; id?: unknown; name?: unknown; input?: unknown }>
    type?: string
    error?: { message?: unknown }
    msg?: unknown
    message?: unknown
    detail?: unknown
    success?: unknown
    code?: unknown
  }
  const choice = bag.choices?.[0]?.message
  if (choice && typeof choice.content === 'string') {
    return {
      content: choice.content,
      reasoning: typeof choice.reasoning_content === 'string' ? choice.reasoning_content : '',
      toolCalls: [],
    }
  }
  if (bag.type === 'message' && Array.isArray(bag.content)) {
    const blocks = bag.content
    const content = blocks
      .filter((block) => block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text as string)
      .join('')
    // 端点忽略了 stream:true 时，工具调用也在同一个 body 里。不取出来就会
    // 得到「有文字、没工具」的半截回复，明明是工具能干的活却变成模型没动手。
    const toolCalls = blocks
      .filter((block) => block.type === 'tool_use' && typeof block.name === 'string')
      .map((block) => ({ id: String(block.id ?? ''), name: String(block.name), input: block.input }))
    return { content, reasoning: '', toolCalls }
  }
  const message =
    bag.error?.message ?? bag.msg ?? bag.message ?? bag.detail ?? undefined
  if (typeof message === 'string' && message.trim()) return { error: message.trim() }
  if (bag.success === false || typeof bag.code === 'number') return { error: trimmed.slice(0, 240) }
  return null
}

export function isFatalProviderError(error: unknown): boolean {
  if (error instanceof ModelError) {
    if (error.status !== null && FATAL_PROVIDER_STATUS.has(error.status)) return true
    return fatalProviderText(error.message)
  }
  if (typeof error === 'string') return fatalProviderText(error)
  if (error instanceof Error) return fatalProviderText(error.message)
  return false
}

function friendlyHttpError(status: number, body: string, provider: string): string {
  let detail = body.trim().slice(0, 500)
  try {
    const parsed = JSON.parse(body) as { error?: { message?: string } }
    if (parsed.error?.message) detail = parsed.error.message
  } catch {
    // Keep the text body.
  }
  if (status === 401) {
    return `${provider} rejected the API key (401). Check it in Settings. ${detail}`
  }
  if (status === 402) return `${provider} reports insufficient balance (402). ${detail}`
  if (status === 403) {
    return `${provider} denied access to this model (403). Check the model name and the account's permissions. ${detail}`
  }
  if (status === 429) {
    return `${provider} rate limit reached (429). Wait a moment and retry. ${detail}`
  }
  if (status === 400) return `${provider} rejected the request (400): ${detail}`
  if (status >= 500) return `${provider} is unavailable (${status}): ${detail}`
  return `${provider} request failed (${status}): ${detail}`
}

/**
 * Provider wording for "the prompt does not fit the window". Matched on 400
 * responses only, and narrowed to context/长度 phrasing so an ordinary bad
 * request is never silently retried with a rewritten transcript.
 */
const CONTEXT_OVERFLOW_PATTERN =
  /context[_ ]length|maximum context|context window|too many tokens|too long|prompt is too|reduce the length/i

/**
 * Provider wording for "this model does not take that temperature". Moonshot
 * says `invalid temperature: only 1 is allowed for this model`; some relays
 * forward the same sentence. Matched on 400 only, next to a retry that drops
 * the field, so a wording change costs one wasted call instead of a failed run.
 */
const TEMPERATURE_REJECTED_PATTERN = /temperature.{0,40}only 1|invalid temperature/i
/**
 * Anthropic 兼容网关不认 cache_control（或者不接受该字段）时的 400 文案。
 * 遇到就关掉缓存重试一次，并在该实例后续请求里记住。
 */
const PROMPT_CACHE_REJECTED_PATTERN = /cache_control|prompt.?cach|ephemeral/i

function isAbort(error: unknown, signal: AbortSignal | undefined): boolean {
  return Boolean(
    signal?.aborted ||
      (error instanceof Error &&
        (error.name === 'AbortError' || error.message.toLowerCase().includes('aborted'))),
  )
}

async function waitForRetry(ms: number, signal: AbortSignal | undefined): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Aborted'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(new Error('Aborted'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

async function postCompletion(
  config: DeepSeekConfig,
  body: Record<string, unknown>,
  signal: AbortSignal | undefined,
): Promise<{ response: Response; attempts: number }> {
  const provider = providerLabel(config.baseUrl, config.model)
  // Anthropic 原生协议：地址不同（`/v1/messages`），鉴权也不同（只认 x-api-key）
  // 且必须带版本头。判定看用户填的 base URL，见 `anthropic.ts`。
  const anthropic = isAnthropicEndpoint(config.baseUrl)
  const url = anthropic
    ? anthropicMessagesUrl(config.baseUrl)
    : endpoint(config.baseUrl, '/chat/completions')
  const headers: Record<string, string> = anthropic
    ? {
        'Content-Type': 'application/json',
        'x-api-key': config.apiKey,
        'anthropic-version': ANTHROPIC_VERSION,
      }
    : {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.apiKey}`,
      }
  let lastError: unknown = null
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (signal?.aborted) throw new Error('Aborted')
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal,
      })
      // The attempt index is returned so a run record can tell "slow provider"
      // from "retried twice": both look like a long model call from outside.
      if (response.ok) return { response, attempts: attempt + 1 }
      const text = await response.text().catch(() => '')
      if ((response.status === 429 || response.status >= 500) && attempt < 2) {
        await waitForRetry(700 * 2 ** attempt, signal)
        continue
      }
      throw new ModelError(friendlyHttpError(response.status, text, provider), response.status)
    } catch (error) {
      if (isAbort(error, signal)) throw error
      if (error instanceof ModelError) throw error
      lastError = error
      if (attempt < 2) {
        await waitForRetry(700 * 2 ** attempt, signal)
        continue
      }
    }
  }
  throw new ModelError(
    lastError instanceof Error
      ? `Could not reach ${provider}: ${lastError.message}`
      : `Could not reach ${provider}`,
  )
}

interface StreamState {
  content: string
  reasoning: string
  finishReason: string | null
  usage: AgentUsage | undefined
  calls: Map<number, { id: string; name: string; arguments: string }>
  /** Epoch ms of the first streamed delta of any kind. */
  firstTokenAt?: number
  /** Epoch ms of the first visible answer delta (reasoning excluded). */
  firstTextAt?: number
  /** Epoch ms of the first and last reasoning delta. */
  reasoningFirstAt?: number
  reasoningLastAt?: number
  /** Reasoning characters streamed, as a provider-agnostic effort proxy. */
  reasoningChars: number
}

async function consumeSse(
  response: Response,
  request: ModelRequest,
  state: StreamState,
  provider: string,
  anthropic: boolean,
): Promise<void> {
  if (!response.body) throw new ModelError(`${provider} returned an empty stream`)
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  // 网关把错误当 200 返回时（见 `nonStreamResult`），整段 body 是一个 JSON 对象，
  // 里面一条 SSE 事件也没有。不区分这两种形状，就会悄悄得到一次空回答。
  let mode: 'unknown' | 'sse' | 'json' = 'unknown'
  let body = ''
  const dispatch = async (raw: string): Promise<void> => {
    if (anthropic) await handleAnthropicEvent(raw, request, state)
    else await handleSseEvent(raw, request, state)
  }
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      request.onActivity?.()
      buffer += decoder.decode(value, { stream: true })
      if (mode === 'unknown') {
        const head = buffer.replace(/^\s+/, '')
        // SSE 以 `data:` / `event:` / `:`(注释) / `id:` 开头；JSON 与 HTML 不会。
        if (head && !/^(data:|event:|id:|retry:|:)/.test(head)) {
          mode = /^[{[]/.test(head) || head[0] === '<' ? 'json' : 'sse'
        }
      }
      if (mode === 'json') {
        body += buffer
        buffer = ''
        continue
      }
      // Providers split SSE events with LF, CRLF or a bare CR. Normalise before
      // looking for the blank line, otherwise a CRLF-only endpoint looks like
      // one giant event and every delta arrives only after the stream ends.
      buffer = buffer.replace(/\r\n?/g, '\n')
      let boundary = buffer.indexOf('\n\n')
      while (boundary !== -1) {
        const rawEvent = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary + 2)
        await dispatch(rawEvent)
        boundary = buffer.indexOf('\n\n')
      }
    }
    buffer += decoder.decode()
    if (mode === 'json') {
      body += buffer
      const parsed = nonStreamResult(body)
      if (parsed && 'error' in parsed) {
        // 这一句就是用户真正需要看到的：告诉他是地址走错了，而不是模型没说话。
        throw new ModelError(
          `${provider} answered with HTTP 200 but no reply: ${parsed.error}`,
          null,
        )
      }
      if (parsed) {
        state.content += parsed.content
        state.reasoning += parsed.reasoning
        state.reasoningChars += parsed.reasoning.length
        for (const [index, call] of parsed.toolCalls.entries()) {
          state.calls.set(index, {
            id: call.id,
            name: call.name,
            arguments: JSON.stringify(call.input ?? {}),
          })
        }
        if (parsed.content) await request.onTextDelta?.(parsed.content)
      }
      return
    }
    if (buffer.trim()) await dispatch(buffer)
  } finally {
    reader.releaseLock()
  }
}

/**
 * Anthropic messages 的事件流。
 *
 * 与 OpenAI 形状的差别都在「名字」上：文本是 `text_delta`、思考是
 * `thinking_delta`、工具参数是 `input_json_delta.partial_json`，工具名与 id 只在
 * `content_block_start` 里出现一次，最后的停止原因是 `stop_reason`。
 * 内容块用 `index` 定位，正好对上 `state.calls` 的键。
 */
async function handleAnthropicEvent(
  raw: string,
  request: ModelRequest,
  state: StreamState,
): Promise<void> {
  const at = Date.now()
  let data = ''
  for (const line of raw.split(/\r?\n/)) {
    if (line.startsWith('data:')) data += line.slice(5).trim()
  }
  if (!data || data === '[DONE]') return
  let event: {
    type?: string
    index?: number
    content_block?: { type?: string; id?: string; name?: string; input?: unknown }
    delta?: {
      type?: string
      text?: string
      thinking?: string
      partial_json?: string
      stop_reason?: string | null
    }
    message?: { usage?: AnthropicUsage }
    usage?: AnthropicUsage
    error?: { message?: string; type?: string }
  }
  try {
    event = JSON.parse(data)
  } catch {
    return
  }
  if (event.type === 'error') {
    throw new ModelError(event.error?.message ?? 'the model endpoint reported an error')
  }
  if (event.type === 'message_start' && event.message?.usage) {
    state.usage = anthropicUsage(event.message.usage, state.usage)
    return
  }
  if (event.type === 'content_block_start') {
    const block = event.content_block
    if (block?.type === 'tool_use') {
      const index = event.index ?? state.calls.size
      state.calls.set(index, {
        id: block.id ?? '',
        name: block.name ?? '',
        arguments: '',
      })
      state.firstTokenAt ??= at
    } else if (block?.type === 'thinking' || block?.type === 'text') {
      state.firstTokenAt ??= at
    }
    return
  }
  if (event.type === 'content_block_delta') {
    const delta = event.delta ?? {}
    if (delta.type === 'thinking_delta' && delta.thinking) {
      state.reasoning += delta.thinking
      state.reasoningChars += delta.thinking.length
      state.firstTokenAt ??= at
      state.reasoningFirstAt ??= at
      state.reasoningLastAt = at
      await request.onReasoningDelta?.(delta.thinking)
    } else if (delta.type === 'text_delta' && delta.text) {
      state.content += delta.text
      state.firstTokenAt ??= at
      state.firstTextAt ??= at
      await request.onTextDelta?.(delta.text)
    } else if (delta.type === 'input_json_delta' && delta.partial_json) {
      const index = event.index ?? 0
      const current = state.calls.get(index) ?? { id: '', name: '', arguments: '' }
      current.arguments += delta.partial_json
      state.calls.set(index, current)
      state.firstTokenAt ??= at
    }
    return
  }
  if (event.type === 'message_delta') {
    state.finishReason = anthropicStopReason(event.delta?.stop_reason ?? null)
    if (event.usage) state.usage = anthropicUsage(event.usage, state.usage)
  }
}

interface AnthropicUsage {
  input_tokens?: number
  output_tokens?: number
  cache_read_input_tokens?: number
  cache_creation_input_tokens?: number
  /** Some Anthropic-compatible gateways split writes by cache lifetime. */
  cache_creation?: {
    ephemeral_5m_input_tokens?: number
    ephemeral_1h_input_tokens?: number
  }
}

export function anthropicUsage(
  usage: AnthropicUsage,
  previous: AgentUsage | undefined,
): AgentUsage {
  const hasInput = typeof usage.input_tokens === 'number'
  const previousUncached = Math.max(
    0,
    tokenCount(previous?.promptTokens) -
      tokenCount(previous?.cacheHitTokens) -
      tokenCount(previous?.cacheCreationTokens),
  )
  const hit = usage.cache_read_input_tokens === undefined
    ? tokenCount(previous?.cacheHitTokens)
    : tokenCount(usage.cache_read_input_tokens)
  const hasCreation = typeof usage.cache_creation_input_tokens === 'number' || usage.cache_creation !== undefined
  const creation = !hasCreation
    ? tokenCount(previous?.cacheCreationTokens)
    : usage.cache_creation_input_tokens !== undefined
      ? tokenCount(usage.cache_creation_input_tokens)
      : tokenCount(usage.cache_creation?.ephemeral_5m_input_tokens) +
        tokenCount(usage.cache_creation?.ephemeral_1h_input_tokens)
  // Anthropic splits uncached, cache-read and cache-write input into separate
  // buckets. OpenAI's prompt_tokens already contains the cached input, so add
  // these buckets here, not in the loop, to give both protocols the same shape.
  const uncached = hasInput ? tokenCount(usage.input_tokens) : previousUncached
  const promptTokens = uncached + hit + creation
  const completionTokens = typeof usage.output_tokens === 'number'
    ? tokenCount(usage.output_tokens)
    : tokenCount(previous?.completionTokens)
  return normalizeUsage({
    promptTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens,
    ...(typeof usage.cache_read_input_tokens === 'number' || previous?.cacheHitTokens !== undefined
      ? { cacheHitTokens: hit }
      : {}),
    ...(hasInput
      ? { cacheMissTokens: uncached }
      : previous?.cacheMissTokens !== undefined
        ? { cacheMissTokens: previous.cacheMissTokens }
        : {}),
    ...(hasCreation || previous?.cacheCreationTokens !== undefined
      ? { cacheCreationTokens: creation }
      : {}),
  })
}

/** The `usage` object of an OpenAI-shaped stream chunk, before normalization. */
export interface OpenAiWireUsage {
  prompt_tokens?: number
  completion_tokens?: number
  total_tokens?: number
  /** DeepSeek context cache accounting, billed at a lower rate. */
  prompt_cache_hit_tokens?: number
  prompt_cache_miss_tokens?: number
  /** OpenAI-compatible endpoints commonly expose the cache split here. */
  prompt_tokens_details?: { cached_tokens?: number }
}

/**
 * Normalize an OpenAI-shaped `usage` object, resolving the two incompatible
 * readings of `prompt_tokens` that exist in the wild:
 *
 *   · OpenAI and DeepSeek report the whole input, with the cache hit as a subset
 *     of it (`prompt_tokens_details.cached_tokens`, `prompt_cache_hit_tokens`).
 *   · Some OpenAI-compatible gateways (observed: GLM) report `prompt_tokens` as
 *     the *uncached remainder* and put the hit beside it, so the hit can be
 *     larger than `prompt_tokens`.
 *
 * The wire carries no flag for which reading applies, so the conservation check
 * decides: a subset can never be larger than its parent. When the hit exceeds
 * `prompt_tokens`, the hit is added back to reach the complete input. A gateway
 * that under-reports the hit still reads as a subset, which leaves the input
 * complete and the ratio merely pessimistic — it never yields a >100% hit rate.
 */
export function openAiUsage(raw: OpenAiWireUsage): AgentUsage {
  const reportedPrompt = tokenCount(raw.prompt_tokens)
  const hit = raw.prompt_cache_hit_tokens ?? raw.prompt_tokens_details?.cached_tokens
  const hitTokens = hit === undefined ? undefined : tokenCount(hit)
  // Only provable when the hit is larger than the reported prompt, else treat it
  // as the OpenAI subset shape and keep the prompt as reported.
  const promptTokens = hitTokens !== undefined && hitTokens > reportedPrompt
    ? reportedPrompt + hitTokens
    : reportedPrompt
  const completionTokens = tokenCount(raw.completion_tokens)
  const missTokens = raw.prompt_cache_miss_tokens !== undefined
    ? tokenCount(raw.prompt_cache_miss_tokens)
    : hitTokens === undefined
      ? undefined
      : Math.max(0, promptTokens - hitTokens)
  return normalizeUsage({
    promptTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens,
    ...(hitTokens !== undefined ? { cacheHitTokens: hitTokens } : {}),
    ...(missTokens !== undefined ? { cacheMissTokens: missTokens } : {}),
  })
}

async function handleSseEvent(
  raw: string,
  request: ModelRequest,
  state: StreamState,
): Promise<void> {
  // One timestamp per event: sub-millisecond ordering inside an event is noise,
  // and the metric is about waiting for the provider, not about parsing.
  const at = Date.now()
  for (const line of raw.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue
    const data = line.slice(5).trim()
    if (!data || data === '[DONE]') continue
    let chunk: {
      choices?: Array<{
        delta?: {
          content?: string | null
          reasoning_content?: string | null
          /** Alias used by some OpenAI-compatible reasoning endpoints. */
          reasoning?: string | null
          tool_calls?: Array<{
            index?: number
            id?: string
            function?: { name?: string; arguments?: string }
          }>
        }
        finish_reason?: string | null
      }>
      usage?: OpenAiWireUsage
    }
    try {
      chunk = JSON.parse(data)
    } catch {
      continue
    }
    for (const choice of chunk.choices ?? []) {
      const delta = choice.delta ?? {}
      const reasoningDelta = delta.reasoning_content ?? delta.reasoning ?? ''
      if (reasoningDelta) {
        state.reasoning += reasoningDelta
        state.reasoningChars += reasoningDelta.length
        state.firstTokenAt ??= at
        state.reasoningFirstAt ??= at
        state.reasoningLastAt = at
        await request.onReasoningDelta?.(reasoningDelta)
      }
      if (delta.content) {
        state.content += delta.content
        state.firstTokenAt ??= at
        state.firstTextAt ??= at
        await request.onTextDelta?.(delta.content)
      }
      if ((delta.tool_calls?.length ?? 0) > 0) state.firstTokenAt ??= at
      for (const toolCall of delta.tool_calls ?? []) {
        const index = toolCall.index ?? 0
        const current = state.calls.get(index) ?? { id: '', name: '', arguments: '' }
        if (toolCall.id) current.id = toolCall.id
        if (toolCall.function?.name) current.name = toolCall.function.name
        if (toolCall.function?.arguments) current.arguments += toolCall.function.arguments
        state.calls.set(index, current)
      }
      if (choice.finish_reason) state.finishReason = choice.finish_reason
    }
    if (chunk.usage) state.usage = openAiUsage(chunk.usage)
  }
}

export class DeepSeekClient implements ModelClient {
  private readonly provider: string
  /** 这个端点拒绝过 prompt cache 字段后记住，后续请求不再反复试探。 */
  private promptCacheDisabled = false

  constructor(private readonly config: DeepSeekConfig) {
    this.provider = providerLabel(config.baseUrl, config.model)
  }

  async complete(request: ModelRequest): Promise<ModelResponse> {
    // Start the clock before the request body is built: the user is waiting from
    // this moment, and build time is part of the latency they feel.
    const startedAt = Date.now()
    let attempts = 0
    const state: StreamState = {
      content: '',
      reasoning: '',
      finishReason: null,
      usage: undefined,
      calls: new Map(),
      reasoningChars: 0,
    }
    const maxOutputTokens = effectiveOutputTokens(this.config.maxOutputTokens, this.config.model)
    // 同一个 DeepSeekClient 服务两种协议：用户填的 base URL 决定走哪一条。
    // Anthropic 那边没有 `stream_options`，`system` 也不能留在 messages 里。
    const anthropic = isAnthropicEndpoint(this.config.baseUrl)
    // Kimi accepts only temperature 1, and omitting the field is how a request
    // gets the provider default. Everything else (classifier at 0, the run's
    // 0.2, an evolution draft at 0.1) would be rejected with a 400.
    const fixedTemperature = rejectsCustomTemperature(this.config.baseUrl, this.config.model)
    let temperature = fixedTemperature
      ? undefined
      : request.temperature ?? this.config.temperature
    let requestMessages = request.messages
    let promptCache = anthropic && !this.promptCacheDisabled
    const reasoningEffort = anthropic ? undefined : reasoningEffortParam(this.config.reasoningEffort)
    const buildBody = (messages: AgentMessage[]): Record<string, unknown> =>
      anthropic
        ? buildAnthropicBody({
            model: this.config.model,
            messages,
            tools: request.tools,
            maxOutputTokens,
            promptCaching: promptCache,
            ...(temperature !== undefined ? { temperature } : {}),
          })
        : {
            model: this.config.model,
            stream: true,
            stream_options: { include_usage: true },
            messages: toOpenAIMessages(messages),
            ...(request.tools.length > 0 ? { tools: toOpenAITools(request.tools) } : {}),
            ...(maxOutputTokens > 0 ? { max_tokens: maxOutputTokens } : {}),
            // Reasoning models reject the field outright, so it is added here
            // rather than by the caller; the retry below drops it by setting
            // `temperature` to undefined before rebuilding the body.
            ...(temperature !== undefined &&
            !anthropic &&
            !this.config.model.toLowerCase().includes('reasoner')
              ? { temperature }
              : {}),
            ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
          }
    const body = buildBody(requestMessages)

    let response: Response
    try {
      const posted = await postCompletion(this.config, body, request.signal)
      response = posted.response
      attempts += posted.attempts
    } catch (firstError) {
      const error = firstError
      // Some OpenAI-compatible endpoints reject image content parts. A
      // screenshot must not fail the whole run: retry once without images.
      const hadImages = requestMessages.some((message) => (message.images?.length ?? 0) > 0)
      if (
        error instanceof ModelError &&
        error.status === 400 &&
        promptCache &&
        PROMPT_CACHE_REJECTED_PATTERN.test(error.message)
      ) {
        // 有的 Anthropic 兼容网关不认 cache_control。缓存只是省钱优化，
        // 不能因为它让整个运行失败：关掉缓存重发一次，并记住这个端点。
        promptCache = false
        this.promptCacheDisabled = true
        const posted = await postCompletion(this.config, buildBody(requestMessages), request.signal)
        response = posted.response
        attempts += posted.attempts
      } else if (
        error instanceof ModelError &&
        error.status === 400 &&
        temperature !== undefined &&
        TEMPERATURE_REJECTED_PATTERN.test(error.message)
      ) {
        // The model refuses the value but a request without the field is served
        // at the provider's own default. Worth one retry: the alternative is a
        // failed run for a parameter the user never chose.
        temperature = undefined
        const posted = await postCompletion(this.config, buildBody(requestMessages), request.signal)
        response = posted.response
        attempts += posted.attempts
      } else if (
        hadImages &&
        error instanceof ModelError &&
        error.status === 400 &&
        /image|vision|multimodal|image_url/i.test(error.message)
      ) {
        requestMessages = requestMessages.map((message) =>
          message.images ? { ...message, images: undefined } : message,
        )
        const posted = await postCompletion(
          this.config,
          buildBody(requestMessages),
          request.signal,
        )
        response = posted.response
        attempts += posted.attempts
      } else if (
        error instanceof ModelError &&
        error.status === 400 &&
        CONTEXT_OVERFLOW_PATTERN.test(error.message)
      ) {
        // The provider says the prompt does not fit its window. Our own estimate
        // can disagree (different tokenizer, tools or a smaller server-side
        // limit), and failing the run here throws away a step we could still
        // take. Force a hard fit and retry once; the caller's next step sees the
        // compacted transcript as usual.
        const before = messagesTokens(requestMessages)
        const fitted = fitMessages(requestMessages, Math.max(500, Math.floor(before * 0.6)), {
          keepRecentToolResults: 4,
          compactAbove: 0,
          maxAnswerChars: 2_000,
        })
        if (fitted.messages === requestMessages || messagesTokens(fitted.messages) >= before) {
          throw error
        }
        requestMessages = fitted.messages
        const posted = await postCompletion(
          this.config,
          buildBody(requestMessages),
          request.signal,
        )
        response = posted.response
        attempts += posted.attempts
      } else {
        throw error
      }
    }
    try {
      await consumeSse(response, request, state, this.provider, anthropic)
    } catch (error) {
      if (isAbort(error, request.signal)) throw error
      const failure =
        error instanceof ModelError
          ? error
          : new ModelError(
              error instanceof Error
                ? `${this.provider} stream failed: ${error.message}`
                : `${this.provider} stream failed`,
            )
      // 连接阶段就失败时这些值都是 0；带上它们才能把「一个 token 都没收到」和
      // 「收到 8000 字后断在最后一个 tool_call」分开统计。
      failure.partial ??= {
        textChars: state.content.length,
        reasoningChars: state.reasoningChars,
        toolCalls: [...state.calls.values()].filter((call) => call.name.length > 0).length,
        finishReason: state.finishReason,
        attempts: Math.max(1, attempts),
      }
      throw failure
    }

    const toolCalls: ToolCall[] = [...state.calls.entries()]
      .sort(([left], [right]) => left - right)
      .map(([index, call]) => ({
        id: call.id || `call_${Date.now()}_${index}`,
        name: call.name,
        arguments: parseArguments(call.arguments),
      }))
      .filter((call) => call.name.length > 0)

    return {
      content: state.content,
      toolCalls,
      reasoning: state.reasoning,
      usage: state.usage,
      finishReason: state.finishReason,
      metrics: {
        ...(state.firstTokenAt === undefined
          ? {}
          : { firstTokenMs: Math.max(0, state.firstTokenAt - startedAt) }),
        ...(state.firstTextAt === undefined
          ? {}
          : { firstTextMs: Math.max(0, state.firstTextAt - startedAt) }),
        ...(state.reasoningFirstAt === undefined
          ? {}
          : {
              reasoningMs: Math.max(
                0,
                (state.reasoningLastAt ?? state.reasoningFirstAt) - state.reasoningFirstAt,
              ),
            }),
        reasoningChars: state.reasoningChars,
        attempts: Math.max(1, attempts),
      },
    }
  }
}

export async function testDeepSeekConnection(input: {
  apiKey: string
  baseUrl: string
  model: string
}): Promise<{ ok: boolean; message: string; models?: string[] }> {
  const apiKey = input.apiKey.trim()
  if (!apiKey) return { ok: false, message: 'Enter an API key first.' }
  const provider = providerLabel(input.baseUrl, input.model)
  // Anthropic 端点的模型列表在 `/v1/models`，鉴权只认 x-api-key；用 OpenAI 那套
  // `/models` + Bearer 会拿到「404 NOT_FOUND」或者 401，把一把好 key 判成错的。
  const anthropic = isAnthropicEndpoint(input.baseUrl)
  const listUrl = anthropic
    ? anthropicModelsUrl(input.baseUrl)
    : endpoint(input.baseUrl, '/models')
  const headers: Record<string, string> = anthropic
    ? { 'x-api-key': apiKey, 'anthropic-version': ANTHROPIC_VERSION }
    : { Authorization: `Bearer ${apiKey}` }
  try {
    const response = await fetch(listUrl, {
      headers,
      signal: AbortSignal.timeout(15_000),
    })
    if (!response.ok) {
      const text = await response.text().catch(() => '')
      return { ok: false, message: friendlyHttpError(response.status, text, provider) }
    }
    const payload = (await response.json()) as { data?: Array<{ id?: string }> }
    const models = (payload.data ?? [])
      .map((item) => item.id)
      .filter((id): id is string => typeof id === 'string')
    if (models.length === 0) {
      // 智谱这类网关对不存在的路径回 `200 {"code":500,"msg":"404 NOT_FOUND"}`；
      // 没有模型列表时不能报「已连接」而让用户以为能用了。
      return {
        ok: false,
        message: `${provider} did not return a model list at ${listUrl}. Check that the address belongs to this provider.`,
      }
    }
    const selected = input.model.trim()
    return {
      ok: true,
      message: selected && !models.includes(selected)
        ? `Connected. ${models.length} models available; "${selected}" was not listed, but custom model names may still work.`
        : `Connected to ${provider}. ${models.length} models available.`,
      models,
    }
  } catch (error) {
    return {
      ok: false,
      message: `Could not reach ${provider}: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
}
