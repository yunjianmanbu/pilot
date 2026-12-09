import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  anthropicMessagesUrl,
  anthropicModelsUrl,
  anthropicStopReason,
  buildAnthropicBody,
  isAnthropicEndpoint,
} from '../src/main/agent/anthropic'
import { DeepSeekClient, ModelError, testDeepSeekConnection } from '../src/main/agent/model'
import type { AgentMessage, AgentToolDefinition } from '../src/shared/types'

afterEach(() => {
  vi.unstubAllGlobals()
})

function sseResponse(events: string[]): Response {
  const encoder = new TextEncoder()
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const event of events) controller.enqueue(encoder.encode(event))
        controller.close()
      },
    }),
    { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
  )
}

function client(options: { baseUrl?: string; model?: string } = {}): DeepSeekClient {
  return new DeepSeekClient({
    apiKey: 'test-key',
    baseUrl: options.baseUrl ?? 'https://open.bigmodel.cn/api/anthropic',
    model: options.model ?? 'glm-5.3',
    maxOutputTokens: 8_192,
    temperature: 0.2,
  })
}

describe('anthropic endpoint detection', () => {
  it('recognises the GLM anthropic gateway, a full messages URL and the official host', () => {
    expect(isAnthropicEndpoint('https://open.bigmodel.cn/api/anthropic')).toBe(true)
    expect(isAnthropicEndpoint('https://open.bigmodel.cn/api/anthropic/')).toBe(true)
    expect(isAnthropicEndpoint('https://api.example.com/v1/messages')).toBe(true)
    expect(isAnthropicEndpoint('https://api.anthropic.com')).toBe(true)
    // OpenAI 兼容地址不能被误判，否则普通 DeepSeek/GLM 配置会被改成别的请求形状。
    expect(isAnthropicEndpoint('https://api.deepseek.com')).toBe(false)
    expect(isAnthropicEndpoint('https://open.bigmodel.cn/api/paas/v4')).toBe(false)
    expect(isAnthropicEndpoint('')).toBe(false)
  })

  it('builds the messages and models URLs without duplicating the version segment', () => {
    expect(anthropicMessagesUrl('https://open.bigmodel.cn/api/anthropic')).toBe(
      'https://open.bigmodel.cn/api/anthropic/v1/messages',
    )
    expect(anthropicMessagesUrl('https://open.bigmodel.cn/api/anthropic/v1/messages')).toBe(
      'https://open.bigmodel.cn/api/anthropic/v1/messages',
    )
    expect(anthropicMessagesUrl('https://open.bigmodel.cn/api/anthropic/v1')).toBe(
      'https://open.bigmodel.cn/api/anthropic/v1/messages',
    )
    expect(anthropicModelsUrl('https://open.bigmodel.cn/api/anthropic')).toBe(
      'https://open.bigmodel.cn/api/anthropic/v1/models',
    )
    expect(anthropicModelsUrl('https://api.anthropic.com/v1/messages')).toBe(
      'https://api.anthropic.com/v1/models',
    )
    expect(anthropicModelsUrl('https://open.bigmodel.cn/api/anthropic/v1')).toBe(
      'https://open.bigmodel.cn/api/anthropic/v1/models',
    )
  })

  it('maps stop reasons onto the OpenAI wording the loop already branches on', () => {
    expect(anthropicStopReason('tool_use')).toBe('tool_calls')
    expect(anthropicStopReason('max_tokens')).toBe('length')
    expect(anthropicStopReason('end_turn')).toBe('stop')
    expect(anthropicStopReason(null)).toBeNull()
  })
})

function tool(name: string): AgentToolDefinition {
  return {
    name,
    description: 'Read',
    inputSchema: { type: 'object' },
    risk: 'read',
  }
}

