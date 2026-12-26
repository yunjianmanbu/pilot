import { describe, expect, it } from 'vitest'
import type { AgentMessage, AgentToolDefinition, ToolCall } from '../src/shared/types'
import {
  CONTINUE_OUTPUT_PROMPT,
  REASONING_CUTOFF_PROMPT,
  TRUNCATION_RESCUE_PROMPT,
  runAgentLoop,
  type LoopEvent,
  type ModelClient,
  type ModelRequest,
  type ModelResponse,
} from '../src/main/agent/loop'

/**
 * 「只说不做」的回归测试。
 *
 * 现场（epic/reserve-ledger, 2026-12-13 22:38）：模型连续 8 步各输出 8192
 * token、全部是推理、一次工具都没调，续写指令照发三轮后 loop 直接以
 * completed 收尾，隐藏断言 18/19。这里锁定两件事：
 * 1. 续写用尽后必须换成「立刻动手」的提示，而不是静默收尾；
 * 2. 换招限次，不会把死循环换成另一个循环。
 */
const tools: AgentToolDefinition[] = [
  { name: 'read_file', description: 'r', inputSchema: { type: 'object', properties: {} }, risk: 'read' },
  { name: 'apply_patch', description: 'w', inputSchema: { type: 'object', properties: {} }, risk: 'write' },
]

function call(id: string, name: string): ToolCall {
  return { id, name, arguments: {} }
}

function truncated(content: string): ModelResponse {
  return {
    content,
    toolCalls: [],
    usage: { promptTokens: 10, completionTokens: 8192, totalTokens: 8202 },
    finishReason: 'length',
  }
}

function answered(content: string): ModelResponse {
  return {
    content,
    toolCalls: [],
    usage: { promptTokens: 10, completionTokens: 40, totalTokens: 50 },
    finishReason: 'stop',
  }
}

function working(id: string): ModelResponse {
  return {
    content: '',
    toolCalls: [call(id, 'apply_patch')],
    usage: { promptTokens: 10, completionTokens: 30, totalTokens: 40 },
    finishReason: 'tool_calls',
  }
}

function scripted(responses: ModelResponse[]): ModelClient & { requests: ModelRequest[] } {
  let index = 0
  const client = {
    requests: [] as ModelRequest[],
    async complete(request: ModelRequest): Promise<ModelResponse> {
      client.requests.push(request)
      const next = responses[index]
      index += 1
      return next ?? answered('done')
    },
  }
  return client
}

const baseMessages: AgentMessage[] = [{ role: 'user', content: 'migrate the ledger' }]

/**
 * 一条内部提示注入了几次：数「相邻两个请求里这条消息的条数增量」。
 *
 * 直接数「含这条提示的请求数」会把它之后的所有请求都算上，注入一次也会报 6 次。
 */
function timesInjected(requests: ModelRequest[], text: string): number {
  let injected = 0
  let previous = 0
  for (const request of requests) {
    const count = request.messages.filter((message) => message.content === text).length
    if (count > previous) injected += count - previous
    previous = count
  }
  return injected
}

describe('output truncation rescue', () => {
  it('switches from "keep writing" to "call a tool now" when continuations run out', async () => {
    // 3 次续写 + 2 次换招，之后模型仍被截断 → 收尾
    const model = scripted([
      truncated('reasoning part 1'),
      truncated('reasoning part 2'),
      truncated('reasoning part 3'),
      truncated('reasoning part 4'),
      truncated('reasoning part 5'),
      truncated('reasoning part 6'),
    ])
    const events: LoopEvent[] = []
    const result = await runAgentLoop({
      model,
      messages: baseMessages,
      tools,
      policy: () => 'auto',
      emit: (event: LoopEvent) => {
        events.push(event)
      },
      executeTool: async () => ({ ok: true, output: 'patched' }),
    })

    // 续写 3 次、换招 2 次，共 5 条内部提示
    expect(timesInjected(model.requests, CONTINUE_OUTPUT_PROMPT)).toBe(3)
    expect(timesInjected(model.requests, TRUNCATION_RESCUE_PROMPT)).toBe(2)
    expect(result.status).toBe('completed')

    const warns = events.filter(
      (event) => event.type === 'notice' && event.message.includes('没有调用工具'),
    )
    expect(warns).toHaveLength(2)
  })

  it('recovers as soon as the model calls a tool after a rescue', async () => {
    const model = scripted([
      truncated('r1'),
      truncated('r2'),
      truncated('r3'),
      truncated('r4'),
      working('patch-1'),
      answered('done'),
    ])
    const events: LoopEvent[] = []
    const result = await runAgentLoop({
      model,
      messages: baseMessages,
      tools,
      policy: () => 'auto',
      emit: (event: LoopEvent) => {
        events.push(event)
      },
      executeTool: async () => ({ ok: true, output: 'patched' }),
    })

    expect(timesInjected(model.requests, TRUNCATION_RESCUE_PROMPT)).toBe(1)
    // 换招一次就恢复，第二次不该出现
    expect(timesInjected(model.requests, CONTINUE_OUTPUT_PROMPT)).toBe(3)
    expect(result.status).toBe('completed')
    // 换招后继继续跑了工具步，没有在第一次截断后直接收尾
    expect(result.steps).toBeGreaterThanOrEqual(6)
  })

  it('does not spend a rescue on a turn that ended normally', async () => {
    const model = scripted([truncated('r1'), answered('all done')])
    const events: LoopEvent[] = []
    await runAgentLoop({
      model,
      messages: baseMessages,
      tools,
      policy: () => 'auto',
      emit: (event: LoopEvent) => {
        events.push(event)
      },
      executeTool: async () => ({ ok: true, output: 'patched' }),
    })

    expect(timesInjected(model.requests, TRUNCATION_RESCUE_PROMPT)).toBe(0)
    expect(timesInjected(model.requests, CONTINUE_OUTPUT_PROMPT)).toBe(1)
  })

  it('asks for action, not a continuation, when a reasoning-only turn is cut off', async () => {
    // 纯推理轮没有可见文字：思考不回传上下文，发「从断点续写」只会让它把整段分析重来一遍。
    const model = scripted([truncated(''), working('patch-1'), answered('done')])
    const events: LoopEvent[] = []
    const result = await runAgentLoop({
      model,
      messages: baseMessages,
      tools,
      policy: () => 'auto',
      emit: (event: LoopEvent) => {
        events.push(event)
      },
      executeTool: async () => ({ ok: true, output: 'patched' }),
    })

    expect(timesInjected(model.requests, REASONING_CUTOFF_PROMPT)).toBe(1)
    expect(timesInjected(model.requests, CONTINUE_OUTPUT_PROMPT)).toBe(0)
    expect(result.status).toBe('completed')
    expect(result.steps).toBeGreaterThanOrEqual(3)
  })
})
