/**
 * Turning "this suite no longer separates versions" into a harder suite, by code.
 *
 * `planSuiteUpgrade` writes a recommendation; `planPressureRevision` carries a
 * hand-written rule per L3 task. Neither closes the loop: after a saturated run
 * the next run still measured the same free tasks, so the loop could sit on an
 * exhausted ruler forever while reporting `inconclusive`.
 *
 * This module closes it with a rule that needs no per-task authoring, because a
 * pressed task must stay objectively gradable:
 *
 * - the pressed task keeps its parent's whole fixture and objective check, so it
 *   can never be easier than the parent — if it passes, the parent passes;
 * - the press is a smaller step budget, derived from what both variants actually
 *   spent on the parent, so "finish the same work in fewer moves" is measured
 *   rather than guessed;
 * - a file the parent told the agent not to touch becomes frozen: the check runs
 *   only after the bytes are proven unchanged, so a solve cannot come from
 *   weakening the test that grades it;
 * - one more attempt, because a task that only sometimes passes is unfinished
 *   work, and the easiest way to make a free task expensive again is to stop
 *   accepting lucky solves.
 *
 * Everything is a pure function of (tasks, samples, specs), and a spec stores
 * the numbers it used, so the same suite is rebuilt on every launch and a
 * stored verdict stays explicable.
 */
import type { BenchmarkSample, BenchmarkTask } from './profile-benchmark'
import type { BenchmarkCeiling } from './profile-benchmark-suite'
import type { DiscriminationReport } from './profile-benchmark-discrimination'

/**
 * Only rules that keep a task objectively gradable are allowed here.
 *
 * `tighten` presses a task that is too easy. `relax` lifts the step budget of a
 * task above the common ability: a task neither variant solves separates the two
 * versions no better than one both variants solve — it only measures the floor.
 * Neither rule ever rewrites a fixture or a check, so both directions stay
 * graded by the same objective test, and a relaxed task is still a task the
 * agent has to actually finish.
 */
export type AdaptRule = 'tighten' | 'relax'

export interface AdaptedTaskSpec {
  rule: AdaptRule
  /** Root task this presses. Stays the root across re-presses. */
  parentId: string
  /** 1-based press depth: `-t2` presses the same root harder than `-t1`. */
  depth: number
  /** Step budget the pressed task must finish inside. */
  maxSteps: number
  /** Attempts all of which must pass. */
  attempts: number
  /** Fixture files that must be byte-identical before the check runs. */
  frozenFiles: string[]
  /** Why this task was pressed, recorded at the moment of the decision. */
  evidence: string
}

export interface AdaptLimits {
  /** Tasks pressed in one revision. */
  maxNewPerRevision: number
  /** Pressed tasks a suite may carry, so the suite cannot grow without bound. */
  maxTotal: number
  /** Deepest press: past this, pressing again measures noise instead of ability. */
  maxDepth: number
  /** Floor for a derived step budget. Below it the task is luck, not skill. */
  minSteps: number
  /** Share of the observed step count the pressed task must fit in. */
  stepShare: number
  /** How many times the observed steps a relaxed task may use. */
  relaxFactor: number
  /** Hard cap on a relaxed budget, so "more steps" stays a task and not a freeride. */
  maxRelaxedSteps: number
}

export const ADAPT_LIMITS: AdaptLimits = {
  maxNewPerRevision: 3,
  maxTotal: 8,
  maxDepth: 2,
  minSteps: 6,
  stepShare: 0.75,
  relaxFactor: 1.5,
  maxRelaxedSteps: 48,
}

export interface AdaptInput {
  tasks: readonly BenchmarkTask[]
  samples?: readonly BenchmarkSample[]
  ceiling?: BenchmarkCeiling
  discrimination?: DiscriminationReport
  /** Specs already in force: their tasks are in `tasks`, and their depth is what a re-press builds on. */
  existingSpecs?: readonly AdaptedTaskSpec[]
  /** Suite version the specs were planned against. */
  version: number
  limits?: Partial<AdaptLimits>
}

export interface AdaptPlan {
  /** Specs to add now. Empty means the suite is left as it is. */
  specs: AdaptedTaskSpec[]
  /** True when `specs` changes the suite. */
  changed: boolean
  /** Version the suite becomes after these specs are applied. */
  version: number
  /** Why nothing was added, or what had to be dropped by the cap. */
  reasons: string[]
}

/** The id a pressed task gets; also how a rebuilt suite finds its ancestor. */
export function adaptedTaskId(parentId: string, depth: number): string {
  return `${parentId}-t${depth}`
}

/** Test-like fixture files are what a solve can cheat through, so they freeze first. */
const GRADED_FILE = /(^|\/)(test|tests|spec|check)[^/]*$|\.(test|spec)\.[cm]?[jt]sx?$/i

