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

/** 连续多少步没有新证据就判定停滞。 */
const DEFAULT_STALL_AFTER = 8

/** 一个任务项至少需要的步数：低于它就没时间做完并验证。 */
export const STEPS_PER_ITEM_FLOOR = 12

/**
 * 软目标步数：到这一步提醒收尾，但**不切断**（切断仍只看 ceiling / maxSteps）。
 *
 * 依据是限步实验（hard 集 7 题，`--pilot-max-steps 12`）：64 步 / 1.27M token /
 * 103 条断言全过；同一批题不设限时跑 108–151 步 / 2.4–3.6M token。多出来的步
 * 几乎都是写完、验证完之后对自己做的再次确认，与正确性无关。逐题实测完成步数
 * 是 7–13 步（均 9.1），所以基数取 10，每多一件互不相干的活加 2 步。
 *
 * 早先按 `countRequestedTasks` 每件活加 6 步，hard 集算出来是 32–44 步——而那些
 * 题实际 7–13 步就做完，提醒永远触发不到，等于没做。软目标要贴着实测完成步数，
 * 才有机会在「活已经干完、还在反复自我确认」的那一刻说话。
 */
export const SOFT_STEPS_BASE = 10
export const SOFT_STEPS_PER_EXTRA_GROUP = 2
/** 有计划时，每条计划条目预留的步数（下限 3 条计划才生效）。 */
export const SOFT_STEPS_PER_PLAN_ITEM = 4

/**
 * 起步额度在软目标之上留的余量。
 *
 * 模型看到「还剩十几步」与看到「还剩两千步」时的行为完全不同：限步 12 的实验
 * （hard 集 7 题）里，它把同一件事需要改的多处合并进一次 `apply_patch`，7 题共
 * 64 步、103 条断言全过；给足额度时它把同一件事拆成十次「改一处 → 跑一次测试」，
 * 7 题 103 步、结果一样。差距不在能力，在开工时看到的预算。
 *
 * 这里的额度只是起点，不是切断线：`extension` 会随新证据继续发放，真正做不完的
 * 任务仍能一路涨到 `ceiling`。
 */
export const SOFT_START_HEADROOM = 4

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
  /**
   * 软目标：预计这类任务需要的步数。到点提醒一次收尾，但不影响 ceiling——
   * 真的还缺证据时继续用剩余额度。缺席时循环按 `maxSteps * 0.6` 兜底
   * （benchmark 这类固定预算的运行没有 planStepBudget）。
   */
  soft?: number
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
 * 约束条款：说的是「不许做什么」或「按什么验收」，不是一件得去做的事。
 *
 * 只认**行首**：真实任务里也常在句中带「不要再出类似问题」，那是任务的后半句补充，
 * 整条仍是要动工的。只把整条以约束词开头的行（「不许修改 test/ 下的可见测试」）
 * 排除掉。
 */
const CONSTRAINT_ITEM = /^(?:不许|不得|禁止|不允许|不要|勿)|^(?:验收|注意|说明|注[:：])|才算解决|才算通过/

/**
 * 数一条指令里有几个**需要动手**的子任务，用于分批门。
 *
 * 与 countRequestedTasks 分开：那条要把步数预算抬够，宁可多算；这条决定要不要
 * 强制先建分批计划，必须只数真正要做的事。真实证据：基准题 `tax-per-line` 的
 * ISSUE 是 5 条编号——其中 4 条是同一个 `computeTax` 的行为规格、1 条是「不许改
 * 可见测试」，却因数量满 5 而被分批门拦了一次，模型不得不先建一份根本用不上的
 * 批次计划（`tmp/bench/show-batch-gate.mjs` 可复现理由原文）。
 */
export function countSubstantiveTasks(prompt: string): number {
  const items = substantiveItems(String(prompt ?? ''))
  return items.length ? Math.min(20, items.length) : 1
}

/** 拆出「需要动手」的条目文本：去掉编号、去掉约束条款；识别不出结构时算一条。 */
function substantiveItems(text: string): string[] {
  if (!text.trim()) return []

  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((line) => LEADING_MARKER.test(line))
    .map((line) => line.replace(LEADING_MARKER, '').trim())
    .filter(Boolean)

  const raw =
    lines.length >= 2
      ? lines
      : // 单行串联的编号：`1、…；2、…`。
        text.split(/(?:^|[\s；;。])\s*\d{1,2}\s*[、.．)）]\s*/).map((p) => p.trim()).filter(Boolean)

  if (raw.length < 2) return []
  return raw.filter((item) => !CONSTRAINT_ITEM.test(item))
}

