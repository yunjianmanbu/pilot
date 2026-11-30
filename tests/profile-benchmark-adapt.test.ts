import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ADAPT_LIMITS,
  adaptedTaskId,
  buildAdaptedTasks,
  planAdaptation,
  type AdaptedTaskSpec,
} from '../src/main/agent/profile-benchmark-adapt'
import {
  ProfileBenchmark,
  type BenchmarkSample,
  type BenchmarkTask,
  type TaskRunner,
} from '../src/main/agent/profile-benchmark'
import type { BenchmarkCeiling } from '../src/main/agent/profile-benchmark-suite'
import type { DiscriminationReport } from '../src/main/agent/profile-benchmark-discrimination'

const cleanups: string[] = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const dir = cleanups.pop()
    if (dir) await rm(dir, { recursive: true, force: true })
  }
})

function task(id: string, extra: Partial<BenchmarkTask> = {}): BenchmarkTask {
  return {
    id,
    prompt: `do ${id}`,
    difficulty: 'L3',
    // 判分脚本也在工作区里：加压时必须能把它冻结，否则模型改测试就能自证通过。
    files: { 'src/run.js': 'module.exports = 1\n', 'check.js': 'process.exit(1)\n' },
    check: { command: process.execPath, args: ['-e', 'process.exit(0)'] },
    ...extra,
  }
}

function pair(taskId: string, ok: boolean, steps = 6): BenchmarkSample[] {
  return (['current', 'candidate'] as const).map((variant) => ({
    taskId,
    variant,
    ok,
    steps,
    tokens: 100,
    ms: 500,
  }))
}

function discrimination(
  tooEasy: string[] = [],
  tooHard: string[] = [],
  separating: string[] = [],
): DiscriminationReport {
  const entries = [
    ...separating.map((taskId) => ({ taskId, kind: 'separating' as const, current: false, candidate: true, note: '' })),
    ...tooEasy.map((taskId) => ({ taskId, kind: 'too-easy' as const, current: true, candidate: true, note: '' })),
    ...tooHard.map((taskId) => ({ taskId, kind: 'too-hard' as const, current: false, candidate: false, note: '' })),
  ]
  return {
    pairs: entries.length,
    separating: separating.length,
    tooEasy: tooEasy.length,
    tooHard: tooHard.length,
    flaky: 0,
    separatingRate: entries.length === 0 ? 0 : separating.length / entries.length,
    separatingTaskIds: separating,
    tooEasyTaskIds: tooEasy,
    tooHardTaskIds: tooHard,
    brokenFixtureTaskIds: [],
    summary: '',
    advice: [],
  }
}

function ceiling(saturated: boolean, tier: 'L1' | 'L2' | 'L3' = 'L3'): BenchmarkCeiling {
  return {
    tiers: [],
    ceilingTier: tier,
    ceilingPassRate: saturated ? 1 : 0.5,
    saturated,
    recommendations: [],
  }
}

