// 专员的座位：一条会话坐在专员这把椅子上时，它拿到什么、能做什么。
//
// 背景：专员业务原先散在通用流程里——`runner.ts` 有十几处 `specialistDesk` 判断
// 决定工具下发、执行拒绝与工位目录，职责段提示词和通用系统提示词挤在 `prompt.ts`，
// 余量与派单装配写在 `app-bridge.ts`。结果是每加一条专员规则都要改通用文件，普通
// 工作区会话也得先读一遍「专员」这段代码才能确认自己不受影响。
//
// 座位把这件事收成一个对象：会话 → 座位；普通会话没有座位（`resolveSeat` 返回
// null，走到哪里都与不认识专员时完全一样）。判据仍留在各自的模块，座位只做装配，
// 不复制规则：
//   - 工具集 / 拒绝文案：`specialist-tools.ts`
//   - 工位目录与资源范围：`specialist-desk.ts`、`tools/resource-gate.ts`
//   - 余量：`specialist-capacity.ts`
//   - 职责段提示词：`specialist-prompt.ts`
// 通用 runner 与通用提示词从此只问座位要结果，不再写专员分支。
import type { AgentToolDefinition, Specialist, SpecialistCapacity } from '../../shared/types'
import type { Store } from '../store'
import { specialistCapacity } from './specialist-capacity'
import { specialistDeskWorkspacePath } from './specialist-desk'
import { seatPromptLines } from './specialist-prompt'
import {
  filterSpecialistTools,
  specialistToolAllowed,
  specialistToolNames,
  specialistToolRefusal,
} from './specialist-tools'
import { specialistsEnabled } from '../specialists-gate'

/** 一把专员座位：一次 run 解析一次，之后所有判据都从这里取。 */
export interface SpecialistSeat {
  /** 职责记录本身：需要 goals / capabilities 等原始字段的地方直接读。 */
  specialist: Specialist
  /** 工位目录：主仓库优先，否则自己的 `spec-<id>` 专用目录。 */
  deskWorkspace: string
  /** 这把椅子能拿到的工具名，与工具下发、执行拒绝共用同一份判据。 */
  toolNames: ReadonlySet<string>
  /** 工具下发面：系统工具消失，`specialist` 那条描述换成工位说法。 */
  tools(tools: AgentToolDefinition[]): AgentToolDefinition[]
  /** 执行层兜底：不在座位上返回一句可改正的说明，在座位上返回 null。 */
  refusal(toolName: string): string | null
  /** 职责段提示词行；普通会话不需要这一段。 */
  promptLines(): string[]
  /** 此刻余量（上限 / 在跑 / 排队 / 空槽）。 */
  capacity(): SpecialistCapacity
}

/** 这条会话坐哪把椅子；普通工作区会话没有座位，返回 null。 */
export function resolveSeat(
  store: Store,
  sessionId: string | null | undefined,
): SpecialistSeat | null {
  // 产品版暂时隐藏专员功能：进程级门禁关闭时没有座位，专员会话退化为普通会话。
  if (!specialistsEnabled()) return null
  const specialist = sessionId ? (store.specialistForSession(sessionId) ?? null) : null
  if (!specialist) return null
  return seatFor(store, specialist)
}

/** 手里已经有一份职责记录时直接成座（派单、余量查询这类调用方用）。 */
export function seatFor(store: Store, specialist: Specialist): SpecialistSeat {
  const toolNames = specialistToolNames(specialist)
  return {
    specialist,
    deskWorkspace: specialistDeskWorkspacePath(store, specialist),
    toolNames,
    tools: (tools) => filterSpecialistTools(tools, specialist),
    refusal: (toolName) =>
      specialistToolAllowed(toolName, specialist) ? null : specialistToolRefusal(toolName),
    promptLines: () => seatPromptLines(specialist),
    capacity: () => seatCapacity(store, specialist),
  }
}

/** 一个专员的余量：四个数字每次现算，不存盘——一轮 run 结束就会变。 */
export function seatCapacity(store: Store, specialist: Specialist): SpecialistCapacity {
  return specialistCapacity({
    specialist,
    dispatches: store.specialistDispatches(specialist.id),
    isRunning: (id) => store.isRunning(id),
    machineActiveRuns: store.runningCount(),
  })
}
