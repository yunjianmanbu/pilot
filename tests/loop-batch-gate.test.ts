import { describe, expect, it } from 'vitest'
import type { AgentMessage, AgentToolDefinition, ToolCall } from '../src/shared/types'
import {
  runAgentLoop,
  type ModelClient,
  type ModelRequest,
  type ModelResponse,
} from '../src/main/agent/loop'

// 两道门都是「软门」：每轮最多拦一次，把理由作为工具结果回给模型，由它自己修正
// 下一次提交。测试固化的是三件事：拦得住、只拦一次、没有该工具时不出现。
function tool(name: string, risk: AgentToolDefinition['risk']): AgentToolDefinition {
  return {
    name,
    description: name,
    inputSchema: { type: 'object', properties: {} },
    risk,
  }
}

const baseTools = [
  tool('read_file', 'read'),
  tool('write_file', 'write'),
  tool('run_command', 'exec'),
  tool('update_plan', 'control'),
  tool('plan_batches', 'control'),
]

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
      client.requests.push(request)
      const next = responses[index]
      index += 1
      return next ?? response('done')
    },
  }
  return client
}

function promptsSent(model: { requests: ModelRequest[] }): string {
  return model.requests
    .flatMap((request) => request.messages as AgentMessage[])
    .map((message) => message.content)
    .join('\n')
}

const write = (id: string): ToolCall => call(id, 'write_file', { path: 'src/a.ts', content: 'x' })

