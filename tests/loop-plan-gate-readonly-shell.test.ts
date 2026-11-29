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
      verificationGate: false,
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

  it('still gates the first shell command that changes state', async () => {
    const model = scripted([
      response('', [call('s1', 'run_shell', { command: 'pnpm test' })]),
      response('', [call('p1', 'update_plan', { items: [{ text: 'Verify', status: 'in_progress' }] })]),
      response('', [call('s2', 'run_shell', { command: 'pnpm test' })]),
      response('done'),
    ])
    const executed: string[] = []
    const result = await runAgentLoop({
      model,
      messages: [{ role: 'user', content: 'Run the suite' }],
      tools,
      maxSteps: 8,
      requirePlan: true,
      verificationGate: false,
      policy: () => 'auto',
      executeTool: async ({ call: current }) => {
        executed.push(current.id)
        return { ok: true, output: 'tests passed' }
      },
    })

    expect(result.status).toBe('completed')
    expect(executed).toEqual(['p1', 's2'])
    expect(gateMessages(result)).toHaveLength(1)
  })
})
