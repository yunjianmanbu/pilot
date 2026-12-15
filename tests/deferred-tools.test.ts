/**
 * 按需下放工具（`src/main/agent/tools/groups.ts`）的回归测试。
 *
 * 这一层唯一不能破的约定是「解锁只往尾部追加」：loop.ts 的 refreshTools
 * 靠它保持已下发定义的下标不变，prompt 缓存前缀才继续命中。改分组名单时
 * 如果让某个工具从中间消失，缓存会在这一步整体失效。
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import type { AgentToolDefinition, ToolCall } from '../src/shared/types'
import {
  ENABLE_TOOLS,
  TOOL_GROUPS,
  deferredToolNames,
  executePilotTool,
  filterDeferredTools,
  groupOfTool,
  isDeferredTool,
  pilotTools,
  toolGroup,
  type ToolHost,
} from '../src/main/agent/tools'
import { buildSystemPrompt } from '../src/main/agent/prompt'
import {
  runAgentLoop,
  type ModelClient,
  type ModelRequest,
  type ModelResponse,
} from '../src/main/agent/loop'

const signal = new AbortController().signal

function host(overrides: Partial<ToolHost> = {}): ToolHost {
  return { root: process.cwd(), sandbox: null, ...overrides } as ToolHost
}

describe('按需下放的工具分组', () => {
  it('每个分组里的工具名都真的存在于 pilotTools', () => {
    const names = new Set(pilotTools.map((tool) => tool.name))
    for (const group of TOOL_GROUPS) {
      expect(group.tools.length).toBeGreaterThan(0)
      for (const name of group.tools) {
        expect(names.has(name), `${group.id} 里的 ${name} 不在 pilotTools 中`).toBe(true)
      }
    }
  })

  it('同一个工具不会被归进两个分组', () => {
    const seen = new Map<string, string>()
    for (const group of TOOL_GROUPS) {
      for (const name of group.tools) {
        expect(seen.get(name), `${name} 同时出现在 ${seen.get(name)} 与 ${group.id}`).toBeUndefined()
        seen.set(name, group.id)
      }
    }
    expect(deferredToolNames().sort()).toEqual([...seen.keys()].sort())
  })

  it('默认集合不含任何延迟工具，但仍保留 enable_tools 自己', () => {
    const offered = filterDeferredTools(pilotTools, new Set()).map((tool) => tool.name)
    for (const name of deferredToolNames()) expect(offered).not.toContain(name)
    expect(offered).toContain(ENABLE_TOOLS)
    // 常用工具一个都不能少：读、改、命令、计划、委托、记忆。
    for (const name of [
      'read_file',
      'apply_patch',
      'write_file',
      'run_command',
      'run_shell',
      'update_plan',
      'add_todo',
      'remember',
      'subagent',
      'explore',
    ]) {
      expect(offered).toContain(name)
    }
  })

  it('解锁后集合是未解锁集合的严格超集，差别正好是那一组', () => {
    const base = filterDeferredTools(pilotTools, new Set())
    const unlocked = filterDeferredTools(pilotTools, new Set(['app-drive']))
    const baseNames = new Set(base.map((tool) => tool.name))
    const unlockedNames = new Set(unlocked.map((tool) => tool.name))
    expect(unlocked.length).toBeGreaterThan(base.length)
    // 已有的一个不少：少一个就是「removed > 0」，loop 会整体换掉数组、缓存失效。
    for (const name of baseNames) expect(unlockedNames.has(name)).toBe(true)
    const added = [...unlockedNames].filter((name) => !baseNames.has(name)).sort()
    expect(added).toEqual([...TOOL_GROUPS[0]!.tools].sort())
  })

  it('两组都解锁后恢复完整集合，解锁空集合等于未解锁', () => {
    const all = filterDeferredTools(pilotTools, new Set(TOOL_GROUPS.map((group) => group.id)))
    expect(all.map((tool) => tool.name).sort()).toEqual(pilotTools.map((tool) => tool.name).sort())
    expect(filterDeferredTools(pilotTools, new Set())).toHaveLength(
      pilotTools.length - deferredToolNames().length,
    )
  })

  it('分组查询接口与分组名单一致', () => {
    expect(groupOfTool(TOOL_GROUPS[0]!.tools[0]!)).toBe(TOOL_GROUPS[0])
    expect(isDeferredTool('read_file')).toBe(false)
    expect(isDeferredTool(TOOL_GROUPS[0]!.tools[0]!)).toBe(true)
    expect(toolGroup('app-drive')).toBe(TOOL_GROUPS[0])
    expect(toolGroup('nope')).toBeUndefined()
  })
})

describe('enable_tools', () => {
  it('解锁成功后回报这一组包含哪些工具', async () => {
    const calls: string[] = []
    const result = await executePilotTool(
      ENABLE_TOOLS,
      { group: 'app-drive' },
      host({
        enableToolGroup: (groupId) => {
          calls.push(groupId)
          return { ok: true, tools: [...toolGroup(groupId)!.tools] }
        },
      }),
      signal,
    )
    expect(result.ok).toBe(true)
    expect(calls).toEqual(['app-drive'])
    expect(result.output).toContain('app_control')
  })

  it('未知分组直接报错，并把可用的组名列出来', async () => {
    const result = await executePilotTool(
      ENABLE_TOOLS,
      { group: 'nope' },
      host({ enableToolGroup: () => ({ ok: true, tools: [] }) }),
      signal,
    )
    expect(result.ok).toBe(false)
    expect(result.error).toContain('app-drive')
    expect(result.error).toContain('desk')
  })

  it('会话不支持按需下放时如实说明，而不是假装解锁', async () => {
    const result = await executePilotTool(ENABLE_TOOLS, { group: 'desk' }, host(), signal)
    expect(result.ok).toBe(false)
    expect(result.error).toContain('already offered')
  })

  it('分派器把解锁结果原样转成工具结果', async () => {
    const result = await executePilotTool(
      ENABLE_TOOLS,
      { group: 'desk' },
      host({ enableToolGroup: () => ({ ok: false, error: '座位会话不延迟' }) }),
      signal,
    )
    expect(result.ok).toBe(false)
    expect(result.error).toBe('座位会话不延迟')
  })
})

describe('系统提示词与延迟工具的衔接', () => {
  const prompt = (): string =>
    buildSystemPrompt({
      root: 'E:/tmp/ws',
      topLevel: 'ws',
      memory: [],
      profile: null,
      plan: null,
      selfUpdate: false,
    } as never)

  it('提示词告诉模型工具是分批下发的，缺工具时先解锁', () => {
    const text = prompt()
    expect(text).toContain(ENABLE_TOOLS)
    // 延迟组被引用到的规则句必须补上解锁指引，否则模型只会报告「没有这个工具」。
    expect(text).toContain('app-drive')
    expect(text).toContain('"desk"')
  })
})

/** 和 loop-cross-run-reads.test.ts 同一套脚本化客户端。 */
function scripted(responses: ModelResponse[]): ModelClient & { requests: ModelRequest[] } {
  let index = 0
  const client = {
    requests: [] as ModelRequest[],
    async complete(request: ModelRequest): Promise<ModelResponse> {
      client.requests.push(request)
      const next = responses[index]
      index += 1
      return next ?? turn('done')
    },
  }
  return client
}

