import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { DEFAULT_BENCHMARK_TASKS } from '../src/main/agent/profile-benchmark-tasks'
import {
  BENCHMARK_SUITE_HISTORY,
  BENCHMARK_SUITE_VERSION,
  assessCeiling,
  summarizeSuite,
} from '../src/main/agent/profile-benchmark-suite'
import {
  PRESSURE_RULES,
  PRESSURE_TASK_SUFFIX,
  planPressureRevision,
  pressureTaskId,
} from '../src/main/agent/profile-benchmark-pressure'
import type { BenchmarkSample, BenchmarkTask } from '../src/main/agent/profile-benchmark'
import { PRESSURE_SOLUTIONS as SOLUTIONS } from './fixtures/pressure-solutions'

/**
 * These cases run the real checks instead of asserting on their source: the
 * whole point of the pressure layer is that a pressed task is strictly harder
 * than its parent, which only a real solve can prove. Each pressed task is run
 * three times — on the untouched fixture (must fail), on the parent's own
 * accepted solution (must still fail, otherwise the pressure is decorative) and
 * on a solution that satisfies the added requirement (must pass, otherwise the
 * task is unsolvable and would sink every version equally).
 */

const PRESSED_IDS = PRESSURE_RULES.map((rule) => pressureTaskId(rule.parentId))
const PARENTS = DEFAULT_BENCHMARK_TASKS.filter(
  (task) => task.difficulty === 'L3' && !task.id.endsWith(PRESSURE_TASK_SUFFIX),
)
const PRESSED = DEFAULT_BENCHMARK_TASKS.filter((task) => task.id.endsWith(PRESSURE_TASK_SUFFIX))

function taskById(id: string): BenchmarkTask {
  const found = DEFAULT_BENCHMARK_TASKS.find((task) => task.id === id)
  if (!found) throw new Error('任务不存在：' + id)
  return found
}

function materialise(task: BenchmarkTask, overrides: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'pressure-check-'))
  for (const [name, content] of Object.entries({ ...(task.files ?? {}), ...overrides })) {
    const file = join(dir, name)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, content, 'utf8')
  }
  return dir
}

function runCheck(task: BenchmarkTask, dir: string): { ok: boolean; output: string } {
  const args = task.check?.args ?? []
  const result = spawnSync(process.execPath, args, { cwd: dir, encoding: 'utf8', timeout: 120_000 })
  return { ok: result.status === 0, output: `${result.stdout ?? ''}${result.stderr ?? ''}`.trim() }
}

function sample(taskId: string, ok: boolean, variant: 'current' | 'candidate' = 'current'): BenchmarkSample {
  return { taskId, variant, ok, steps: 5, tokens: 200, ms: 1000 }
}

