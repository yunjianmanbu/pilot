/**
 * Anthropic 原生 messages 协议的转换层。
 *
 * Pilot 的请求构造一直只认 OpenAI 兼容的 `/chat/completions`，遇到真正的
 * Anthropic 端点（官方 `api.anthropic.com`、智谱的 `/api/anthropic` 这类转发）
 * 会把 `/chat/completions` 拼在 `/api/anthropic` 后面。智谱网关对这种路径
 * 不返回 404，而是 **HTTP 200 + `{"code":500,"msg":"404 NOT_FOUND"}`**，于是
 * 流里一个事件都没有，界面表现为「模型没有回复」，用户完全看不到原因。
 *
 * 这里只做纯数据转换（URL 判定、消息/工具/图片转成 Anthropic 的 block 形状），
 * 事件流解析留在 `model.ts`，因为那里的 StreamState 是私有类型。
 */
import { isEmptyAssistant, pairToolResults } from './message-guard'
import type { AgentMessage, AgentToolDefinition } from '../../shared/types'

/** Anthropic 每个请求都必须带版本头，缺了直接 400。 */
export const ANTHROPIC_VERSION = '2023-06-01'

/**
 * Anthropic 的 `max_tokens` 是必填项（OpenAI 侧可以省略）。
 * 用户配置里有效上限为 0 时用这个值，够一次普通回答又不至于被 400 拒。
 */
export const ANTHROPIC_FALLBACK_MAX_TOKENS = 8_192

const MESSAGES_URL = /\/v1\/messages\/?$/i
const ANTHROPIC_SEGMENT = /\/anthropic(?:\/|$)/i

/** Anthropic prompt caching 断点：把此前缀标记为可跨请求复用，命中后按缓存价计费。 */
export interface AnthropicCacheControl {
  type: 'ephemeral'
}

export type AnthropicBlock =
  | { type: 'text'; text: string; cache_control?: AnthropicCacheControl }
  | { type: 'image'; source: AnthropicImageSource; cache_control?: AnthropicCacheControl }
  | {
      type: 'tool_use'
      id: string
      name: string
      input: Record<string, unknown>
      cache_control?: AnthropicCacheControl
    }
  | {
      type: 'tool_result'
      tool_use_id: string
      content: string
      is_error?: boolean
      cache_control?: AnthropicCacheControl
    }

export type AnthropicImageSource =
  | { type: 'base64'; media_type: string; data: string }
  | { type: 'url'; url: string }

export interface AnthropicMessage {
  role: 'user' | 'assistant'
  content: AnthropicBlock[]
}

export interface AnthropicTool {
  name: string
  description: string
  input_schema: Record<string, unknown>
  cache_control?: AnthropicCacheControl
}

/**
 * 这个 base URL 说的是 Anthropic 协议吗？
 *
 * 三种写法都认：`.../api/anthropic`（智谱网关）、`.../v1/messages`（用户直接
 * 粘完整地址）、以及官方域名。判定只看用户填的地址，不看模型名：同一个模型名
 * 在两种协议下都能用，地址才是决定因素。
 */
export function isAnthropicEndpoint(baseUrl: string): boolean {
  const raw = (baseUrl ?? '').trim().replace(/\/+$/, '')
  if (!raw) return false
  if (MESSAGES_URL.test(raw)) return true
  if (ANTHROPIC_SEGMENT.test(raw)) return true
  try {
    return new URL(raw).host.toLowerCase().endsWith('anthropic.com')
  } catch {
    return false
  }
}

/** 实际的 POST 地址：base 已写到 `/v1/messages` 或 `/v1` 时不再重复拼版本段。 */
export function anthropicMessagesUrl(baseUrl: string): string {
  const base = (baseUrl ?? '').trim().replace(/\/+$/, '')
  if (MESSAGES_URL.test(base)) return base
  if (/\/v\d+[a-z]*$/i.test(base)) return `${base}/messages`
  return `${base}/v1/messages`
}

/** 模型列表地址。Anthropic 官方没有列表接口，智谱网关在 `/v1/models` 上有。 */
export function anthropicModelsUrl(baseUrl: string): string {
  const base = (baseUrl ?? '').trim().replace(/\/+$/, '')
  if (MESSAGES_URL.test(base)) return base.replace(/\/messages\/?$/i, '/models')
  if (/\/v\d+$/i.test(base)) return `${base}/models`
  return `${base}/v1/models`
}

const DATA_URL = /^data:([^;,]+);base64,(.*)$/s

/** `data:` URL 走 base64，http(s) 走 url 源；其它协议（file: 等）丢弃。 */
function imageBlock(url: string): AnthropicBlock | null {
  const match = DATA_URL.exec(url.trim())
  if (match) {
    return {
      type: 'image',
      source: { type: 'base64', media_type: match[1] ?? 'image/png', data: match[2] ?? '' },
    }
  }
  if (/^https?:\/\//i.test(url.trim())) {
    return { type: 'image', source: { type: 'url', url: url.trim() } }
  }
  return null
}

function textAndImages(message: AgentMessage): AnthropicBlock[] {
  const blocks: AnthropicBlock[] = []
  if (message.content.trim()) blocks.push({ type: 'text', text: message.content })
  for (const url of message.images ?? []) {
    const block = imageBlock(url)
    if (block) blocks.push(block)
  }
  return blocks
}

