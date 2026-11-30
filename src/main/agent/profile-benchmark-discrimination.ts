/**
 * How much of a verdict actually came from the tasks.
 *
 * `compareBenchmark` answers "is the candidate better"; it does not answer "did
 * this suite have any chance of showing it". A suite where every task passes on
 * both sides reports `inconclusive` no matter how far apart the two profiles
 * are, and a suite where no task passes on either side reports the same thing
 * for the opposite reason. Both are read as "no difference" unless the run says
 * otherwise, so every paired task is classified here and the counts travel with
 * the verdict.
 *
 * The classification is deliberately conservative:
 *
 * - a pair that only separates because one side is flaky is not evidence, it is
 *   noise, so `flaky` wins over every other label;
 * - a pair that both sides solve is `too-easy` even when the judge preferred
 *   one, because a task the floor already clears cannot measure the ceiling;
 * - a pair neither side solves is `too-hard`, not a tie, and a `too-hard`
 *   L0/L1/L2 task is called out as a broken fixture instead of a hard one.
 */
import type { BenchmarkSample, BenchmarkTask } from './profile-benchmark'

export type DiscriminationKind = 'separating' | 'too-easy' | 'too-hard' | 'flaky' | 'unpaired'

export interface TaskDiscrimination {
  taskId: string
  kind: DiscriminationKind
  current: boolean | null
  candidate: boolean | null
  /** One line explaining why this pair was filed under `kind`. */
  note: string
}

export interface DiscriminationReport {
  /** Tasks that ran under both variants. */
  pairs: number
  /** One side solved it and the other did not: the only kind that can separate versions. */
  separating: number
  /** Both sides solved it: free at this tier, so it cannot separate this pair. */
  tooEasy: number
  /** Neither side solved it: no information about a difference, only about the floor. */
  tooHard: number
  /** At least one side was unstable across attempts. */
  flaky: number
  /** `separating / pairs`, rounded to 3 decimals; 0 when nothing ran. */
  separatingRate: number
  separatingTaskIds: string[]
  tooEasyTaskIds: string[]
  tooHardTaskIds: string[]
  /** Pairs whose only loss is a task below the hardest tier: a broken fixture, not a hard task. */
  brokenFixtureTaskIds: string[]
  /** One sentence that can be quoted in the verdict reasons as-is. */
  summary: string
  /** What would make this suite discriminate again, ordered by how much it helps. */
  advice: string[]
}

const TIER_ORDER = ['L0', 'L1', 'L2', 'L3'] as const

function tierOf(task: BenchmarkTask | undefined): string | null {
  return task?.difficulty ?? null
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000
}

/**
 * Classify every paired task in a finished run. Pure: the same samples and the
 * same suite always produce the same report, so the counts in a stored verdict
 * can be re-derived rather than trusted.
 */