describe('题库自升级：L3 饱和后由加压派生更难任务', () => {
  it('每个 L3 任务都有一个可追溯的加压变体', () => {
    expect(PRESSED.map((task) => task.id)).toEqual(PRESSED_IDS)
    expect(PARENTS.map((task) => task.id)).toEqual(PRESSURE_RULES.map((rule) => rule.parentId))
    for (const rule of PRESSURE_RULES) {
      const parent = taskById(rule.parentId)
      const pressed = taskById(pressureTaskId(rule.parentId))
      // 同层加压：fixture 与父任务完全一致，只有要求更高。
      expect(pressed.difficulty).toBe('L3')
      expect(pressed.attempts).toBe(3)
      expect(pressed.files).toEqual(parent.files)
      expect(pressed.prompt.startsWith(parent.prompt)).toBe(true)
      for (const required of rule.requires) expect(pressed.prompt).toContain(required)
      expect(pressed.check?.args?.[1]).toContain("__runInherited(process.execPath, ['-e', __inheritedScript]")
    }
  })

  it('版本记录里登记的正是派生出来的任务，且版本号与历史同步', () => {
    const latest = BENCHMARK_SUITE_HISTORY[BENCHMARK_SUITE_HISTORY.length - 1]!
    expect(latest.version).toBe(BENCHMARK_SUITE_VERSION)
    expect(latest.added).toEqual(PRESSED_IDS)
    expect(latest.retired).toEqual([])
    // 所有已登记的新增任务都在运行集里，没有只写台账不发题的情况。
    const ids = new Set(DEFAULT_BENCHMARK_TASKS.map((task) => task.id))
    for (const revision of BENCHMARK_SUITE_HISTORY) {
      for (const id of revision.added) expect(ids.has(id)).toBe(true)
    }
    expect(new Set(DEFAULT_BENCHMARK_TASKS.map((task) => task.id)).size).toBe(DEFAULT_BENCHMARK_TASKS.length)
  })

  it('饱和信号会请求升级，加压任务已在集内时不再重复派生', () => {
    const parentOnly = summarizeSuite(PARENTS)
    const allPass = PARENTS.flatMap((task) => [sample(task.id, true), sample(task.id, true, 'candidate')])
    const saturated = assessCeiling(parentOnly, allPass, PARENTS)
    expect(saturated.saturated).toBe(true)
    expect(saturated.ceilingTier).toBe('L3')
    const plan = planPressureRevision({ tasks: PARENTS, summary: parentOnly, ceiling: saturated })
    expect(plan).not.toBeNull()
    expect(plan!.revision.version).toBe(parentOnly.version + 1)
    expect(plan!.revision.added).toEqual(PRESSED_IDS)
    expect(plan!.tasks.map((task) => task.id)).toEqual(PRESSED_IDS)

    // 已升级：同一批父任务再饱和也不该重复加题（重复只会增加成本）。
    const alreadyPressed = planPressureRevision({ tasks: DEFAULT_BENCHMARK_TASKS, summary: parentOnly, ceiling: saturated })
    expect(alreadyPressed).toBeNull()
  })

  it('加压之后饱和判定重新变得可用', () => {
    const parentOnly = summarizeSuite(PARENTS)
    const allPass = PARENTS.flatMap((task) => [sample(task.id, true), sample(task.id, true, 'candidate')])
    expect(assessCeiling(parentOnly, allPass, PARENTS).saturated).toBe(true)

    const pressedSet = summarizeSuite(DEFAULT_BENCHMARK_TASKS)
    const withPressed = [
      ...allPass,
      ...PRESSED.flatMap((task) => [sample(task.id, false), sample(task.id, false, 'candidate')]),
    ]
    const ceiling = assessCeiling(pressedSet, withPressed, DEFAULT_BENCHMARK_TASKS)
    expect(ceiling.saturated).toBe(false)
    expect(ceiling.tiers[ceiling.tiers.length - 1]?.tier).toBe('L3')
  })

  for (const rule of PRESSURE_RULES) {
    it(`${rule.parentId}：原始 fixture 与旧解都过不了加压判分`, { timeout: 120_000 }, () => {
      const parent = taskById(rule.parentId)
      const pressed = taskById(pressureTaskId(rule.parentId))

      const untouched = runCheck(pressed, materialise(parent))
      expect(untouched.ok, `未改动的 fixture 不应通过：${untouched.output}`).toBe(false)

      const solution = SOLUTIONS[rule.parentId]!
      const legacyDir = materialise(parent, solution.legacy)
      expect(runCheck(parent, legacyDir).ok).toBe(true)
      const legacyOnPressed = runCheck(pressed, legacyDir)
      expect(legacyOnPressed.ok, `旧解通过了加压判分，说明加压没有真正生效：${legacyOnPressed.output}`).toBe(false)
    })

    it(`${rule.parentId}：满足新要求的解能通过加压判分`, { timeout: 120_000 }, () => {
      const parent = taskById(rule.parentId)
      const pressed = taskById(pressureTaskId(rule.parentId))
      const solution = SOLUTIONS[rule.parentId]!
      const dir = materialise(parent, solution.pressed)

      const onParent = runCheck(parent, materialise(parent, solution.pressed))
      expect(onParent.ok, `新解必须先过父任务判分：${onParent.output}`).toBe(true)
      const onPressed = runCheck(pressed, dir)
      expect(onPressed.ok, `加压任务变成无解：${onPressed.output}`).toBe(true)
    })
  }
})
