import { afterEach, describe, expect, it, vi } from 'vitest'
import { DeepSeekClient, ModelError } from '../src/main/agent/model'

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

function client(model = 'glm-5.3'): DeepSeekClient {
  return new DeepSeekClient({
    apiKey: 'test-key',
    baseUrl: 'https://example.test',
    model,
    maxOutputTokens: 8_192,
    temperature: 0.1,
  })
}

describe('model streaming', () => {
  it('parses CRLF-separated SSE events and streams reasoning deltas', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        sseResponse([
          'data: {"choices":[{"delta":{"reasoning_content":"thinking"}}]}\r\n\r\n',
          'data: {"choices":[{"delta":{"content":"{\\"score\\":88}"},"finish_reason":"stop"}]}\r\n\r\n',
          'data: [DONE]\r\n\r\n',
        ]),
      ),
    )
    const reasoning: string[] = []
    const text: string[] = []
    const response = await client().complete({
      messages: [{ role: 'user', content: 'grade this' }],
      tools: [],
      onReasoningDelta: (delta) => {
        reasoning.push(delta)
      },
      onTextDelta: (delta) => {
        text.push(delta)
      },
    })
    expect(reasoning).toEqual(['thinking'])
    expect(text).toEqual(['{"score":88}'])
    expect(response.content).toBe('{"score":88}')
    expect(response.reasoning).toBe('thinking')
  })

  it('reports every arriving chunk as activity even without text or reasoning deltas', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        sseResponse([
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"apply_patch","arguments":"{\\"path\\":"a.txt"}"}}]}}]}\n\n',
          'data: [DONE]\n\n',
        ]),
      ),
    )
    const onTextDelta = vi.fn()
    const onReasoningDelta = vi.fn()
    let activity = 0
    await client().complete({
      messages: [{ role: 'user', content: 'write a file' }],
      tools: [],
      onTextDelta,
      onReasoningDelta,
      onActivity: () => {
        activity += 1
      },
    })
    expect(onTextDelta).not.toHaveBeenCalled()
    expect(onReasoningDelta).not.toHaveBeenCalled()
    // 两个数据块各算一次活动：长工具参数流也要能让静默看守重新计时。
    expect(activity).toBe(2)
  })

  it('accepts the reasoning alias used by some providers', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        sseResponse([
          'data: {"choices":[{"delta":{"reasoning":"pondering"}}]}\n\n',
          'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n',
          'data: [DONE]\n\n',
        ]),
      ),
    )
    const reasoning: string[] = []
    const response = await client('qwen3.8-max').complete({
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      onReasoningDelta: (delta) => {
        reasoning.push(delta)
      },
    })
    expect(reasoning).toEqual(['pondering'])
    expect(response.content).toBe('ok')
  })

  it('reports the latency facts only it can see: first delta, thinking span, attempt count', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        sseResponse([
          'data: {"choices":[{"delta":{"reasoning_content":"pondering"}}]}\n\n',
          'data: {"choices":[{"delta":{"reasoning_content":" more"}}]}\n\n',
          'data: {"choices":[{"delta":{"content":"ok"}}]}\n\n',
          'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
          'data: [DONE]\n\n',
        ]),
      ),
    )
    const response = await client().complete({
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
    })
    // Durations are wall-clock and can be 0 on a fast machine, so only their
    // presence and the derived counts are asserted.
    expect(response.metrics).toBeDefined()
    expect(response.metrics?.firstTokenMs).toBeGreaterThanOrEqual(0)
    expect(response.metrics?.firstTextMs).toBeGreaterThanOrEqual(0)
    expect(response.metrics?.reasoningMs).toBeGreaterThanOrEqual(0)
    expect(response.metrics?.reasoningChars).toBe('pondering more'.length)
    expect(response.metrics?.attempts).toBe(1)
  })

  it('reports no first-token wait when the answer carries no deltas at all', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        sseResponse([
          'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
          'data: [DONE]\n\n',
        ]),
      ),
    )
    const response = await client().complete({
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
    })
    // Absent, not zero: an empty response must not look like an instant one.
    expect(response.metrics?.firstTokenMs).toBeUndefined()
    expect(response.metrics?.reasoningChars).toBe(0)
    expect(response.metrics?.attempts).toBe(1)
  })

  it('records how much had arrived when the stream breaks mid-answer', async () => {
    // Real shape from this machine: `DeepSeek stream failed: terminated` after the
    // answer had already started. The partial counts are the only evidence for
    // deciding whether keeping partial results would pay off, so assert them here.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        const encoder = new TextEncoder()
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                encoder.encode('data: {"choices":[{"delta":{"reasoning_content":"think"}}]}\n\n'),
              )
              controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"half"}}]}\n\n'))
              controller.enqueue(
                encoder.encode(
                  'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"read_file"}}]}}]}\n\n',
                ),
              )
              // Break after the data is already queued so the reader consumes it first.
              setTimeout(() => controller.error(new Error('terminated')), 0)
            },
          }),
          { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
        )
      }),
    )
    const failure = await client()
      .complete({ messages: [{ role: 'user', content: 'hi' }], tools: [] })
      .then(
        () => null,
        (error: unknown) => error,
      )
    expect(failure).toBeInstanceOf(ModelError)
    const modelError = failure as ModelError
    expect(modelError.message).toContain('stream failed: terminated')
    expect(modelError.partial).toEqual({
      textChars: 4,
      reasoningChars: 5,
      toolCalls: 1,
      finishReason: null,
      attempts: 1,
    })
  })

  it('omits temperature for a Kimi model, which accepts only 1', async () => {
    const bodies: Record<string, unknown>[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>)
        return sseResponse(['data: {"choices":[{"delta":{"content":"ok"}}]}\n\n', 'data: [DONE]\n\n'])
      }),
    )
    const kimi = new DeepSeekClient({
      apiKey: 'test-key',
      baseUrl: 'https://api.moonshot.cn/v1',
      model: 'kimi-3.1-pro',
      maxOutputTokens: 8_192,
      temperature: 0.2,
    })
    await kimi.complete({
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      temperature: 0,
    })
    expect(bodies).toHaveLength(1)
    // Absent, not 1: the provider default is what a Kimi request must rely on.
    expect('temperature' in (bodies[0] ?? {})).toBe(false)
  })

  it('sends reasoning_effort only when an explicit level is configured', async () => {
    const bodies: Record<string, unknown>[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>)
        return sseResponse(['data: {"choices":[{"delta":{"content":"ok"}}]}\n\n', 'data: [DONE]\n\n'])
      }),
    )
    const maxed = new DeepSeekClient({
      apiKey: 'test-key',
      baseUrl: 'https://api.deepseek.com',
      model: 'deepseek-v4-pro',
      maxOutputTokens: 8_192,
      temperature: 0.2,
      reasoningEffort: 'max',
    })
    await maxed.complete({ messages: [{ role: 'user', content: 'hi' }], tools: [] })
    const defaulted = new DeepSeekClient({
      apiKey: 'test-key',
      baseUrl: 'https://api.deepseek.com',
      model: 'deepseek-v4-pro',
      maxOutputTokens: 8_192,
      temperature: 0.2,
      reasoningEffort: 'default',
    })
    await defaulted.complete({ messages: [{ role: 'user', content: 'hi' }], tools: [] })
    expect(bodies).toHaveLength(2)
    expect(bodies[0]?.['reasoning_effort']).toBe('max')
    // `default` leaves the field out so the provider's own default (high) applies.
    expect('reasoning_effort' in (bodies[1] ?? {})).toBe(false)
  })

  it('retries without temperature when the provider rejects the value', async () => {
    const bodies: Record<string, unknown>[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>
        bodies.push(body)
        if (bodies.length === 1) {
          return new Response(
            JSON.stringify({
              error: { message: 'invalid temperature: only 1 is allowed for this model' },
            }),
            { status: 400 },
          )
        }
        return sseResponse(['data: {"choices":[{"delta":{"content":"ok"}}]}\n\n', 'data: [DONE]\n\n'])
      }),
    )
    // A model the client cannot identify up front: the retry is what saves it.
    const response = await client('proxy-model-v2').complete({
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
    })
    expect(bodies).toHaveLength(2)
    expect(bodies[0]?.['temperature']).toBe(0.1)
    expect('temperature' in (bodies[1] ?? {})).toBe(false)
    expect(response.content).toBe('ok')
  })
})
