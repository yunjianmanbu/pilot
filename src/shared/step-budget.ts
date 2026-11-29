// 动态步数预算：替代「固定 maxSteps + 撞顶前 8% 强制收尾」。
//
// 目标是让**一次发送多条任务**的运行效果不劣于把它们拆成多轮发送：
//   1. 按任务数估算预算 —— 5 条任务的 200 步必然被截断，所以起步就给足；
//   2. 有实质进展就自动延展 —— 长任务不该因为一个静态数字半途而废；
//   3. 停滞（反复做同一个动作、结果一字不差）才请模型收尾 —— 收尾的理由是
//      「没有新证据」，不是「数字到了」；
//   4. 天花板仍然存在 —— 它不是任务尺度而是防跑飞的阀门，且完全自主档
//      （shared/autonomy.ts）本身就要求「有步数上限」才允许进入。
//
// 这个文件只放纯函数：设置层、循环层、测试都取同一份判断，避免「设置里放宽了、
// 循环里还卡着」这类漂移。

/**
 * 「不限步数」时实际使用的阀门。用户把设置填 0 表示不想被数字打断，
 * 但运行仍需要一个上界来防止异常循环烧光 token。取一个远大于任何真实任务的
 * 数量，使它在实践中不构成限制，同时保留可诊断性。
 */
export const UNLIMITED_STEPS_FALLBACK = 4000

/** 预算绝对上限：即使任务再多、设置再大也不越过。 */
export const HARD_CEILING_MAX = 4000

/** 单个任务的经验消耗（含排查、修改、验证）。 */
const STEPS_PER_TASK = 55

/** 起步预算占天花板的比例：留出延展空间，而不是一上来就给满。 */
const INITIAL_RATIO = 0.6

/** 连续多少步没有新证据就判定停滞。 */
const DEFAULT_STALL_AFTER = 8

/** 一个任务项至少需要的步数：低于它就没时间做完并验证。 */
export const STEPS_PER_ITEM_FLOOR = 12

/**
 * 批量运行里「改动未验证」提醒的次数上限。
 *
 * 提醒按任务项发放（第一项改完、检查、再去改第二项时必须重新问一次，效果
 * 才等同于拆成多轮），但次数直接等于任务数的上限太贵：每次提醒都是一次
 * 额外的模型请求，而循环层在每次 write 之后都会把 checkRan 置回 false，
 * 所以任务越多、提醒越可能反复触发。超过封顶后不再追问，收尾处仍有
 * 「这次结果按未验证处理」的 warn 兜底，不会静默放过。
 */
export const MAX_VERIFICATION_REMINDERS = 5

export interface StepBudgetInput {
  /** 本轮用户原始指令，用来数独立任务条数。 */
  prompt: string
  /** 设置里的步数上限；0 表示不限。作为许可下限，不是一刀切。 */
  configured: number
  /** 只读分析：允许的步数本来就少，必须有明确收尾。 */
  analysis?: boolean
  /** 代码评审：保持固定小上限，不参与动态调优。 */
  review?: boolean
  /** 会话里已有计划条目数，作为任务量的另一个下限。 */
  planItems?: number
  /**
   * 上一轮因步数上限结束时已经用掉的步数。
   *
   * 续跑继承它，而不是让第二轮又从 `configured` 起算：同一个任务被切成两轮时，
   * 用户看到的是「同一件事又被同一个数字打断了一次」。设置里的最大步数是
   * **单轮阀门**，不是任务总量；用户没有喊停（auto-continue）就说明他期望的是
   * 接着做完，而不是每 200 步被切开一次。上限仍受 `HARD_CEILING_MAX` 约束。
   */
  carrySteps?: number
}

export interface StepBudget {
  /** 起步预算。到这里只有「有进展」才继续延展。 */
  initial: number
  /** 天花板：到这一步才真的停。 */
  ceiling: number
  /** 每次延展的步数。 */
  extension: number
  /** 连续无进展多少步触发收尾提醒。0 表示不做停滞判断。 */
  stallAfter: number
  /** 判定出的独立任务数（>=1）。写进运行记录，便于事后归因。 */
  taskCount: number
}

function clamp(value: number, low: number, high: number): number {
  if (!Number.isFinite(value)) return low
  return Math.max(low, Math.min(high, Math.round(value)))
}

