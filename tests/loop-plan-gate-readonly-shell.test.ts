import { describe, expect, it } from 'vitest'
import type { AgentToolDefinition, ToolCall } from '../src/shared/types'
import {
  runAgentLoop,
  type ModelClient,
  type ModelRequest,
  type ModelResponse,
} from '../src/main/agent/loop'

function tool(name: string, risk: AgentToolDefinition['risk']): AgentToolDefinition {
  return {
    name,
    description: name,
    inputSchema: { type: 'object', properties: {} },
    risk,
  }
}

const tools = [
  tool('read_file', 'read'),
  tool('write_file', 'write'),
  tool('run_shell', 'exec'),
  tool('update_plan', 'control'),
]

function call(id: string, name: string, args: Record<string, unknown> = {}): ToolCall {
  return { id, name, arguments: args }
}

function response(content: string, toolCalls: ToolCall[] = []): ModelResponse {
  return { content, toolCalls, usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 } }
}

function scripted(responses: ModelResponse[]): ModelClient {
  let index = 0
  return {
    async complete(request: ModelRequest): Promise<ModelResponse> {
      void request
      const next = responses[index]
      index += 1
      return next ?? response('done')
    },
  }
}

function gateMessages(result: { produced: { role: string; content: string }[] }): string[] {
  return result.produced
    .filter((message) => message.role === 'tool' && message.content.includes('计划门'))
    .map((message) => message.content)
}

describe('plan gate and read-only shell commands', () => {
  it('lets a read-only shell command through before any plan exists', async () => {
    const model = scripted([
      response('', [call('s1', 'run_shell', { command: 'git status --short' })]),
      response('done'),
    ])
    const executed: string[] = []
    const result = await runAgentLoop({
      model,
      messages: [{ role: 'user', content: 'Check what changed' }],
      tools,
      maxSteps: 5,
      requirePlan: true,
      policy: () => 'auto',
      executeTool: async ({ call: current }) => {
        executed.push(current.id)
        return { ok: true, output: ' M src/a.ts' }
      },
    })

    expect(result.status).toBe('completed')
    expect(executed).toEqual(['s1'])
    expect(gateMessages(result)).toEqual([])
  })

  it('runs the first state-changing shell command instead of spending a round trip on it', async () => {
    // 单步任务的第一次改动不再被挡：拦回一次意味着一个完整往返（运行周报里
    // 这是排第一的重复信号）。仍然多步的任务会在第二个改动时被拦，见下一个用例。
    const model = scripted([
      response('', [call('s1', 'run_shell', { command: 'pnpm test' })]),
      response('', [call('p1', 'update_plan', { items: [{ text: 'Verify', status: 'in_progress' }] })]),
      response('', [call('s2', 'run_shell', { command: 'pnpm test' })]),
      response('done'),
    ])
    const executed: string[] = []
    const notices: string[] = []
    const result = await runAgentLoop({
      model,
      messages: [{ role: 'user', content: 'Run the suite' }],
      tools,
      maxSteps: 8,
      requirePlan: true,
      policy: () => 'auto',
      executeTool: async ({ call: current }) => {
        executed.push(current.id)
        return { ok: true, output: 'tests passed' }
      },
      emit: (event) => {
        if (event.type === 'notice') notices.push(event.message)
      },
    })

    expect(result.status).toBe('completed')
    expect(executed).toEqual(['s1', 'p1', 's2'])
    expect(gateMessages(result)).toEqual([])
    // 放行不等于静默：用户仍能看到这轮没有计划。
    expect(notices.some((message) => message.includes('尚未建立任务计划'))).toBe(true)
  })

  it('reminds instead of blocking the second state-changing call when no plan exists', async () => {
    // 不再 ok:false 拒一次：第二次改动照常执行，提醒附在它的工具结果后面。
    const model = scripted([
      response('', [call('s1', 'run_shell', { command: 'pnpm test' })]),
      response('', [call('s2', 'write_file', { path: 'a.ts' })]),
      response('', [call('p1', 'update_plan', { items: [{ text: 'Verify', status: 'in_progress' }] })]),
      response('', [call('s3', 'write_file', { path: 'a.ts' })]),
      response('done'),
    ])
    const executed: string[] = []
    const result = await runAgentLoop({
      model,
      messages: [{ role: 'user', content: 'Change two files' }],
      tools,
      maxSteps: 8,
      requirePlan: true,
      policy: () => 'auto',
      executeTool: async ({ call: current }) => {
        executed.push(current.id)
        return { ok: true, output: 'ok' }
      },
    })

    expect(result.status).toBe('completed')
    expect(executed).toEqual(['s1', 's2', 'p1', 's3'])
    expect(gateMessages(result)).toHaveLength(1)
    expect(gateMessages(result)[0]).toContain('update_plan')
  })

  it('tells the user when a call was denied instead of failing in silence', async () => {
    // A denial used to leave only a tool error inside the process box: the user
    // saw "被拒绝" with no reason and no approval prompt. One warn notice per run
    // names the tool and the rule.
    const model = scripted([
      response('', [call('s1', 'run_shell', { command: 'rm -rf .git' })]),
      response('done'),
    ])
    const notices: Array<{ level: string; message: string }> = []
    const result = await runAgentLoop({
      model,
      messages: [{ role: 'user', content: 'Clean up' }],
      tools,
      maxSteps: 5,
      policy: () => ({ decision: 'deny', reason: '命令指向受保护的配置文件路径' }),
      executeTool: async () => {
        throw new Error('must not execute a denied call')
      },
      emit: (event) => {
        if (event.type === 'notice') {
          notices.push({ level: event.level, message: event.message })
        }
      },
    })

    expect(result.status).toBe('completed')
    expect(notices).toHaveLength(1)
    expect(notices[0]?.level).toBe('warn')
    expect(notices[0]?.message).toContain('run_shell')
    expect(notices[0]?.message).toContain('受保护的配置文件路径')
  })
})
