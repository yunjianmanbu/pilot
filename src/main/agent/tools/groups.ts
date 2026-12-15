/**
 * 按需下放的工具分组。
 *
 * 实测（2026-12）：每一步固定发送的 51 个工具定义约 22,324 token，占单步 prompt
 * 的 78%；其中 App 驱动与专员调度这两组在普通编码任务里一次都用不上，却每一步
 * 都要付一次钱，并且被计入上下文预算，把真正的工作内容挤到压缩阈值之外。
 *
 * 这些工具默认不下发，由 enable_tools 按组解锁。解锁只往列表尾部追加：已经发过
 * 的定义下标不变，所以 loop.ts 的 refreshTools 仍然走「纯追加」分支，prompt 缓存
 * 前缀继续命中（见 `src/main/agent/loop.ts:890` 的注释）。
 *
 * 专员座位的会话（seat）不延迟：那种会话本身就是围绕专员工具工作的。
 */
import type { AgentToolDefinition } from '../../../shared/types'
import {
  APP_CONTROL,
  APP_TARGETS,
  BROWSER_ACCOUNT,
  CODE_INTEL,
  CREATE_MCP_SERVER,
  CREATE_SKILL,
  DRIVE_PROBE,
  DRIVE_RECIPES,
  DRIVE_RUN,
  LIST_PROCESSES,
  LEARNING_LOG,
  LEARNING_RESEARCH,
  LIST_TOOLS,
  LIST_WINDOWS,
  PILOT_APP,
  PLAN_BATCHES,
  PROMOTE_TOOL,
  PROPOSE_SELF_UPDATE,
  READ_PROCESS_OUTPUT,
  REGISTER_TOOL,
  REMOTE_PILOT,
  REMOTE_SSH,
  ROLLBACK_TOOL,
  RUN_E2E,
  RUN_TOOL,
  SCHEDULE_TASK,
  SCREENSHOT,
  SPECIALIST,
  START_PROCESS,
  STOP_PROCESS,
} from './spec'
import {
  READ_EXECUTION_RECORDS,
  READ_SYSTEM_STRATEGY,
  REQUEST_SYSTEM_ACCESS,
} from '../system-access'

export interface ToolGroup {
  id: string
  /** enable_tools 描述里的一行说明：什么情况下值得解锁这一组。 */
  hint: string
  tools: readonly string[]
}

export const TOOL_GROUPS: readonly ToolGroup[] = [
  {
    id: 'app-drive',
    hint:
      'driving a real window or another desktop app: DevTools automation, drive_probe/drive_run, screenshots, ' +
      'platform logins, operating the Pilot UI, another paired Pilot. Code-only work needs none of it.',
    tools: [
      DRIVE_PROBE,
      DRIVE_RECIPES,
      DRIVE_RUN,
      APP_TARGETS,
      APP_CONTROL,
      SCREENSHOT,
      LIST_WINDOWS,
      BROWSER_ACCOUNT,
      PILOT_APP,
      REMOTE_PILOT,
      REMOTE_SSH,
    ],
  },
  {
    id: 'desk',
    hint:
      'organizing work instead of doing it: a specialist (专员) record, or scheduling a task to run later or repeatedly.',
    tools: [SPECIALIST, SCHEDULE_TASK],
  },
  {
    id: 'process',
    hint:
      'long-lived processes and browser-driven E2E runs: start_process, reading its output, stopping, listing, ' +
      'run_e2e. One-shot commands and tests use run_command instead.',
    tools: [START_PROCESS, READ_PROCESS_OUTPUT, STOP_PROCESS, LIST_PROCESSES, RUN_E2E],
  },
  {
    id: 'codebase',
    hint:
      'two heavyweight helpers: code_intel (language-server query) and plan_batches (a plan too large for one run). ' +
      'Skip it when the files you need are already known.',
    tools: [CODE_INTEL, PLAN_BATCHES],
  },
  {
    id: 'learning',
    hint:
      'self-chosen exploration while autonomous learning mode is on: read one allowlisted public source, then log the task and the stage result. ' +
      'Ordinary task work never needs it.',
    tools: [LEARNING_RESEARCH, LEARNING_LOG],
  },
  {
    id: 'evolve',
    hint:
      'changing Pilot itself: writing and registering a dynamic tool (toolsmith), saving a skill or an MCP server, ' +
      'diagnosing Pilot through its own run records and strategy. Ordinary repository work needs none of it.',
    tools: [
      LIST_TOOLS,
      REGISTER_TOOL,
      ROLLBACK_TOOL,
      PROMOTE_TOOL,
      RUN_TOOL,
      CREATE_MCP_SERVER,
      CREATE_SKILL,
      REQUEST_SYSTEM_ACCESS,
      READ_EXECUTION_RECORDS,
      READ_SYSTEM_STRATEGY,
      PROPOSE_SELF_UPDATE,
    ],
  },
]

const GROUP_BY_TOOL = new Map<string, ToolGroup>()
for (const group of TOOL_GROUPS) {
  for (const name of group.tools) GROUP_BY_TOOL.set(name, group)
}

export function toolGroup(id: string): ToolGroup | undefined {
  return TOOL_GROUPS.find((group) => group.id === id)
}

/** 这个工具属于哪个可延迟组；不属于任何组时返回 undefined（即默认下发）。 */
export function groupOfTool(name: string): ToolGroup | undefined {
  return GROUP_BY_TOOL.get(name)
}

export function isDeferredTool(name: string): boolean {
  return GROUP_BY_TOOL.has(name)
}

/**
 * 去掉尚未解锁的延迟工具。解锁集合只增不减，所以同一轮 run 里 feed 出去的列表
 * 始终是上一次的超集——这是缓存前缀能继续命中的前提。
 */
export function filterDeferredTools(
  tools: AgentToolDefinition[],
  unlocked: ReadonlySet<string>,
): AgentToolDefinition[] {
  return tools.filter((tool) => {
    const group = GROUP_BY_TOOL.get(tool.name)
    return !group || unlocked.has(group.id)
  })
}

/** 默认不下发、仍需 enable_tools 解锁的工具名集合（用于提示词与测试断言）。 */
export function deferredToolNames(): string[] {
  return [...GROUP_BY_TOOL.keys()]
}
