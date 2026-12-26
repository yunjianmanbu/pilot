import { describe, expect, it } from 'vitest'
import type { AgentMessage, AgentToolDefinition, ToolCall } from '../src/shared/types'
import {
  runAgentLoop,
  type ModelClient,
  type ModelRequest,
  type ModelResponse,
} from '../src/main/agent/loop'
import { parseToolArguments, looksTruncatedJson } from '../src/main/agent/tool-arguments'

// 2026-12-09 江南金租「系统优化02」的一次运行：模型一次写 7 批计划，参数在输出
// 上限处被切成半截 JSON，parseArguments 解析失败，工具只回「items 至少一条」，
// 模型以为自己字段名写错，于是写一份同样超长的参数再试，40 步全部烧在这上面。
// 这里固化修复后的三件事：截断的调用不执行、错误里说明是截断、第二次起强制换写法。

function tool(name: string, risk: AgentToolDefinition['risk']): AgentToolDefinition {
  return {
    name,
    description: name,
    inputSchema: { type: 'object', properties: {} },
    risk,
  }
}

const baseTools = [tool('plan_batches', 'control'), tool('write_file', 'write')]

function response(content: string, toolCalls: ToolCall[] = []): ModelResponse {
  return { content, toolCalls, usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 } }
}

function scripted(responses: ModelResponse[]): ModelClient & { requests: ModelRequest[] } {
  let index = 0
  const client = {
    requests: [] as ModelRequest[],
    async complete(request: ModelRequest): Promise<ModelResponse> {
      client.requests.push(request)
      const next = responses[index]
      index += 1
      return next ?? response('done')
    },
  }
  return client
}

function toolErrors(model: { requests: ModelRequest[] }): string[] {
  const all = model.requests
    .flatMap((request) => request.messages as AgentMessage[])
    .filter((message) => message.role === 'tool')
    .map((message) => String(message.content ?? ''))
    .filter((content) => content.includes('was NOT executed'))
  // 每条工具结果会随历史在后续请求里重复出现，按内容去重才是「发生过几次」。
  return [...new Set(all)]
}

/** 半截 JSON：解析不出来，parseArguments 会把它装进 `_raw`。 */
function truncated(id: string, body: string): ToolCall {
  return { id, name: 'plan_batches', arguments: { _raw: body } }
}

describe('truncated tool arguments', () => {
  it('does not execute a tool whose arguments were cut off, and says why', async () => {
    const model = scripted([
      response('', [truncated('t1', '{"items":[{"title":"第1批' + 'x'.repeat(400))]),
      response('done'),
    ])
    const executed: string[] = []
    const result = await runAgentLoop({
      model,
      messages: [{ role: 'user', content: '继续把剩下的批次做完' }],
      tools: baseTools,
      maxSteps: 6,
      policy: () => 'auto',
      executeTool: async ({ call }) => {
        executed.push(call.id)
        return { ok: true, output: 'ok' }
      },
    })
    expect(executed).toEqual([])
    expect(result.status).toBe('completed')
    const errors = toolErrors(model)
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain('was NOT executed')
    expect(errors[0]).toContain('cut off at its limit')
    // 必须给模型一条能立刻照做的拆小办法，而不是让它再猜一次 schema
    expect(errors[0]).toContain('2-3 batches per call')
    expect(errors[0]).toContain('Do not retry with the same arguments')
  })

  it('escalates on the second truncation of the same tool', async () => {
    const model = scripted([
      response('', [truncated('t1', '{"items":[{"title":"第1批' + 'x'.repeat(300))]),
      response('', [truncated('t2', '{"items":[{"title":"第1批' + 'x'.repeat(900))]),
      response('done'),
    ])
    const executed: string[] = []
    await runAgentLoop({
      model,
      messages: [{ role: 'user', content: '继续把剩下的批次做完' }],
      tools: baseTools,
      maxSteps: 6,
      policy: () => 'auto',
      executeTool: async ({ call }) => {
        executed.push(call.id)
        return { ok: true, output: 'ok' }
      },
    })
    expect(executed).toEqual([])
    const errors = toolErrors(model)
    expect(errors).toHaveLength(2)
    expect(errors[1]).toContain('truncation #2')
    expect(errors[1]).toContain('change the approach')
  })

  it('still executes a call whose arguments parsed fine', async () => {
    const model = scripted([
      response('', [
        {
          id: 'p1',
          name: 'plan_batches',
          arguments: { items: [{ content: '批次一：只改一个文件' }] },
        },
      ]),
      response('done'),
    ])
    const executed: string[] = []
    await runAgentLoop({
      model,
      messages: [{ role: 'user', content: '拆成几批做完' }],
      tools: baseTools,
      maxSteps: 6,
      // 拆成几批属于大任务；小任务软门（loop.ts）不应在这里拦下 parse 成功的调用
      largeFromPrompt: true,
      policy: () => 'auto',
      executeTool: async ({ call }) => {
        executed.push(call.id)
        return { ok: true, output: 'ok' }
      },
    })
    expect(executed).toEqual(['p1'])
  })
})

describe('malformed (not truncated) arguments', () => {
  it('repairs one stray closing bracket but leaves real truncation unparsed', () => {
    // 真实形式（cov10 sku-merge / ledger-reconcile）：最后一个字符串之后多了一个 `}` 或 `)`。
    const strayBrace = '{"command":"node","args":["-e","x()"' + '}' + ']}'
    const strayParen = '{"command":"node","args":["-e","x()"' + ')' + ']}'
    for (const raw of [strayBrace, strayParen]) {
      expect(looksTruncatedJson(raw)).toBe(false)
      expect(parseToolArguments(raw)).toEqual({ command: 'node', args: ['-e', 'x()'] })
    }
    const cut = '{"items":[{"title":"abc'
    expect(looksTruncatedJson(cut)).toBe(true)
    expect(parseToolArguments(cut)).toHaveProperty('_raw')
  })

  it('drops a tail of stray closing brackets after a complete object', () => {
    // 真实形式（cov13 event-replay）：对象已经写完，后面又多了 `}}`。
    const raw = '{"path":"src/order.js","edits":[{"oldText":"a","newText":"b"}]' + '}}'
    expect(looksTruncatedJson(raw)).toBe(false)
    expect(parseToolArguments(raw)).toEqual({
      path: 'src/order.js',
      edits: [{ oldText: 'a', newText: 'b' }],
    })
    // 尾巴不是纯闭括号就不猜：宁可当未解析报错。
    const junk = '{"path":"a.js"} and more'
    expect(parseToolArguments(junk)).toHaveProperty('_raw')
  })
})