/**
 * 把内部transcript 转成 Anthropic 的 (system, messages)。
 *
 * 与 OpenAI 形状的三处硬差别：
 * 1. system 是顶层字段，不在 messages 里；
 * 2. 工具结果是一条 **user** 消息里的 `tool_result` block，靠 `tool_use_id` 关联；
 * 3. 工具调用是 assistant 消息里的 `tool_use` block，参数是对象不是 JSON 串。
 */
export function toAnthropicMessages(messages: AgentMessage[]): {
  system: string
  messages: AnthropicMessage[]
} {
  const paired = pairToolResults(messages).messages
  const systemParts: string[] = []
  const out: AnthropicMessage[] = []

  for (const message of paired) {
    if (message.role === 'system') {
      if (message.content.trim()) systemParts.push(message.content)
      continue
    }
    if (isEmptyAssistant(message)) continue

    if (message.role === 'tool') {
      const block: AnthropicBlock = {
        type: 'tool_result',
        tool_use_id: message.toolCallId ?? '',
        content: message.content,
        ...(message.isError ? { is_error: true } : {}),
      }
      const last = out[out.length - 1]
      // 连续的工具结果必须并进同一条 user 消息：Anthropic 不接受同一轮出现
      // 两条 user 消息夹在 assistant 之后，否则整段 turn 会被判 400。
      if (last && last.role === 'user' && last.content.every((item) => item.type === 'tool_result')) {
        last.content.push(block)
      } else {
        out.push({ role: 'user', content: [block] })
      }
      continue
    }

    if (message.role === 'assistant') {
      const blocks: AnthropicBlock[] = []
      if (message.content.trim()) blocks.push({ type: 'text', text: message.content })
      for (const call of message.toolCalls ?? []) {
        blocks.push({
          type: 'tool_use',
          id: call.id,
          name: call.name,
          input: call.arguments ?? {},
        })
      }
      if (blocks.length > 0) out.push({ role: 'assistant', content: blocks })
      continue
    }

    const blocks = textAndImages(message)
    if (blocks.length === 0) continue
    const last = out[out.length - 1]
    // Anthropic 允许同 role 连排，但合并成一条消息更省一次 turn 校验，也避免
    // 某些网关把连续 user 当成两个独立提问。
    if (last && last.role === 'user') last.content.push(...blocks)
    else out.push({ role: 'user', content: blocks })
  }

  return { system: systemParts.join('\n\n'), messages: out }
}

export function toAnthropicTools(tools: AgentToolDefinition[]): AnthropicTool[] {
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    input_schema: tool.inputSchema,
  }))
}

export function buildAnthropicBody(input: {
  model: string
  messages: AgentMessage[]
  tools: AgentToolDefinition[]
  maxOutputTokens: number
  temperature?: number
  /**
   * 开启 prompt caching：在 system、最后一个工具、最后一条消息的最后一个
   * 可缓存块上各放一个断点（共 3 个，Anthropic 上限 4 个）。前缀不变时
   * 后续每轮按缓存价复用，系统提示与工具定义越长省得越多。
   */
  promptCaching?: boolean
}): Record<string, unknown> {
  const converted = toAnthropicMessages(input.messages)
  const body: Record<string, unknown> = {
    model: input.model,
    max_tokens:
      input.maxOutputTokens > 0 ? Math.floor(input.maxOutputTokens) : ANTHROPIC_FALLBACK_MAX_TOKENS,
    stream: true,
    messages: converted.messages,
  }
  const cacheControl: AnthropicCacheControl | undefined = input.promptCaching
    ? { type: 'ephemeral' }
    : undefined
  if (converted.system) {
    body['system'] = cacheControl
      ? [{ type: 'text', text: converted.system, cache_control: cacheControl }]
      : converted.system
  }
  if (input.tools.length > 0) {
    const tools = toAnthropicTools(input.tools)
    const lastTool = tools[tools.length - 1]
    if (cacheControl && lastTool) lastTool.cache_control = cacheControl
    body['tools'] = tools
  }
  if (cacheControl) {
    const lastMessage = converted.messages[converted.messages.length - 1]
    // 图片块不支持 cache_control，取最后一个非图片块打断点。
    const cacheable = lastMessage?.content.filter((block) => block.type !== 'image') ?? []
    const lastBlock = cacheable[cacheable.length - 1]
    if (lastBlock) lastBlock.cache_control = cacheControl
  }
  if (input.temperature !== undefined) {
    // Anthropic 的 temperature 上限是 1（OpenAI 是 2）。Pilot 的 store 侧已经
    // 夹到 [0,1]，这里再夹一次，防止旧配置把整个请求打成 400。
    body['temperature'] = Math.min(1, Math.max(0, input.temperature))
  }
  return body
}

/** stop_reason → Pilot 内部沿用的 OpenAI 词表（上层只对 `length` 有分支）。 */
export function anthropicStopReason(reason: string | null | undefined): string | null {
  if (!reason) return null
  if (reason === 'tool_use') return 'tool_calls'
  if (reason === 'max_tokens') return 'length'
  if (reason === 'end_turn' || reason === 'stop_sequence') return 'stop'
  return reason
}