function frozenCandidates(task: BenchmarkTask): string[] {
  // A task that declares its own frozen list keeps it; otherwise the files that
  // look like graded tests are the ones worth freezing.
  if (task.frozenFiles && task.frozenFiles.length > 0) return [...task.frozenFiles]
  return Object.keys(task.files ?? {}).filter((path) => GRADED_FILE.test(path))
}

function relaxedBudget(
  parent: BenchmarkTask,
  baseSteps: number | undefined,
  priorBudget: number | undefined,
  limits: AdaptLimits,
): number {
  const observed = baseSteps ?? priorBudget ?? parent.maxSteps ?? 24
  const wanted = Math.round(observed * limits.relaxFactor)
  // Strictly above the budget it relaxes, otherwise "relaxed" means the same task.
  const floor = priorBudget !== undefined ? priorBudget + 1 : observed + 1
  return Math.min(limits.maxRelaxedSteps, Math.max(floor, wanted))
}

function budgetFor(
  parent: BenchmarkTask,
  baseSteps: number | undefined,
  priorBudget: number | undefined,
  limits: AdaptLimits,
): number {
  // `baseSteps` is what the previous revision of this task actually cost, so each
  // press is measured against the revision it builds on rather than recomputing
  // an exponential decay from the root, which would double-count the presses.
  const observed = baseSteps ?? priorBudget ?? parent.maxSteps ?? 24
  const wanted = Math.round(observed * limits.stepShare)
  // Never at or above the budget of the revision it presses: a press that allows
  // as many moves as that revision is not a press.
  const ceiling =
    priorBudget !== undefined
      ? priorBudget - 1
      : parent.maxSteps === undefined
        ? wanted
        : parent.maxSteps - 1
  return Math.max(limits.minSteps, Math.min(wanted, ceiling))
}

/**
 * Decide what to press after a run. Ordered by evidence: tasks that could not
 * separate the two variants are pressed first, hardest tier first, then the
 * rest of that tier when the ceiling is saturated.
 */