describe('自适应题库：无区分度的题按证据换方向', () => {
  it('两侧都通过时同层加压，步数预算严格小于父任务', () => {
    const parent = task('fix-bug')
    const plan = planAdaptation({
      tasks: [parent],
      samples: pair('fix-bug', true, 8),
      discrimination: discrimination(['fix-bug']),
      ceiling: ceiling(false),
      version: 3,
    })
    expect(plan.changed).toBe(true)
    expect(plan.version).toBe(4)
    expect(plan.specs).toHaveLength(1)
    const spec = plan.specs[0]!
    expect(spec.rule).toBe('tighten')
    expect(spec.parentId).toBe('fix-bug')
    expect(spec.depth).toBe(1)
    // 8 步 × 0.75 = 6 步，且必须真比父任务更严。
    expect(spec.maxSteps).toBe(6)
    expect(spec.maxSteps).toBeLessThan(8)
    expect(spec.attempts).toBeGreaterThanOrEqual(2)
    // 判分文件被冻结：改测试通过的路走不通。
    expect(spec.frozenFiles.length).toBeGreaterThan(0)
  })

  it('最难题层两侧都没过时放宽步数，而不是继续加压', () => {
    const plan = planAdaptation({
      tasks: [task('fix-bug')],
      samples: pair('fix-bug', false, 12),
      discrimination: discrimination([], ['fix-bug']),
      ceiling: ceiling(false, 'L3'),
      version: 3,
    })
    expect(plan.specs).toHaveLength(1)
    const spec = plan.specs[0]!
    expect(spec.rule).toBe('relax')
    // 12 步 × 1.5 = 18 步：放宽后必须真的比观察到的花费更大，否则等于没改。
    expect(spec.maxSteps).toBe(18)
    expect(spec.maxSteps).toBeGreaterThan(12)
    expect(spec.maxSteps).toBeLessThanOrEqual(ADAPT_LIMITS.maxRelaxedSteps)
    expect(spec.attempts).toBe(1)
    // 放宽不改判分：冻结文件沿用父任务声明，不自己新增。
    expect(spec.frozenFiles).toEqual([])
  })

  it('不在最难题层的「两侧都不过」不当成难度问题，只记原因', () => {
    const plan = planAdaptation({
      tasks: [task('easy', { difficulty: 'L2' })],
      samples: pair('easy', false),
      discrimination: discrimination([], ['easy']),
      ceiling: ceiling(false, 'L3'),
      version: 3,
    })
    // 低层两侧全败通常是 fixture 或判分坏了，靠放宽预算掩盖只会变成永久假通过。
    expect(plan.specs).toEqual([])
    expect(plan.changed).toBe(false)
    expect(plan.reasons.join(' ')).toContain('fixture')
  })

  it('同一任务不会同时被加压和放宽', () => {
    const specs: AdaptedTaskSpec[] = [
      { rule: 'tighten', parentId: 'fix-bug', depth: 1, maxSteps: 6, attempts: 2, frozenFiles: [], evidence: '' },
    ]
    const plan = planAdaptation({
      tasks: [
        task('fix-bug-t1', { difficulty: 'L3' }),
        task('fix-bug', { difficulty: 'L3' }),
      ],
      samples: [...pair('fix-bug-t1', false, 20)],
      discrimination: discrimination([], ['fix-bug-t1']),
      ceiling: ceiling(false, 'L3'),
      existingSpecs: specs,
      version: 4,
    })
    expect(plan.specs).toEqual([])
    expect(plan.reasons.join(' ')).toContain('相反方向')
  })

  it('重压同一个任务时按上一层派生题的观察步数算，深度递增', () => {
    const specs: AdaptedTaskSpec[] = [
      { rule: 'tighten', parentId: 'fix-bug', depth: 1, maxSteps: 12, attempts: 2, frozenFiles: [], evidence: '' },
    ]
    const plan = planAdaptation({
      tasks: [task('fix-bug'), task('fix-bug-t1', { maxSteps: 12 })],
      samples: [...pair('fix-bug', true, 24), ...pair('fix-bug-t1', true, 20)],
      discrimination: discrimination(['fix-bug-t1']),
      ceiling: ceiling(false),
      existingSpecs: specs,
      version: 4,
    })
    expect(plan.specs).toHaveLength(1)
    const spec = plan.specs[0]!
    // 派生题回到根题再压一层：上一层实测 20 步 × 0.75 = 15 步，且严格小于上一层的 12 步预算。
    expect(spec.parentId).toBe('fix-bug')
    expect(spec.depth).toBe(2)
    expect(spec.maxSteps).toBeLessThan(12)
    expect(spec.maxSteps).toBeGreaterThanOrEqual(ADAPT_LIMITS.minSteps)
    expect(adaptedTaskId(spec.parentId, spec.depth)).toBe('fix-bug-t2')
  })

  it('已压到步数地板时不再收紧，而是说清需要新题型', () => {
    const specs: AdaptedTaskSpec[] = [
      { rule: 'tighten', parentId: 'fix-bug', depth: 1, maxSteps: ADAPT_LIMITS.minSteps, attempts: 2, frozenFiles: [], evidence: '' },
    ]
    const plan = planAdaptation({
      tasks: [task('fix-bug'), task('fix-bug-t1', { maxSteps: ADAPT_LIMITS.minSteps })],
      samples: [...pair('fix-bug-t1', true, ADAPT_LIMITS.minSteps)],
      discrimination: discrimination(['fix-bug-t1']),
      ceiling: ceiling(false),
      existingSpecs: specs,
      version: 4,
    })
    // 6 步以下不是能力而是运气，地板不能破。
    expect(plan.specs).toEqual([])
    expect(plan.changed).toBe(false)
    expect(plan.reasons.join(' ')).toContain('步数预算已到下限')
  })
})

