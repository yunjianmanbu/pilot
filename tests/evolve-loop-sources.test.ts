import { existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'

/** 严格索引访问下取一个必然存在的元素：失败就应该抛，而不是静默 undefined。 */
function at<T>(list: T[], index: number): T {
  const value = list[index]
  if (value === undefined) throw new Error()
  return value
}

/**
 * 自升级循环的两块「新原料」与「换尺子」逻辑。
 *
 * 这里只断言换掉判据就等于换掉结论的地方：
 *   - 六类本地原料（执行记录 / 反思 / 待办 / 进化周期 / 源码标记）必进信号表；
 *   - 平手之后扩题的顺序、上限与停因，必须能区分「真的等价」与「预算不够」。
 * 不测题库本身：那要跑模型，属于 evolve-bench 的验收。
 */
const here = dirname(fileURLToPath(import.meta.url))
const candidates = [
  resolve(here, '..', '..', 'scripts', 'evolve-loop.mjs'),
  resolve(here, '..', '..', '..', 'scripts', 'evolve-loop.mjs'),
]
const script = candidates.find((path) => existsSync(path))
if (!script) throw new Error(`找不到 evolve-loop.mjs，试过：${candidates.join(' | ')}`)

type Mod = {
  buildSignals: (input?: Record<string, unknown>) => {
    signals: { kind: string; count: number; action: string; id: string }[]
    sources: Record<string, any>
    verdict: string
  }
  corpusSummary: (corpus: unknown) => {
    listed: number
    adoptable: number
    needsCheck: number
    referenceOnly: number
    problems: number
    benchReady: number
    benchPending: number
    at: string
  }
  corpusSignals: (corpus: unknown) => {
    signals: { kind: string; count: number; provenance?: string }[]
    stats: { considered: number; usable: number }
  }
  ESCALATION_LADDER: { suite: string; repeat: number; tasks: number; why: string }[]
  pickBaselineTree: (input?: Record<string, unknown>) => {
    tree: string
    source: string
    reason: string
    artifacts?: string[]
  }
  baselineTreeStatus: (tree: string) => {
    ok: boolean
    tracked: string[]
    artifacts: string[]
    foreign: string[]
  }
  scrubRunArtifacts: (tree: string, names?: string[]) => string[]
  resolveMaxIndex: (raw: unknown) => number
  isInfraFailure: (text: string) => boolean
  pickAutoSignal: (signals: any[]) => any
  markerFromLine: (line: string) => { marker: string; text: string } | null
  ladderIndexFor: (suite: string, repeat: number) => number
  ladderIndexAtLeast: (suite: string, repeat: number) => number
  nextEscalationIndex: (index: number, maxIndex?: number) => number | null
  decideEscalation: (input: Record<string, unknown>) => {
    action: string
    nextIndex: number | null
    cost?: number
    reason: string
  }
  estimateRungTokens: (index: number, avg: number) => number
  rungNeedsOwnRun: (input: { coverage: number; tasks: number; alreadyRan: boolean }) => boolean
  runSignals: (runs: unknown[]) => { signals: { kind: string }[]; stats: Record<string, number> }
  reflectionSignals: (reports: unknown[]) => { signals: unknown[]; stats: Record<string, number> }
  todoSignals: (todos: unknown[], now?: number, staleDays?: number) => {
    signals: { kind: string }[]
    stats: Record<string, number>
  }
  evolutionSignals: (cycles: unknown[]) => { signals: { kind: string }[]; stats: Record<string, number> }
  sourceSignals: (findings: unknown[]) => { signals: unknown[]; stats: Record<string, number> }
  TODO_STALE_DAYS: number
  candidateBranchName: (at?: Date, isTaken?: (name: string) => boolean) => string
  candidateTreeName: (at?: Date, isTaken?: (name: string) => boolean) => string
}

const mod = (await import(pathToFileURL(script).href)) as unknown as Mod

describe('进化原料：六类来源都要进信号表', () => {
  it('执行记录：失败的运行成为信号，步数打满单列 rule-first', () => {
    const report = mod.runSignals([
      { id: 'r1', status: 'failed', error: 'ENOENT: no such file', steps: 4, startedAt: '2026-11-01T00:00:00Z' },
      { id: 'r2', status: 'failed', error: 'ENOENT: no such file', steps: 3, startedAt: '2026-11-02T00:00:00Z' },
      { id: 'r3', status: 'max_steps', steps: 40, startedAt: '2026-11-03T00:00:00Z' },
      { id: 'r4', status: 'completed', steps: 9, startedAt: '2026-11-04T00:00:00Z' },
    ])
    expect(report.stats).toEqual({ total: 4, failed: 3, maxSteps: 1 })
    // 同一个报错出现两次要合成一条，而不是两条 count=1
    const kinds = report.signals.map((signal) => signal.kind).sort()
    expect(kinds).toEqual(['run-failure', 'run-stall'])
  })

  it('反思：只收 open，done/dismissed 是已裁决结论', () => {
    const report = mod.reflectionSignals([
      {
        createdAt: '2026-11-20T00:00:00Z',
        findings: [
          { topic: 'speed', severity: 'high', observation: 'o1', suggestion: '计划门在第三轮才被调用', status: 'open' },
          { topic: 'speed', severity: 'low', observation: 'o2', suggestion: '某个已修的问题', status: 'done' },
          { topic: 'quality', severity: 'low', observation: 'o3', suggestion: '已被用户驳回', status: 'dismissed' },
        ],
      },
    ])
    expect(report.stats).toEqual({ reports: 1, findings: 3, open: 1 })
    expect(report.signals).toHaveLength(1)
  })

  it('待办：单条新待办不是信号，陈旧或多条同句才是', () => {
    const now = Date.parse('2026-11-27T00:00:00Z')
    const report = mod.todoSignals(
      [
        { text: '把会话资源抽屉改成懒加载', status: 'pending', createdAt: '2026-11-26T00:00:00Z', source: 'user' },
        { text: '查一下发版脚本为什么中断', status: 'pending', createdAt: '2026-11-01T00:00:00Z', source: 'agent' },
        { text: '做完了的事', status: 'sent', createdAt: '2026-10-01T00:00:00Z' },
      ],
      now,
    )
    expect(report.stats).toMatchObject({ total: 3, pending: 2, stale: 1 })
    expect(report.signals).toHaveLength(1)
    expect(at(report.signals, 0).kind).toBe('todo-stale')
  })

  it('进化周期：只有失败周期进信号，completed 不算', () => {
    const report = mod.evolutionSignals([
      { status: 'completed', activated: true, stages: [], summary: 'ok', finishedAt: '2026-11-01T00:00:00Z' },
      {
        status: 'failed',
        activated: false,
        stages: [{ key: 'judge', status: 'failed', detail: '裁判未配置，无法独立评分', at: '2026-11-02T00:00:00Z' }],
        summary: 'failed',
        finishedAt: '2026-11-02T00:00:00Z',
      },
    ])
    expect(report.stats).toEqual({ total: 2, failed: 1, activated: 1 })
    expect(at(report.signals, 0).kind).toBe('evolution-failure')
  })

  it('源码标记：FIXME/HACK 收，TODO 不收', () => {
    const report = mod.sourceSignals([
      { path: 'pilot/pilot/src/main/a.ts', line: 10, marker: 'FIXME', text: '这里在 Windows 下会漏掉 junction' },
      { path: 'pilot/pilot/src/main/b.ts', line: 22, marker: 'HACK', text: '等上游修' },
    ])
    expect(report.stats.findings).toBe(2)
    expect(report.signals).toHaveLength(2)
  })

  it('外部素材按用途分流：真实问题进信号表，评估题只换尺子', () => {
    const report = mod.buildSignals({
      corpus: {
        at: '2026-11-27T00:00:00Z',
        candidates: [
          {
            kind: 'issue',
            tier: 'adoptable',
            review: 'pending',
            repo: 'nodejs/node',
            title: 'copyFileSync 在 EACCES 下不抛错',
            url: 'https://github.com/nodejs/node/issues/1',
            why: '许可证 MIT + 3 条可复现线索',
          },
          { kind: 'issue', tier: 'needs-license-check', review: 'pending', repo: 'x/y', title: 'stream 在 destroy 后仍可写' },
          { kind: 'eval-task', tier: 'adoptable', review: 'pending', repo: 'openai/humaneval', title: 'HumanEval/0' },
          { kind: 'issue', tier: 'reference-only', review: 'pending', repo: 'a/b', title: 'GPL 项目的问题：只能等价改写' },
        ],
      },
    })
    expect(report.sources.corpus).toMatchObject({
      listed: 4,
      adoptable: 2,
      needsCheck: 1,
      referenceOnly: 1,
      problems: 2,
      benchPending: 1,
      benchReady: 0,
    })
    const external = report.signals.filter((signal) => signal.kind === 'corpus-problem')
    expect(external).toHaveLength(2)
    // 评估题与 reference-only 都不进信号表：前者换尺子，后者连改写都不允许
    expect(report.signals.every((signal) => signal.kind === 'corpus-problem')).toBe(true)
    expect(external.every((signal) => signal.action === 'code')).toBe(true)
  })

  it('人裁决过的不再重复提示：accepted 交给 plan，rejected 就是结论', () => {
    const report = mod.buildSignals({
      corpus: {
        candidates: [
          { kind: 'issue', tier: 'adoptable', review: 'accepted', repo: 'a/b', title: '已确认、已排期的问题' },
          { kind: 'issue', tier: 'adoptable', review: 'rejected', repo: 'a/b', title: '本仓库复现不了的问题' },
        ],
      },
    })
    expect(report.signals).toHaveLength(0)
    expect(report.sources.corpus.problems).toBe(0)
    expect(report.verdict).toContain('没有可行动信号')
  })

  it('外部问题不抢本地失败的位：次数相同时本地信号排在前', () => {
    const report = mod.buildSignals({
      sourceFindings: [{ path: 'pilot/scripts/a.mjs', line: 1, marker: 'FIXME', text: '本地已知缺陷' }],
      corpus: { candidates: [{ kind: 'issue', tier: 'adoptable', review: 'pending', repo: 'a/b', title: '外部真实问题' }] },
    })
    expect(report.signals.map((signal) => signal.kind)).toEqual(['source-todo', 'corpus-problem'])
  })

  it('没采过外部素材时 stats 全是 0，而不是缺字段', () => {
    expect(mod.corpusSummary(null)).toEqual({
      listed: 0,
      adoptable: 0,
      needsCheck: 0,
      referenceOnly: 0,
      problems: 0,
      benchReady: 0,
      benchPending: 0,
      at: '',
    })
    expect(mod.corpusSignals(null).stats).toEqual({ considered: 0, usable: 0 })
  })

  it('合成后：规则层信号的优先级高于同次数的代码层信号', () => {
    const report = mod.buildSignals({
      runs: [{ status: 'max_steps', steps: 40 }],
      sourceFindings: [
        { path: 'pilot/scripts/a.mjs', line: 1, marker: 'FIXME', text: 'x' },
        { path: 'pilot/scripts/b.mjs', line: 2, marker: 'FIXME', text: 'y' },
      ],
    })
    expect(report.signals.length).toBeGreaterThanOrEqual(3)
    const stall = report.signals.find((signal) => signal.kind === 'run-stall')
    expect(stall?.action).toBe('rule-first')
    const source = report.signals.filter((signal) => signal.kind === 'source-todo')
    expect(source.every((signal) => signal.action === 'code')).toBe(true)
    // 两个来源都空时必须说不改代码，而不是「有 0 条信号」
    expect(mod.buildSignals({}).verdict).toContain('没有可行动信号')
  })
})

describe('平手之后扩题：先加题，再加 repeat', () => {
  it('台阶是单调的：题目只增不减，repeat 只增不减', () => {
    const ladder = mod.ESCALATION_LADDER
    for (let index = 1; index < ladder.length; index += 1) {
      expect(at(ladder, index).repeat).toBeGreaterThanOrEqual(at(ladder, index - 1).repeat)
      expect(at(ladder, index).tasks).toBeGreaterThanOrEqual(at(ladder, index - 1).tasks)
    }
    // 只有第一步允许是 hard 子集，之后必须是全集，否则「加题」是假的
    expect(at(ladder, 0).suite).toBe('hard')
    expect(ladder.slice(1).every((rung) => rung.suite === 'all')).toBe(true)
  })

  it('位置对不上就从起点算，不猜', () => {
    expect(mod.ladderIndexFor('hard', 1)).toBe(0)
    expect(mod.ladderIndexFor('all', 3)).toBe(2)
    expect(mod.ladderIndexFor('smoke', 7)).toBe(0)
  })

  /**
   * 手机默认给 hard × 3，它不在台阶表里。用 ladderIndexFor 会落回 0，
   * 扩题就变成 hard × 1——比刚才那次还弱，等于把结论往噪声里推。
   */
  it('扩题起点不低于当前分辨率', () => {
    const index = mod.ladderIndexAtLeast('hard', 3)
    const rung = at(mod.ESCALATION_LADDER, index)
    expect(rung.suite).toBe('all')
    expect(rung.repeat).toBe(3)
    expect(rung.tasks).toBeGreaterThanOrEqual(at(mod.ESCALATION_LADDER, 0).tasks)
    // 已在台阶上的配置维持原位，不白升级
    expect(mod.ladderIndexAtLeast('hard', 1)).toBe(0)
    expect(mod.ladderIndexAtLeast('all', 5)).toBe(mod.ESCALATION_LADDER.length - 1)
    // 超出表的上限就取最后一级，不越界
    expect(mod.ladderIndexAtLeast('all', 50)).toBe(mod.ESCALATION_LADDER.length - 1)
  })

  it('只有 hold 才扩，accept/reject 直接停', () => {
    expect(mod.decideEscalation({ verdict: 'accept', index: 0 }).action).toBe('stop')
    expect(mod.decideEscalation({ verdict: 'reject', index: 0 }).action).toBe('stop')
    expect(mod.decideEscalation({ verdict: 'hold', index: 0, avgTokensPerRun: 1000 }).action).toBe('escalate')
  })

  it('到顶与预算不够是两种停因，不能都写成「不可比」', () => {
    const top = mod.decideEscalation({ verdict: 'hold', index: mod.ESCALATION_LADDER.length - 1 })
    expect(top.action).toBe('stop')
    expect(top.nextIndex).toBeNull()
    expect(top.reason).toContain('上限')
    expect(top.reason).toContain('corpus')

    const poor = mod.decideEscalation({ verdict: 'hold', index: 0, avgTokensPerRun: 200000, tokenBudget: 1000 })
    expect(poor.action).toBe('stop')
    expect(poor.nextIndex).toBe(1)
    expect(poor.reason).toContain('预算')
  })

  it('预估成本按两棵树算：只测一棵会低估一半', () => {
    const rung = at(mod.ESCALATION_LADDER, 1)
    const single = rung.tasks * rung.repeat
    expect(mod.estimateRungTokens(1, 500)).toBe(single * 2 * 500)
  })

  it('现有摘要题目不够这一级时，先补跑这一级而不是直接升阶', () => {
    // 真实场景：候选只跑了 smoke × 3（3 道题），起算台阶是 all × 3（13 道题）。
    // 直接升到 all × 5 是同一批 13 道题多跑两遍，不是「加题」。
    expect(mod.rungNeedsOwnRun({ coverage: 3, tasks: 13, alreadyRan: false })).toBe(true)
    // 读不到题目清单（旧判定文件 / 只判了部分题）时也只能按「没覆盖」算
    expect(mod.rungNeedsOwnRun({ coverage: 0, tasks: 13, alreadyRan: false })).toBe(true)
    // 这一级刚真跑过：不再重复烧一遍
    expect(mod.rungNeedsOwnRun({ coverage: 13, tasks: 13, alreadyRan: true })).toBe(false)
    // 现有摘要已经覆盖这一级的全部题面：无需补跑
    expect(mod.rungNeedsOwnRun({ coverage: 13, tasks: 13, alreadyRan: false })).toBe(false)
  })

  it('每一级都能上去；最后一级之后没有下一级', () => {
    const last = mod.ESCALATION_LADDER.length - 1
    expect(mod.nextEscalationIndex(0)).toBe(1)
    expect(mod.nextEscalationIndex(last)).toBeNull()
    // maxIndex 可以收紧：预算紧时只允许升一级
    expect(mod.nextEscalationIndex(0, 0)).toBeNull()
  })

  it('--max-index 的「没指定」(-1) 不能当台阶下标：否则平手永远不扩题', () => {
    const last = mod.ESCALATION_LADDER.length - 1
    expect(mod.resolveMaxIndex(-1)).toBe(last)
    expect(mod.resolveMaxIndex(undefined)).toBe(last)
    expect(mod.resolveMaxIndex(Number.NaN)).toBe(last)
    // 指定了就用它，且不允许超过真实台阶数
    expect(mod.resolveMaxIndex(0)).toBe(0)
    expect(mod.resolveMaxIndex(99)).toBe(last)
    // 回归：上一版把 -1 传进 nextEscalationIndex，hold 直接报「已到上限」
    expect(mod.nextEscalationIndex(0, mod.resolveMaxIndex(-1))).toBe(1)
  })
})

describe('扩题的基线树：不给参数就用 start 记下的那棵', () => {  it('start 记录且干净 → 直接用，人不需再拼 --baseline-tree', () => {
    const picked = mod.pickBaselineTree({ recordedTree: 'tmp/evolve/loop/baselines/6b35e889198c', recordedExists: true, recordedClean: true })
    expect(picked.tree).toBe('tmp/evolve/loop/baselines/6b35e889198c')
    expect(picked.source).toBe('candidate')
  })

  it('人显式给的一律优先（他可能故意用另一棵）', () => {
    const picked = mod.pickBaselineTree({
      flagTree: 'tmp/other',
      flagExists: true,
      recordedTree: 'tmp/evolve/loop/baselines/x',
      recordedExists: true,
      recordedClean: true,
    })
    expect(picked.tree).toBe('tmp/other')
    expect(picked.source).toBe('flag')
  })

  it('基线树被改过就拒绝：拿它跑基线等于把候选改动算进基线', () => {
    const picked = mod.pickBaselineTree({ recordedTree: 'tmp/b', recordedExists: true, recordedClean: false })
    expect(picked.tree).toBe('')
    expect(picked.source).toBe('dirty')
    expect(picked.reason).toContain('未提交改动')
  })

  it('旧版候选没记基线树、或树已被删，各自给可执行的补救说法', () => {
    expect(mod.pickBaselineTree({}).source).toBe('missing')
    const gone = mod.pickBaselineTree({ recordedTree: 'tmp/b', recordedExists: false })
    expect(gone.source).toBe('gone')
    expect(gone.reason).toContain('重新 start')
    expect(mod.pickBaselineTree({ flagTree: 'tmp/gone', flagExists: false }).reason).toContain('不存在')
  })

  /**
   * 这是「面板写着会继续加题、实际一次没跑」的根因：题库把 summary 写在基线树里面，
   * 于是树里多出上千个未跟踪产物，下一轮扩题把它当成「树被改过」而秒退。
   */
  it('树里只有题库产物时不算被改过：清掉产物就用，并能把清单带回去', () => {
    const picked = mod.pickBaselineTree({
      recordedTree: 'tmp/b',
      recordedExists: true,
      recordedClean: false,
      recordedTrackedDirty: false,
      recordedArtifacts: ['smoke-r3'],
      recordedForeign: [],
    })
    expect(picked.tree).toBe('tmp/b')
    expect(picked.source).toBe('candidate')
    expect(picked.artifacts).toEqual(['smoke-r3'])
  })

  it('已跟踪文件被改过才算真脏：说法要和「有产物」分开', () => {
    const dirty = mod.pickBaselineTree({
      recordedTree: 'tmp/b',
      recordedExists: true,
      recordedClean: false,
      recordedTrackedDirty: true,
      recordedArtifacts: ['smoke-r3'],
      recordedForeign: [],
    })
    expect(dirty.tree).toBe('')
    expect(dirty.source).toBe('dirty')
    expect(dirty.reason).toContain('已跟踪文件')
  })

  it('产物以外还有别的未跟踪文件时拒绝，并把文件名点出来', () => {
    const dirty = mod.pickBaselineTree({
      recordedTree: 'tmp/b',
      recordedExists: true,
      recordedClean: false,
      recordedTrackedDirty: false,
      recordedArtifacts: ['smoke-r3'],
      recordedForeign: ['pilot/pilot/src/x.ts', 'notes.md'],
    })
    expect(dirty.tree).toBe('')
    expect(dirty.source).toBe('dirty')
    expect(dirty.reason).toContain('pilot/pilot/src/x.ts')
  })

  it('产物清理只删题库产物目录，名字对不上的一律不碰', () => {
    const removed = mod.scrubRunArtifacts('tmp/不存在的树', ['smoke-r3', 'src', '../etc', 'all-r5'])
    expect(removed).toEqual(['smoke-r3', 'all-r5'])
  })
})

describe('信号表不能被环境失败与假标记占满', () => {
  it('凭据/配额/网络失败归为环境，次数再多也不得排到真实缺陷前面', () => {
    const report = mod.buildSignals({
      runs: [
        ...Array.from({ length: 27 }, () => ({ status: 'failed', error: 'DeepSeek rejected the API key (401). Check it in Settings.' })),
        { status: 'failed', error: 'TypeError: cannot read properties of undefined (reading at)' },
      ],
    })
    const env = report.signals.filter((signal: any) => signal.provenance === 'environment')
    const real = report.signals.filter((signal: any) => signal.provenance === 'local')
    expect(env).toHaveLength(1)
    expect(real).toHaveLength(1)
    // 27 次 × 0.25 = 6.75 < 1 次真实缺陷 × 1？不：次数仍占先。
    // 所以排序不能依赖权重，`auto` 必须主动跳过环境信号。
    expect(mod.pickAutoSignal(report.signals)?.provenance).toBe('local')
    expect(mod.pickAutoSignal(env)).toBeNull()
  })

  it('只有环境失败时不给建工单，返回 null 让调用方去提醒人修 Settings', () => {
    const report = mod.buildSignals({ runs: [{ status: 'failed', error: 'rate limit exceeded (429)' }] })
    expect(report.signals).toHaveLength(1)
    expect(mod.pickAutoSignal(report.signals)).toBeNull()
    expect(mod.isInfraFailure('fetch failed')).toBe(true)
    expect(mod.isInfraFailure('TypeError: x is not a function')).toBe(false)
  })

  it('源码标记只认注释，且不把自己描述标记的那几行当缺陷', () => {
    // 这四行在本仓库里都出现过，都不是待修项
    expect(mod.markerFromLine('const TODO_LINE = /(TODO|FIXME|HACK|XXX)/')).toBeNull()
    expect(mod.markerFromLine('  // 2) TODO/FIXME 堆积：不是错误')).toBeNull()
    expect(mod.markerFromLine('        title: `${n} 处 TODO/FIXME 标记`,')).toBeNull()
    // 真标记照旧收，行内注释也算
    expect(mod.markerFromLine('// FIXME: 这里在 Windows 上没有锁')?.marker).toBe('FIXME')
    expect(mod.markerFromLine('const x = 1 // XXX: 临时')?.marker).toBe('XXX')
    expect(mod.markerFromLine('/* HACK 绕过判定 */')?.text).toContain('绕过判定')
  })
})

describe('候选分支名：pilot-日期，一眼看出哪天建的', () => {
  it('按本地日期出 pilot-YYYYMMDD，个位月份/日期补零', () => {
    expect(mod.candidateBranchName(new Date(2026, 10, 28))).toBe('pilot-20261128')
    expect(mod.candidateBranchName(new Date(2026, 0, 5))).toBe('pilot-20260105')
  })

  it('同日第二条起加序号，不撞 git 分支名（撞了 worktree add -b 会直接失败）', () => {
    const taken = new Set(['pilot-20261128'])
    const isTaken = (name: string) => taken.has(name)
    expect(mod.candidateBranchName(new Date(2026, 10, 28), isTaken)).toBe('pilot-20261128-2')
    taken.add('pilot-20261128-2')
    expect(mod.candidateBranchName(new Date(2026, 10, 28), isTaken)).toBe('pilot-20261128-3')
  })

  it('别的日期的分支不占用今天的序号', () => {
    const taken = new Set(['pilot-20261127', 'pilot-20261127-2'])
    expect(
      mod.candidateBranchName(new Date(2026, 10, 28), (name) => taken.has(name)),
    ).toBe('pilot-20261128')
  })
})

describe('候选会话工作区名：pilot-日期-时分，看得出哪天几点开的', () => {
  it('按本地时间出 pilot-YYYYMMDD-HHMM，精确到分、个位补零', () => {
    expect(mod.candidateTreeName(new Date(2026, 10, 28, 17, 36))).toBe('pilot-20261128-1736')
    expect(mod.candidateTreeName(new Date(2026, 0, 5, 9, 7))).toBe('pilot-20260105-0907')
    // 秒不进名字：同一分内只会靠序号区分，不会因为秒数变成两个看起来无关的名字
    expect(mod.candidateTreeName(new Date(2026, 10, 28, 17, 36, 59))).toBe('pilot-20261128-1736')
  })

  it('同一分钟第二条起加序号，不撞已有目录', () => {
    const taken = new Set(['pilot-20261128-1736'])
    const isTaken = (name: string) => taken.has(name)
    expect(mod.candidateTreeName(new Date(2026, 10, 28, 17, 36), isTaken)).toBe(
      'pilot-20261128-1736-2',
    )
    taken.add('pilot-20261128-1736-2')
    expect(mod.candidateTreeName(new Date(2026, 10, 28, 17, 36), isTaken)).toBe(
      'pilot-20261128-1736-3',
    )
  })

  it('目录名与分支名是两个名字：分支只到日，目录到分', () => {
    const at = new Date(2026, 10, 28, 17, 36)
    expect(mod.candidateBranchName(at)).toBe('pilot-20261128')
    expect(mod.candidateTreeName(at)).toBe('pilot-20261128-1736')
    // 同一天第二条候选：分支 -2，目录按分钟走，不会互相带偏
    expect(mod.candidateTreeName(new Date(2026, 10, 28, 18, 5))).toBe('pilot-20261128-1805')
  })
})
