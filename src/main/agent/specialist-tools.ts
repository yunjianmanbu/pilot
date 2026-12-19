// 专员工位只拿「Pilot 自己的能力」，不拿系统能力。
//
// 用户对专员的定位是控制面：它调度、汇报、查余量，具体执行落在目标工作区的
// 执行会话里。只要把 `run_shell` / `read_file` / `git_*` 这类系统工具摆在它面前，
// 模型就会顺手自己干（「统计 pilot 代码量」被它用 shell 数完直接汇报，正是这样发生的），
// 提示词里写多少遍「不要在这里执行」都挡不住——工具列表本身就是最强的一层暗示。
//
// 所以这一层不是提示词，而是下发面：专员会话的 tools 只保留控制面能力，
// 系统能力从列表里根本消失（模型看不到，也就无从调用）。
import type { AgentToolDefinition, Specialist, SpecialistCapability } from '../../shared/types'
import {
  ADD_TODO,
  PILOT_APP,
  PLAN_BATCHES,
  PROPOSE_SELF_UPDATE,
  REMEMBER,
  REMEMBER_PREFERENCE,
  REMOTE_PILOT,
  REMOTE_SSH,
  SCHEDULE_TASK,
  SPECIALIST,
  USE_SKILL,
} from './tools/spec'
import { READ_EXECUTION_RECORDS, READ_SYSTEM_STRATEGY, REQUEST_SYSTEM_ACCESS } from './system-access'

/** 每个工位都保留的两件：派单/查进度/查余量/记证据，以及给用户留待办。 */
const BASE_TOOLS: readonly string[] = [SPECIALIST, ADD_TODO]

/**
 * 按能力开关追加的控制面工具。
 *
 * 注意 `tools` 这一档**不在这里出现**：它的原义是「会话暴露的每个内置工具」，
 * 但专员座位上没有系统工具可给，执行一律走派单。这一档在专员会话里等于「无增加」。
 */
const CAPABILITY_TOOLS: Partial<Record<SpecialistCapability, readonly string[]>> = {
  schedule: [SCHEDULE_TASK],
  workspace: [PILOT_APP],
  batch: [PLAN_BATCHES],
  remote: [REMOTE_PILOT, REMOTE_SSH],
  memory: [REMEMBER, REMEMBER_PREFERENCE],
  skills: [USE_SKILL],
  'self-improve': [
    PROPOSE_SELF_UPDATE,
    REQUEST_SYSTEM_ACCESS,
    READ_EXECUTION_RECORDS,
    READ_SYSTEM_STRATEGY,
  ],
}

/** 一个工位现在能拿到的工具名（纯函数：提示词、权限层、单测共用同一份判据）。 */
export function specialistToolNames(specialist: Specialist | null | undefined): Set<string> {
  if (!specialist) return new Set()
  const names = new Set<string>(BASE_TOOLS)
  for (const capability of specialist.capabilities ?? []) {
    for (const name of CAPABILITY_TOOLS[capability] ?? []) names.add(name)
  }
  return names
}

/** 这条工具能不能给这个工位。null/undefined 的专员（普通会话）不受此判据约束。 */
export function specialistToolAllowed(
  name: string,
  specialist: Specialist | null | undefined,
): boolean {
  if (!specialist) return true
  return specialistToolNames(specialist).has(name)
}

/**
 * 把系统工具从工位的工具列表里摘掉。
 *
 * 幂等：`tools` 已经过滤过一遍再过滤一次结果不变，所以调用点可以在「组装完成时」
 * 和「每一步重新拉取时」各调一次，不必担心顺序。
 */
export function filterSpecialistTools(
  tools: AgentToolDefinition[],
  specialist: Specialist | null | undefined,
): AgentToolDefinition[] {
  if (!specialist) return tools
  const allowed = specialistToolNames(specialist)
  return tools.filter((tool) => allowed.has(tool.name)).map(deskToolView)
}

/** 工具被摘掉时给模型的一句解释（只在它真的去调用时出现）。 */
export function specialistToolRefusal(name: string): string {
  return (
    `工具 ${name} 不在专员工位上：这个座位只做调度、汇报和余量，` +
    '执行要派给目标工作区的会话（specialist action=dispatch）。' +
    '不要在这里自己跑命令或读写文件。'
  )
}

/**
 * `specialist` 工具的描述原本是给普通会话写的，里面当着模型的面点了几个系统工具名：
 * 「the work itself still goes through the normal tools: … run_shell / write_file / apply_patch」。
 * 在工位上那句话等于在调用点旁边教模型用 shell，提示词里写多少遍「不要自己执行」
 * 都压不住；所以下发前把这两句换掉，改成工位自己的执行方式。
 *
 * 用正则而不是整句字面量：描述后半段的例子列表以后增删，这里仍然命中；
 * 若整句改成别的说法，测试里的 `not.toContain('run_shell')` 会变红提醒补规则。
 */
const SYSTEM_TOOL_SENTENCE = /\s*the work itself still goes through the normal tools:[^.]*\./i
const DO_IT_HERE_SENTENCE = /\s*no match means you do the work here in this session\./i

const DESK_EXECUTION_NOTE =
  ' On a specialist desk there are no system tools at all: the change itself goes out through action=dispatch into a session of the target workspace, and the proof comes back from that session. Never run the work in this conversation, and never treat a miss as permission to do it here. To see where a dispatched task stands, call action=dispatches — the read-only progress list for this desk (same states as the workbench board).'

/** 工位视角的工具描述：只改 `specialist` 这一条，其余原样。 */
function deskToolView(tool: AgentToolDefinition): AgentToolDefinition {
  if (tool.name !== SPECIALIST) return tool
  const description = tool.description
    .replace(SYSTEM_TOOL_SENTENCE, '')
    .replace(DO_IT_HERE_SENTENCE, '')
  return { ...tool, description: description + DESK_EXECUTION_NOTE }
}