export function planAdaptation(input: AdaptInput): AdaptPlan {
  const limits = { ...ADAPT_LIMITS, ...(input.limits ?? {}) }
  const specs = [...(input.existingSpecs ?? [])]
  const reasons: string[] = []
  const byId = new Map(input.tasks.map((task) => [task.id, task]))
  const observed = new Map<string, number>()
  for (const sample of input.samples ?? []) {
    const steps = Math.max(observed.get(sample.taskId) ?? 0, sample.steps)
    observed.set(sample.taskId, steps)
  }

  // Candidates: tasks with a paired result that could not separate the two
  // variants. A task only one side ran, or one that already separates, is not a
  // candidate — pressing it would not add information.
  /** A pressed id resolves back to its root, so a re-press builds on the same task. */
  const rootOf = (id: string): BenchmarkTask | undefined => {
    const direct = byId.get(id)
    if (!direct) return undefined
    const press = specs.find((spec) => adaptedTaskId(spec.parentId, spec.depth) === id)
    return (press && byId.get(press.parentId)) || direct
  }
  const candidates: { task: BenchmarkTask; evidence: string; rule: AdaptRule }[] = []
  const tooEasy = input.discrimination?.tooEasyTaskIds ?? []
  for (const id of tooEasy) {
    const task = rootOf(id)
    if (task) {
      candidates.push({
        task,
        evidence: `上一轮两侧都通过（${observed.get(id) ?? '?'} 步），这组任务对版本差异没有区分力`,
        rule: 'tighten',
      })
    }
  }
  // Both sides failing is zero discrimination too, but the fix is the opposite
  // direction. Only the hardest tier is relaxed: below it, a task nobody solves
  // is a broken fixture or a broken environment, and hiding that behind an
  // easier budget would turn a bug into a permanent false pass.
  const hardest = input.ceiling?.ceilingTier ?? 'L3'
  for (const id of input.discrimination?.tooHardTaskIds ?? []) {
    const task = rootOf(id)
    if (!task) continue
    /*
     * 加压题两侧都不过，与原始题两侧都不过不是一回事：它是上一轮按「两侧
     * 都通过」加过压的派生题，现在两边都做不完，说明压过头了 —— 放宽步数就能
     * 回到上一轮那个还能测的档位。把它归到「先查 fixture」会把加压方向永久地
     * 锁死在死局上：题越压越难，从此两侧永远都不过，题库再也测不出任何差别。
     */
    const pressed = specs.some(
      (spec) => spec.parentId === task.id || adaptedTaskId(spec.parentId, spec.depth) === id,
    )
    if (task.difficulty !== hardest && !pressed) {
      reasons.push(
        `${id} 两侧都没过且不在最难题层（${hardest}）：先查 fixture 与判分，这类题是坏的，不能靠放宽难度掩盖。`,
      )
      continue
    }
    candidates.push({
      task,
      evidence: `上一轮两侧都没通过（${observed.get(id) ?? '?'} 步），门槛高于共同能力，同样测不出差别`,
      rule: 'relax',
    })
  }
  if (candidates.length === 0 && input.ceiling?.saturated) {
    const tier = input.ceiling.ceilingTier
    for (const task of input.tasks) {
      if (task.difficulty === tier && task.difficulty !== 'L0') {
        candidates.push({
          task,
          evidence: `最难题层 ${tier} 已饱和：两侧每次重跑都通过`,
          rule: 'tighten',
        })
      }
    }
  }
  if (candidates.length === 0) {
    return {
      specs: [],
      changed: false,
      version: input.version,
      reasons:
        reasons.length > 0
          ? reasons
          : input.discrimination
            ? [`题库仍有区分力（${input.discrimination.separating}/${input.discrimination.pairs} 组分开了版本），本轮不升级题库。`]
            : ['没有可用的上一轮证据，本轮不升级题库。'],
    }
  }

  const spent = specs.length
  const room = Math.max(0, Math.min(limits.maxNewPerRevision, limits.maxTotal - spent))
  const added: AdaptedTaskSpec[] = []
  for (const { task, evidence, rule } of candidates) {
    if (added.length >= room) {
      reasons.push(`达到本轮上限（${room} 个），其余 ${candidates.length - added.length} 个候选留到下一轮。`)
      break
    }
    // Smoke tasks stay free on purpose: a must-pass baseline cannot be pressed
    // without turning the gate into "every candidate fails".
    if (task.difficulty === 'L0' || task.mustPass === true) continue
    if (specs.some((spec) => spec.parentId === task.id && spec.rule !== rule)) {
      reasons.push(`${task.id} 已按相反方向调整过，本轮不再同时加压与放宽：先看这一版跑出来的结果。`)
      continue
    }
    const prior = specs
      .filter((spec) => spec.parentId === task.id && spec.rule === rule)
      .sort((a, b) => b.depth - a.depth)[0]
    const depth = (prior?.depth ?? 0) + 1
    if (depth > limits.maxDepth) {
      reasons.push(
        `${task.id} 已调整到第 ${prior?.depth ?? 0} 层，再${rule === 'tighten' ? '加压' : '放宽'}只是噪声：需要新的题型，而不是继续改预算。`,
      )
      continue
    }
    const maxSteps =
      rule === 'tighten'
        ? // Measure against the revision this press builds on: the root for the
          // first press, the derived task afterwards.
          budgetFor(task, observed.get(prior ? adaptedTaskId(task.id, prior.depth) : task.id), prior?.maxSteps, limits)
        : relaxedBudget(task, observed.get(prior ? adaptedTaskId(task.id, prior.depth) : task.id), prior?.maxSteps, limits)
    if (rule === 'tighten' && prior && maxSteps >= prior.maxSteps) {
      reasons.push(`${task.id} 的步数预算已到下限（${prior.maxSteps} 步），不再收紧。`)
      continue
    }
    if (rule === 'relax' && prior && maxSteps <= prior.maxSteps) {
      reasons.push(`${task.id} 的步数预算已到上限（${prior.maxSteps} 步），不再放宽。`)
      continue
    }
    added.push({
      rule,
      parentId: task.id,
      depth,
      maxSteps,
      // A press has to repeat to count as solved; a relaxation is about finding
      // the reachable step at all, so it stays a single attempt.
      attempts: rule === 'tighten' ? Math.min(3, Math.max(task.attempts ?? 1, 1) + depth) : 1,
      frozenFiles: rule === 'tighten' ? frozenCandidates(task) : [...(task.frozenFiles ?? [])],
      evidence,
    })
  }

  return {
    specs: added,
    changed: added.length > 0,
    version: added.length > 0 ? input.version + 1 : input.version,
    reasons:
      added.length > 0
        ? [
            `题库升级（v${input.version + 1}）：${added
              .map((spec) => adaptedTaskId(spec.parentId, spec.depth))
              .join('、')} 按${[...new Set(added.map((spec) => spec.rule))]
              .map((rule) => (rule === 'tighten' ? '加压' : '放宽'))
              .join('、')}调整，旧题全部保留做回归，下一次比较就用这一版。`,
            ...reasons,
          ]
        : reasons.length > 0
          ? reasons
          : ['候选任务都不能再压：需要新的题型。'],
  }
}

/**
 * Rebuild the pressed tasks from their specs. Pure and total: a spec whose
 * ancestor is gone is skipped instead of throwing, so a suite edited by hand
 * cannot take the benchmark down.
 */
