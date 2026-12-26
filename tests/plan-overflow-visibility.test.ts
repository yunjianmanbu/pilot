import { describe, expect, it } from 'vitest'
import type { AgentMessage, AgentToolDefinition, ToolCall } from '../src/shared/types'
import {
  runAgentLoop,
  type ModelClient,
  type ModelRequest,
  type ModelResponse,
} from '../src/main/agent/loop'
import { PLAN_ITEM_LIMIT } from '../src/shared/plan-limits'

// 条目上限截断的闭环：截断发生在 `parsePlanItems` 内部（守卫与工具层共用），
// 于是「提交 15 条、只留 12 条」在守卫眼里是一次完全正常的提交——`repair.dropped`
// 恒为 0，`removalPending` 也是空的，工具层拿到的已经是切好的列表。真实会话里
// 模型的第 13 条及其后条目就这样从未进过面板，也没人告诉它。
//
// 这里固化四件事：超限会提醒模型、正好满额不误报、没超不打扰、提醒落在工具结果
// 之后（消息顺序合法）。必须经由 runAgentLoop 断言：直接调 runPlanTool 或在守卫
// 内部断言都会变绿，而线上那句话一次都不会出现。
function tool(name: string, risk: AgentToolDefinition['risk']): AgentToolDefinition {
  return { name, description: name, inputSchema: { type: 'object', properties: {} }, risk }
}

const tools = [tool('read_file', 'read'), tool('update_plan', 'control')]

function call(id: string, name: string, args: Record<string, unknown> = {}): ToolCall {
  return { id, name, arguments: args }
}

function response(content: string, toolCalls: ToolCall[] = []): ModelResponse {
  return { content, toolCalls, usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 } }
}

function scripted(responses: ModelResponse[]): ModelClient & { requests: ModelRequest[] } {
  let index = 0
  const client = {
    requests: [] as ModelRequest[],
    async complete(request: ModelRequest): Promise<ModelResponse> {
      // 快照，不存引用：循环复用同一个 messages 数组，存引用会让早先的请求
      // 在断言时已经带上后面几步的消息。
      client.requests.push({
        ...request,
        messages: request.messages.map((message) => ({ ...message })),
      })
      const next = responses[index]
      index += 1
      return next ?? response('done')
    },
  }
  return client
}

function messagesText(request: ModelRequest | undefined): string {
  if (!request) return ''
  return (request.messages as AgentMessage[]).map((message) => message.content).join('\n')
}

const GOAL = '把整个项目的页面分批落到真实实现上'

function plan(id: string, count: number): ToolCall {
  return call(id, 'update_plan', {
    goal: GOAL,
    items: Array.from({ length: count }, (_, index) => ({
      text: `第 ${index + 1} 步的具体动作`,
      status: index === 0 ? 'in_progress' : 'pending',
    })),
  })
}

async function run(script: ModelResponse[]): Promise<{ requests: ModelRequest[]; status: string }> {
  const model = scripted(script)
  const result = await runAgentLoop({
    model,
    messages: [{ role: 'user', content: '把整个项目落地' }],
    tools,
    maxSteps: 10,
    policy: () => 'auto',
    executeTool: async () => ({ ok: true, output: 'ok' }),
  })
  return { requests: model.requests, status: result.status }
}

describe('plan item limit notice', () => {
  it('tells the model that items past the cap never reached the panel', async () => {
    const over = PLAN_ITEM_LIMIT + 3
    const { requests, status } = await run([response('', [plan('p1', over)]), response('done')])

    expect(status).toBe('completed')
    // 提交当步之前没有提示，提示出现在看了这次提交之后的那一次请求里
    expect(messagesText(requests[0])).not.toContain('[计划条数上限]')
    const after = messagesText(requests[1])
    expect(after).toContain('[计划条数上限]')
    expect(after).toContain(`提交了 ${over} 条`)
    expect(after).toContain(`末尾 3 条`)
  })

  it('stays quiet when the submission fits inside the cap', async () => {
    const { requests } = await run([response('', [plan('p1', 5)]), response('done')])
    expect(messagesText(requests[1])).not.toContain('[计划条数上限]')
  })

  it('stays quiet at exactly the cap, so a full plan is not read as truncation', async () => {
    const { requests } = await run([
      response('', [plan('p1', PLAN_ITEM_LIMIT)]),
      response('done'),
    ])
    expect(messagesText(requests[1])).not.toContain('[计划条数上限]')
  })

  it('keeps the notice after the tool result so the transcript stays well ordered', async () => {
    const { requests } = await run([
      response('', [plan('p1', PLAN_ITEM_LIMIT + 2)]),
      response('done'),
    ])
    const messages = requests[1]?.messages as AgentMessage[]
    const index = messages.findIndex((message) => message.content.includes('[计划条数上限]'))
    expect(index).toBeGreaterThan(0)
    // 提醒现在贴在这次 update_plan 的工具结果末尾，而不是另起一条 user 消息。
    expect(messages[index]?.role).toBe('tool')
  })
})