describe('anthropic request body', () => {
  it('hoists system, converts tools and folds tool results into one user turn', () => {
    const messages: AgentMessage[] = [
      { role: 'system', content: 'You are Pilot.' },
      { role: 'user', content: 'list the files' },
      {
        role: 'assistant',
        content: '',
        toolCalls: [
          { id: 'call_1', name: 'list_directory', arguments: { path: '.' } },
          { id: 'call_2', name: 'read_file', arguments: { path: 'a.txt' } },
        ],
      },
      { role: 'tool', content: 'a.txt', toolCallId: 'call_1' },
      { role: 'tool', content: 'boom', toolCallId: 'call_2', isError: true },
    ]

    const body = buildAnthropicBody({
      model: 'glm-5.3',
      messages,
      tools: [tool('read_file')],
      maxOutputTokens: 4_096,
      temperature: 1.4,
    })

    expect(body['system']).toBe('You are Pilot.')
    expect(body['stream']).toBe(true)
    expect(body['max_tokens']).toBe(4_096)
    // Anthropic 的 temperature 上限是 1，超过就整请求 400。
    expect(body['temperature']).toBe(1)
    expect(body['stream_options']).toBeUndefined()
    expect((body['tools'] as Array<Record<string, unknown>>)[0]).toMatchObject({
      name: 'read_file',
      input_schema: { type: 'object' },
    })

    const out = body['messages'] as Array<{ role: string; content: Array<Record<string, unknown>> }>
    expect(out.map((message) => message.role)).toEqual(['user', 'assistant', 'user'])
    expect(out[1]?.content[0]).toMatchObject({
      type: 'tool_use',
      id: 'call_1',
      name: 'list_directory',
    })
    expect(out[1]?.content[1]).toMatchObject({ type: 'tool_use', id: 'call_2', name: 'read_file' })
    // 两个工具结果必须并进同一条 user 消息，否则 Anthropic 判定 turn 结构非法。
    expect(out[2]?.content).toEqual([
      { type: 'tool_result', tool_use_id: 'call_1', content: 'a.txt' },
      { type: 'tool_result', tool_use_id: 'call_2', content: 'boom', is_error: true },
    ])
  })

  it('falls back to a usable max_tokens because the field is mandatory there', () => {
    const body = buildAnthropicBody({
      model: 'glm-5.3-flash',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      maxOutputTokens: 0,
    })
    expect(body['max_tokens']).toBe(8192)
    expect(body['tools']).toBeUndefined()
  })
})

describe('anthropic streaming', () => {
  it('posts to /v1/messages with x-api-key and parses thinking, text and tool_use', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url, init })
        return sseResponse([
          'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":13,"output_tokens":0}}}\n\n',
          'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"pondering"}}\n\n',
          'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"call_a","name":"read_file","input":{}}}\n\n',
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"path\\":"}}\n\n',
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"\\"a.txt\\"}"}}\n\n',
          'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"input_tokens":13,"output_tokens":9}}\n\n',
          'event: message_stop\ndata: {"type":"message_stop"}\n\n',
        ])
      }),
    )

    const reasoning: string[] = []
    const response = await client().complete({
      messages: [{ role: 'user', content: 'read a.txt' }],
      tools: [tool('read_file')],
      onReasoningDelta: (delta) => {
        reasoning.push(delta)
      },
    })

    expect(calls[0]?.url).toBe('https://open.bigmodel.cn/api/anthropic/v1/messages')
    const headers = calls[0]?.init.headers as Record<string, string>
    expect(headers['x-api-key']).toBe('test-key')
    expect(headers['anthropic-version']).toBe('2023-06-01')
    expect(headers.Authorization).toBeUndefined()

    expect(reasoning).toEqual(['pondering'])
    expect(response.reasoning).toBe('pondering')
    expect(response.toolCalls).toHaveLength(1)
    expect(response.toolCalls[0]).toMatchObject({
      id: 'call_a',
      name: 'read_file',
      arguments: { path: 'a.txt' },
    })
    expect(response.finishReason).toBe('tool_calls')
    expect(response.usage).toMatchObject({ promptTokens: 13, completionTokens: 9, totalTokens: 22 })
  })

  it('accumulates Anthropic cache buckets without double-counting the final delta', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        sseResponse([
          'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":100,"output_tokens":1,"cache_read_input_tokens":20,"cache_creation_input_tokens":10}}}\n\n',
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\n',
          'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"input_tokens":100,"output_tokens":5,"cache_read_input_tokens":30,"cache_creation_input_tokens":15}}\n\n',
        ]),
      ),
    )
    const response = await new DeepSeekClient({
      apiKey: 'test-key',
      baseUrl: 'https://api.anthropic.com',
      model: 'claude-sonnet-4-5',
      maxOutputTokens: 8_192,
      temperature: 0.2,
    }).complete({ messages: [{ role: 'user', content: 'hi' }], tools: [] })
    expect(response.usage).toEqual({
      promptTokens: 145,
      completionTokens: 5,
      totalTokens: 150,
      cacheHitTokens: 30,
      cacheMissTokens: 100,
      cacheCreationTokens: 15,
    })
  })

  it('accepts cache_creation object totals reported by Anthropic-compatible gateways', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        sseResponse([
          'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":100,"output_tokens":1,"cache_read_input_tokens":20,"cache_creation":{"ephemeral_5m_input_tokens":12,"ephemeral_1h_input_tokens":3}}}}\n\n',
          'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":4}}\n\n',
        ]),
      ),
    )
    const response = await new DeepSeekClient({
      apiKey: 'test-key',
      baseUrl: 'https://api.anthropic.com',
      model: 'claude-sonnet-4-5',
      maxOutputTokens: 8_192,
      temperature: 0.2,
    }).complete({ messages: [{ role: 'user', content: 'hi' }], tools: [] })
    expect(response.usage).toEqual({
      promptTokens: 135,
      completionTokens: 4,
      totalTokens: 139,
      cacheHitTokens: 20,
      cacheMissTokens: 100,
      cacheCreationTokens: 15,
    })
  })

  it('still uses /chat/completions for an ordinary OpenAI-compatible base URL', async () => {
    const calls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        calls.push(url)
        return sseResponse([
          'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n',
          'data: [DONE]\n\n',
        ])
      }),
    )

    const response = await client({ baseUrl: 'https://open.bigmodel.cn/api/paas/v4' }).complete({
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
    })
    expect(calls[0]).toBe('https://open.bigmodel.cn/api/paas/v4/chat/completions')
    expect(response.content).toBe('ok')
  })
})