export function analyzeDiscrimination(
  samples: readonly BenchmarkSample[],
  tasks: readonly BenchmarkTask[] = [],
): DiscriminationReport {
  const byTask = new Map<string, { current?: BenchmarkSample; candidate?: BenchmarkSample }>()
  for (const sample of samples) {
    const entry = byTask.get(sample.taskId) ?? {}
    entry[sample.variant] = sample
    byTask.set(sample.taskId, entry)
  }
  const taskById = new Map(tasks.map((task) => [task.id, task]))
  const entries: TaskDiscrimination[] = []
  for (const [taskId, pair] of byTask) {
    const current = pair.current?.ok ?? null
    const candidate = pair.candidate?.ok ?? null
    const flaky = pair.current?.flaky === true || pair.candidate?.flaky === true
    if (flaky) {
      entries.push({
        taskId,
        kind: 'flaky',
        current,
        candidate,
        note: '重复运行里成败不一致，不能当作区分证据',
      })
      continue
    }
    if (current === null || candidate === null) {
      entries.push({
        taskId,
        kind: 'unpaired',
        current,
        candidate,
        note: '只在一侧跑过，无法配对比较',
      })
      continue
    }
    if (current !== candidate) {
      entries.push({
        taskId,
        kind: 'separating',
        current,
        candidate,
        note: candidate ? '当前没过、候选通过' : '当前通过、候选没过',
      })
      continue
    }
    if (current && candidate) {
      entries.push({
        taskId,
        kind: 'too-easy',
        current,
        candidate,
        note: '两侧都通过：这组任务对本次比较没有区分力',
      })
      continue
    }
    entries.push({
      taskId,
      kind: 'too-hard',
      current,
      candidate,
      note: '两侧都没通过：只能说明门槛高于共同能力，测不出差别',
    })
  }

  const paired = entries.filter((entry) => entry.kind !== 'unpaired')
  const ids = (kind: DiscriminationKind): string[] =>
    entries.filter((entry) => entry.kind === kind).map((entry) => entry.taskId)
  const separatingTaskIds = ids('separating')
  const tooEasyTaskIds = ids('too-easy')
  const tooHardTaskIds = ids('too-hard')
  const flaky = entries.filter((entry) => entry.kind === 'flaky').length

  // A task the floor is supposed to clear that neither side clears is a broken
  // fixture or a broken environment, and it must not be read as "both are weak".
  const brokenFixtureTaskIds = tooHardTaskIds.filter((id) => {
    const tier = tierOf(taskById.get(id))
    return tier !== null && tier !== TIER_ORDER[TIER_ORDER.length - 1]
  })

  const pairs = paired.length
  const separating = separatingTaskIds.length
  const separatingRate = pairs === 0 ? 0 : round3(separating / pairs)

  const parts: string[] = []
  if (pairs === 0) {
    parts.push('没有可配对的任务，区分度无法评估')
  } else {
    parts.push(`区分度：${pairs} 组配对任务中 ${separating} 组真正分开了两个版本`)
    if (tooEasyTaskIds.length > 0) {
      parts.push(`${tooEasyTaskIds.length} 组两侧都通过（不区分，偏易）`)
    }
    if (tooHardTaskIds.length > 0) {
      parts.push(`${tooHardTaskIds.length} 组两侧都没通过（不区分，偏难）`)
    }
    if (flaky > 0) parts.push(`${flaky} 组结果不稳定（不计）`)
    if (separating > 0) {
      parts.push(`本次结论只由这 ${separating} 组支撑`)
    } else {
      parts.push('本次结论没有任何一组任务支撑，不要当作「两版能力相同」')
    }
  }

  const advice: string[] = []
  if (brokenFixtureTaskIds.length > 0) {
    parts.push(`其中 ${brokenFixtureTaskIds.length} 组低于最难题层却两侧都没过：先查判分与环境，这类题是坏的`)
    advice.push(
      `先修 ${brokenFixtureTaskIds.join('、')}：低于最难题层的必过任务两侧都没过，是 fixture 或环境问题，不是能力差异。`,
    )
  }
  if (pairs > 0 && separating === 0) {
    if (tooEasyTaskIds.length >= tooHardTaskIds.length) {
      advice.push(
        `题库偏易：${tooEasyTaskIds.length} 组两侧都能通过，无法再区分版本，需要对这些任务同层加压（更少步数预算、更多文件、隐藏回归测试）。`,
      )
    } else {
      advice.push(
        `题库偏难：${tooHardTaskIds.length} 组两侧都没通过，区分力为零；先把这些任务拆成能达到的中间台阶，再谈版本差异。`,
      )
    }
  }
  if (pairs > 0 && separating > 0 && separatingRate < 0.34) {
    advice.push(
      `区分力偏低（${separating}/${pairs}）：结论只靠少数任务支撑，升级前建议加跑一轮或补充同层任务。`,
    )
  }
  if (pairs > 0 && flaky > 0) {
    advice.push(`有 ${flaky} 组任务结果不稳定：先提高该层重复次数，拿到可重复的结论再判断。`)
  }

  return {
    pairs,
    separating,
    tooEasy: tooEasyTaskIds.length,
    tooHard: tooHardTaskIds.length,
    flaky,
    separatingRate,
    separatingTaskIds,
    tooEasyTaskIds,
    tooHardTaskIds,
    brokenFixtureTaskIds,
    summary: parts.join('；'),
    advice,
  }
}
