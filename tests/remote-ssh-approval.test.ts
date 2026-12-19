import { describe, expect, it } from 'vitest'
import { evaluatePermission } from '../src/main/agent/permissions'
import { resolveToolPolicy } from '../src/main/agent/permission-policy'
import { defaults } from '../src/main/store-schema'
import { pilotTools } from '../src/main/agent/tools'
import type { AgentToolDefinition, ApprovalMode, PermissionRules, ToolCall } from '../src/shared/types'

const tools = new Map(pilotTools.map((entry) => [entry.name, entry]))
const workspace = process.cwd()

function tool(name: string): AgentToolDefinition {
  const found = tools.get(name)
  if (!found) throw new Error(`missing tool ${name}`)
  return found
}

function call(name: string, args: Record<string, unknown>): ToolCall {
  return { id: 'call-1', name, arguments: args }
}

function rules(overrides: Partial<PermissionRules> = {}): PermissionRules {
  return { allow: [], ask: [], deny: [], ...overrides }
}

function evaluate(
  mode: ApprovalMode,
  permissionRules: PermissionRules = rules(),
  options: { remoteSshApproved?: boolean } = {},
) {
  return evaluatePermission({
    mode,
    tool: tool('remote_ssh'),
    call: call('remote_ssh', { hostId: 'host-1', command: 'uname -a' }),
    workspacePath: workspace,
    rules: permissionRules,
    sandboxed: false,
    sandboxAutoAllow: true,
    ...(options.remoteSshApproved === undefined
      ? {}
      : { remoteSshApproved: options.remoteSshApproved }),
  })
}

describe('remote_ssh 每次任务先要授权一次', () => {
  it('全部自动模式下仍然弹框询问，而不是走分类器', () => {
    const verdict = evaluate('auto')
    expect(verdict.action).toBe('ask')
    expect(verdict.reason).toContain('远程 SSH')
  })

  it('显式 allow 规则也不能跳过授权', () => {
    const verdict = evaluate('auto', rules({ allow: ['remote_ssh'] }))
    expect(verdict.action).toBe('ask')
  })

  it('逐条审批模式下同样询问', () => {
    expect(evaluate('ask').action).toBe('ask')
  })

  it('计划模式与不要询问模式不能弹框，直接拒绝', () => {
    expect(evaluate('plan').action).toBe('deny')
    expect(evaluate('dontAsk').action).toBe('deny')
  })

  it('acceptEdits 模式下也要求授权', () => {
    expect(evaluate('acceptEdits').action).toBe('ask')
  })
})

describe('一次任务授权一次：同一任务内已批准过 remote_ssh 后不再重复询问', () => {
  it('未批准过时仍先询问一次（全部自动模式也一样）', () => {
    expect(evaluate('auto').action).toBe('ask')
    expect(evaluate('auto', rules(), { remoteSshApproved: false }).action).toBe('ask')
  })

  it('批准过后同一任务内直接放行，不再弹框', () => {
    const verdict = evaluate('auto', rules(), { remoteSshApproved: true })
    expect(verdict.action).toBe('allow')
  })

  it('逐条审批模式批准过一次后，同一任务内也不再重复询问', () => {
    expect(evaluate('ask', rules(), { remoteSshApproved: true }).action).toBe('allow')
  })

  it('计划模式和不要询问模式仍直接拒绝，授权不放行', () => {
    expect(evaluate('plan', rules(), { remoteSshApproved: true }).action).toBe('deny')
    expect(evaluate('dontAsk', rules(), { remoteSshApproved: true }).action).toBe('deny')
  })

  it('显式 deny 规则仍然拦住已授权的 remote_ssh', () => {
    const verdict = evaluate('auto', rules({ deny: ['remote_ssh'] }), { remoteSshApproved: true })
    expect(verdict.action).not.toBe('allow')
  })
})

describe('策略层透传本次任务的远程 SSH 授权', () => {
  function policyInput(remoteSshApproved: boolean) {
    const settings = defaults().settings
    return {
      tool: tool('remote_ssh'),
      call: call('remote_ssh', { hostId: 'host-1', command: 'uname -a' }),
      review: null,
      approvalMode: () => settings.defaultApprovalMode as ApprovalMode,
      remoteSshApproved,
      workspacePath: workspace,
      settings,
      sandboxEnabled: false,
      learningEnabled: false,
      classify: async () => ({ decision: 'allow' as const, reason: 'test', failed: false }),
      classifierModel: 'test-model',
      prompt: 'test',
      transcript: () => [],
      signal: new AbortController().signal,
      onClassifierAllow: () => undefined,
      onClassifierBlock: () => ({ consecutive: 0, total: 0, pause: false }),
      onPauseAllAuto: async () => undefined,
    }
  }

  it('未授权时询问；同一任务已授权后直接放行', async () => {
    expect((await resolveToolPolicy(policyInput(false))).decision).toBe('ask')
    expect((await resolveToolPolicy(policyInput(true))).decision).toBe('auto')
  })
})