describe('HTTP 200 that is not a stream', () => {
  it('surfaces the gateway error instead of returning an empty answer', async () => {
    // 智谱网关对不存在的路径回 200 + {"code":500,"msg":"404 NOT_FOUND"}。
    // 这就是「配好了却一直不回复」的真实形态：不修的话这里会得到空内容。
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response('{"code":500,"msg":"404 NOT_FOUND","success":false}', {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
      ),
    )

    await expect(
      client({ baseUrl: 'https://open.bigmodel.cn/api/anthropic' }).complete({
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
      }),
    ).rejects.toThrow(/404 NOT_FOUND/)
  })

  it('accepts a provider that ignores stream:true and returns a whole message', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              type: 'message',
              role: 'assistant',
              content: [
                { type: 'text', text: 'pong' },
                { type: 'tool_use', id: 'call_z', name: 'read_file', input: { path: 'b.txt' } },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
      ),
    )

    const response = await client().complete({
      messages: [{ role: 'user', content: 'ping' }],
      tools: [tool('read_file')],
    })
    expect(response.content).toBe('pong')
    // 非流式回复里的 tool_use 也必须取出来，否则工具调用被静默丢弃。
    expect(response.toolCalls).toEqual([
      { id: 'call_z', name: 'read_file', arguments: { path: 'b.txt' } },
    ])
  })
})

describe('connection test for an anthropic endpoint', () => {
  it('lists models from /v1/models with the anthropic headers', async () => {
    const calls: Array<{ url: string; headers: Record<string, string> }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url, headers: init.headers as Record<string, string> })
        return new Response(JSON.stringify({ data: [{ id: 'glm-5.3' }, { id: 'glm-5.3-flash' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }),
    )

    const result = await testDeepSeekConnection({
      apiKey: 'test-key',
      baseUrl: 'https://open.bigmodel.cn/api/anthropic',
      model: 'glm-5.3',
    })

    expect(result.ok).toBe(true)
    expect(calls[0]?.url).toBe('https://open.bigmodel.cn/api/anthropic/v1/models')
    expect(calls[0]?.headers['x-api-key']).toBe('test-key')
    expect(result.models).toEqual(['glm-5.3', 'glm-5.3-flash'])
  })

  it('refuses to report success when the address returns no model list', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response('{"code":500,"msg":"404 NOT_FOUND","success":false}', {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
      ),
    )

    const result = await testDeepSeekConnection({
      apiKey: 'test-key',
      baseUrl: 'https://open.bigmodel.cn/api/wrong',
      model: 'glm-5.3',
    })
    expect(result.ok).toBe(false)
    expect(result.message).toMatch(/did not return a model list/)
  })
})

describe('anthropic model error propagation', () => {
  it('turns an error event into a ModelError rather than an empty reply', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        sseResponse([
          'event: error\ndata: {"type":"error","error":{"type":"invalid_request_error","message":"max_tokens: required"}}\n\n',
        ]),
      ),
    )

    const error = await client()
      .complete({ messages: [{ role: 'user', content: 'hi' }], tools: [] })
      .catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(ModelError)
    expect((error as ModelError).message).toMatch(/max_tokens: required/)
  })
})