describe('batch gate', () => {
  it('blocks the first write of a whole-project request until plan_batches runs', async () => {
    const model = scripted([
      response('', [write('w1')]),
      response('', [call('b1', 'plan_batches', { items: [{ content: '批次一：建表' }] })]),
      response('', [write('w2')]),
      response('done'),
    ])
    const executed: string[] = []
    const result = await runAgentLoop({
      model,
      messages: [{ role: 'user', content: '请根据最新原型落地整个项目并本地启动我看下效果' }],
      tools: baseTools,
      maxSteps: 12,
      largeFromPrompt: true,
      batchToolName: 'plan_batches',
      policy: () => 'auto',
      executeTool: async ({ call: current }) => {
        executed.push(current.id)
        return { ok: true, output: 'ok' }
      },
    })
    expect(result.status).toBe('completed')
    // w1 被挡下没有执行，b1 建计划，w2 放行
    expect(executed).toEqual(['b1', 'w2'])
  })

  it('stays silent when no batch plan was saved but the request is small', async () => {
    const model = scripted([response('', [write('w1')]), response('done')])
    const executed: string[] = []
    await runAgentLoop({
      model,
      messages: [{ role: 'user', content: '把标题改成蓝色' }],
      tools: baseTools,
      maxSteps: 8,
      largeFromPrompt: false,
      batchToolName: 'plan_batches',
      policy: () => 'auto',
      executeTool: async ({ call: current }) => {
        executed.push(current.id)
        return { ok: true, output: 'ok' }
      },
    })
    expect(executed).toEqual(['w1'])
  })

  it('does not block writes when the task count is large but the prompt is not a whole-project request', async () => {
    // 长任务对比：event-replay（约 5 个独立任务）、refund-audit（约 9 个）各被
    // 「任务数 ≥ 5」这一支拦掉一次正常写文件，模型都没建批次计划，只多花 1 步。
    const model = scripted([response('', [write('w1')]), response('done')])
    const executed: string[] = []
    const result = await runAgentLoop({
      model,
      messages: [{ role: 'user', content: '实现 allocate / reconcile / settle 并补测试' }],
      tools: baseTools,
      maxSteps: 8,
      largeFromPrompt: false,
      substantiveTasks: 9,
      batchToolName: 'plan_batches',
      policy: () => 'auto',
      executeTool: async ({ call: current }) => {
        executed.push(current.id)
        return { ok: true, output: 'ok' }
      },
    })
    expect(result.status).toBe('completed')
    expect(executed).toEqual(['w1'])
  })

  it('does not block the ninth write for having changed eight files', async () => {
    const model = scripted([
      ...Array.from({ length: 9 }, (_, index) =>
        response('', [call(`w${index + 1}`, 'write_file', { path: `src/f${index + 1}.ts`, content: 'x' })]),
      ),
      response('done'),
    ])
    const executed: string[] = []
    const result = await runAgentLoop({
      model,
      messages: [{ role: 'user', content: '把这 9 个文件都改好' }],
      tools: baseTools,
      maxSteps: 14,
      largeFromPrompt: false,
      batchToolName: 'plan_batches',
      policy: () => 'auto',
      executeTool: async ({ call: current }) => {
        executed.push(current.id)
        return { ok: true, output: 'ok' }
      },
    })
    expect(result.status).toBe('completed')
    expect(executed).toHaveLength(9)
  })

  it('小任务新建分批计划：第一次被软门拦下并指向 update_plan，原样重试放行', async () => {
    const items = [{ content: '改标题' }, { content: '调整颜色' }]
    const model = scripted([
      response('', [call('b1', 'plan_batches', { items })]),
      response('', [call('b2', 'plan_batches', { items })]),
      response('done'),
    ])
    const executed: string[] = []
    await runAgentLoop({
      model,
      messages: [{ role: 'user', content: '把标题改成蓝色' }],
      tools: baseTools,
      maxSteps: 8,
      largeFromPrompt: false,
      batchToolName: 'plan_batches',
      policy: () => 'auto',
      executeTool: async ({ call: current }) => {
        executed.push(current.id)
        return { ok: true, output: 'ok' }
      },
    })
    // b1 被拦下（没执行），b2 原样重试才放行；理由里要指向 update_plan
    expect(executed).toEqual(['b2'])
    expect(promptsSent(model)).toContain('update_plan')
  })

  it('append 往已有计划补批次不受小任务软门限制', async () => {
    const model = scripted([
      response('', [call('b1', 'plan_batches', { items: [{ content: '补一批' }], append: true })]),
      response('done'),
    ])
    const executed: string[] = []
    await runAgentLoop({
      model,
      messages: [{ role: 'user', content: '把标题改成蓝色' }],
      tools: baseTools,
      maxSteps: 8,
      largeFromPrompt: false,
      batchToolName: 'plan_batches',
      policy: () => 'auto',
      executeTool: async ({ call: current }) => {
        executed.push(current.id)
        return { ok: true, output: 'ok' }
      },
    })
    expect(executed).toEqual(['b1'])
  })

  it('does not gate when the tool is not offered', async () => {
    const model = scripted([response('', [write('w1')]), response('done')])
    const executed: string[] = []
    await runAgentLoop({
      model,
      messages: [{ role: 'user', content: '请根据最新原型落地整个项目' }],
      tools: baseTools.filter((entry) => entry.name !== 'plan_batches'),
      maxSteps: 8,
      largeFromPrompt: true,
      policy: () => 'auto',
      executeTool: async ({ call: current }) => {
        executed.push(current.id)
        return { ok: true, output: 'ok' }
      },
    })
    expect(executed).toEqual(['w1'])
  })

  it('lets the run through when a batch plan already exists', async () => {
    const model = scripted([response('', [write('w1')]), response('done')])
    const executed: string[] = []
    await runAgentLoop({
      model,
      messages: [{ role: 'user', content: '请根据最新原型落地整个项目' }],
      tools: baseTools,
      maxSteps: 8,
      largeFromPrompt: true,
      hasBatchPlan: true,
      batchToolName: 'plan_batches',
      policy: () => 'auto',
      executeTool: async ({ call: current }) => {
        executed.push(current.id)
        return { ok: true, output: 'ok' }
      },
    })
    expect(executed).toEqual(['w1'])
  })

  it('gates at most once per run', async () => {
    const model = scripted([
      response('', [write('w1')]),
      // 没建分批计划就再写：第二次不再拦，避免把整轮卡死
      response('', [write('w2')]),
      response('done'),
    ])
    const executed: string[] = []
    await runAgentLoop({
      model,
      messages: [{ role: 'user', content: '请根据最新原型落地整个项目' }],
      tools: baseTools,
      maxSteps: 8,
      largeFromPrompt: true,
      batchToolName: 'plan_batches',
      policy: () => 'auto',
      executeTool: async ({ call: current }) => {
        executed.push(current.id)
        return { ok: true, output: 'ok' }
      },
    })
    expect(executed).toEqual(['w2'])
  })

  it('tells the model to split the work in the prompt', async () => {
    const model = scripted([response('', [call('b1', 'plan_batches', { items: [{ content: 'x' }] })]), response('done')])
    await runAgentLoop({
      model,
      messages: [{ role: 'user', content: '请根据最新原型落地整个项目' }],
      tools: baseTools,
      maxSteps: 8,
      largeFromPrompt: true,
      batchToolName: 'plan_batches',
      policy: () => 'auto',
      executeTool: async () => ({ ok: true, output: 'ok' }),
    })
    expect(promptsSent(model)).toContain('plan_batches')
  })
})

