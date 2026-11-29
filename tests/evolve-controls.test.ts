import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createEvolveControls, holdHintOf } from '../src/core/evolve'

/**
 * 手机端能点哪些按钮，必须和脚本的迁移表一致。
 * 这里的每一条都是「面板别给假按钮 / 别藏掉合法按钮」的回归：
 * 脚本改了状态名而这里没跟上，手机上就会出现点了必失败的操作。
 */
const roots: string[] = []

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'pilot-evolve-'))
  roots.push(root)
  mkdirSync(join(root, 'tmp', 'evolve', 'loop'), { recursive: true })
  return root
}

function writeState(root: string, candidates: Record<string, unknown>): void {
  writeFileSync(
    join(root, 'tmp', 'evolve', 'loop', 'state.json'),
    JSON.stringify({ candidates }),
    'utf8',
  )
}

function summary(
  root: string,
  name: string,
  data: Record<string, unknown>,
): string {
  const dir = join(root, 'tmp', 'evolve', name)
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'summary.json')
  writeFileSync(file, JSON.stringify(data), 'utf8')
  return file
}

function controls(root: string) {
  return createEvolveControls({ root, publish: () => {} })
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('evolve controls: 手机端按钮的可用性', () => {
  it('只有 reviewed / rule-reviewed 能合并，只有 merged / released 能回退', async () => {
    const root = makeRoot()
    writeState(root, {
      wait: { id: 'wait', status: 'reviewed', layer: 'code' },
      rule: { id: 'rule', status: 'rule-reviewed', layer: 'rule' },
      shipped: { id: 'shipped', status: 'released', layer: 'code' },
      raw: { id: 'raw', status: 'guarded', layer: 'code' },
    })
    const state = await controls(root).state()
    const byId = new Map(state.candidates.map((item) => [item.id, item]))

    expect(byId.get('wait')?.canMerge).toBe(true)
    expect(byId.get('wait')?.canPublish).toBe(false)
    expect(byId.get('rule')?.canMerge).toBe(true)
    expect(byId.get('shipped')?.canRevert).toBe(true)
    expect(byId.get('shipped')?.canMerge).toBe(false)
    expect(byId.get('raw')?.canMerge).toBe(false)
    expect(byId.get('raw')?.canRevert).toBe(false)
  })

  it('planned 还没有候选树，不能让 Pilot 进去写；started 之后可以', async () => {
    const root = makeRoot()
    writeState(root, {
      planned: { id: 'planned', status: 'planned', layer: 'code' },
      started: { id: 'started', status: 'started', layer: 'code' },
    })
    const state = await controls(root).state()
    const byId = new Map(state.candidates.map((item) => [item.id, item]))

    expect(byId.get('planned')?.canWrite).toBe(false)
    expect(byId.get('planned')?.canContinue).toBe(false)
    expect(byId.get('started')?.canWrite).toBe(true)
    expect(byId.get('started')?.canContinue).toBe(true)
  })

  it('root 为 null 时不提供任何按钮，也不假装有基线', async () => {
    const state = await createEvolveControls({ root: null, publish: () => {} }).state()
    expect(state.available).toBe(false)
    expect(state.candidates).toEqual([])
    expect(state.baselines).toEqual([])
  })

  /**
   * 安装版启动时 cwd 在安装目录，仓库根常常是「之后才打开那个仓库」才有。
   * root 传函数就必须每次现探：一开始探不到不等于永远探不到，否则手机上
   * 就是一排永远灰着的按钮（面板只看 available）。
   */
  it('root 是函数时，仓库出现前后 available 会跟着变', async () => {
    const root = makeRoot()
    let found = false
    const controls = createEvolveControls({
      root: () => (found ? root : null),
      publish: () => {},
    })

    expect((await controls.state()).available).toBe(false)
    writeState(root, {})
    found = true
    const state = await controls.state()
    expect(state.available).toBe(true)
    expect(state.root).toBe(root)
  })

  /**
   * 缓存下来的仓库根可能被删掉（自举源码树重建、候选 worktree 清理）。
   * 继续拿它当 cwd，Windows 只回一句 `spawn <Pilot.exe> ENOENT` 和退出码 -4058，
   * 看着像程序文件丢了；所以根失活时必须重新探测一次。
   */
  it('缓存的仓库根被删除后重新探测，不会拿不存在的 cwd 起脚本', async () => {
    const first = makeRoot()
    const second = makeRoot()
    let current: string | null = first
    const controls = createEvolveControls({ root: () => current, publish: () => {} })
    expect((await controls.state()).root).toBe(first)

    rmSync(first, { recursive: true, force: true })
    current = second
    const state = await controls.state()
    expect(state.root).toBe(second)
    expect(state.available).toBe(true)
  })

  /** 重新探测也找不到替代目录时，不能留着一个失效路径给面板点。 */
  it('根目录彻底消失后报不可用，而不是留一个点了必失败的路径', async () => {
    const root = makeRoot()
    const controls = createEvolveControls({ root, publish: () => {} })
    expect((await controls.state()).available).toBe(true)

    rmSync(root, { recursive: true, force: true })
    const state = await controls.state()
    expect(state.available).toBe(false)
    expect(state.root).toBe('')
  })

  /** 脚本被删时给一句能照做的说明，而不是让 spawn 抛 ENOENT（-4058）。 */
  it('脚本文件不在时报「源码树可能刚被重建」', async () => {
    const root = makeRoot()
    await expect(controls(root).action('start', {})).rejects.toThrow(/脚本不在这台电脑上/)
  })

  /**
   * 没源码时不再只报「找不到」：安装版会自己从官方地址拉一份，所以手机拿到的
   * 应该是「正在准备，按钮马上可用」，而不是让人回电脑敲命令。
   */  it('探不到仓库时 start 不 spawn 脚本，而是报「正在自动准备源码」', async () => {
    const controls = createEvolveControls({ root: () => null, publish: () => {} })
    await expect(controls.action('start', {})).rejects.toThrow(/自动准备自升级源码/)
  })

  /** 准备会失败（没网、地址错）：失败原因要原样透给手机，不能停在「正在准备」。 */
  it('自动准备失败后把原因告诉手机', async () => {
    const controls = createEvolveControls({
      root: () => null,
      publish: () => {},
      prepare: async () => ({ ready: false, note: '拉取源码失败：连不上官方地址', deps: 'missing' }),
    })
    await expect(controls.action('start', {})).rejects.toThrow(/自动准备/)
    // 等后台那一轮 prepare 落完再读状态。
    await new Promise((resolve) => setTimeout(resolve, 50))
    const state = await controls.state()
    expect(state.source?.note).toBe('拉取源码失败：连不上官方地址')
    expect(state.available).toBe(false)
  })
})

describe('evolve controls: 题库基线', () => {
  it('读 finishedAt 排序，repeat<3 的标为不可用', async () => {
    const root = makeRoot()
    const weak = summary(root, 'smoke', {
      suite: 'smoke',
      repeat: 1,
      perTask: [{ id: 'a' }],
      startedAt: '2026-11-01T00:00:00.000Z',
      finishedAt: '2026-11-01T01:00:00.000Z',
    })
    const strong = summary(root, 'hard', {
      suite: 'hard',
      repeat: 3,
      perTask: [{ id: 'a' }, { id: 'b' }],
      startedAt: '2026-11-02T00:00:00.000Z',
      finishedAt: '2026-11-02T01:00:00.000Z',
    })
    const state = await controls(root).state()

    expect(state.baselines.map((item) => item.path)).toEqual([strong, weak])
    expect(state.baselines[0]).toMatchObject({ suite: 'hard', repeat: 3, tasks: 2, usable: true })
    expect(state.baselines[1]).toMatchObject({ suite: 'smoke', repeat: 1, usable: false })
  })

  it('没有 perTask 的旧 summary 不算基线（判分口径不完整）', async () => {
    const root = makeRoot()
    summary(root, 'legacy', { suite: 'smoke', repeat: 3, runs: 3 })
    const state = await controls(root).state()
    expect(state.baselines).toEqual([])
  })

  it('tmp/evolve 不存在时给空数组而不是抛错', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pilot-evolve-empty-'))
    roots.push(root)
    const state = await controls(root).state()
    expect(state.baselines).toEqual([])
  })
})