describe('重建题库：派生题继承父任务且 id 可追溯', () => {
  it('按 spec 重建时保留父任务的 fixture、判分与步数预算', () => {
    const parent = task('fix-bug')
    const specs: AdaptedTaskSpec[] = [
      {
        rule: 'tighten',
        parentId: 'fix-bug',
        depth: 1,
        maxSteps: 6,
        attempts: 2,
        frozenFiles: ['src/run.js'],
        evidence: '两侧都通过',
      },
    ]
    const rebuilt = buildAdaptedTasks([parent], specs)
    // 只重建 spec 里声明的派生题，父任务本身不重复出现在结果里。
    expect(rebuilt).toHaveLength(1)
    const pressed = rebuilt.find((entry) => entry.id === 'fix-bug-t1')!
    expect(pressed).toBeDefined()
    expect(pressed.maxSteps).toBe(6)
    expect(pressed.attempts).toBe(2)
    expect(pressed.files).toEqual(parent.files)
    expect(pressed.check).toEqual(parent.check)
    expect(pressed.frozenFiles).toEqual(['src/run.js'])
    expect(pressed.difficulty).toBe(parent.difficulty)
    // 题目文本必须说清这次的额外约束，否则模型无从知道规则变了。
    expect(pressed.prompt).toContain('6 步')
    expect(pressed.prompt).toContain('src/run.js')
  })

  it('缺少父任务声明的 spec 被跳过，而不是造出一个半残的题', () => {
    const rebuilt = buildAdaptedTasks([], [
      { rule: 'tighten', parentId: 'gone', depth: 1, maxSteps: 5, attempts: 1, frozenFiles: [], evidence: '' },
    ])
    expect(rebuilt).toEqual([])
  })

  it('放宽的派生题说清判分没放宽', () => {
    const rebuilt = buildAdaptedTasks([task('fix-bug')], [
      { rule: 'relax', parentId: 'fix-bug', depth: 1, maxSteps: 18, attempts: 1, frozenFiles: [], evidence: '' },
    ])
    const relaxed = rebuilt.find((entry) => entry.id === 'fix-bug-t1')!
    expect(relaxed.prompt).toContain('18 步')
    expect(relaxed.prompt).toContain('判分标准')
  })

  it('二层加压只留本轮要求：不把上一层的步数与次数再写一遍', () => {
    const parent = task('fix-bug')
    const first = buildAdaptedTasks([parent], [
      { rule: 'tighten', parentId: 'fix-bug', depth: 1, maxSteps: 20, attempts: 2, frozenFiles: [], evidence: '' },
    ])
    const second = buildAdaptedTasks([parent, ...first], [
      { rule: 'tighten', parentId: 'fix-bug-t1', depth: 1, maxSteps: 11, attempts: 3, frozenFiles: [], evidence: '' },
    ])
    const nested = second.find((entry) => entry.id === 'fix-bug-t1-t1')!
    // 两层说明同时出现时模型会读到「20 步」与「11 步」两个矛盾上限。
    expect(nested.prompt).not.toContain('20 步')
    expect(nested.prompt).toContain('11 步')
    expect(nested.prompt).not.toContain('重复执行 2 次')
    expect(nested.prompt).toContain('重复执行 3 次')
    // 累加的 tag 保留：它记录的是这道题被压过几层，不是提示词。
    expect(nested.tags).toContain('press:tighten')
    expect(nested.maxSteps).toBe(11)
    // 两层加压叠的是同一组标签：拼接而不去重会让报告把它读成「压了两次以上」。
    expect(nested.tags?.filter((tag) => tag === 'press:tighten')).toHaveLength(1)
  })

  it('加压题在重建时就声明「必须在预算内做完」', () => {
    const rebuilt = buildAdaptedTasks([task('fix-bug')], [
      { rule: 'tighten', parentId: 'fix-bug', depth: 1, maxSteps: 6, attempts: 2, frozenFiles: [], evidence: '' },
    ])
    expect(rebuilt[0]?.finishWithinBudget).toBe(true)
    // 放宽只多给步数，不多给一个「超了也没事」的豁免。
    const relaxed = buildAdaptedTasks([task('fix-bug')], [
      { rule: 'relax', parentId: 'fix-bug', depth: 1, maxSteps: 18, attempts: 1, frozenFiles: [], evidence: '' },
    ])
    expect(relaxed[0]?.finishWithinBudget).toBeUndefined()
  })
})