describe('plan guard inside the loop', () => {
  const fullPlan = {
    goal: '把原型整个项目的页面分批落到真实实现上',
    items: [
      { text: '搭数据库表', status: 'done' },
      { text: '实现登录', status: 'done' },
      { text: '实现客户管理', status: 'in_progress' },
      { text: '实现合同管理', status: 'pending' },
    ],
  }

  it('repairs a later plan that hands back finished work instead of rejecting it', async () => {
    const model = scripted([
      response('', [call('p1', 'update_plan', fullPlan)]),
      response('', [
        call('p2', 'update_plan', {
          goal: fullPlan.goal,
          items: [
            { text: '搭数据库表', status: 'pending' },
            { text: '实现登录', status: 'pending' },
            { text: '实现客户管理', status: 'in_progress' },
            { text: '实现合同管理', status: 'pending' },
          ],
        }),
      ]),
      response('done'),
    ])
    const executed: string[] = []
    const seen: Record<string, unknown>[] = []
    const result = await runAgentLoop({
      model,
      messages: [{ role: 'user', content: '把原型整个项目落地' }],
      tools: baseTools,
      maxSteps: 10,
      policy: () => 'auto',
      executeTool: async ({ call: current }) => {
        executed.push(current.id)
        seen.push(current.arguments)
        return { ok: true, output: 'ok' }
      },
    })
    // 不再拒绝：代码把退回 pending 的两条改回 done，提交照常落库。
    expect(result.status).toBe('completed')
    expect(executed).toEqual(['p1', 'p2'])
    const items = seen[1]!['items'] as { text: string; status: string }[]
    expect(items.find((item) => item.text === '搭数据库表')?.status).toBe('done')
    expect(items.find((item) => item.text === '实现登录')?.status).toBe('done')
  })

  it('rejects rewriting the goal into a visual-only target', async () => {
    const model = scripted([
      response('', [call('p1', 'update_plan', fullPlan)]),
      response('', [call('p2', 'update_plan', { goal: '把内容页视觉改成原型 v6 视觉', items: fullPlan.items })]),
      response('done'),
    ])
    const executed: string[] = []
    await runAgentLoop({
      model,
      messages: [{ role: 'user', content: '把原型整个项目落地' }],
      tools: baseTools,
      maxSteps: 10,
      policy: () => 'auto',
      executeTool: async ({ call: current }) => {
        executed.push(current.id)
        return { ok: true, output: 'ok' }
      },
    })
    expect(executed).toEqual(['p1'])
  })

  it('accepts a plan that only adds an item', async () => {
    const model = scripted([
      response('', [call('p1', 'update_plan', fullPlan)]),
      response('', [
        call('p2', 'update_plan', {
          goal: fullPlan.goal,
          items: [...fullPlan.items, { text: '实现报表', status: 'pending' }],
        }),
      ]),
      response('done'),
    ])
    const executed: string[] = []
    await runAgentLoop({
      model,
      messages: [{ role: 'user', content: '把原型整个项目落地' }],
      tools: baseTools,
      maxSteps: 10,
      policy: () => 'auto',
      executeTool: async ({ call: current }) => {
        executed.push(current.id)
        return { ok: true, output: 'ok' }
      },
    })
    expect(executed).toEqual(['p1', 'p2'])
  })

  // 真实卡死现场：完成的工作没写进面板，模型只改状态、条目改得自己都不记得原文，
  // 连续被拒后放弃。跨轮基线在这里用 planState 模拟落库的上一版计划。
  it('restores the persisted plan items the model forgot to carry over', async () => {
    const model = scripted([
      response('', [
        call('p1', 'update_plan', {
          goal: fullPlan.goal,
          items: [{ text: '实现客户管理', status: 'in_progress' }],
        }),
      ]),
      response('done'),
    ])
    const executed: string[] = []
    const seen: Record<string, unknown>[] = []
    await runAgentLoop({
      model,
      messages: [{ role: 'user', content: '继续' }],
      tools: baseTools,
      maxSteps: 10,
      policy: () => 'auto',
      planState: {
        goal: fullPlan.goal,
        // 落库的这两条已完成，模型这轮一条都没带回来（上下文压缩后它手里没有原文）。
        items: [
          { text: '搭数据库表', status: 'done' },
          { text: '实现登录', status: 'done' },
        ],
      },
      executeTool: async ({ call: current }) => {
        executed.push(current.id)
        seen.push(current.arguments)
        return { ok: true, output: 'ok' }
      },
    })
    // 放行，但两条已完成条目按原文补回，不再耗步数去猜原文。
    expect(executed).toEqual(['p1'])
    const items = seen[0]!['items'] as { text: string; status: string }[]
    expect(items.filter((item) => item.status === 'done').map((item) => item.text)).toEqual([
      '搭数据库表',
      '实现登录',
    ])
  })

  it('lets a goal rewrite through after repeated rejections so the run is not stuck', async () => {
    // 目前只剩 goal 规模限定这一个拒绝点；连续被拒到上限就放行，避免整轮死在同一个改写上。
    const bad = {
      goal: '把内容页视觉改成原型 v6 视觉',
      items: [
        { text: '实现客户管理', status: 'in_progress' },
        { text: '实现合同管理', status: 'pending' },
        { text: '实现报表', status: 'pending' },
      ],
    }
    const model = scripted([
      response('', [call('p1', 'update_plan', bad)]),
      response('', [call('p2', 'update_plan', bad)]),
      response('', [call('p3', 'update_plan', bad)]),
      response('', [call('p4', 'update_plan', bad)]),
      response('done'),
    ])
    const executed: string[] = []
    await runAgentLoop({
      model,
      messages: [{ role: 'user', content: '继续' }],
      tools: baseTools,
      maxSteps: 12,
      policy: () => 'auto',
      planState: {
        goal: fullPlan.goal,
        items: [
          { text: '实现客户管理', status: 'in_progress' },
          { text: '实现合同管理', status: 'pending' },
          { text: '实现报表', status: 'pending' },
        ],
      },
      executeTool: async ({ call: current }) => {
        executed.push(current.id)
        return { ok: true, output: 'ok' }
      },
    })
    // 前三次被拒、第四次放行：既拦住了目标收窄，又不会把整轮耗在同一个改写上。
    expect(executed).toEqual(['p4'])
  })
})