describe('evolve controls: 主工作区是否允许合并', () => {
  /** 真建一个小仓库：`git status` 的输出格式是这个功能唯一依赖的外部契约。 */
  function gitRepo(): string {
    const root = mkdtempSync(join(tmpdir(), 'pilot-evolve-git-'))
    roots.push(root)
    const run = (args: string[]): void => {
      spawnSync('git', args, { cwd: root, encoding: 'utf8' })
    }
    run(['init', '-q'])
    run(['config', 'user.email', 'test@example.com'])
    run(['config', 'user.name', 'test'])
    writeFileSync(join(root, 'a.txt'), 'a\n', 'utf8')
    // 真实仓库里 `tmp/` 不入库：候选 worktree 就建在它下面，建完不能把主仓库算脏。
    writeFileSync(join(root, '.gitignore'), 'tmp/\n', 'utf8')
    run(['add', '-A'])
    run(['commit', '-q', '-m', 'init'])
    mkdirSync(join(root, 'tmp', 'evolve', 'loop'), { recursive: true })
    return root
  }

  it('干净的仓库 clean=true，未提交改动能被看到', async () => {
    const root = gitRepo()
    expect((await controls(root).state()).worktree).toMatchObject({ clean: true, dirty: [], stashes: [] })

    writeFileSync(join(root, 'a.txt'), 'b\n', 'utf8')
    const dirty = (await controls(root).state()).worktree
    expect(dirty.clean).toBe(false)
    expect(dirty.dirty[0]).toContain('a.txt')
  })

  it('不是仓库时当作干净：不知道不等于禁止，脚本 merge 时还会再拦一次', async () => {
    const root = makeRoot()
    expect((await controls(root).state()).worktree).toMatchObject({ clean: true, dirty: [], stashes: [] })
  })

  /**
   * 手机上不能把人赶回电脑。：主工作区脏时，面板要能自己把改动挑开（stash）
   * 再合并，合并完再放回来。这里验证的就是这三个动作真的作用于那个仓库。
   */
  it('暂存未提交改动后工作区变干净，恢复后回到原样', async () => {
    const root = gitRepo()
    writeFileSync(join(root, 'a.txt'), 'changed\n', 'utf8')
    const board = controls(root)
    expect((await board.state()).worktree.clean).toBe(false)

    const stashed = (await board.action('worktree', { mode: 'stash' })) as { changed: number }
    expect(stashed.changed).toBeGreaterThan(0)
    const clean = (await board.state()).worktree
    expect(clean.clean).toBe(true)
    expect(clean.stashes.length).toBe(1)

    await board.action('worktree', { mode: 'pop' })
    const back = (await board.state()).worktree
    expect(back.clean).toBe(false)
    expect(back.dirty[0]).toContain('a.txt')
    expect(back.stashes).toEqual([])
  })

  it('改成收成一个提交也能解醒合并，且消息不会被当成 git 选项', async () => {
    const root = gitRepo()
    writeFileSync(join(root, 'b.txt'), 'b\n', 'utf8')
    const board = controls(root)
    await board.action('worktree', { mode: 'commit', message: '-amend\n第二行' })
    expect((await board.state()).worktree.clean).toBe(true)
    const subject = spawnSync('git', ['log', '-1', '--format=%s'], { cwd: root, encoding: 'utf8' })
    expect(subject.stdout.trim()).toBe('amend 第二行')
  })

  it('只认 stash / commit / pop，其余一律招错', async () => {
    const root = gitRepo()
    await expect(controls(root).action('worktree', { mode: 'reset --hard' })).rejects.toThrow(
      /不支持的处理方式/,
    )
  })

  /**
   * 候选树自己也含 `pilot/scripts/evolve-loop.mjs`，又会被登记成工作区，
   * 所以仓库根完全可能命中它。那时如果用候选树当根，会误报「主工作区有未提交改动」
   * （候选自己的改动），并把台账读成空（候选停在旧提交）。
   */
  it('root 落在候选 worktree 上时，报的是主工作区的状态与台账', async () => {
    const root = gitRepo()
    const worktree = join(root, 'tmp', 'evolve', 'worktrees', 'c1')
    spawnSync('git', ['worktree', 'add', '--detach', worktree], { cwd: root, encoding: 'utf8' })
    writeFileSync(join(worktree, 'a.txt'), 'candidate\n', 'utf8')
    mkdirSync(join(root, 'pilot', 'docs'), { recursive: true })
    writeFileSync(
      join(root, 'pilot', 'docs', 'evolve-versions.md'),
      [
        '| 版本 | 日期 | 候选 | 标题 | 通用题 | 特异性题 | 回退 | 备注 |',
        '| --- | --- | --- | --- | --- | --- | --- | --- |',
        '| 1.4.5 | 2026-11-27 | manual | 五件事 | 未跑对比基准 | 3/3 | 装回 1.4.4 | - |',
      ].join('\n'),
      'utf8',
    )
    spawnSync('git', ['add', '-A'], { cwd: root, encoding: 'utf8' })
    spawnSync('git', ['commit', '-q', '-m', 'ledger'], { cwd: root, encoding: 'utf8' })

    expect(spawnSync('git', ['status', '--porcelain'], { cwd: worktree, encoding: 'utf8' }).stdout).toContain(
      'a.txt',
    )
    const state = await controls(worktree).state()
    expect(state.worktree).toMatchObject({ clean: true, dirty: [], stashes: [] })
    expect(state.versions[0]?.version).toBe('1.4.5')
  })
})

