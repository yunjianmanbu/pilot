import { describe, expect, it } from 'vitest'
import { evaluatePermission } from '../src/main/agent/permissions'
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

function evaluate(mode: ApprovalMode, permissionRules: PermissionRules = rules()) {
  return evaluatePermission({
    mode,
    tool: tool('remote_ssh'),
    call: call('remote_ssh', { hostId: 'host-1', command: 'uname -a' }),
    workspacePath: workspace,
    rules: permissionRules,
    sandboxed: false,
    sandboxAutoAllow: true,
  })
}

describe('remote_ssh 每次调用都要授权', () => {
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
