// 专员工位只拿 Pilot 自己的能力，不拿系统能力。
//
// 起因是一次真实的误执行：用户让专员001「统计 pilot 代码量」，专员没有派单，
// 而是自己用 shell 数完直接汇报。根因不是提示词写得不狠，而是工具列表里
// 本来就摆着 run_shell / read_file —— 模型看到就会用。
//
// 所以这里的断言全部落在「下发面」：系统工具必须根本不在列表里，而不是
// 调用时再拒。最后几条覆盖能力开关与普通会话（不受影响）。

import { describe, expect, it } from 'vitest'
import {
  filterSpecialistTools,
  specialistToolAllowed,
  specialistToolNames,
  specialistToolRefusal,
} from '../src/main/agent/specialist-tools'
import { pilotTools } from '../src/main/agent/tools'
import type { AgentToolDefinition, Specialist, SpecialistCapability } from '../src/shared/types'

function specialist(capabilities: SpecialistCapability[] = []): Specialist {
  return {
    id: 'spec-1',
    kind: 'general',
    name: '专员001',
    primaryRoot: '',
    memberRoots: [],
    goals: [],
    stage: 'build',
    evidence: [],
    sessionId: 'session-1',
    scope: 'all',
    workspacePaths: [],
    remoteScope: 'all',
    remoteHostIds: [],
    parentId: '',
    capabilities,
    keywords: [],
    autonomy: 'partner',
    updatedAt: new Date(0).toISOString(),
  }
}

const ALL_CAPABILITIES: SpecialistCapability[] = [
  'tools',
  'skills',
  'mcp',
  'schedule',
  'spawn',
  'self-improve',
  'workspace',
  'remote',
  'batch',
  'delegate',
  'memory',
]

describe('specialistToolNames', () => {
  it('没有任何能力时仍然给派单和待办', () => {
    const names = specialistToolNames(specialist([]))
    expect([...names].sort()).toEqual(['add_todo', 'specialist'])
  })

  it('能力开关逐档追加，不开关就没有', () => {
    expect(specialistToolNames(specialist(['schedule'])).has('schedule_task')).toBe(true)
    expect(specialistToolNames(specialist([])).has('schedule_task')).toBe(false)
    expect(specialistToolNames(specialist(['workspace'])).has('pilot_app')).toBe(true)
    expect(specialistToolNames(specialist(['remote'])).has('remote_pilot')).toBe(true)
    // 控制面远程执行：通过它在对端跑命令（如 mac-mini 上的 iOS 打包），仍属 remote 能力。
    expect(specialistToolNames(specialist(['remote'])).has('remote_ssh')).toBe(true)
    expect(specialistToolNames(specialist([])).has('remote_ssh')).toBe(false)
    expect(specialistToolNames(specialist(['batch'])).has('plan_batches')).toBe(true)
    expect(specialistToolNames(specialist(['memory'])).has('remember')).toBe(true)
    expect(specialistToolNames(specialist(['memory'])).has('remember_preference')).toBe(true)
    expect(specialistToolNames(specialist(['skills'])).has('use_skill')).toBe(true)
  })

  it('「tools」这一档不再等于全量内置工具', () => {
    // 这一档的原义是「会话暴露的每个内置工具」，在专员工位上它必须不放大任何东西：
    // 否则 run_shell 会顺着它回到工具列表，问题原样复发。
    const withTools = specialistToolNames(specialist(['tools']))
    const withoutTools = specialistToolNames(specialist([]))
    expect([...withTools].sort()).toEqual([...withoutTools].sort())
  })

  it('self-improve 只放行自检类，不放行系统工具', () => {
    const names = specialistToolNames(specialist(['self-improve']))
    expect(names.has('propose_self_update')).toBe(true)
    expect(names.has('read_execution_records')).toBe(true)
    expect(names.has('run_shell')).toBe(false)
    expect(names.has('read_file')).toBe(false)
  })

  it('没有专员（普通会话）时判据不约束任何工具', () => {
    expect(specialistToolNames(null).size).toBe(0)
    expect(specialistToolAllowed('run_shell', null)).toBe(true)
    expect(specialistToolAllowed('read_file', undefined)).toBe(true)
  })
})

