import { describe, expect, it } from 'vitest'
import type { AgentMessage, AgentToolDefinition, ToolCall } from '../src/shared/types'
import {
  runAgentLoop,
  type LoopEvent,
  type ModelClient,
  type ModelRequest,
  type ModelResponse,
} from '../src/main/agent/loop'
import { MAX_VERIFICATION_REMINDERS, type StepBudget } from '../src/shared/step-budget'

function tool(name: string, risk: AgentToolDefinition['risk']): AgentToolDefinition {
  return { name, description: name, inputSchema: { type: 'object', properties: {} }, risk }
}

const tools = [tool('read_file', 'read'), tool('update_plan', 'control'), tool('apply_patch', 'write')]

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

function budget(overrides: Partial<StepBudget> = {}): StepBudget {
  return {
    initial: 2,
    ceiling: 6,
    extension: 2,
    stallAfter: 0,
    taskCount: 1,
    ...overrides,
  }
}

describe('run loop dynamic step budget', () => {
  it('extends the allowance past the initial budget while evidence keeps arriving', async () => {
    const steps = ['a', 'b', 'c', 'd', 'e']
    const model = scripted([
      ...steps.map((path) => response('', [call(`c-${path}`, 'read_file', { path })])),
      response('all read'),
    ])
    const events: LoopEvent[] = []
    const result = await runAgentLoop({
      model,
      messages: [{ role: 'user', content: 'inspect five files' }],
      tools,
      maxSteps: 2,
      stepBudget: budget({ initial: 2, ceiling: 6, extension: 2, stallAfter: 0 }),
      verificationGate: false,
      policy: () => 'auto',
      emit: (event: LoopEvent) => {
        events.push(event)
      },
      executeTool: async (execution) => ({
        ok: true,
        output: `content of ${String(execution.call.arguments['path'])}`,
      }),
    })

    expect(result.status).toBe('completed')
    expect(result.steps).toBe(6)
    const extensions = events.filter(
      (event) => event.type === 'notice' && event.message.includes('步数预算自动延展'),
    )
    expect(extensions.length).toBeGreaterThanOrEqual(2)
    // 内部进度提示：带 desktopOnly，手机端不弹（companion publish 按它过滤）。
    for (const event of extensions) {
      expect(event.type === 'notice' && event.desktopOnly).toBe(true)
    }
  })

  it('extends the allowance when the step before the cap repeats itself', async () => {
    // `update_plan` or a re-run of the same verification command has an identical
    // signature, but it is not a reason to end the run one step short.
    const model = scripted([
      response('', [call('r1', 'read_file', { path: 'same' })]),
      response('', [call('r2', 'read_file', { path: 'same' })]),
      response('', [call('r3', 'update_plan', { items: [] })]),
      response('all read'),
    ])
    const events: LoopEvent[] = []
    const result = await runAgentLoop({
      model,
      messages: [{ role: 'user', content: 'read one file twice, then plan' }],
      tools,
      maxSteps: 3,
      stepBudget: budget({ initial: 3, ceiling: 9, extension: 3, stallAfter: 4 }),
      verificationGate: false,
      policy: () => 'auto',
      emit: (event: LoopEvent) => {
        events.push(event)
      },
      executeTool: async (execution) => ({
        ok: true,
        output: execution.call.name === 'update_plan' ? 'plan updated' : 'unchanged content',
      }),
    })

    expect(result.status).toBe('completed')
    expect(result.steps).toBe(4)
    const extensions = events.filter(
      (event) => event.type === 'notice' && event.message.includes('步数预算自动延展'),
    )
    expect(extensions.length).toBeGreaterThan(0)
  })

  it('nudges the model after a long stretch of reads without any write', async () => {
    // 只读不写是漂移的主形态：stall 判据看不到它（每读一个新文件都算进展），
    // 所以延展提示里必须把「你多久没动手了」回显给模型。
    const model = scripted([
      ...Array.from({ length: 9 }, (_, index) =>
        response('', [call(`r-${index}`, 'read_file', { path: `file-${index}.ts` })]),
      ),
      response('all read'),
    ])
    const requests: ModelRequest[] = []
    const observed: ModelClient = {
      async complete(request: ModelRequest): Promise<ModelResponse> {
        requests.push(request)
        return model.complete(request)
      },
    }
    const result = await runAgentLoop({
      model: observed,
      messages: [{ role: 'user', content: 'inspect nine files' }],
      tools,
      maxSteps: 4,
      stepBudget: budget({ initial: 4, ceiling: 20, extension: 2, stallAfter: 0 }),
      verificationGate: false,
      policy: () => 'auto',
      emit: () => {},
      executeTool: async (execution) => ({
        ok: true,
        output: `content of ${String(execution.call.arguments['path'])}`,
      }),
    })

    // 漂移不扣额度、不提前收尾：只读到底仍然把 9 个文件读完（第 10 步收束）。
    expect(result.status).toBe('completed')
    expect(result.steps).toBe(10)
    const nudged = requests.some((request) =>
      request.messages.some(
        (message) => typeof message.content === 'string' && message.content.includes('[进度自检]'),
      ),
    )
    expect(nudged).toBe(true)
  })

  it('does not nudge a run that writes before the threshold', async () => {
    // 延展已经发生（drift 为 0），就不该弹「你多久没动手了」。
    const model = scripted([
      response('', [call('r-0', 'read_file', { path: 'a.ts' })]),
      response('', [call('r-1', 'read_file', { path: 'b.ts' })]),
      response('', [call('w-0', 'apply_patch', { path: 'a.ts' })]),
      response('done'),
    ])
    const requests: ModelRequest[] = []
    const events: LoopEvent[] = []
    const observed: ModelClient = {
      async complete(request: ModelRequest): Promise<ModelResponse> {
        requests.push(request)
        return model.complete(request)
      },
    }
    const result = await runAgentLoop({
      model: observed,
      messages: [{ role: 'user', content: 'read, then patch' }],
      tools,
      maxSteps: 4,
      stepBudget: budget({ initial: 4, ceiling: 20, extension: 2, stallAfter: 0 }),
      verificationGate: false,
      policy: () => 'auto',
      emit: (event: LoopEvent) => {
        events.push(event)
      },
      executeTool: async (execution) => ({
        ok: true,
        output: `result of ${execution.call.name}`,
      }),
    })

    expect(result.status).toBe('completed')
    // 延展确实发生了，但没有伴随任何自检提示。
    expect(
      events.filter(
        (event) => event.type === 'notice' && event.message.includes('步数预算自动延展'),
      ).length,
    ).toBeGreaterThan(0)
    expect(
      requests.some((request) =>
        request.messages.some(
          (message) => typeof message.content === 'string' && message.content.includes('[进度自检]'),
        ),
      ),
    ).toBe(false)
  })

  it('does not count a step without tools as a stall step', async () => {
    // An empty response is continued with a new request; no tool ran, so there is
    // no evidence either way. Counting it as "no new evidence" made a truncated
    // answer look like the run was spinning.
    const model = scripted([
      response('', [call('a', 'read_file', { path: 'x' })]),
      response(''),
      response('finished'),
    ])
    const events: LoopEvent[] = []
    const result = await runAgentLoop({
      model,
      messages: [{ role: 'user', content: 'read one file' }],
      tools,
      maxSteps: 4,
      stepBudget: budget({ initial: 4, ceiling: 8, extension: 2, stallAfter: 1 }),
      verificationGate: false,
      policy: () => 'auto',
      emit: (event: LoopEvent) => {
        events.push(event)
      },
      executeTool: async () => ({ ok: true, output: 'content' }),
    })

    expect(result.status).toBe('completed')
    const stallNotice = events.find(
      (event) => event.type === 'notice' && event.message.includes('没有新证据'),
    )
    expect(stallNotice).toBeUndefined()
  })

  it('asks for a close-out before the ceiling when it can no longer extend', async () => {
    const model = scripted([
      response('', [call('a', 'read_file', { path: 'x' })]),
      response('', [call('b', 'read_file', { path: 'y' })]),
      response('', [call('c', 'read_file', { path: 'z' })]),
      response('done'),
    ])
    const events: LoopEvent[] = []
    const result = await runAgentLoop({
      model,
      messages: [{ role: 'user', content: 'read three files' }],
      tools,
      maxSteps: 2,
      stepBudget: budget({ initial: 2, ceiling: 4, extension: 2, stallAfter: 0 }),
      budgetWrapUp: true,
      verificationGate: false,
      policy: () => 'auto',
      emit: (event: LoopEvent) => {
        events.push(event)
      },
      executeTool: async (execution) => ({ ok: true, output: `content ${String(execution.call.id)}` }),
    })

    expect(result.status).toBe('completed')
    expect(result.steps).toBe(4)
    const told = model.requests.some((request: ModelRequest) =>
      request.messages.some(
        (message: AgentMessage) =>
          typeof message.content === 'string' && message.content.includes('[步数预算]'),
      ),
    )
    expect(told).toBe(true)
  })

  it('stops before the ceiling once the run repeats itself', async () => {
    const model = scripted([
      response('', [call('c1', 'read_file', { path: 'same' })]),
      response('', [call('c2', 'read_file', { path: 'same' })]),
      response('', [call('c3', 'read_file', { path: 'same' })]),
      response('stalled out'),
    ])
    const events: LoopEvent[] = []
    const result = await runAgentLoop({
      model,
      messages: [{ role: 'user', content: 'read the same file over and over' }],
      tools,
      maxSteps: 4,
      stepBudget: budget({ initial: 6, ceiling: 12, extension: 2, stallAfter: 2 }),
      verificationGate: false,
      policy: () => 'auto',
      emit: (event: LoopEvent) => {
        events.push(event)
      },
      executeTool: async () => ({ ok: true, output: 'unchanged content' }),
    })

    expect(result.status).toBe('completed')
    expect(result.steps).toBeLessThan(5)
    const stallNotice = events.find(
      (event) => event.type === 'notice' && event.message.includes('没有新证据'),
    )
    expect(stallNotice).toBeDefined()
    const told = model.requests.some((request: ModelRequest) =>
      request.messages.some(
        (message: AgentMessage) =>
          typeof message.content === 'string' && message.content.includes('[停滞检测]'),
      ),
    )
    expect(told).toBe(true)
  })

  it('asks a multi-task instruction to work one item at a time', async () => {
    const model = scripted([response('done')])
    await runAgentLoop({
      model,
      messages: [{ role: 'user', content: '1、做 A\n2、做 B\n3、做 C' }],
      tools,
      maxSteps: 10,
      stepBudget: budget({ initial: 10, ceiling: 10, extension: 0, stallAfter: 0, taskCount: 3 }),
      verificationGate: false,
      policy: () => 'auto',
      executeTool: async () => ({ ok: true, output: 'ok' }),
    })

    const first = model.requests[0]?.messages ?? []
    const guidance = first.find(
      (message: AgentMessage) =>
        typeof message.content === 'string' && message.content.includes('[分批执行]'),
    )
    expect(guidance).toBeDefined()
    expect(String(guidance?.content)).toContain('3 个独立任务')
  })

  it('leaves a single-task run without the batching guidance', async () => {
    const model = scripted([response('done')])
    await runAgentLoop({
      model,
      messages: [{ role: 'user', content: 'rename one function' }],
      tools,
      maxSteps: 10,
      stepBudget: budget({ initial: 10, ceiling: 10, extension: 0, stallAfter: 0, taskCount: 1 }),
      verificationGate: false,
      policy: () => 'auto',
      executeTool: async () => ({ ok: true, output: 'ok' }),
    })

    const first = model.requests[0]?.messages ?? []
    expect(
      first.some(
        (message: AgentMessage) =>
          typeof message.content === 'string' && message.content.includes('[分批执行]'),
      ),
    ).toBe(false)
  })

  it('re-arms the verification gate for each task item in a batch', async () => {
    const batchTools = [
      tool('write_file', 'write'),
      tool('run_command', 'exec'),
      tool('update_plan', 'control'),
    ]
    const model = scripted([
      response('', [call('w1', 'write_file', { path: 'a.ts' })]),
      response('first item done, moving on'),
      response('', [call('c1', 'run_command', { command: 'npx', args: ['vitest', 'run'] })]),
      response('', [call('w2', 'write_file', { path: 'b.ts' })]),
      response('second item done'),
      response('', [call('c2', 'run_command', { command: 'npx', args: ['vitest', 'run'] })]),
      response('all done'),
    ])
    const events: LoopEvent[] = []
    const result = await runAgentLoop({
      model,
      messages: [{ role: 'user', content: '1、改 A\n2、改 B' }],
      tools: batchTools,
      maxSteps: 10,
      stepBudget: budget({ initial: 10, ceiling: 10, extension: 0, stallAfter: 0, taskCount: 2 }),
      policy: () => 'auto',
      emit: (event: LoopEvent) => {
        events.push(event)
      },
      executeTool: async () => ({ ok: true, output: 'ok' }),
    })

    expect(result.status).toBe('completed')
    expect(result.checked).toBe(true)
    // Count the emitted reminders, not the requests: an internal message stays in
    // the transcript, so every later request would also "contain" it.
    const asks = events.filter(
      (event) => event.type === 'notice' && event.message.includes('已提醒模型运行检查'),
    )
    expect(asks.length).toBe(2)
  })

  it('keeps a single verification reminder for a one-item request', async () => {
    const batchTools = [tool('write_file', 'write'), tool('update_plan', 'control')]
    const model = scripted([
      response('', [call('w1', 'write_file', { path: 'a.ts' })]),
      response('done once'),
      response('done twice'),
    ])
    const events: LoopEvent[] = []
    await runAgentLoop({
      model,
      messages: [{ role: 'user', content: '改 A' }],
      tools: batchTools,
      maxSteps: 10,
      stepBudget: budget({ initial: 10, ceiling: 10, extension: 0, stallAfter: 0, taskCount: 1 }),
      policy: () => 'auto',
      emit: (event: LoopEvent) => {
        events.push(event)
      },
      executeTool: async () => ({ ok: true, output: 'ok' }),
    })

    const asks = events.filter(
      (event) => event.type === 'notice' && event.message.includes('已提醒模型运行检查'),
    )
    expect(asks.length).toBe(1)
  })

  it('caps verification reminders for a large batch instead of asking once per item', async () => {
    const batchTools = [
      tool('write_file', 'write'),
      tool('run_command', 'exec'),
      tool('update_plan', 'control'),
    ]
    // Six edits, each followed by an answer before any check ran. One reminder
    // per item would spend six extra model requests on the same question; the
    // per-item behaviour stays for realistic batches and stops scaling with the
    // size of the instruction.
    const model = scripted(
      Array.from({ length: MAX_VERIFICATION_REMINDERS + 1 }, (_, index) => [
        response('', [call(`w${index}`, 'write_file', { path: `f${index}.ts` })]),
        response(`item ${index + 1} done`),
      ]).flat(),
    )
    const events: LoopEvent[] = []
    await runAgentLoop({
      model,
      messages: [{ role: 'user', content: '1、A\n2、B\n3、C\n4、D\n5、E\n6、F' }],
      tools: batchTools,
      maxSteps: 60,
      stepBudget: budget({ initial: 60, ceiling: 60, extension: 0, stallAfter: 0, taskCount: 6 }),
      policy: () => 'auto',
      emit: (event: LoopEvent) => {
        events.push(event)
      },
      executeTool: async () => ({ ok: true, output: 'ok' }),
    })

    const asks = events.filter(
      (event) => event.type === 'notice' && event.message.includes('已提醒模型运行检查'),
    )
    expect(asks.length).toBe(MAX_VERIFICATION_REMINDERS)
  })

  it('asks for missing plan items when the plan covers fewer tasks than the instruction', async () => {
    const model = scripted([
      response('', [
        call('p1', 'update_plan', {
          items: [
            { text: '任务 A', status: 'in_progress' },
            { text: '任务 B', status: 'pending' },
          ],
        }),
      ]),
      // Two items for a three-task instruction: asked to list every task.
      response('', [
        call('p2', 'update_plan', {
          items: [
            { text: '任务 A', status: 'done' },
            { text: '任务 B', status: 'pending' },
            { text: '任务 C', status: 'pending' },
          ],
        }),
      ]),
      response('done'),
    ])
    const events: LoopEvent[] = []
    await runAgentLoop({
      model,
      messages: [{ role: 'user', content: '1、A\n2、B\n3、C' }],
      tools,
      maxSteps: 10,
      stepBudget: budget({ initial: 10, ceiling: 10, extension: 0, stallAfter: 0, taskCount: 3 }),
      verificationGate: false,
      policy: () => 'auto',
      emit: (event: LoopEvent) => {
        events.push(event)
      },
      executeTool: async () => ({ ok: true, output: 'Plan updated' }),
    })

    const told = model.requests.some((request: ModelRequest) =>
      request.messages.some(
        (message: AgentMessage) =>
          typeof message.content === 'string' && message.content.includes('[分项计划]'),
      ),
    )
    expect(told).toBe(true)
    expect(
      events.some(
        (event) => event.type === 'notice' && event.message.includes('少于指令里的任务数'),
      ),
    ).toBe(true)
  })

  it('asks once for a per-item close-out while plan items are still open', async () => {
    const model = scripted([
      response('', [
        call('p1', 'update_plan', {
          items: [
            { text: '任务 A', status: 'in_progress' },
            { text: '任务 B', status: 'pending' },
          ],
        }),
      ]),
      // Answers after finishing only the first item: splitting into two turns
      // would have produced a second answer for task B instead of dropping it.
      response('A 已改好'),
      response('', [
        call('p2', 'update_plan', {
          items: [
            { text: '任务 A', status: 'done' },
            { text: '任务 B', status: 'done' },
          ],
        }),
      ]),
      response('A 已改好（已跑单测）；B 已改好（已跑单测）'),
    ])
    const events: LoopEvent[] = []
    const result = await runAgentLoop({
      model,
      messages: [{ role: 'user', content: '1、改 A\n2、改 B' }],
      tools,
      maxSteps: 10,
      stepBudget: budget({ initial: 10, ceiling: 10, extension: 0, stallAfter: 0, taskCount: 2 }),
      verificationGate: false,
      policy: () => 'auto',
      emit: (event: LoopEvent) => {
        events.push(event)
      },
      executeTool: async () => ({ ok: true, output: 'ok' }),
    })

    expect(result.status).toBe('completed')
    const told = model.requests.some((request: ModelRequest) =>
      request.messages.some(
        (message: AgentMessage) =>
          typeof message.content === 'string' && message.content.includes('[分项收口]'),
      ),
    )
    expect(told).toBe(true)
    // Both counts are named: a plan that lists fewer items than the instruction
    // hides untracked tasks, and the close-out used to mention only the open ones.
    const named = model.requests.some((request: ModelRequest) =>
      request.messages.some(
        (message: AgentMessage) =>
          typeof message.content === 'string' &&
          message.content.includes('本轮共 2 项任务，计划列了 2 项'),
      ),
    )
    expect(named).toBe(true)
    // Asked exactly once, so a model that never updates its plan cannot loop.
    expect(
      events.filter((event) => event.type === 'notice' && event.message.includes('项未收口'))
        .length,
    ).toBe(1)
  })

  it('asks the model to rotate items before one task eats the whole budget', async () => {
    const model = scripted([
      response('', [
        call('p1', 'update_plan', {
          items: [
            { text: '任务 A', status: 'in_progress' },
            { text: '任务 B', status: 'pending' },
            { text: '任务 C', status: 'pending' },
          ],
        }),
      ]),
      response('', [call('r1', 'read_file', { path: 'a' })]),
      response('', [
        call('p2', 'update_plan', {
          items: [
            { text: '任务 A', status: 'done' },
            { text: '任务 B', status: 'done' },
            { text: '任务 C', status: 'done' },
          ],
        }),
      ]),
      response('三项都做完了'),
    ])
    const events: LoopEvent[] = []
    await runAgentLoop({
      model,
      messages: [{ role: 'user', content: '1、A\n2、B\n3、C' }],
      tools,
      maxSteps: 9,
      stepBudget: budget({ initial: 9, ceiling: 9, extension: 0, stallAfter: 0, taskCount: 3 }),
      verificationGate: false,
      policy: () => 'auto',
      emit: (event: LoopEvent) => {
        events.push(event)
      },
      executeTool: async () => ({ ok: true, output: 'ok' }),
    })

    const told = model.requests.some((request: ModelRequest) =>
      request.messages.some(
        (message: AgentMessage) =>
          typeof message.content === 'string' && message.content.includes('[分项轮转]'),
      ),
    )
    expect(told).toBe(true)
    expect(
      events.filter(
        (event) => event.type === 'notice' && event.message.includes('立即轮转到下一项'),
      ).length,
    ).toBe(1)
  })

  it('stops asking after the close-out allowance and reports what is still open', async () => {
    // A model that never updates its plan must not be able to loop: the asks are
    // capped, and the unfinished items become a visible warning instead of a
    // silent "everything is done".
    const model = scripted([
      response('', [
        call('p1', 'update_plan', {
          items: [
            { text: '任务 A', status: 'in_progress' },
            { text: '任务 B', status: 'pending' },
          ],
        }),
      ]),
      response('A 已改好'),
      response('A 已改好'),
      response('都做完了'),
      response('都做完了'),
    ])
    const events: LoopEvent[] = []
    const result = await runAgentLoop({
      model,
      messages: [{ role: 'user', content: '1、改 A\n2、改 B' }],
      tools,
      maxSteps: 10,
      stepBudget: budget({ initial: 10, ceiling: 10, extension: 0, stallAfter: 0, taskCount: 2 }),
      verificationGate: false,
      policy: () => 'auto',
      emit: (event: LoopEvent) => {
        events.push(event)
      },
      executeTool: async () => ({ ok: true, output: 'ok' }),
    })

    expect(result.status).toBe('completed')
    // One ask per task, then it gives up asking.
    expect(
      events.filter((event) => event.type === 'notice' && event.message.includes('项未收口')).length,
    ).toBe(2)
    expect(
      events.filter(
        (event) => event.type === 'notice' && event.message.includes('仍未收口'),
      ).length,
    ).toBe(1)
  })

  it('does not ask for a per-item close-out on a single-task run', async () => {
    const model = scripted([
      response('', [call('p1', 'update_plan', { items: [{ text: '改 A', status: 'in_progress' }] })]),
      response('done'),
    ])
    const events: LoopEvent[] = []
    const result = await runAgentLoop({
      model,
      messages: [{ role: 'user', content: '改 A' }],
      tools,
      maxSteps: 10,
      stepBudget: budget({ initial: 10, ceiling: 10, extension: 0, stallAfter: 0, taskCount: 1 }),
      verificationGate: false,
      policy: () => 'auto',
      emit: (event: LoopEvent) => {
        events.push(event)
      },
      executeTool: async () => ({ ok: true, output: 'ok' }),
    })

    expect(result.status).toBe('completed')
    expect(
      events.some(
        (event) =>
          event.type === 'notice' &&
          (event.message.includes('项未收口') ||
            event.message.includes('少于指令里的任务数') ||
            event.message.includes('立即轮转到下一项')),
      ),
    ).toBe(false)
  })

  it('asks for a per-item close-out when a single-task instruction grows into a multi-item plan', async () => {
    // A long unnumbered instruction is counted as one task at the start. If the
    // model writes a multi-item plan itself and then answers with items still
    // open, the plan is the real task count: the close-out gate has to follow it
    // instead of staying switched off at taskCount=1.
    const model = scripted([
      response('', [
        call('p1', 'update_plan', {
          items: [
            { text: '任务 A', status: 'in_progress' },
            { text: '任务 B', status: 'pending' },
          ],
        }),
      ]),
      response('A 已改好'),
      response('', [
        call('p2', 'update_plan', {
          items: [
            { text: '任务 A', status: 'done' },
            { text: '任务 B', status: 'done' },
          ],
        }),
      ]),
      response('A、B 均已改好并跑过单测'),
    ])
    const events: LoopEvent[] = []
    const result = await runAgentLoop({
      model,
      messages: [{ role: 'user', content: '把 A 和 B 都改好' }],
      tools,
      maxSteps: 10,
      stepBudget: budget({ initial: 10, ceiling: 10, extension: 0, stallAfter: 0, taskCount: 1 }),
      verificationGate: false,
      policy: () => 'auto',
      emit: (event: LoopEvent) => {
        events.push(event)
      },
      executeTool: async () => ({ ok: true, output: 'ok' }),
    })

    expect(result.status).toBe('completed')
    const told = model.requests.some((request: ModelRequest) =>
      request.messages.some(
        (message: AgentMessage) =>
          typeof message.content === 'string' && message.content.includes('[分项收口]'),
      ),
    )
    expect(told).toBe(true)
    expect(
      events.filter((event) => event.type === 'notice' && event.message.includes('项未收口'))
        .length,
    ).toBe(1)
  })

  it('keeps the legacy fixed cap when no step budget is supplied', async () => {    const model = scripted([
      response('', [call('c1', 'read_file', { path: 'a' })]),
      response('', [call('c2', 'read_file', { path: 'b' })]),
      response('', [call('c3', 'read_file', { path: 'c' })]),
      response('never reached'),
    ])
    const executed: string[] = []
    const result = await runAgentLoop({
      model,
      messages: [{ role: 'user', content: 'keep going' }],
      tools,
      maxSteps: 2,
      verificationGate: false,
      policy: () => 'auto',
      executeTool: async (execution) => {
        executed.push(execution.call.id)
        return { ok: true, output: 'ok' }
      },
    })

    // 两次工具步 + 一次带空工具列表的强制收尾调用：静态上限依然生效，
    // 收尾响应里模型给出的 toolCall 不会再被执行。
    expect(result.status).toBe('max_steps')
    expect(model.requests.length).toBe(3)
    expect(model.requests[2]!.tools).toEqual([])
    expect(executed).toEqual(['c1', 'c2'])
    expect(result.steps).toBeGreaterThanOrEqual(2)
  })

  it('repeats the rotation ask each time an item really finishes', async () => {
    // 一项做完之后，剩余预算要覆盖的项少了一个、但那几项仍然一步没动，所以提醒必须
    // 能再来一次；上限仍是 min(任务数, 3)，只在未完成项数**确实下降**时才再发。
    const requests: ModelRequest[] = []
    const notices: string[] = []
    let turn = 0
    const model: ModelClient = {
      async complete(request: ModelRequest): Promise<ModelResponse> {
        requests.push(request)
        turn += 1
        if (turn === 1) {
          return response('', [
            call('p1', 'update_plan', {
              items: [
                { text: '任务 A', status: 'in_progress' },
                { text: '任务 B', status: 'pending' },
                { text: '任务 C', status: 'pending' },
              ],
            }),
          ])
        }
        if (turn === 8) {
          return response('', [
            call('p2', 'update_plan', {
              items: [
                { text: '任务 A', status: 'done' },
                { text: '任务 B', status: 'in_progress' },
                { text: '任务 C', status: 'pending' },
              ],
            }),
          ])
        }
        if (turn >= 40) return response('三项已处理完')
        return response('', [call(`r${turn}`, 'read_file', { path: `f${turn}` })])
      },
    }

    await runAgentLoop({
      model,
      messages: [{ role: 'user', content: '1、A\n2、B\n3、C' }],
      tools,
      maxSteps: 40,
      stepBudget: budget({ initial: 40, ceiling: 40, extension: 0, stallAfter: 0, taskCount: 3 }),
      verificationGate: false,
      policy: () => 'auto',
      emit: (event: LoopEvent) => {
        if (event.type === 'notice') notices.push(event.message)
      },
      executeTool: async () => ({ ok: true, output: 'ok' }),
    })

    // 第 5 步：3 项未完成、剩 35 步 < 3×12；第 17 步：A 已 done、2 项未完成、剩 23 步 < 2×12。
    expect(notices.filter((message) => message.includes('还有 3 项未完成'))).toHaveLength(1)
    expect(notices.filter((message) => message.includes('还有 2 项未完成'))).toHaveLength(1)
    expect(notices.filter((message) => message.includes('立即轮转到下一项'))).toHaveLength(2)
    // 提醒本身留在对话历史里，所以后续每条请求都能看到；真正要防止的是每步重复
    // **新增**一条，这一点由上面的 notice 计数与 requests 的步数上限保证。
    expect(requests.length).toBeLessThanOrEqual(40)
  })

  it('does not repeat the rotation ask while no item finishes', async () => {
    // 同一份计划一直不动时，重复发同一条提醒没有任何新信息，只会挤掉上下文。
    const notices: string[] = []
    let turn = 0
    const model: ModelClient = {
      async complete(): Promise<ModelResponse> {
        turn += 1
        if (turn === 1) {
          return response('', [
            call('p1', 'update_plan', {
              items: [
                { text: '任务 A', status: 'in_progress' },
                { text: '任务 B', status: 'pending' },
                { text: '任务 C', status: 'pending' },
              ],
            }),
          ])
        }
        if (turn >= 40) return response('做完了当前项')
        return response('', [call(`r${turn}`, 'read_file', { path: `f${turn}` })])
      },
    }

    await runAgentLoop({
      model,
      messages: [{ role: 'user', content: '1、A\n2、B\n3、C' }],
      tools,
      maxSteps: 40,
      stepBudget: budget({ initial: 40, ceiling: 40, extension: 0, stallAfter: 0, taskCount: 3 }),
      verificationGate: false,
      policy: () => 'auto',
      emit: (event: LoopEvent) => {
        if (event.type === 'notice') notices.push(event.message)
      },
      executeTool: async () => ({ ok: true, output: 'ok' }),
    })

    expect(notices.filter((message) => message.includes('立即轮转到下一项'))).toHaveLength(1)
  })

  it('asks for a close-out at the soft target once, without cutting the run', async () => {
    // 限步实验的结论：单题 7–13 步就做完且断言全过，多出来的步是自我确认。
    // 软目标只发一次提醒，不改变 ceiling：模型想继续就必须真的有下一步要做。
    const messages: string[] = []
    const seen = new Set<string>()
    let turn = 0
    const model: ModelClient = {
      async complete(request: ModelRequest): Promise<ModelResponse> {
        for (const message of request.messages) {
          const text = String(message.content ?? '')
          if (message.role === 'user' && text.includes('收尾检查点') && !seen.has(text)) {
            seen.add(text)
            messages.push(text)
          }
        }
        turn += 1
        if (turn <= 4) return response('', [call(`r${turn}`, 'read_file', { path: `f${turn}` })])
        return response('done')
      },
    }
    const notices: string[] = []
    const result = await runAgentLoop({
      model,
      messages: [{ role: 'user', content: 'fix one file' }],
      tools,
      maxSteps: 8,
      stepBudget: budget({ initial: 4, ceiling: 8, extension: 4, stallAfter: 0, soft: 2 }),
      verificationGate: false,
      policy: () => 'auto',
      emit: (event: LoopEvent) => {
        if (event.type === 'notice') notices.push(event.message)
      },
      executeTool: async () => ({ ok: true, output: 'content' }),
    })

    expect(result.status).toBe('completed')
    // 提醒之后仍然走到了第 5 步：软目标不切断。
    expect(result.steps).toBe(5)
    expect(messages).toHaveLength(1)
    expect(notices.filter((message) => message.includes('软目标'))).toHaveLength(1)
  })

  it('falls back to 60% of a fixed maxSteps when no plan budget is passed', async () => {
    // benchmark 这类固定预算的运行不经过 planStepBudget，仍需要软目标：
    // hard 集默认 maxSteps=24，42% 的步浪费在 14 步之后。
    let sawNudge = false
    let turn = 0
    const model: ModelClient = {
      async complete(request: ModelRequest): Promise<ModelResponse> {
        if (request.messages.some((m) => m.role === 'user' && String(m.content).includes('收尾检查点'))) {
          sawNudge = true
        }
        turn += 1
        if (turn <= 6) return response('', [call(`r${turn}`, 'read_file', { path: `f${turn}` })])
        return response('done')
      },
    }
    const result = await runAgentLoop({
      model,
      messages: [{ role: 'user', content: 'fix one file' }],
      tools,
      maxSteps: 8,
      verificationGate: false,
      policy: () => 'auto',
      executeTool: async () => ({ ok: true, output: 'content' }),
    })

    expect(sawNudge).toBe(true)
    expect(result.status).toBe('completed')
  })

  it('keeps quiet in review sessions that have their own wrap-up', async () => {
    let sawNudge = false
    let turn = 0
    const model: ModelClient = {
      async complete(request: ModelRequest): Promise<ModelResponse> {
        if (request.messages.some((m) => m.role === 'user' && String(m.content).includes('收尾检查点'))) {
          sawNudge = true
        }
        turn += 1
        if (turn <= 6) return response('', [call(`r${turn}`, 'read_file', { path: `f${turn}` })])
        return response('done')
      },
    }
    await runAgentLoop({
      model,
      messages: [{ role: 'user', content: 'review this' }],
      tools,
      maxSteps: 8,
      budgetWrapUp: false,
      verificationGate: false,
      policy: () => 'auto',
      executeTool: async () => ({ ok: true, output: 'content' }),
    })

    expect(sawNudge).toBe(false)
  })

  it('keeps quiet while the run keeps writing, even past the soft target', async () => {
    // 真实事故：出题/写文档这类产出型任务，一步一写文件，却因为「已用 10 步」
    // 收到收尾提醒，模型于是把剩下的计划条目丢掉直接交报告。软目标只能建立在
    // 「很久没写没验」这个证据上，不能只看步数。
    let sawNudge = false
    let turn = 0
    const model: ModelClient = {
      async complete(request: ModelRequest): Promise<ModelResponse> {
        if (request.messages.some((m) => m.role === 'user' && String(m.content).includes('收尾检查点'))) {
          sawNudge = true
        }
        turn += 1
        if (turn <= 9) return response('', [call(`w${turn}`, 'apply_patch', { path: `f${turn}.md` })])
        return response('done')
      },
    }
    const written: string[] = []
    const result = await runAgentLoop({
      model,
      messages: [{ role: 'user', content: '写一道基准题' }],
      tools,
      maxSteps: 20,
      stepBudget: budget({ initial: 6, ceiling: 20, extension: 4, stallAfter: 0, soft: 3 }),
      verificationGate: false,
      policy: () => 'auto',
      executeTool: async (execution) => {
        const args = execution.call.arguments as { path?: string }
        written.push(String(args.path ?? ''))
        // 每步写入的是不同文件，结果也不同：这是真实进展，不是自我确认。
        return { ok: true, output: 'wrote ' + String(args.path) }
      },
    })

    expect(sawNudge).toBe(false)
    expect(written.length).toBe(9)
    expect(result.steps).toBeGreaterThan(3)
  })

  it('re-arms the wrap-up at the initial cap and again after every extension', async () => {
    // 子智能体传的是「初始上限 - 2」这个数字。提醒点要跟着上限走：初始上限前 2
    // 步提醒一次；上限被延展后，在新的上限前 2 步再补一次，而不是延展完就再也
    // 不提醒，或者守着旧数字在半途反复催。
    const paths = ['a', 'b', 'c', 'd', 'e', 'f']
    const scriptedClient = scripted([
      ...paths.map((path) => response('', [call(`c-${path}`, 'read_file', { path })])),
      response('all read'),
    ])
    // `scripted` 存的是同一个 messages 数组的引用，后 push 的提示会回填到旧请求；
    // 这里在每次调用模型的当下快照，数当时已经带了几条 [收尾]。
    const wrapUps: number[] = []
    const model: ModelClient = {
      async complete(request) {
        wrapUps.push(
          request.messages.filter((message) => message.content.includes('[收尾]')).length,
        )
        return scriptedClient.complete(request)
      },
    }
    const result = await runAgentLoop({
      model,
      messages: [{ role: 'user', content: 'inspect six files' }],
      tools,
      maxSteps: 4,
      stepBudget: budget({ initial: 4, ceiling: 8, extension: 2, stallAfter: 0 }),
      wrapUpAt: 2,
      verificationGate: false,
      policy: () => 'auto',
      executeTool: async (execution) => ({
        ok: true,
        output: `content of ${String(execution.call.arguments['path'])}`,
      }),
    })

    expect(result.status).toBe('completed')
    // 起步 4 步 → 延展到 6 → 再延展到 8，第 7 步答完。
    expect(result.steps).toBe(7)
    // 第 2 步（初始上限前 2 步）提醒；延展到 6 后第 4 步再提醒；延展到 8 后第 6 步
    // 再提醒一次。延展的当步（第 3、5 步）不重复提醒。
    expect(wrapUps).toEqual([0, 0, 1, 1, 2, 2, 3])
  })
})

