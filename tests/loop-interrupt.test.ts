import { describe, expect, it } from 'vitest'
import type { AgentToolDefinition, ToolCall } from '../src/shared/types'
import {
  runAgentLoop,
  type LoopEvent,
  type ModelClient,
  type ModelRequest,
  type ModelResponse,
} from '../src/main/agent/loop'

/**
 * 用户在手机上按「暂停」时，正在跑的那条命令会被 abort。以前它的结果被当成
 * 普通失败：正文写着 `ERROR: Run cancelled`、下面跟一句 `(no output)`，界面上
 * 是红色报错，续跑时模型还会把它读成「这条命令挂了」。这些用例把正确形态钉住：
 * 结果标明是中断、正文不以 ERROR 开头、界面状态是 interrupted。
 */

function tool(name: string, risk: AgentToolDefinition['risk']): AgentToolDefinition {
  return { name, description: name, inputSchema: { type: 'object', properties: {} }, risk }
}

const tools = [tool('run_shell', 'exec'), tool('read_file', 'read')]

function call(id: string, name: string, args: Record<string, unknown> = {}): ToolCall {
  return { id, name, arguments: args }
}

function response(content: string, toolCalls: ToolCall[] = []): ModelResponse {
  return { content, toolCalls, usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 } }
}

function scripted(responses: ModelResponse[]): ModelClient {
  let index = 0
  return {
    async complete(_request: ModelRequest): Promise<ModelResponse> {
      const next = responses[index]
      index += 1
      return next ?? response('done')
    },
  }
}

describe('pausing a run does not report tool failures', () => {
  it('marks an aborted tool call as interrupted, not as an ERROR message', async () => {
    const controller = new AbortController()
    const model = scripted([response('', [call('c1', 'run_shell', { command: 'pnpm build' })])])
    const events: LoopEvent[] = []

    const result = await runAgentLoop({
      model,
      messages: [{ role: 'user', content: '打包' }],
      tools,
      maxSteps: 3,
      signal: controller.signal,
      verificationGate: false,
      policy: () => 'auto',
      emit: (event: LoopEvent) => {
        events.push(event)
      },
      executeTool: async () => {
        // 用户在这一步按了暂停：runner 会 abort，执行器随之抛错。
        controller.abort()
        throw Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })
      },
    })

    const toolEvent = events.find((event) => event.type === 'tool.result')
    expect(toolEvent, 'expected a tool.result event').toBeTruthy()
    if (toolEvent?.type !== 'tool.result') throw new Error('unreachable')
    expect(toolEvent.result.ok).toBe(false)
    expect(toolEvent.result.interrupted).toBe(true)

    const toolMessage = result.produced.find((message) => message.role === 'tool')
    expect(toolMessage, 'expected a tool message').toBeTruthy()
    expect(toolMessage?.isError).toBe(false)
    expect(toolMessage?.interrupted).toBe(true)
    expect(toolMessage?.content.startsWith('ERROR:')).toBe(false)
    expect(toolMessage?.content).toContain('已中断')
  })

  it('keeps partial output and does not count the call as a failure', async () => {
    const model = scripted([response('', [call('c1', 'run_shell', { command: 'pnpm test' })])])
    const events: LoopEvent[] = []

    const result = await runAgentLoop({
      model,
      messages: [{ role: 'user', content: '跑测试' }],
      tools,
      maxSteps: 3,
      verificationGate: false,
      policy: () => 'auto',
      emit: (event: LoopEvent) => {
        events.push(event)
      },
      executeTool: async () => ({
        ok: false,
        output: 'partial line from the build',
        error: 'Run cancelled',
        interrupted: true,
      }),
    })

    const toolMessage = result.produced.find((message) => message.role === 'tool')
    expect(toolMessage?.isError).toBe(false)
    expect(toolMessage?.content).toContain('partial line from the build')
    expect(toolMessage?.content.startsWith('ERROR:')).toBe(false)
    // 中断不该把整轮判成失败。
    expect(result.status).not.toBe('failed')
  })

  it('treats a paused approval as an interrupt instead of a user denial', async () => {
    const model = scripted([response('', [call('c1', 'run_shell', { command: 'rm -rf build' })])])
    const events: LoopEvent[] = []

    await runAgentLoop({
      model,
      messages: [{ role: 'user', content: '清理' }],
      tools,
      maxSteps: 3,
      verificationGate: false,
      policy: () => 'ask',
      requestApproval: async () => ({
        approved: false,
        reason: 'Run paused',
        decidedBy: 'interrupted',
      }),
      emit: (event: LoopEvent) => {
        events.push(event)
      },
      executeTool: async () => ({ ok: true, output: 'should not run' }),
    })

    const toolEvent = events.find((event) => event.type === 'tool.result')
    if (toolEvent?.type !== 'tool.result') throw new Error('expected a tool result')
    expect(toolEvent.result.interrupted).toBe(true)
    expect(toolEvent.result.error).toBe('Run cancelled')
    expect(toolEvent.result.error?.startsWith('User denied')).toBe(false)
  })
})