/** 去掉行首编号/项目符号，用于判断「只有编号没有内容」。 */
const LEADING_MARKER =
  /^(?:\d{1,2}\s*[、.．)）]|[(（]\s*\d{1,2}\s*[)）]|[①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮]|[-*•·]\s+)/

/**
 * 数一条指令里有几个独立任务。
 *
 * 只认结构，不做语义判断：行首编号、项目符号、圈号，以及同一行里串联的
 * `1、…2、…`。识别不出就按 1 个算——宁可少算，也不要凭空把预算抬高。
 */
export function countRequestedTasks(prompt: string): number {
  const text = String(prompt ?? '')
  if (!text.trim()) return 1

  let numbered = 0
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    if (!LEADING_MARKER.test(line)) continue
    const rest = line.replace(LEADING_MARKER, '').trim()
    // 只有编号、没有正文的行（例如单独一行 "2、")不算一个任务。
    if (rest) numbered += 1
  }
  if (numbered >= 2) return Math.min(20, numbered)

  // 单行串联：「1、…；2、…；3、…」
  const inline = text.match(/(?:^|[\s；;，,。])\d{1,2}\s*[、.．)）]\s*\S/g)
  if (inline && inline.length >= 2) return Math.min(20, inline.length)

  return 1
}

/**
 * 把设置里的「最大步数」规范成 `[0, HARD_CEILING_MAX]`：
 *
 * - `0` 表示不限（循环里换成 `UNLIMITED_STEPS_FALLBACK` 作阀门）；
 * - 负数与非数字视为「没填」——直接夹到 0 会把 `-5` 这种误输入变成「不限」，
 *   反而更危险，所以回落 `fallback`；
 * - 超过硬天花板的值按天花板算。UI、写入路径、读取路径共用这一个判断。
 */
export function normalizeConfiguredSteps(value: unknown, fallback: number): number {
  const raw = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(raw) || raw < 0) return clamp(fallback, 0, HARD_CEILING_MAX)
  return clamp(raw, 0, HARD_CEILING_MAX)
}

/**
 * 算出本次运行可用的预算。
 *
 * 天花板取「用户设置」与「按任务量估算」的较大值，再夹到 HARD_CEILING_MAX：
 * 设置填 200、一次发 5 条任务时抬到约 305，因为 5 条任务在 200 步内必然有一次
 * 是被硬截断而不是做完；设置填 0（不限）时用阀门值，实践中不构成限制。
 */
export function planStepBudget(input: StepBudgetInput): StepBudget {
  const configuredRaw = Number(input.configured ?? 0)
  const configured =
    Number.isFinite(configuredRaw) && configuredRaw > 0
      ? clamp(configuredRaw, 4, HARD_CEILING_MAX)
      : UNLIMITED_STEPS_FALLBACK
  const planItems = clamp(input.planItems ?? 0, 0, 20)
  const taskCount = Math.max(1, clamp(countRequestedTasks(input.prompt), 1, 20), planItems)

  if (input.review === true) {
    // 评审只读、结论短，延展没有意义。
    const ceiling = Math.min(configured, 120)
    return { initial: ceiling, ceiling, extension: 0, stallAfter: 0, taskCount }
  }

  if (input.analysis === true) {
    // 只读分析故意不给大预算：搜得越久越容易把「没找到」写成结论。
    const ceiling = clamp(34 + 10 * (taskCount - 1), 34, Math.min(configured, 160))
    return { initial: Math.min(ceiling, 30), ceiling, extension: 10, stallAfter: 6, taskCount }
  }

  const byTask = 30 + STEPS_PER_TASK * taskCount
  // 续跑继承上一轮实际用掉的步数：第二轮的天花板 = 设置上限 + 已用步数，
  // 这样「上一轮跑到 200 才停」的任务在续跑里能一次收尾，而不是再被 200 切一次。
  const carry = clamp(input.carrySteps ?? 0, 0, HARD_CEILING_MAX)
  const ceiling = clamp(Math.max(configured + carry, byTask), 24, HARD_CEILING_MAX)
  const initial = clamp(ceiling * INITIAL_RATIO, 24, ceiling)
  return {
    initial,
    ceiling,
    extension: Math.max(8, Math.round(initial * 0.15)),
    stallAfter: DEFAULT_STALL_AFTER,
    taskCount,
  }
}