/**
 * 手机面板只展示五件事：素材来源、与现有版本对比、特异性题、预期效果、版本对照。
 * 这五项必须来自脚本写下的文件（report.json / evolve-versions.md），
 * 而不是在渲染层自己拼——否则「结论」会出现两份且对不上。
 */
describe('evolve controls: 五节报告与版本对照', () => {
  it('候选带上素材来源、对比评分、特异性题与预期效果', async () => {
    const root = makeRoot()
    writeState(root, {
      c1: { id: 'c1', title: '修超时', status: 'reviewed', layer: 'code', updatedAt: '2026-11-20T00:00:00.000Z' },
    })
    const dir = join(root, 'tmp', 'evolve', 'loop', 'candidates', 'c1')
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, 'report.json'),
      JSON.stringify({
        sources: [
          { label: '本仓库真实运行记录', detail: 'timeout 类信号，共命中 4 次', samples: [{ path: 'src/a.ts', line: 12 }] },
          { label: '外部题库素材', detail: '采到 6 条', samples: [{ url: 'https://example.invalid/task' }] },
        ],
        comparison: { suite: 'hard', beforeRate: 0.5, afterRate: 0.75, gained: ['t1'], regressed: [] },
        specific: { total: 4, passed: 4, proven: ['符号存在'], failed: [] },
        effect: { text: '超时不再重试三次' },
        conclusion: 'accept',
      }),
      'utf8',
    )

    const state = await controls(root).state()
    const candidate = state.candidates[0]!
    expect(candidate.sources.map((item) => item.label)).toEqual(['本仓库真实运行记录', '外部题库素材'])
    expect(candidate.sources[0]!.samples).toEqual(['src/a.ts:12'])
    expect(candidate.compare).toMatchObject({ beforeRate: 0.5, afterRate: 0.75, gained: ['t1'] })
    expect(candidate.specific).toMatchObject({ total: 4, passed: 4, proven: ['符号存在'] })
    expect(candidate.effect).toBe('超时不再重试三次')
  })

  /** 没跑到报告阶段时不能报成 0/0：面板要能区分「没跑」与「一道都没证明」。 */
  it('没有报告时四项为空，不伪造成绩', async () => {
    const root = makeRoot()
    writeState(root, { c1: { id: 'c1', status: 'started', layer: 'code' } })
    const candidate = (await controls(root).state()).candidates[0]!
    expect(candidate.sources).toEqual([])
    expect(candidate.compare).toBeNull()
    expect(candidate.specific).toBeNull()
    expect(candidate.effect).toBe('')
  })

  /** 版本对照读的是入库台账：每次确认发布后自动追一行，手机上可随时翻。 */
  it('读 evolve-versions.md，新版本在前，并带上回退命令', async () => {
    const root = makeRoot()
    const docs = join(root, 'pilot', 'docs')
    mkdirSync(docs, { recursive: true })
    writeFileSync(
      join(docs, 'evolve-versions.md'),
      [
        '| 版本 | 日期 | 候选 | 这次改了什么 | 通用题 | 特异性题 | 回退 | 备注 |',
        '| --- | --- | --- | --- | --- | --- | --- | --- |',
        '| 1.4.4 | 2026-11-20 | c1 | 修超时 | 50% → 75% | 4/4 | revert --id c1 --to 1.4.3 | |',
        '| 1.4.5 | 2026-11-21 | c2 | 改缓存 | 60% → 80% | 3/3 | revert --id c2 --to 1.4.4 | |',
      ].join('\n'),
      'utf8',
    )
    const versions = (await controls(root).state()).versions
    expect(versions.map((item) => item.version)).toEqual(['1.4.5', '1.4.4'])
    expect(versions[0]!.candidateId).toBe('c2')
    expect(versions[0]!.revert).toContain('--to 1.4.4')
  })

  it('台账文件不存在时返回空表，而不是报错', async () => {
    const root = makeRoot()
    expect((await controls(root).state()).versions).toEqual([])
  })

  /**
   * 报告里有的样本没有文件路径（题库题号、运行时间戳），只认 path/at 会把
   * 「素材从哪来」印成空行——那是读者最想看的一节，所以 label 必须能落到视图里。
   */
  it('四节原样映射到视图，只有 label 的样本也保留', async () => {
    const root = makeRoot()
    writeState(root, { c1: { id: 'c1', status: 'reviewed', layer: 'code' } })
    const dir = join(root, 'tmp', 'evolve', 'loop', 'candidates', 'c1')
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, 'report.json'),
      JSON.stringify({
        sources: [
          {
            label: '外部题库素材',
            detail: '采到 12 条，其中 4 条已能判分',
            samples: [{ path: 'task-042' }, { label: 'hard-007' }, { at: '2026-11-27T01:00:00Z' }],
          },
        ],
        comparison: {
          suite: 'hard',
          beforeRate: 0.5,
          afterRate: 0.75,
          gained: [{ task: 'task-8', before: false, after: true }],
          regressed: [],
        },
        specific: { total: 3, passed: 2, proven: [{ title: '超时不再重试' }], failed: [{ title: '缓存命中' }] },
        effect: { text: '改动后超时不再重试' },
      }),
      'utf8',
    )
    const candidate = (await controls(root).state()).candidates[0]!
    expect(candidate.sources[0]!.samples).toEqual(['task-042', 'hard-007', '2026-11-27T01:00:00Z'])
    expect(candidate.compare?.gained).toEqual(['task-8'])
    expect(candidate.specific?.proven).toEqual(['超时不再重试'])
    expect(candidate.specific?.failed).toEqual(['缓存命中'])
    expect(candidate.effect).toBe('改动后超时不再重试')
  })

  /**
   * 「会不会继续加题」不能凭门禁结论推断：判 hold 不等于扩题真的跑了。
   * 上一轮就是面板无条件写「脚本会继续加题」而实际一次没跑，用户等了一晚上。
   */
  it('判了 hold 但没跑过扩题时，不说「会继续加题」', async () => {
    const root = makeRoot()
    writeState(root, {
      c1: { id: 'c1', status: 'guarded', layer: 'code', gate: { verdict: 'hold' } },
    })
    const candidate = (await controls(root).state()).candidates[0]!
    expect(candidate.escalation).toBe(null)
    expect(candidate.holdHint).toContain('还没有加题')
    expect(candidate.holdHint).not.toContain('会继续加题')
  })

  it('扩题记录写着「正在跑」但目录早就不动了时，说「被打断」而不是「正在跑」', async () => {
    const root = makeRoot()
    // 上一轮的真实现象：进程被杀，state 里仍是 running，面板于是永远显示「正在跑」。
    writeState(root, {
      c1: {
        id: 'c1',
        status: 'guarded',
        layer: 'code',
        gate: { verdict: 'hold' },
        escalation: { at: '2026-11-27T00:00:00Z', verdict: 'running', stopKind: 'running', reason: '正在跑台阶 2' },
      },
    })
    const candidate = (await controls(root).state()).candidates[0]!
    expect(candidate.holdHint).toContain('被打断')
    expect(candidate.holdHint).not.toContain('正在加题再判（')
  })

  it('扩题目录刚刚还在落盘时，仍然说「正在跑」', async () => {
    const root = makeRoot()
    const rungDir = join(root, 'tmp', 'evolve', 'loop', 'candidates', 'c1', 'escalate', 'rung-2', 'base')
    mkdirSync(rungDir, { recursive: true })
    writeFileSync(join(rungDir, 'progress.json'), JSON.stringify({ index: 1, total: 39, phase: 'running' }))
    writeState(root, {
      c1: {
        id: 'c1',
        status: 'guarded',
        layer: 'code',
        gate: { verdict: 'hold' },
        escalation: { at: new Date().toISOString(), verdict: 'running', stopKind: 'running', reason: '正在跑台阶 2' },
      },
    })
    const candidate = (await controls(root).state()).candidates[0]!
    expect(candidate.holdHint).toContain('正在加题再判（')
  })

  it('扩题被拦住时，把拦在哪一步原样写进 holdHint 与 escalation', async () => {
    const root = makeRoot()
    writeState(root, {
      c1: {
        id: 'c1',
        status: 'guarded',
        layer: 'code',
        gate: { verdict: 'hold' },
        escalation: { at: '2026-11-28T11:00:00Z', verdict: 'blocked', why: '基线树里的已跟踪文件被改动过：tmp/b' },
      },
    })
    const candidate = (await controls(root).state()).candidates[0]!
    expect(candidate.escalation?.verdict).toBe('blocked')
    expect(candidate.escalation?.why).toContain('已跟踪文件')
    expect(candidate.holdHint).toContain('没跑成')
  })

  it('扩题真跑过就报台阶与停因，而不是再承诺一次', async () => {
    const root = makeRoot()
    writeState(root, {
      c1: {
        id: 'c1',
        status: 'guarded',
        layer: 'code',
        gate: { verdict: 'hold' },
        escalation: {
          at: '2026-11-28T11:30:00Z',
          verdict: 'hold',
          suite: 'all',
          repeat: 3,
          finalIndex: 2,
          rungs: 2,
          stop: '同集重复 3 次仍是平手',
        },
      },
    })
    const candidate = (await controls(root).state()).candidates[0]!
    expect(candidate.escalation?.suite).toBe('all')
    expect(candidate.escalation?.repeat).toBe(3)
    expect(candidate.holdHint).toContain('仍是平手')
  })

  it('判出胜负时不需要那句平手说明', () => {
    expect(holdHintOf('accept', null)).toBe('')
    expect(holdHintOf('', null)).toContain('还没有判高低')
  })

  /**
   * 预算拦住 / 题库挂掉都不是「又比了一次仍是平手」：那时题目根本没跑完。
   * 旧文案把三种停法都写成一句话，人就会等一个永远不会来的结论。
   */
  it('扩题没跑完（预算或失败）时不说「仍是平手」', async () => {
    const root = makeRoot()
    writeState(root, {
      c1: {
        id: 'c1',
        status: 'guarded',
        layer: 'code',
        gate: { verdict: 'hold' },
        escalation: {
          at: '2026-11-28T11:40:00Z',
          verdict: 'stopped',
          stopKind: 'budget',
          suite: 'all',
          repeat: 5,
          rungs: 1,
          stop: '预算不够：台阶 3 约 64337780 token，已用 0 / 上限 1',
        },
      },
    })
    const candidate = (await controls(root).state()).candidates[0]!
    expect(candidate.escalation?.stopKind).toBe('budget')
    expect(candidate.holdHint).toContain('还没跑完')
    expect(candidate.holdHint).not.toContain('仍是平手')
    expect(holdHintOf('hold', { verdict: 'blocked', suite: '', repeat: 0, finalIndex: 0, rungs: 0, spentTokens: 0, reason: '', stop: '', why: 'x', stopKind: '', at: '' })).toContain('没跑成')
    expect(holdHintOf('hold', { verdict: 'running', suite: 'all', repeat: 3, finalIndex: 2, rungs: 0, spentTokens: 0, reason: '', stop: '', why: '', stopKind: 'running', at: '' })).toContain('正在加题')
  })
})