function turn(content: string, toolCalls: ToolCall[] = []): ModelResponse {
  return { content, toolCalls, usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 } }
}

describe('解锁后 prompt 缓存前缀', () => {
  /**
   * 这是本机制的命门：工具定义是 provider 取包的第一块，一旦列表形状变了（中间的
   * 定义位移、或某个定义被删），缓存从那里起全部失效。所以解锁必须表现为「只往
   * 尾部追加」——loop.ts:898 的 removed === 0 分支。
   */
  it('第二步新增的工具只出现在尾部，已下发的定义一个不动', async () => {
    const unlocked = new Set<string>()
    const model = scripted([
      turn('', [{ id: 'e1', name: ENABLE_TOOLS, arguments: { group: 'app-drive' } }]),
      turn('done'),
    ])
    await runAgentLoop({
      model,
      messages: [{ role: 'user', content: 'do the thing' }],
      tools: filterDeferredTools(pilotTools, unlocked),
      pullTools: () => filterDeferredTools(pilotTools, unlocked),
      maxSteps: 3,
      verificationGate: false,
      policy: () => 'auto',
      executeTool: async ({ call }: { call: ToolCall }) => {
        // 真实链路里这一步是 host.enableToolGroup，它只记意图，下一步才生效。
        if (call.name === ENABLE_TOOLS) unlocked.add(String(call.arguments['group']))
        return { ok: true, output: 'unlocked', metadata: {} }
      },
    })

    expect(model.requests.length).toBeGreaterThanOrEqual(2)
    const first = model.requests[0]!.tools as AgentToolDefinition[]
    const second = model.requests[1]!.tools as AgentToolDefinition[]
    expect(second.length).toBeGreaterThan(first.length)
    expect(second.slice(0, first.length).map((tool) => tool.name)).toEqual(
      first.map((tool) => tool.name),
    )
    const added = second.slice(first.length).map((tool) => tool.name).sort()
    expect(added).toEqual([...TOOL_GROUPS[0]!.tools].sort())
  })

  /**
   * 2026-12-13 的真实故障（`%APPDATA%\Pilot Dev\sessions` 实测）：装配时
   * `tools = applyToolGroups(tools)` 把候选集本身裁成了「此刻已解锁」的列表。
   * 解锁只往 unlockedToolGroups 加一个 id，而 pullTools 每一步都从那份已裁剪的
   * tools 里取，永远取不到新工具；于是 enable_tools 回「已解锁」，模型下一次
   * 调用仍是 `Unknown tool: start_process`。4 次解锁、6 次调用无一成功。
   *
   * 下面这条用例盯的就是装配写法：裁剪只允许出现在 offeredTools() 出口。
   */
  it('runner 的候选集不被延迟裁剪覆写，初始下发与 pullTools 走同一个出口', () => {
    const source = readFileSync(new URL('../src/main/agent/runner.ts', import.meta.url), 'utf8')
    expect(source).not.toMatch(/\btools\s*=\s*(?:applyToolGroups|filterDeferredTools)\s*\(\s*tools/)
    expect(source).toContain('const pullTools = offeredTools')
    expect(source).toContain('tools: offeredTools(),')
  })

  it('候选集完整时，解锁后下一步的列表立刻带上整组工具', async () => {
    const unlocked = new Set<string>()
    // 模拟 runner 修好后的装配：候选集始终完整，裁剪只发生在出口上。
    const offered = (): AgentToolDefinition[] => filterDeferredTools(pilotTools, unlocked)
    const model = scripted([
      turn('', [{ id: 'p1', name: ENABLE_TOOLS, arguments: { group: 'process' } }]),
      turn('done'),
    ])
    await runAgentLoop({
      model,
      messages: [{ role: 'user', content: 'start the dev server' }],
      tools: offered(),
      pullTools: offered,
      maxSteps: 3,
      verificationGate: false,
      policy: () => 'auto',
      executeTool: async ({ call }: { call: ToolCall }) => {
        if (call.name === ENABLE_TOOLS) unlocked.add(String(call.arguments['group']))
        return { ok: true, output: 'unlocked', metadata: {} }
      },
    })

    const first = model.requests[0]!.tools as AgentToolDefinition[]
    const second = model.requests[1]!.tools as AgentToolDefinition[]
    expect(first.map((tool) => tool.name)).not.toContain('start_process')
    expect(second.map((tool) => tool.name)).toContain('start_process')
  })
})