/**
 * 条目里能指认「改的是哪一个东西」的片段：反引号包的标识符、文件路径、`foo(` 形式的调用。
 *
 * 只收长度 ≥5 的英文标识符：`'none'`、`0` 这类值没有指认力，算进来只会把不相干的
 * 条目误并成一件。中文条目通常没有这类片段，于是各自成组——保守方向是「宁可多算」。
 */
const TARGET_TOKEN =
  /`([^`\n]{2,80})`|\b([A-Za-z0-9_$][\w$./-]*\.(?:ts|tsx|js|jsx|mjs|cjs|vue|py|go|java|kt|rs|css|scss|less|json|md|html))\b|\b([A-Za-z_$][\w$]*)\s*\(|\b([a-z][a-z0-9$]*[A-Z][A-Za-z0-9$]*)\b/g

function targetTokens(item: string): string[] {
  const found = new Set<string>()
  for (const match of item.matchAll(TARGET_TOKEN)) {
    const quoted = match[1]
    if (quoted) {
      for (const piece of quoted.split(/[^A-Za-z0-9_$./-]+/)) {
        const token = piece.replace(/^[./-]+|[./-]+$/g, '').toLowerCase()
        if (token.length >= 5) found.add(token)
      }
      continue
    }
    const token = (match[2] ?? match[3] ?? match[4] ?? '').toLowerCase()
    if (token) found.add(token)
  }
  return [...found]
}

/**
 * 数一条指令里有几件**互不相干**的活，用于分批门。
 *
 * 与 countSubstantiveTasks 的区别在于合并：同一个函数 / 文件的五条行为规格，是
 * 一件活得改五处，不是五件活。真实证据：基准题 `tier-rounding`（6 条编号，剔除约束
 * 后 5 条）与 `credit-note`（同构）全部围绕 `lineDiscounts` / `buildCreditNote`，
 * 实测 11–14 步就做完，却因「约 5 个独立任务」被分批门拦一次，逼模型建一份用不上的
 * 批次计划。而「把 5 个页面分别改好」这种条目各自指认不同对象，仍按 5 件算。
 *
 * 归并规则：两条条目共享任一工作对象就并成一组；没有可指认对象的条目各自成组。
 */
export function countTaskGroups(prompt: string): number {
  const items = substantiveItems(String(prompt ?? ''))
  if (!items.length) return 1

  const groups: Set<string>[] = []
  for (const item of items) {
    const tokens = targetTokens(item)
    const [head, ...rest] = groups.filter((group) => tokens.some((token) => group.has(token)))
    if (!head) {
      groups.push(new Set(tokens))
      continue
    }
    for (const token of tokens) head.add(token)
    for (const extra of rest) {
      for (const token of extra) head.add(token)
      groups.splice(groups.indexOf(extra), 1)
    }
  }
  return Math.min(20, groups.length || 1)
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

  // 软目标按「几件互不相干的活」算，而不是按编号条目数：同一函数的多条规格是
  // 一件活改五处，按条目数算会把软目标抬到实际用不到的高度。
  const groups = countTaskGroups(input.prompt)
  // 有 3 条以上计划 = 这是一件多步长任务。此时不能再沿用「十来步就该收尾」的提醒线：
  // 用户设置的 800 步上限与 10 步提醒脱节，长任务会在十分之一处被催收尾，
  // 计划里剩下的条目直接没机会做。按每条计划预留 4 步抬软目标。
  const plannedSoft = planItems >= 3 ? planItems * SOFT_STEPS_PER_PLAN_ITEM : 0
  const softTarget = Math.max(SOFT_STEPS_BASE + SOFT_STEPS_PER_EXTRA_GROUP * (groups - 1), plannedSoft)

  if (input.review === true) {
    // 评审只读、结论短，延展没有意义。
    const ceiling = Math.min(configured, 120)
    return { initial: ceiling, ceiling, extension: 0, stallAfter: 0, taskCount, soft: ceiling }
  }

  if (input.analysis === true) {
    // 只读分析故意不给大预算：搜得越久越容易把「没找到」写成结论。
    const ceiling = clamp(34 + 10 * (taskCount - 1), 34, Math.min(configured, 160))
    return {
      initial: Math.min(ceiling, 30),
      ceiling,
      extension: 10,
      stallAfter: 6,
      taskCount,
      soft: Math.min(ceiling, softTarget + 4),
    }
  }

  const byTask = 30 + STEPS_PER_TASK * taskCount
  // 续跑继承上一轮实际用掉的步数：第二轮的天花板 = 设置上限 + 已用步数，
  // 这样「上一轮跑到 200 才停」的任务在续跑里能一次收尾，而不是再被 200 切一次。
  const carry = clamp(input.carrySteps ?? 0, 0, HARD_CEILING_MAX)
  const ceiling = clamp(Math.max(configured + carry, byTask), 24, HARD_CEILING_MAX)
  // 起步额度贴着实测完成步数给，而不是取天花板的六成。取六成时单任务起步就是
  // 51 步（未设上限时更是一千多步），模型于是把工作切得很碎；压到软目标 +4 之后，
  // 它才会像限步实验里那样把同类修改合并。延展额度也随之收窄，避免「还有几百步」
  // 的错觉再次出现。
  const initial = clamp(Math.min(softTarget + SOFT_START_HEADROOM, ceiling), 8, ceiling)
  return {
    initial,
    ceiling,
    extension: Math.max(4, Math.min(8, Math.round(initial * 0.4))),
    stallAfter: DEFAULT_STALL_AFTER,
    taskCount,
    soft: Math.min(ceiling, softTarget),
  }
}

/**
 * 给动态预算压一个外部硬帽（`pilot run --max-steps`）。
 *
 * 为什么需要它：`planStepBudget` 会按任务数给出下限（单任务 byTask=85），
 * 于是 `--max-steps 12` 的 ceiling 被抬到 85，实测确实跑到了 17–23 步，
 * 命令行参数等于没传。UI 里的最大步数保持动态语义（用户要的是「别被切断」），
 * 只有命令行这个显式的单次上限当硬帽：ceiling 与 initial 一起夹住，
 * 延展额度归零，否则循环会沿着原 ceiling 一路涨回去。
 */
export function capStepBudget(budget: StepBudget, cap: number): StepBudget {
  const limit = Number.isFinite(cap) ? Math.floor(cap) : 0
  if (limit <= 0 || limit >= budget.ceiling) return budget
  return {
    ...budget,
    initial: Math.min(budget.initial, limit),
    ceiling: limit,
    extension: 0,
    ...(budget.soft === undefined ? {} : { soft: Math.min(budget.soft, limit) }),
  }
}

/**
 * 子智能体的步数预算：从调用方给的初始上限起步，有进展才小幅延展。
 *
 * 子代理原来用一条硬上限（explore 3–12、general 4–24），撞顶时哪怕还在产出
 * 新证据也直接以 max_steps 结束，父级拿到的就是一份被截断的结论。这里复用
 * 主任务的延展与停滞判断，只把步幅收窄：只读探索最多多 4 步（每次 +2），
 * 能改文件的通用子代理最多多 8 步（每次 +4）；天花板封在 16 / 32，单个子代理
 * 不会抢走父任务一整轮的预算。`soft` 取初始上限：到点只提醒收尾，不切断。
 */
export function subagentStepBudget(initial: number, kind: 'explore' | 'subagent'): StepBudget {
  const explore = kind === 'explore'
  const maxCeiling = explore ? 16 : 32
  const rawBase = Math.max(1, Math.round(Number.isFinite(initial) ? initial : 8))
  // 起步额度本身也不能超过子代理的上限（调用方传大了也不让它变成无上限）。
  const base = Math.min(rawBase, maxCeiling)
  const ceiling = Math.min(base + (explore ? 4 : 8), maxCeiling)
  return {
    initial: base,
    ceiling,
    extension: Math.min(explore ? 2 : 4, ceiling - base),
    stallAfter: explore ? 2 : 3,
    taskCount: 1,
    soft: base,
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
  /**
   * 本次运行的 drift 峰值。`drift` 在写入/验证时归零，所以跑完再看它永远是 0；
   * 想回答「这轮到底绕了多久」只能记峰值。它是为了给「drift 高时该不该少给步数」
   * 攒实测分布才存在的：没有分布就不改延展，先把数字落进运行记录。
   */
  driftPeak: number
}

export function createProgressState(): ProgressState {
  return { seen: new Set<string>(), streak: 0, extensions: 0, drift: 0, driftPeak: 0 }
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
  if (state.drift > state.driftPeak) state.driftPeak = state.drift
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
  if (state.drift > state.driftPeak) state.driftPeak = state.drift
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

/**
 * 延展后的新上限，永远不超过天花板。
 *
 * 曾经试过「drift 达到阈值时只延展一半」，已回退：drift 只数「多久没写没验」，
 * 而调查型任务（读一圈文件才动手）天生就是高 drift，正好是需要更多步数的那类。
 * 而且 loop 在同一个阈值上已经有提示（`DRIFT_NUDGE_AT`），再叠一层隐性扣额度
 * 会变成对同一现象的双重惩罚。要改这个判断，先让 drift 真正落进运行记录、
 * 有实测分布再谈。
 */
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
