import { describe, expect, it } from 'vitest'
import type { AgentMessage, AgentToolDefinition, ToolCall } from '../src/shared/types'
import {
  runAgentLoop,
  type ModelClient,
  type ModelRequest,
  type ModelResponse,
} from '../src/main/agent/loop'

// 计划条目被砍掉的闭环：`removedPending` 原先只进用户通知，模型自己看不到这一版
// 计划少了什么，于是「把剩下的活砍掉」在模型侧完全静默。这里固化三件事：砍了会
// 提醒模型、没砍不乱提醒、提醒在工具结果之后进对话（消息顺序合法）。
function tool(name: string, risk: AgentToolDefinition['risk']): AgentToolDefinition {
  return {
    name,
    description: name,
    inputSchema: { type: 'object', properties: {} },
    risk,
  }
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

function plan(id: string, items: { text: string; status: string }[]): ToolCall {
  return call(id, 'update_plan', { goal: GOAL, items })
}

const firstPlan = plan('p1', [
  { text: '搭数据库表', status: 'done' },
  { text: '实现登录', status: 'done' },
  { text: '实现客户管理', status: 'pending' },
  { text: '实现合同管理', status: 'pending' },
])

async function run(script: ModelResponse[]): Promise<{
  requests: ModelRequest[]
  status: string
}> {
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

describe('plan gap notice', () => {
  it('tells the model which untouched items a plan rewrite dropped', async () => {
    const { requests, status } = await run([
      response('', [firstPlan]),
      // 换批次重写计划：两条未开始条目消失。新批次全部 done，这样本轮没有
      // open 条目，不会额外插入分项收口请求，三步就结束（本用例只测计划缺口）。
      response('', [
        plan('p2', [
          { text: '搭数据库表', status: 'done' },
          { text: '实现登录', status: 'done' },
          { text: '实现报表', status: 'done' },
        ]),
      ]),
      response('done'),
    ])

    expect(status).toBe('completed')
    expect(requests).toHaveLength(3)
    // 第一次提交之前没有基线，不该出现缺口提醒
    expect(messagesText(requests[1])).not.toContain('[计划缺口]')
    const after = messagesText(requests[2])
    expect(after).toContain('[计划缺口]')
    expect(after).toContain('实现客户管理')
    expect(after).toContain('实现合同管理')
    expect(after).toContain('已放弃')
  })

  it('stays quiet when the rewrite keeps every untouched item', async () => {
    const { requests, status } = await run([
      response('', [firstPlan]),
      response('', [
        plan('p2', [
          { text: '搭数据库表', status: 'done' },
          { text: '实现登录', status: 'done' },
          { text: '实现客户管理', status: 'in_progress' },
          { text: '实现合同管理', status: 'pending' },
        ]),
      ]),
      response('done'),
    ])

    expect(status).toBe('completed')
    expect(messagesText(requests[2])).not.toContain('[计划缺口]')
  })

  it('keeps the message after the tool result so the transcript stays well ordered', async () => {
    const { requests } = await run([
      response('', [firstPlan]),
      response('', [plan('p2', [{ text: '搭数据库表', status: 'done' }])]),
      response('done'),
    ])

    const messages = requests[2]?.messages as AgentMessage[]
    const gapIndex = messages.findIndex((message) => message.content.includes('[计划缺口]'))
    expect(gapIndex).toBeGreaterThan(0)
    // 缺口提醒贴在这次 update_plan 的工具结果上（pushNote），而工具结果紧跟在调用之后：
    // 提醒只可能出现在结果里或结果之后，不能插在调用与结果之间。
    expect(messages[gapIndex]?.role).toBe('tool')
  })
})
