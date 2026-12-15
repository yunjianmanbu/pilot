// 座位是专员业务的唯一入口：会话 → 座位，普通会话没有座位。
//
// 这组断言守的是「解耦」本身：
//   1. 普通工作区会话 resolveSeat 返回 null，行为与不认识专员时完全一样；
//   2. 专员会话的工具下发面、执行拒绝、工位目录、提示词、余量全部从座位取，
//      不各自复制一份判据（工具名集合与下发列表必须逐项对齐）；
//   3. 余量按会话去重、pending 只算排队。

import { describe, expect, it } from 'vitest'
import { resolveSeat, seatCapacity, seatFor } from '../src/main/agent/specialist-seat'
import { seatPromptLines } from '../src/main/agent/specialist-prompt'
import { pilotTools } from '../src/main/agent/tools'
import type { Store } from '../src/main/store'
import type {
  Specialist,
  SpecialistCapability,
  SpecialistDispatch,
} from '../src/shared/types'

function specialist(overrides: Partial<Specialist> = {}): Specialist {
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
    capabilities: [] as SpecialistCapability[],
    keywords: [],
    autonomy: 'partner',
    updatedAt: new Date(0).toISOString(),
    ...overrides,
  }
}

function dispatch(sessionId: string, pending = false): SpecialistDispatch {
  return { id: `d-${sessionId}-${pending}`, sessionId, pending } as unknown as SpecialistDispatch
}

function fakeStore(
  owner: Specialist | null,
  options: { dispatches?: SpecialistDispatch[]; running?: string[]; machineActiveRuns?: number } = {},
): Store {
  const running = new Set(options.running ?? [])
  return {
    specialistForSession: (sessionId: string) =>
      owner && sessionId === owner.sessionId ? owner : null,
    specialistDispatches: (specialistId: string) =>
      owner && specialistId === owner.id ? (options.dispatches ?? []) : [],
    isRunning: (sessionId: string) => running.has(sessionId),
    runningCount: () => options.machineActiveRuns ?? 0,
    specialistDeskRoot: () => 'C:/Users/tester/Documents/Pilot/specialists',
  } as unknown as Store
}

describe('resolveSeat', () => {
  it('普通工作区会话没有座位', () => {
    const store = fakeStore(specialist())
    expect(resolveSeat(store, '一条普通会话')).toBeNull()
    expect(resolveSeat(store, '')).toBeNull()
    expect(resolveSeat(store, null)).toBeNull()
  })

  it('专员自己的会话坐上一把椅子，指向同一条职责记录', () => {
    const owner = specialist({ primaryRoot: 'E:/code/agent/manbu-agent-workspace' })
    const seat = resolveSeat(fakeStore(owner), 'session-1')
    expect(seat?.specialist.id).toBe('spec-1')
    expect(seat?.deskWorkspace).toBe('E:/code/agent/manbu-agent-workspace')
  })

  it('主仓库留空时落在自己的 spec-<id> 专用目录，不借用活动工作区', () => {
    const seat = seatFor(fakeStore(specialist()), specialist())
    expect(seat.deskWorkspace).toContain('specialists')
    expect(seat.deskWorkspace).toContain('spec-spec1')
  })
})

describe('座位的工具下发面', () => {
  it('系统工具根本不在列表里，派单与待办还在', () => {
    const seat = seatFor(fakeStore(specialist()), specialist())
    const names = seat.tools(pilotTools).map((tool) => tool.name)
    for (const systemTool of ['run_shell', 'read_file', 'write_file', 'apply_patch', 'git_status']) {
      expect(names).not.toContain(systemTool)
    }
    expect(names).toContain('specialist')
    expect(names).toContain('add_todo')
  })

  it('toolNames 与下发列表是同一份判据（不会一处放行一处摘掉）', () => {
    const owner = specialist({ capabilities: ['schedule', 'workspace', 'remote', 'memory'] })
    const seat = seatFor(fakeStore(owner), owner)
    const names = new Set(seat.tools(pilotTools).map((tool) => tool.name))
    for (const tool of pilotTools) {
      expect(names.has(tool.name)).toBe(seat.toolNames.has(tool.name))
    }
  })

  it('执行层拒绝文案指回派单，座位内的工具不拒绝', () => {
    const seat = seatFor(fakeStore(specialist()), specialist())
    expect(seat.refusal('run_shell')).toContain('dispatch')
    expect(seat.refusal('add_todo')).toBeNull()
    expect(seat.refusal('specialist')).toBeNull()
  })
})

describe('座位的提示词与余量', () => {
  it('提示词由座位给出，和 specialist-prompt 是同一份', () => {
    const owner = specialist()
    const seat = seatFor(fakeStore(owner), owner)
    expect(seat.promptLines()).toEqual(seatPromptLines(owner))
    expect(seat.promptLines().join('\n')).toContain('dispatch')
  })

  it('余量按会话去重，pending 只算排队', () => {
    const owner = specialist()
    const store = fakeStore(owner, {
      dispatches: [dispatch('a'), dispatch('a'), dispatch('b'), dispatch('', true)],
      running: ['a'],
      machineActiveRuns: 3,
    })
    const capacity = seatCapacity(store, owner)
    expect(capacity).toMatchObject({
      limit: 2,
      running: 1,
      queued: 1,
      free: 0,
      machineActiveRuns: 3,
    })
  })

  it('满额时没有余量，空载时余量等于上限', () => {
    const owner = specialist()
    const busy = seatCapacity(fakeStore(owner, { dispatches: [dispatch('a'), dispatch('b')], running: ['a', 'b'] }), owner)
    expect(busy.free).toBe(0)
    const idle = seatCapacity(fakeStore(owner), owner)
    expect(idle).toMatchObject({ limit: 2, running: 0, queued: 0, free: 2 })
  })
})