export function buildAdaptedTasks(
  tasks: readonly BenchmarkTask[],
  specs: readonly AdaptedTaskSpec[],
): BenchmarkTask[] {
  const byId = new Map(tasks.map((task) => [task.id, task]))
  const built: BenchmarkTask[] = []
  const seen = new Set<string>()
  for (const spec of specs) {
    const parent = byId.get(spec.parentId)
    if (!parent) continue
    const id = adaptedTaskId(spec.parentId, spec.depth)
    // 同一个 id 只能考一次：重复的 spec（手改过的 store）不能把一道题算成两票。
    if (seen.has(id) || byId.has(id)) continue
    seen.add(id)
    const frozen = spec.frozenFiles.filter((path) => (parent.files ?? {})[path] !== undefined)
    built.push({
      ...parent,
      id,
      prompt: pressedPrompt(parent, spec, frozen),
      maxSteps: spec.maxSteps,
      attempts: spec.attempts,
      // 加压题把「在 N 步以内做完」写进了题面，所以被步数上限截断的运行不能算通过：
      // 否则这条预算只影响日志，不影响判定，加压方向实际上什么都没测。
      ...(spec.rule === 'tighten' ? { finishWithinBudget: true } : {}),
      ...(frozen.length > 0 ? { frozenFiles: frozen } : {}),
      // 父题本身可能已经是加压题：直接拼接会把同一段 press 标签写两遍，
      // 而报告靠标签读「这题压了几次」，重复就变成了假的计数。
      tags: [
        ...new Set([
          ...(parent.tags ?? []),
          `press:${spec.rule}`,
          `press:depth-${spec.depth}`,
        ]),
      ],
    })
  }
  return built
}

/**
 * The suite a run actually executes once specs are in force: the base tasks stay
 * in, so a pressed revision is an addition rather than a replacement.
 *
 * Dropping the parents would quietly break every older comparison: the rest of
 * the suite would no longer be the tasks those verdicts were measured on.
 */
export function suiteWithAdaptations(
  tasks: readonly BenchmarkTask[],
  specs: readonly AdaptedTaskSpec[],
): BenchmarkTask[] {
  if (specs.length === 0) return [...tasks]
  return [...tasks, ...buildAdaptedTasks(tasks, specs)]
}

/**
 * 加压说明各行的开头。派生题会一层层叠上去，父题正文里若留着上一层的说明，
 * 子题就会同时写着「20 步以内」和「11 步以内」——模型读到互相矛盾的指令，
 * 量出来的差异就不再是能力的差异。所以重建时先剥掉旧的这几段。
 */
const PRESS_PREFIXES = [
  '这次加压：',
  '这次把步数预算放宽到 ',
  '并且不得修改 ',
  '这一步会被重复执行 ',
  '判分标准与上次完全相同，',
]

/** 父题正文：去掉它自己身上已经写过的加压说明（可重复剥离，兼容历史数据）。 */
export function basePrompt(prompt: string): string {
  const lines = prompt.split('\n')
  let end = lines.length
  for (;;) {
    let scan = end
    while (scan > 0 && (lines[scan - 1] ?? '').trim() === '') scan -= 1
    if (scan === 0) break
    const line = (lines[scan - 1] ?? '').trim()
    if (!PRESS_PREFIXES.some((prefix) => line.startsWith(prefix))) break
    end = scan - 1
  }
  while (end > 0 && (lines[end - 1] ?? '').trim() === '') end -= 1
  return lines.slice(0, end).join('\n')
}

function pressedPrompt(
  parent: BenchmarkTask,
  spec: AdaptedTaskSpec,
  frozen: readonly string[],
): string {
  const lines = [basePrompt(parent.prompt), '']
  if (spec.rule === 'relax') {
    lines.push(
      `这次把步数预算放宽到 ${spec.maxSteps} 步：目标是把同一件事真正做成；上次两侧都没做完，先跨过这个台阶。`,
    )
  } else {
    lines.push(
      `这次加压：必须在 ${spec.maxSteps} 步以内完成同一件事，同样的要求一个都不能少。`,
    )
  }
  if (frozen.length > 0) {
    lines.push(
      `并且不得修改 ${frozen.join('、')}：判分前会先逐字节比较这些文件的初始内容，改动即视为未完成。`,
    )
  }
  if (spec.attempts > 1) {
    lines.push(`这一步会被重复执行 ${spec.attempts} 次，每次都要独立通过，偶尔成功不算完成。`)
  }
  if (spec.rule === 'relax') {
    lines.push('判分标准与上次完全相同，没有放宽检查，只是给了更多动手的步数。')
  }
  return lines.join('\n')
}