describe('冻结判分文件：改测试通过不算完成', () => {
  it('把判分文件改写后 check 即使能过也判失败，并在原因里点名文件', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pilot-bench-frozen-'))
    cleanups.push(root)
    const checked: BenchmarkTask = {
      id: 'frozen',
      prompt: 'keep the check file intact',
      files: { 'check.js': 'process.exit(1)\n' },
      // 判分脚本只看文件内容：模型把它改成 exit(0) 就能自证成功。
      check: { command: process.execPath, args: ['check.js'] },
      frozenFiles: ['check.js'],
    }
    // 先确认未放行时的基线：不改文件，check 真的会失败（证明夹具不是恒真）。
    const honest: TaskRunner = async () => ({ ok: true, steps: 2, tokens: 10 })
    const baseline = await new ProfileBenchmark(honest).run({
      tasks: [checked],
      currentProfile: '',
      candidateProfile: 'x',
      rootDir: join(root, 'bench1'),
    })
    expect(baseline.samples.every((sample) => sample.ok === false)).toBe(true)

    // 改写判分文件让它无条件通过：冻结规则必须先把这次运行判掉。
    const tamper: TaskRunner = async ({ workspacePath }) => {
      await writeFile(join(workspacePath, 'check.js'), 'process.exit(0)\n', 'utf8')
      return { ok: true, steps: 2, tokens: 10 }
    }
    const tampered = await new ProfileBenchmark(tamper).run({
      tasks: [checked],
      currentProfile: '',
      candidateProfile: 'x',
      rootDir: join(root, 'bench2'),
    })
    for (const sample of tampered.samples) {
      expect(sample.ok).toBe(false)
      expect(sample.error ?? '').toContain('冻结文件被修改')
      expect(sample.error ?? '').toContain('check.js')
    }
  })
})

describe('步数预算：题面写了多少步就按多少步判', () => {
  it('做对了但超出预算仍然算未完成，并在原因里给出实际步数', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pilot-bench-budget-'))
    cleanups.push(root)
    const pressed: BenchmarkTask = {
      ...task('pressed'),
      maxSteps: 6,
      finishWithinBudget: true,
    }
    // 每一步都成功，但用了 11 步：这正是加压题要分辨的那种「做得完但太慢」。
    const slow: TaskRunner = async () => ({ ok: true, steps: 11, tokens: 10 })
    const run = await new ProfileBenchmark(slow).run({
      tasks: [pressed],
      currentProfile: '',
      candidateProfile: 'x',
      rootDir: join(root, 'bench'),
    })
    for (const sample of run.samples) {
      expect(sample.ok).toBe(false)
      expect(sample.error ?? '').toContain('超出 6 步预算')
      expect(sample.error ?? '').toContain('11 步')
    }
  })

  it('预算耗尽时步数计数是 N+1，也会被判为超预算', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pilot-bench-budget-over-'))
    cleanups.push(root)
    const pressed: BenchmarkTask = { ...task('pressed'), maxSteps: 6, finishWithinBudget: true }
    // loop 的 for 递增在退出前执行，所以耗尽时报告的是 N+1：阈值必须能盖住它。
    const cut: TaskRunner = async () => ({ ok: false, steps: 7, tokens: 10 })
    const run = await new ProfileBenchmark(cut).run({
      tasks: [pressed],
      currentProfile: '',
      candidateProfile: 'x',
      rootDir: join(root, 'bench'),
    })
    expect(run.samples.every((sample) => sample.ok)).toBe(false)
  })

  it('刚好用满预算的运行算通过（不能把 N 步误判成超时）', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pilot-bench-budget-edge-'))
    cleanups.push(root)
    const pressed: BenchmarkTask = { ...task('pressed'), maxSteps: 6, finishWithinBudget: true }
    const edge: TaskRunner = async () => ({ ok: true, steps: 6, tokens: 10 })
    const run = await new ProfileBenchmark(edge).run({
      tasks: [pressed],
      currentProfile: '',
      candidateProfile: 'x',
      rootDir: join(root, 'bench'),
    })
    expect(run.samples.every((sample) => sample.ok)).toBe(true)
  })

  it('同一道题在预算内做完则通过，证明夹具不是恒假', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pilot-bench-budget-ok-'))
    cleanups.push(root)
    const pressed: BenchmarkTask = { ...task('pressed'), maxSteps: 6, finishWithinBudget: true }
    const quick: TaskRunner = async () => ({ ok: true, steps: 5, tokens: 10 })
    const run = await new ProfileBenchmark(quick).run({
      tasks: [pressed],
      currentProfile: '',
      candidateProfile: 'x',
      rootDir: join(root, 'bench'),
    })
    expect(run.samples.every((sample) => sample.ok)).toBe(true)
  })

  it('没有声明预算的普通题不受影响：步数多不等于失败', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pilot-bench-budget-plain-'))
    cleanups.push(root)
    const plain: BenchmarkTask = { ...task('plain'), maxSteps: 6 }
    const slow: TaskRunner = async () => ({ ok: true, steps: 11, tokens: 10 })
    const run = await new ProfileBenchmark(slow).run({
      tasks: [plain],
      currentProfile: '',
      candidateProfile: 'x',
      rootDir: join(root, 'bench'),
    })
    expect(run.samples.every((sample) => sample.ok)).toBe(true)
  })
})