describe('step-limit close-out', () => {
  it('asks once for a conclusion without tools when the step cap is reached', async () => {
    const model = scripted([
      response('', [call('c1', 'read_file', { path: 'a' })]),
      response('', [call('c2', 'read_file', { path: 'b' })]),
      response('已确认 a 与 b 两处出口，其余未确认。'),
    ])
    const result = await runAgentLoop({
      model,
      messages: [{ role: 'user', content: 'inspect everything' }],
      tools,
      maxSteps: 2,
      verificationGate: false,
      policy: () => 'auto',
      executeTool: async () => ({ ok: true, output: 'ok' }),
    })

    expect(result.status).toBe('max_steps')
    // 两次工具步之后还有一次结论请求，工具列表为空，提示里带 [步数上限]。
    expect(model.requests).toHaveLength(3)
    const closeOut = model.requests[2]!
    expect(closeOut.tools).toEqual([])
    expect(
      closeOut.messages.some((message) => message.content.includes('[步数上限]')),
    ).toBe(true)
    expect(result.content).toBe('已确认 a 与 b 两处出口，其余未确认。')
    // 结论要以 assistant 消息进入 produced，runner 才会把它写进会话记录（续跑/回退可见）。
    expect(result.produced.at(-1)).toEqual({
      role: 'assistant',
      content: '已确认 a 与 b 两处出口，其余未确认。',
    })
  })

  it('keeps max_steps when the close-out call fails', async () => {
    let calls = 0
    const model: ModelClient = {
      async complete() {
        calls += 1
        if (calls <= 2) return response('', [call(`c${calls}`, 'read_file', { path: 'a' })])
        throw new Error('network down')
      },
    }
    const result = await runAgentLoop({
      model,
      messages: [{ role: 'user', content: 'inspect everything' }],
      tools,
      maxSteps: 2,
      verificationGate: false,
      policy: () => 'auto',
      executeTool: async () => ({ ok: true, output: 'ok' }),
    })

    expect(result.status).toBe('max_steps')
    expect(result.content).toBe('')
  })

  it('skips the close-out call when disabled', async () => {
    const model = scripted([
      response('', [call('c1', 'read_file', { path: 'a' })]),
      response('', [call('c2', 'read_file', { path: 'b' })]),
      response('never asked'),
    ])
    const result = await runAgentLoop({
      model,
      messages: [{ role: 'user', content: 'inspect everything' }],
      tools,
      maxSteps: 2,
      closeOutOnStepLimit: false,
      verificationGate: false,
      policy: () => 'auto',
      executeTool: async () => ({ ok: true, output: 'ok' }),
    })

    expect(result.status).toBe('max_steps')
    expect(model.requests).toHaveLength(2)
  })
})