/**
 * 续跑该继承多少已用步数。
 *
 * 只有「控制消息续跑 + 上一轮因步数上限收尾」两者同时成立才继承：
 * - 用户主动发新指令时不继承，上一轮碰巧撞顶与他这次的请求无关；
 * - 上一轮正常完成 / 报错 / 被用户打断时不继承，没有「已用量」可言，
 *   抬预算只会让一次小修改也能跑到硬天花板；
 * - 步数仍夹在 `HARD_CEILING_MAX` 内，多次续跑不会叠出无限预算。
 */
export function carriedSteps(input: {
  /** 本轮是不是控制消息续跑（resume / plan / stop-hook）。 */
  continuation: boolean
  /** 上一轮的结束状态。 */
  status?: string | null
  /** 上一轮实际走过的步数。 */
  steps?: number | null
  /**
   * 继承上限，通常是设置里的「最大步数」（单轮阀门）。
   *
   * 不设上限时这是复利：第一轮 200 步撞顶 → 续跑 ceiling 400 → 再撞顶 → 600
   * → 800……每一轮都把上一轮**用掉的**步数当成这一轮**应得的**额度，于是一条
   * 已经漂移的长任务可以一路叠到 `HARD_CEILING_MAX`。用户要的是「别被切断」，
   * 不是「额度指数增长」：最多补回一个单轮额度就够一次收尾，再多只是给上一轮
   * 的浪费补发预算。`0` 表示设置里填了不限，按硬天花板算。
   */
  cap?: number | null
}): number {
  if (!input.continuation) return 0
  if (input.status !== 'max_steps') return 0
  const steps = Number(input.steps ?? 0)
  if (!Number.isFinite(steps) || steps <= 0) return 0
  const capRaw = Number(input.cap ?? 0)
  const cap = Number.isFinite(capRaw) && capRaw > 0 ? capRaw : HARD_CEILING_MAX
  return clamp(Math.min(steps, cap), 0, HARD_CEILING_MAX)
}

/**
 * 一步观察对任务的推进类型。
 *
 * 区分它是为了回答另一个问题：这次运行是「在做事」还是「在到处看」。读文件、
 * 搜代码只带来材料，写入与执行验证才改变工作区状态；漂移的典型形态正是无限
 * 扩大阅读面而迟迟不动手。这里只作为**诊断与提示**依据，不参与延展判据。
 */
export type StepEffect = 'read' | 'write' | 'verify' | 'other'

/** 一条工具结果的指纹材料。 */
export interface StepObservation {
  name: string
  /** 参数序列化后的稳定字符串。 */
  args: string
  /** 输出摘要，用于区分「同一条命令产生了不同结果」。 */
  output: string
  /** 这一步对任务的推进类型；缺省视为只读。 */
  effect?: StepEffect
}

export interface ProgressState {
  /** 见过的结果指纹，用来判断「这一步有没有带来新证据」。 */
  seen: Set<string>
  /** 连续无进展的步数。 */
  streak: number
  /** 已延展次数，只用于报告与诊断。 */
  extensions: number
  /**
   * 连续多少步没有产生写入或验证。
   *
   * 与 `streak` 刻意分开：`streak` 只认「结果一字不差」，一旦读到新文件就归零，
   * 所以「读了二十个文件、一行没改」在它眼里是完美进展。这里只回答「上次动手
   * 是什么时候」，用来在延展和收尾提示里回显给模型——模型对「我已经绕了多久」
   * 是无感的，把数字摆出来是最便宜的纠偏，且不改变任何终止判据。
   */
  drift: number
}

export function createProgressState(): ProgressState {
  return { seen: new Set<string>(), streak: 0, extensions: 0, drift: 0 }
}

/** 指纹集合上限：只用于判重，不需要记住整段历史。 */
const MAX_SEEN = 500

function hashText(text: string): string {
  let hash = 5381
  const limit = Math.min(text.length, 4096)
  for (let index = 0; index < limit; index += 1) {
    hash = ((hash << 5) + hash + text.charCodeAt(index)) | 0
  }
  return (hash >>> 0).toString(36)
}

export function observationSignature(observation: StepObservation): string {
  return `${observation.name}|${hashText(observation.args)}|${hashText(observation.output)}`
}

export interface StepProgressResult {
  /** 本步是否带来了至少一条没见过的结果。 */
  progress: boolean
  /** 更新后的连续停滞步数。 */
  streak: number
  /** 本步新增指纹条数。 */
  fresh: number
  /** 更新后的「连续没有写入或验证」步数。 */
  drift: number
}

