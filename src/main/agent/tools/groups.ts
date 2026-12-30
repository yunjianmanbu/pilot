/**
 * 按需下放的工具分组。
 *
 * 实测（2026-12）：每一步固定发送的 51 个工具定义约 22,324 token，占单步 prompt
 * 的 78%；其中 App 驱动等几组在普通编码任务里一次都用不上，却每一步
 * 都要付一次钱，并且被计入上下文预算，把真正的工作内容挤到压缩阈值之外。
 *
 * 这些工具默认不下发，由 enable_tools 按组解锁。解锁只往列表尾部追加：已经发过
 * 的定义下标不变，所以 loop.ts 的 refreshTools 仍然走「纯追加」分支，prompt 缓存
 * 前缀继续命中（见 `src/main/agent/loop.ts:890` 的注释）。
 */
import type { AgentToolDefinition } from '../../../shared/types'
import {
  ADD_TODO,
  APP_CONTROL,
  APP_TARGETS,
  BROWSER_ACCOUNT,
  CODE_INTEL,
  CREATE_SKILL,
  DOCUMENT_MODEL,
  DRIVE_PROBE,
  DRIVE_RECIPES,
  DRIVE_RUN,
  EXPLORE,
  LIST_PROCESSES,
  LEARNING_LOG,
  LEARNING_RESEARCH,
  LIST_WINDOWS,
  PILOT_APP,
  PLAN_BATCHES,
  PROPOSE_SELF_UPDATE,
  READ_PROCESS_OUTPUT,
  REMEMBER,
  REMEMBER_PREFERENCE,
  REMOTE_PILOT,
  REMOTE_SSH,
  RUN_E2E,
  SCHEDULE_TASK,
  SCREENSHOT,
  START_PROCESS,
  STOP_PROCESS,
  SUBAGENT,
  UPDATE_PLAN,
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

/**
 * 计划/待办/批次组：默认不下发。长任务消融（3 题 × 2 轮，off 臂）里不下发这三个
 * 工具后步数 0.61x、成本 0.56x、判分持平（6/6），而 `update_plan` 在 control 臂占
 * 输出 token 的六成。用户要看任务进度或点名写待办时，模型用 enable_tools 解锁这一组。
 */
export const PLAN_GROUP_ID = 'plan'

export const TOOL_GROUPS: readonly ToolGroup[] = [
  {
    id: 'app-drive',
    hint: 'driving a window or desktop app on this machine: drive_probe/drive_run, app_targets/app_control, screenshots, list_windows.',
    tools: [
      DRIVE_PROBE,
      DRIVE_RECIPES,
      DRIVE_RUN,
      APP_TARGETS,
      APP_CONTROL,
      SCREENSHOT,
      LIST_WINDOWS,
    ],
  },
  {
    // 从 app-drive 拆出：远程 Pilot、SSH、浏览器账号登录与本机 Pilot 界面操作，
    // 与 CDP 驱动一套窗口没有依赖，普通任务里也很少与它们同时用到。
    id: 'remote',
    hint: 'outside this app window: remote_pilot/remote_ssh to another Pilot, browser_account logins, pilot_app (Pilot UI itself).',
    tools: [REMOTE_PILOT, REMOTE_SSH, BROWSER_ACCOUNT, PILOT_APP],
  },
  {
    id: 'desk',
    hint: 'organizing work instead of doing it: schedule_task for later or repeated runs.',
    tools: [SCHEDULE_TASK],
  },
  {
    id: 'process',
    hint:
      'long-lived processes and browser-driven E2E: start_process with read/stop/list, and run_e2e. One-shot commands use run_command.',
    tools: [START_PROCESS, READ_PROCESS_OUTPUT, STOP_PROCESS, LIST_PROCESSES, RUN_E2E],
  },
  {
    id: 'codebase',
    hint: 'one heavyweight helper: code_intel (language-server query). Skip when the files are already known.',
    tools: [CODE_INTEL],
  },
  {
    id: 'learning',
    hint: 'self-chosen exploration while autonomous learning is on: read one allowlisted public source, then log the task.',
    tools: [LEARNING_RESEARCH, LEARNING_LOG],
  },
  {
    id: 'evolve',
    hint: 'changing Pilot itself: create_skill, system access, run records and strategy, propose_self_update.',
    tools: [
      CREATE_SKILL,
      REQUEST_SYSTEM_ACCESS,
      READ_EXECUTION_RECORDS,
      READ_SYSTEM_STRATEGY,
      PROPOSE_SELF_UPDATE,
    ],
  },
  {
    id: 'memory',
    hint: 'keeping something beyond this run: remember (project fact), remember_preference (standing user preference).',
    tools: [REMEMBER, REMEMBER_PREFERENCE],
  },
  {
    id: 'delegate',
    hint: 'handing a wide lookup or a self-contained sub-task to a child agent: explore (read-only) and subagent.',
    tools: [EXPLORE, SUBAGENT],
  },
  {
    id: PLAN_GROUP_ID,
    hint:
      'progress the user watches: update_plan, add_todo (待办), plan_batches. Only when asked to track progress or write todos, or work must run in batches.',
    tools: [UPDATE_PLAN, ADD_TODO, PLAN_BATCHES],
  },
  {
    id: 'document',
    hint:
      'editing a .docx / .pptx / .xlsx through its document model: document_model inspects block ids and applies a change set to the sidecar model.',
    tools: [DOCUMENT_MODEL],
  },
]

/**
 * 插件工具（`source: 'plugin'`，名字形如 `plugin__<id>__<tool>`）的分组 id。
 * 插件在运行时才读盘，名单无法进静态 TOOL_GROUPS，所以它由 filterDeferredTools
 * 按 source 单独判断：默认不下发，模型调用 enable_tools 解锁 `plugins` 后才出现。
 */
export const PLUGIN_GROUP_ID = 'plugins'

export const PLUGIN_GROUP_HINT =
  "the user's enabled plugin tools (plugin__<id>__<tool>): ledgers, patient intake, gateway quotas. " +
  'Unlock only when the task names one of them or the user asks for that plugin.'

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
    if (tool.source === 'plugin') return unlocked.has(PLUGIN_GROUP_ID)
    const group = GROUP_BY_TOOL.get(tool.name)
    return !group || unlocked.has(group.id)
  })
}

/** 默认不下发、仍需 enable_tools 解锁的工具名集合（用于提示词与测试断言）。 */
export function deferredToolNames(): string[] {
  return [...GROUP_BY_TOOL.keys()]
}
