import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildAnthropicBody } from '../src/main/agent/anthropic'
import { DeepSeekClient } from '../src/main/agent/model'
import type { AgentMessage, AgentToolDefinition } from '../src/shared/types'

afterEach(() => {
  vi.unstubAllGlobals()
})

function tool(name: string): AgentToolDefinition {
  return {
    name,
    description: `${name} tool`,
    inputSchema: { type: 'object', properties: {} },
    risk: 'read',
  }
}

function sse(events: string[]): Response {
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

function okStream(): Response {
  return sse([
    'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":100,"output_tokens":1}}}\n\n',
    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\n',
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}\n\n',
    'event: message_stop\ndata: {"type":"message_stop"}\n\n',
  ])
}

function client(): DeepSeekClient {
  return new DeepSeekClient({
    apiKey: 'test-key',
    baseUrl: 'https://open.bigmodel.cn/api/anthropic',
    model: 'glm-5.3-flash',
    maxOutputTokens: 4_096,
    temperature: 0.2,
  })
}

const messages: AgentMessage[] = [
  { role: 'system', content: 'You are Pilot.' },
  { role: 'user', content: 'read a.txt' },
]

describe('prompt caching 请求体', () => {
  it('在 system、最后一个工具、最后一条消息上各放一个 cache_control 断点', () => {
    const body = buildAnthropicBody({
      model: 'glm-5.3-flash',
      messages,
      tools: [tool('read_file'), tool('write_file')],
      maxOutputTokens: 4_096,
      promptCaching: true,
    })
    expect(body['system']).toEqual([
      { type: 'text', text: 'You are Pilot.', cache_control: { type: 'ephemeral' } },
    ])
    const tools = body['tools'] as Array<Record<string, unknown>>
    expect(tools[0]?.['cache_control']).toBeUndefined()
    expect(tools[1]?.['cache_control']).toEqual({ type: 'ephemeral' })
    const sent = body['messages'] as Array<{ content: Array<Record<string, unknown>> }>
    const last = sent[sent.length - 1]!.content
    expect(last[last.length - 1]?.['cache_control']).toEqual({ type: 'ephemeral' })
    const breakpoints =
      1 + tools.filter((item) => item['cache_control']).length + last.filter((item) => item['cache_control']).length
    expect(breakpoints).toBeLessThanOrEqual(4)
  })

  it('不开缓存时不带 cache_control，system 仍是字符串', () => {
    const body = buildAnthropicBody({
      model: 'glm-5.3-flash',
      messages,
      tools: [tool('read_file')],
      maxOutputTokens: 4_096,
    })
    expect(body['system']).toBe('You are Pilot.')
    expect(JSON.stringify(body)).not.toContain('cache_control')
  })
})

describe('DeepSeekClient 的缓存开关', () => {
  it('anthropic 端点默认开启缓存，OpenAI 兼容端点不受影响', async () => {
    const bodies: Array<Record<string, unknown>> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>)
        return okStream()
      }),
    )
    await client().complete({ messages, tools: [tool('read_file')] })
    expect(bodies[0]?.['system']).toEqual([
      { type: 'text', text: 'You are Pilot.', cache_control: { type: 'ephemeral' } },
    ])

    bodies.length = 0
    await new DeepSeekClient({
      apiKey: 'test-key',
      baseUrl: 'https://api.deepseek.com',
      model: 'deepseek-flash',
      maxOutputTokens: 4_096,
      temperature: 0.2,
    }).complete({ messages, tools: [tool('read_file')] })
    expect(JSON.stringify(bodies[0])).not.toContain('cache_control')
  })

  it('网关不认 cache_control 时去掉字段重试，并记住不再带', async () => {
    const bodies: Array<Record<string, unknown>> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>
        bodies.push(body)
        if (JSON.stringify(body).includes('cache_control')) {
          return new Response(
            JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'unknown field cache_control' } }),
            { status: 400, headers: { 'Content-Type': 'application/json' } },
          )
        }
        return okStream()
      }),
    )
    const shared = client()
    const response = await shared.complete({ messages, tools: [tool('read_file')] })
    expect(response.content).toBe('ok')
    expect(bodies).toHaveLength(2)
    expect(JSON.stringify(bodies[0])).toContain('cache_control')
    expect(JSON.stringify(bodies[1])).not.toContain('cache_control')

    await shared.complete({ messages, tools: [tool('read_file')] })
    // 第二次调用直接从第二次请求的形态开始，不再浪费一次 400。
    expect(bodies).toHaveLength(3)
    expect(JSON.stringify(bodies[2])).not.toContain('cache_control')
  })
})
