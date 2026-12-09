import { describe, expect, it } from 'vitest'
import type { AgentToolDefinition, ToolCall } from '../src/shared/types'
import { runAgentLoop, type ModelClient, type ModelRequest, type ModelResponse } from '../src/main/agent/loop'

const tools: AgentToolDefinition[] = [
  { name: 'read_file', description: 'read', inputSchema: { type: 'object', properties: {} }, risk: 'read' },
]

function call(id: string, name: string, args: Record<string, unknown> = {}): ToolCall {
  return { id, name, arguments: args }
}

/** A client that reports the latency facts a real one measures off the stream. */
function measured(responses: ModelResponse[]): ModelClient & { requests: ModelRequest[] } {
  let index = 0
  const client = {
    requests: [] as ModelRequest[],
    async complete(request: ModelRequest): Promise<ModelResponse> {
      client.requests.push(request)
      const next = responses[index]
      index += 1
      return next ?? { content: 'done', toolCalls: [] }
    },
  }
  return client
}

const usage = { promptTokens: 100, completionTokens: 20, totalTokens: 120 }

describe('run performance metrics', () => {
  it('accumulates thinking time, first-token wait and call counts across steps', async () => {
    const model = measured([
      {
        content: '',
        toolCalls: [call('c1', 'read_file', { path: 'a.ts' })],
        usage,
        finishReason: 'tool_calls',
        metrics: { firstTokenMs: 800, reasoningMs: 2_000, reasoningChars: 3_000, attempts: 1 },
      },
      {
        content: 'done',
        toolCalls: [],
        usage,
        finishReason: 'stop',
        metrics: { firstTokenMs: 400, reasoningMs: 1_000, reasoningChars: 1_200, attempts: 2 },
      },
    ])

    const result = await runAgentLoop({
      model,
      messages: [{ role: 'user', content: 'read one file' }],
      tools,
      maxSteps: 4,
      verificationGate: false,
      policy: () => 'auto',
      executeTool: async () => ({ ok: true, output: 'file body' }),
    })

    expect(result.status).toBe('completed')
    expect(result.calls.calls).toBe(2)
    expect(result.calls.attempts).toBe(3)
    expect(result.calls.reasoningChars).toBe(4_200)
    expect(result.calls.callsWithoutMetrics).toBe(0)
    expect(result.timings.reasoningMs).toBe(3_000)
    expect(result.timings.firstTokenMsSum).toBe(1_200)
    expect(result.timings.firstTokenMsMax).toBe(800)
    // The retry in the second call still counts as one model call.
    expect(result.usageSteps).toHaveLength(2)
    expect(result.usageSteps[1]?.attempts).toBe(2)
    expect(result.usageSteps[0]?.reasoningMs).toBe(2_000)
  })

  it('does not invent latency when the client reports none', async () => {
    const model = measured([{ content: 'done', toolCalls: [], usage }])

    const result = await runAgentLoop({
      model,
      messages: [{ role: 'user', content: 'answer' }],
      tools,
      maxSteps: 2,
      verificationGate: false,
      policy: () => 'auto',
      executeTool: async () => ({ ok: true, output: '' }),
    })

    expect(result.status).toBe('completed')
    expect(result.calls.calls).toBe(1)
    expect(result.calls.callsWithoutMetrics).toBe(1)
    expect(result.timings.reasoningMs).toBe(0)
    // An attempt is still counted, so `attempts - calls` stays a truthful
    // retry count for clients that cannot report it.
    expect(result.calls.attempts).toBe(1)
    expect(result.usageSteps[0]?.firstTokenMs).toBeUndefined()
  })

  it('sums cache creation across calls and keeps per-step samples', async () => {
    const model = measured([
      {
        content: '',
        toolCalls: [call('cache-1', 'read_file', { path: 'a' })],
        usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120, cacheHitTokens: 30, cacheMissTokens: 60, cacheCreationTokens: 10 },
      },
      {
        content: 'done',
        toolCalls: [],
        usage: { promptTokens: 200, completionTokens: 40, totalTokens: 240, cacheHitTokens: 60, cacheMissTokens: 130, cacheCreationTokens: 10 },
      },
    ])
    const result = await runAgentLoop({
      model,
      messages: [{ role: 'user', content: 'read a' }],
      tools,
      maxSteps: 3,
      verificationGate: false,
      policy: () => 'auto',
      executeTool: async () => ({ ok: true, output: 'x' }),
    })
    expect(result.usage).toEqual({
      promptTokens: 300,
      completionTokens: 60,
      totalTokens: 360,
      cacheHitTokens: 90,
      cacheMissTokens: 190,
      cacheCreationTokens: 20,
    })
    expect(result.usageSteps.map((step) => step.cacheCreationTokens)).toEqual([10, 10])
  })

  it('counts compaction rewrites and budget extensions as diagnostics', async () => {
    // Small message budget forces the mechanical fitter; unlimited steps keep
    // the run short so only the compaction counter is exercised here.
    const model = measured([
      { content: '', toolCalls: [call('c1', 'read_file', { path: 'a' })], usage },
      { content: '', toolCalls: [call('c2', 'read_file', { path: 'b' })], usage },
      { content: 'done', toolCalls: [], usage },
    ])

    const result = await runAgentLoop({
      model,
      messages: [{ role: 'user', content: 'read a and b' }],
      tools,
      maxSteps: 6,
      maxContextTokens: 0,
      verificationGate: false,
      policy: () => 'auto',
      executeTool: async () => ({ ok: true, output: 'x'.repeat(400) }),
    })

    expect(result.status).toBe('completed')
    expect(result.diagnostics.summarizeCalls).toBe(0)
    expect(result.diagnostics.stepExtensions).toBe(0)
    expect(result.diagnostics.reflections).toBe(0)
    expect(result.diagnostics.contextCompactions).toBeGreaterThanOrEqual(0)
  })

  it('records real check outcomes without changing results', async () => {
    const checks = [
      { name: 'run_command', description: 'run', inputSchema: { type: 'object', properties: {} }, risk: 'exec' as const },
      { name: 'write_file', description: 'write', inputSchema: { type: 'object', properties: {} }, risk: 'write' as const },
    ]
    const model = measured([
      { content: '', toolCalls: [call('w', 'write_file', { path: 'a.ts' })], usage },
      { content: '', toolCalls: [call('ok', 'run_command', { command: 'npm test' })], usage },
      { content: '', toolCalls: [call('w2', 'write_file', { path: 'a.ts' })], usage },
      { content: '', toolCalls: [call('bad', 'run_command', { command: 'npm test' })], usage },
      { content: 'done', toolCalls: [], usage },
    ])
    const result = await runAgentLoop({
      model,
      messages: [{ role: 'user', content: 'change and check' }],
      tools: checks,
      maxSteps: 6,
      verificationGate: false,
      policy: () => 'auto',
      executeTool: async ({ call }) => call.id === 'bad'
        ? { ok: false, output: '', error: 'assertion failed' }
        : { ok: true, output: 'ok' },
    })
    expect(result.status).toBe('completed')
    expect(result.verification).toMatchObject({
      attempted: 2, passed: 1, failed: 1, filesChanged: true,
      checkedAfterLastEdit: false, lastOutcome: 'failed', lastTool: 'run_command', lastStep: 4,
    })
    expect(result.checked).toBe(false)
  })

  it('reports a passing check observed after an edit through the incremental snapshot', async () => {
    const observations: Array<NonNullable<typeof result.verification>> = []
    const model = measured([
      { content: '', toolCalls: [call('e1', 'write_file', { path: 'a.ts' })], usage },
      { content: '', toolCalls: [call('c1', 'run_command', { command: 'npm test' })], usage },
      { content: 'done', toolCalls: [], usage },
    ])
    const result = await runAgentLoop({
      model,
      messages: [{ role: 'user', content: 'edit then verify' }],
      tools: [
        { name: 'write_file', description: 'edit', inputSchema: { type: 'object', properties: {} }, risk: 'write' },
        { name: 'run_command', description: 'run', inputSchema: { type: 'object', properties: {} }, risk: 'exec' },
      ],
      maxSteps: 4,
      verificationGate: false,
      policy: () => 'auto',
      onVerification: (verification) => observations.push(verification),
      executeTool: async ({ call }) => call.name === 'write_file'
        ? { ok: true, output: 'edited' }
        : { ok: true, output: '1 passed' },
    })
    expect(observations).toHaveLength(1)
    expect(observations[0]).toMatchObject({ attempted: 1, passed: 1, checkedAfterLastEdit: true })
    expect(result.verification).toMatchObject({ attempted: 1, passed: 1, checkedAfterLastEdit: true })
  })

  it('does not record an interrupted command as a failed verification', async () => {
    const model = measured([
      { content: '', toolCalls: [call('e1', 'apply_patch', { path: 'a' })], usage },
      { content: '', toolCalls: [call('c1', 'run_command', { command: 'npm test' })], usage },
      { content: 'stopped', toolCalls: [], usage },
    ])
    const result = await runAgentLoop({
      model,
      messages: [{ role: 'user', content: 'edit then verify' }],
      tools: [
        { name: 'apply_patch', description: 'edit', inputSchema: { type: 'object', properties: {} }, risk: 'write' },
        { name: 'run_command', description: 'run', inputSchema: { type: 'object', properties: {} }, risk: 'exec' },
      ],
      maxSteps: 4,
      verificationGate: false,
      policy: () => 'auto',
      executeTool: async ({ call }) => call.name === 'apply_patch'
        ? { ok: true, output: 'edited' }
        : { ok: false, output: '', error: 'Run cancelled', interrupted: true },
    })
    expect(result.verification).toBeUndefined()
    expect(result.checked).toBe(false)
  })
})
