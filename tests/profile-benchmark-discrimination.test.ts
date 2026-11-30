import { describe, expect, it } from 'vitest'
import { analyzeDiscrimination } from '../src/main/agent/profile-benchmark-discrimination'
import type { BenchmarkSample, BenchmarkTask } from '../src/main/agent/profile-benchmark'

function task(id: string, difficulty: BenchmarkTask['difficulty'] = 'L3'): BenchmarkTask {
  return { id, difficulty, prompt: id }
}

function sample(
  taskId: string,
  variant: 'current' | 'candidate',
  ok: boolean,
  overrides: Partial<BenchmarkSample> = {},
): BenchmarkSample {
  return { taskId, variant, ok, steps: 5, tokens: 200, ms: 1000, ...overrides }
}

function pair(
  id: string,
  current: boolean,
  candidate: boolean,
  overrides: { current?: Partial<BenchmarkSample>; candidate?: Partial<BenchmarkSample> } = {},
): BenchmarkSample[] {
  return [
    sample(id, 'current', current, overrides.current),
    sample(id, 'candidate', candidate, overrides.candidate),
  ]
}

describe('benchmark discrimination', () => {
  it('counts the pairs that actually separate the two versions', () => {
    const tasks = [task('a'), task('b', 'L2'), task('c', 'L1'), task('d', 'L3')]
    const report = analyzeDiscrimination(
      [
        ...pair('a', false, true),
        ...pair('b', true, false),
        ...pair('c', true, true),
        ...pair('d', true, true),
      ],
      tasks,
    )
    expect(report.pairs).toBe(4)
    expect(report.separating).toBe(2)
    expect(report.separatingTaskIds.sort()).toEqual(['a', 'b'])
    expect(report.tooEasy).toBe(2)
    expect(report.separatingRate).toBe(0.5)
    expect(report.summary).toContain('4 组配对任务中 2 组真正分开')
    expect(report.summary).toContain('2 组两侧都通过')
    // Two separating pairs is enough evidence, so no prescriptive advice fires.
    expect(report.advice.join()).not.toContain('区分力偏低')
  })

  it('calls an all-passing suite too easy and refuses to read it as "no difference"', () => {
    const tasks = [task('a'), task('b'), task('c')]
    const report = analyzeDiscrimination(
      [...pair('a', true, true), ...pair('b', true, true), ...pair('c', true, true)],
      tasks,
    )
    expect(report.separating).toBe(0)
    expect(report.tooEasy).toBe(3)
    expect(report.summary).toContain('本次结论没有任何一组任务支撑')
    expect(report.summary).toContain('不要当作')
    expect(report.advice.join()).toContain('题库偏易')
  })

  it('separates a broken fixture from a task that is simply too hard', () => {
    const tasks = [task('baseline', 'L1'), task('open', 'L3')]
    const report = analyzeDiscrimination(
      [...pair('baseline', false, false), ...pair('open', false, false)],
      tasks,
    )
    expect(report.tooHard).toBe(2)
    // Only the task below the hardest tier is a broken fixture: L3 failing on
    // both sides is the normal top of the ruler.
    expect(report.brokenFixtureTaskIds).toEqual(['baseline'])
    expect(report.summary).toContain('低于最难题层却两侧都没过')
    expect(report.advice.join()).toContain('先修 baseline')
  })

  it('prefers a hard suite over a broken one when no pair separates', () => {
    const report = analyzeDiscrimination(
      [...pair('a', false, false), ...pair('b', false, false)],
      [task('a'), task('b')],
    )
    expect(report.advice.join()).toContain('题库偏难')
    expect(report.brokenFixtureTaskIds).toEqual([])
  })

  it('never counts a flaky pair as evidence', () => {
    const report = analyzeDiscrimination(
      [
        ...pair('a', false, true, { current: { flaky: true, attempts: 3, failedAttempts: 1 } }),
        ...pair('b', false, true),
        ...pair('c', true, true),
      ],
      [task('a'), task('b'), task('c')],
    )
    expect(report.flaky).toBe(1)
    expect(report.separating).toBe(1)
    expect(report.separatingTaskIds).toEqual(['b'])
    expect(report.advice.join()).toContain('结果不稳定')
  })

  it('does not count a task that only ran on one side', () => {
    const report = analyzeDiscrimination(
      [sample('solo', 'current', false), ...pair('a', false, true)],
      [task('solo'), task('a')],
    )
    expect(report.pairs).toBe(1)
    expect(report.separating).toBe(1)
    expect(report.separatingRate).toBe(1)
  })

  it('reports zero discrimination when nothing ran', () => {
    const report = analyzeDiscrimination([], [task('a')])
    expect(report.pairs).toBe(0)
    expect(report.separatingRate).toBe(0)
    expect(report.summary).toContain('区分度无法评估')
  })

  it('flags a suite whose only separation is a minority of its tasks', () => {
    const tasks = ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => task(id))
    const report = analyzeDiscrimination(
      [
        ...pair('a', false, true),
        ...pair('b', true, true),
        ...pair('c', true, true),
        ...pair('d', true, true),
        ...pair('e', true, true),
        ...pair('f', true, true),
      ],
      tasks,
    )
    expect(report.separatingRate).toBeCloseTo(0.167, 3)
    expect(report.advice.join()).toContain('区分力偏低')
  })
})