describe('filterSpecialistTools', () => {
  it('全能力专员也拿不到任何系统工具', () => {
    const tools = filterSpecialistTools(pilotTools, specialist(ALL_CAPABILITIES))
    const names = tools.map((tool) => tool.name)
    for (const system of [
      'run_shell',
      'run_command',
      'start_process',
      'read_file',
      'write_file',
      'apply_patch',
      'list_directory',
      'search_files',
      'project_map',
      'code_intel',
      'git_status',
      'git_diff',
      'screenshot',
      'app_control',
      'drive_run',
      'browser_account',
      'toolsmith',
    ]) {
      expect(names).not.toContain(system)
    }
    // 剩下的全是控制面：派单本身在，别的都被挡掉了。
    expect(names).toContain('specialist')
    expect(names).toContain('add_todo')
    expect(tools.length).toBeLessThan(pilotTools.length / 2)
  })

  it('过滤是幂等的：连续过滤结果不变', () => {
    const once = filterSpecialistTools(pilotTools, specialist(ALL_CAPABILITIES))
    const twice = filterSpecialistTools(once, specialist(ALL_CAPABILITIES))
    expect(twice.map((tool) => tool.name)).toEqual(once.map((tool) => tool.name))
  })

  it('插件与动态工具也挡在门外（它们不叫 run_shell 也照样能执行）', () => {
    const foreign: AgentToolDefinition[] = [
      {
        name: 'plugin__ledger__balance',
        description: '查台账',
        inputSchema: { type: 'object', properties: {} },
        risk: 'read',
        source: 'plugin',
      },
      {
        name: 'mcp__filesystem__read',
        description: '读文件',
        inputSchema: { type: 'object', properties: {} },
        risk: 'read',
        source: 'mcp',
      },
    ]
    expect(filterSpecialistTools(foreign, specialist(ALL_CAPABILITIES))).toHaveLength(0)
    // 普通会话不受影响。
    expect(filterSpecialistTools(foreign, null)).toHaveLength(2)
  })

  it('specialist 工具描述在工位上不再点名系统工具，改说派单', () => {
    const desk = filterSpecialistTools(pilotTools, specialist(ALL_CAPABILITIES))
    const view = desk.find((tool) => tool.name === 'specialist')
    expect(view).toBeTruthy()
    const text = view!.description
    // 调用点旁边教模型用 shell 的句子必须消失。
    expect(text).not.toContain('run_shell')
    expect(text).not.toContain('write_file')
    expect(text).not.toContain('apply_patch')
    // 「没匹配就在这条会话自己做」同样不能留给工位。
    expect(text).not.toContain('do the work here in this session')
    // 改成工位自己的执行方式。
    expect(text).toContain('action=dispatch')
    // 工位也有查进度的地方：不然它只能回答「不知道」或再派一次。
    expect(text).toContain('action=dispatches')
  })

  it('普通会话看到的 specialist 描述保持原样（不被工位视角改写）', () => {
    const original = pilotTools.find((tool) => tool.name === 'specialist')!
    const desk = filterSpecialistTools(pilotTools, specialist(ALL_CAPABILITIES))
    const view = desk.find((tool) => tool.name === 'specialist')!
    expect(view.description).not.toEqual(original.description)
    expect(original.description).toContain('run_shell')
  })
})

describe('specialistToolRefusal', () => {
  it('把「该怎么做」说清楚：派单，而不是在这里跑', () => {
    const text = specialistToolRefusal('run_shell')
    expect(text).toContain('run_shell')
    expect(text).toContain('dispatch')
    expect(text).not.toContain('Unknown tool')
  })
})