/**
 * 记录一步的观察结果。
 *
 * 判据刻意保守：只要有一条结果没见过就算有进展。失败调用也会产生不同输出
 * （错误文本、退出码），所以「换个方式再试」不会被误判成停滞；真正被判停滞的
 * 是「反复读同一个文件、反复跑同一条命令、结果一字不差」——那正是拆分时用户
 * 会自己打断并换一轮的那种空转。
 */
export function noteStepObservations(
  state: ProgressState,
  observations: StepObservation[],
): StepProgressResult {
  let fresh = 0
  let pushed = false
  for (const observation of observations) {
    const signature = observationSignature(observation)
    if (state.seen.has(signature)) continue
    fresh += 1
    // 只有「新的」写入或验证才算把任务往前推：重复执行同一条验证命令、重复贴
    // 同一份补丁，结果一字不差，在漂移意义上仍然是原地踏步。
    if (observation.effect === 'write' || observation.effect === 'verify') pushed = true
    if (state.seen.size < MAX_SEEN) state.seen.add(signature)
  }
  state.streak = fresh > 0 ? 0 : state.streak + 1
  state.drift = pushed ? 0 : state.drift + 1
  return { progress: fresh > 0, streak: state.streak, fresh, drift: state.drift }
}

/**
 * 记一次「确认没有新证据」的空转。
 *
 * 同参数的重复读取会被循环自己去重（不执行工具），重复失败的读取会被直接
 * 拒绕，两者都不经过 `noteStepObservations`，但它们是真实的原地转圈，必须
 * 计进停滞，否则模型反复拿同一参数读取时进度检测完全看不见。
 */
export function noteStallStep(state: ProgressState): void {
  state.streak += 1
  state.drift += 1
}

/**
 * 还能不能延展：天花板没到，且这次运行还没有被判定为停滞。
 *
 * 原来的判据是「本步必须产生新证据」（`streak === 0`），单步太脆：上限附近
 * 模型常做的那一步恰好是 `update_plan` 或重跑同一条验证命令，指纹上就是
 * 「没有新证据」，于是还在推进的任务被判成到顶、直接以 max_steps 结束。
 * 停滞本来就是连续现象，交给同一个 `stallAfter` 阈值判断；`stallAfter <= 0`
 * 表示这份预算不做停滞判断（评审、测试夹具），可以一直延展到 ceiling。
 */
export function canExtend(state: ProgressState, budget: StepBudget, currentLimit: number): boolean {
  if (budget.extension <= 0) return false
  if (currentLimit >= budget.ceiling) return false
  if (budget.stallAfter <= 0) return true
  return state.streak < budget.stallAfter
}

/** 延展后的新上限，永远不超过天花板。 */
export function extendLimit(currentLimit: number, budget: StepBudget): number {
  if (budget.extension <= 0) return currentLimit
  return Math.min(budget.ceiling, currentLimit + budget.extension)
}

/** 是否该请模型收尾：连续停滞达到阈值。 */
export function shouldStallCloseOut(state: ProgressState, budget: StepBudget): boolean {
  if (budget.stallAfter <= 0) return false
  return state.streak >= budget.stallAfter
}

/**
 * 批量任务是否已经出现「一项吃光预算」的兆头。
 *
 * 拆成多轮发送时，每一项都有自己的预算：第一项做得再久，第二项也不会因此
 * 一步都不剩。单轮批量没有这个天然隔离，所以这里用同一个尺度补上——按未完成
 * 项数均分天花板，剩下的步数已经不够每项做完并验证时，提前请模型交代轮转，
 * 而不是等到天花板前才发现后几项从没开始。
 *
 * 只要还有两步及以上的未完成项才判断：只剩一项时不存在可轮转的对象，
 * 让它把这一项做完才是正确的。步数按 ceiling 而不是当前许可计算，避免
 * 「还能延展」时被误报。
 */
export function needsItemRotation(input: { openItems: number; stepsLeft: number }): boolean {
  const openItems = Number(input.openItems ?? 0)
  if (!Number.isFinite(openItems) || openItems < 2) return false
  const stepsLeft = Number(input.stepsLeft ?? 0)
  if (!Number.isFinite(stepsLeft) || stepsLeft <= 0) return false
  return stepsLeft < openItems * STEPS_PER_ITEM_FLOOR
}
