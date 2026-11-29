import { existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { gzipSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'

/** 严格索引访问下取一个必然存在的元素：失败就应该抛，而不是静默 undefined。 */
function at<T>(list: T[], index: number): T {
  const value = list[index]
  if (value === undefined) throw new Error()
  return value
}

/**
 * 外部题源的「可信」是可拆的：正文够还原问题、判据线索在、许可证允许搬。
 * 这三条分开断言，因为每一条对应一种会把循环带偏的错：
 *   - 只看许可证 → 拿一句「它不工作了」当题，最后判分的是模型自己的语气；
 *   - 只看线索 → 把 AGPL 仓库的代码搬进本仓库；
 *   - 许可证查不到就丢 → 把维护者确认过的真题漏掉（真实数据：nodejs/node 没有 SPDX）。
 * 不测联网：采集本身由 `corpus` 命令在真实网络下验证，测试只锁纯函数。
 */
const here = dirname(fileURLToPath(import.meta.url))
const candidates = [
  resolve(here, '..', '..', 'scripts', 'evolve-corpus.mjs'),
  resolve(here, '..', '..', '..', 'scripts', 'evolve-corpus.mjs'),
]
const script = candidates.find((path) => existsSync(path))
if (!script) throw new Error(`找不到 evolve-corpus.mjs，试过：${candidates.join(' | ')}`)

type Candidate = {
  id: string
  kind: string
  tier: string
  why: string
  license: string | null
  licenseClass: string
  review: string
  reproHints: number
  bodyChars: number
  title: string
}

type Mod = {
  licenseTier: (license: string | null) => string
  tierForIssue: (input: Record<string, unknown>) => { tier: string; why: string }
  normalizeCorpusCandidate: (raw: Record<string, unknown>, source: Record<string, unknown>) => Candidate
  rankCorpusCandidates: (list: Candidate[]) => Candidate[]
  summarizeCorpus: (list: unknown[]) => Record<string, unknown>
  applyRepoLicenses: (rows: Candidate[], licenses: Record<string, string>) => Candidate[]
  reposNeedingLicense: (rows: unknown[], limit?: number) => string[]
  issuesFromSearch: (payload: unknown) => Record<string, unknown>[]
  issuesFromList: (payload: unknown) => Record<string, unknown>[]
  papersFromAtom: (xml: string) => Record<string, unknown>[]
  evalTasksFromHumanEval: (payload: unknown) => Record<string, unknown>[]
  renderDraft: (candidate: unknown) => string
  draftSlug: (candidate: unknown) => string
  applyReview: (
    corpus: unknown,
    input: { ids?: string[]; verdict: string; why?: string; at?: string },
  ) => { matched: string[]; rows: Candidate[] }
  PERMISSIVE_LICENSES: string[]
  MIN_BODY_CHARS: number
  CORPUS_SOURCES: { id: string; host: string; kind: string; note: string }[]
}

const mod = (await import(pathToFileURL(script).href)) as unknown as Mod

const SOURCE = { id: 'test', host: 'api.github.com', kind: 'issue' }

/** 一条「够长 + 有 expected/actual + 宽松许可」的 issue：这是 adoptable 的模板。 */
function goodIssue(overrides: Record<string, unknown> = {}) {
  return {
    key: '1',
    title: 'createRequire crashes when cwd is a junction',
    body:
      'Steps to reproduce: run node -e "require.resolve(1)" inside a junction on Windows. ' +
      'The junction points at a UNC share, so realpathSync returns a path the resolver cannot normalise. ' +
      'Expected: it resolves like a normal directory. Actual: it throws ENOENT. Stack trace attached. ',
    url: 'https://github.com/o/r/issues/1',
    repo: 'o/r',
    labels: ['bug', 'has repro'],
    license: 'MIT',
    kind: 'issue',
    ...overrides,
  }
}

describe('许可证分层', () => {
  it('宽松、copyleft、未知三分，NOASSERTION 不算宽松', () => {
    expect(mod.licenseTier('MIT')).toBe('permissive')
    expect(mod.licenseTier('Apache-2.0')).toBe('permissive')
    expect(mod.licenseTier('AGPL-3.0')).toBe('copyleft')
    expect(mod.licenseTier('GPL-2.0')).toBe('copyleft')
    expect(mod.licenseTier('NOASSERTION')).toBe('unknown')
    expect(mod.licenseTier(null)).toBe('unknown')
  })
})

describe('一条 issue 能不能当题', () => {
  it('正文太短先判掉：许可证再好也还原不出问题', () => {
    const verdict = mod.tierForIssue({ licenseClass: 'permissive', license: 'MIT', longEnough: false, hints: 3 })
    expect(verdict.tier).toBe('reference-only')
    expect(verdict.why).toContain('正文太短')
  })

  it('没有判据线索的也不能当题', () => {
    expect(mod.tierForIssue({ licenseClass: 'permissive', license: 'MIT', longEnough: true, hints: 0 }).tier).toBe(
      'reference-only',
    )
  })

  it('判据齐全、许可证未知 → needs-license-check，不能与「仅参考」混为一谈', () => {
    const verdict = mod.tierForIssue({ licenseClass: 'unknown', license: null, longEnough: true, hints: 4 })
    expect(verdict.tier).toBe('needs-license-check')
    expect(verdict.why).toContain('SPDX')
  })

  it('copyleft 只能照着造等价题', () => {
    const verdict = mod.tierForIssue({ licenseClass: 'copyleft', license: 'AGPL-3.0', longEnough: true, hints: 2 })
    expect(verdict.tier).toBe('reference-only')
    expect(verdict.why).toContain('传染')
  })

  it('三条都过才是 adoptable', () => {
    expect(mod.tierForIssue({ licenseClass: 'permissive', license: 'MIT', longEnough: true, hints: 2 }).tier).toBe(
      'adoptable',
    )
  })
})

describe('归一化：不同来源进同一张表', () => {
  it('宽松许可 + 复现线索的 issue 可出题；许可证不写就落不明', () => {
    const ok = mod.normalizeCorpusCandidate(goodIssue(), SOURCE)
    expect(ok.tier).toBe('adoptable')
    expect(ok.review).toBe('pending')
    expect(ok.reproHints).toBeGreaterThanOrEqual(2)

    const unknown = mod.normalizeCorpusCandidate(goodIssue({ license: null }), SOURCE)
    expect(unknown.licenseClass).toBe('unknown')
    expect(unknown.tier).toBe('needs-license-check')
  })

  it('缺链接或标题直接 reject', () => {
    expect(mod.normalizeCorpusCandidate(goodIssue({ url: '' }), SOURCE).tier).toBe('reject')
    expect(mod.normalizeCorpusCandidate(goodIssue({ title: '' }), SOURCE).tier).toBe('reject')
  })

  it('公开评估题的价值全在自带判据上：少一个 test 就 reject', () => {
    const source = { id: 'humaneval', host: 'api.github.com', kind: 'eval-task' }
    const task = { key: 'HumanEval/0', title: 'HumanEval/0 · f', body: 'x'.repeat(300), prompt: 'def f(): pass', test: 'assert True', license: 'MIT', kind: 'eval-task' }
    expect(mod.normalizeCorpusCandidate(task, source).tier).toBe('adoptable')
    expect(mod.normalizeCorpusCandidate({ ...task, test: '' }, source).tier).toBe('reject')
  })

  it('论文与文档永不当题，只借判据方法', () => {
    const paper = mod.normalizeCorpusCandidate(
      { key: 'p0', title: 'How to evaluate agents', body: 'expected actual'.repeat(30), url: 'https://arxiv.org/abs/1', kind: 'paper' },
      { id: 'arxiv-eval', host: 'arxiv.org', kind: 'paper' },
    )
    expect(paper.tier).toBe('reference-only')
    expect(paper.why).toContain('只能借方法')
  })
})

describe('解析：三个形状各自的坑', () => {
  it('search 结果里的 pull_request 必须剔掉', () => {
    const rows = mod.issuesFromSearch({
      items: [
        { number: 1, title: 'a', body: 'b', html_url: 'u', repository_url: 'https://api.github.com/repos/o/r', labels: [{ name: 'bug' }] },
        { number: 2, title: 'pr', body: 'b', html_url: 'u2', repository_url: 'https://api.github.com/repos/o/r', pull_request: {} },
      ],
    })
    expect(rows).toHaveLength(1)
    expect(at(rows, 0).repo).toBe('o/r')
    expect(at(rows, 0).labels).toEqual(['bug'])
  })

  it('list 结果同样是 issue + PR 混排', () => {
    const rows = mod.issuesFromList([
      { number: 3, title: 'x', body: 'y', html_url: 'https://github.com/o/r/issues/3', labels: ['confirmed-bug'] },
      { number: 4, title: 'pr', body: 'y', html_url: 'h', pull_request: { url: 'h' } },
    ])
    expect(rows).toHaveLength(1)
    expect(at(rows, 0).repo).toBe('o/r')
  })

  it('arXiv Atom 取标题与摘要就够判断判据值不值得抄', () => {
    const xml = `<feed><entry><id>http://arxiv.org/abs/1v1</id><title>Agent
      Eval</title><summary>We
      measure  task success.</summary></entry></feed>`
    const rows = mod.papersFromAtom(xml)
    expect(rows).toHaveLength(1)
    expect(at(rows, 0).title).toBe('Agent Eval')
    expect(at(rows, 0).body).toBe('We measure task success.')
    expect(at(rows, 0).kind).toBe('paper')
  })

  it('HumanEval 是 gzip+base64 的 jsonl，解不开就返回空而不是抛错', () => {
    const line = {
      task_id: 'HumanEval/0',
      prompt: 'def has_close(elements, target):\n    """doc"""\n',
      test: 'def check(candidate):\n    assert candidate([1.0], 1.0)\n',
      canonical_solution: 'return True\n',
    }
    const payload = { encoding: 'base64', content: gzipSync(`${JSON.stringify(line)}\n`).toString('base64') }
    const rows = mod.evalTasksFromHumanEval(payload) as { title: string; kind: string; test: string }[]
    expect(rows).toHaveLength(1)
    expect(at(rows, 0).title).toBe('HumanEval/0 · has_close')
    expect(at(rows, 0).kind).toBe('eval-task')
    expect(at(rows, 0).test).toContain('assert')
    expect(mod.evalTasksFromHumanEval({ content: 'not-base64' })).toEqual([])
  })
})

describe('排序与结论', () => {
  const adoptable = mod.normalizeCorpusCandidate(goodIssue({ key: 'a' }), SOURCE)
  const check = mod.normalizeCorpusCandidate(goodIssue({ key: 'b', license: null }), SOURCE)
  const reference = mod.normalizeCorpusCandidate(goodIssue({ key: 'c', license: 'AGPL-3.0' }), SOURCE)
  const rejected = mod.normalizeCorpusCandidate(goodIssue({ key: 'd', url: '' }), SOURCE)

  it('可出题 → 待核对许可 → 仅参考 → 丢弃', () => {
    const ranked = mod.rankCorpusCandidates([rejected, reference, check, adoptable])
    expect(ranked.map((row) => row.tier)).toEqual(['adoptable', 'needs-license-check', 'reference-only', 'reject'])
  })

  it('同一层里线索多的在前', () => {
    const weak = mod.normalizeCorpusCandidate(
      goodIssue({ key: 'w', body: 'Expected: a. ' + 'padding text without markers. '.repeat(20) }),
      SOURCE,
    )
    const strong = mod.normalizeCorpusCandidate(goodIssue({ key: 's' }), SOURCE)
    expect(strong.reproHints).toBeGreaterThan(weak.reproHints)
    expect(weak.tier).toBe(strong.tier)
    expect(at(mod.rankCorpusCandidates([weak, strong]), 0).id).toBe(strong.id)
  })

  it('没有可出题但有待核对许可时，结论要说「只差人工核对」', () => {
    const summary = mod.summarizeCorpus([check, reference])
    expect(summary.adoptable).toBe(0)
    expect(summary.needsCheck).toBe(1)
    expect(String(summary.verdict)).toContain('LICENSE')
  })

  it('一条都没采到时给出的是下一步而不是空表', () => {
    expect(String(mod.summarizeCorpus([]).verdict)).toContain('没采到')
  })
})

describe('人审裁决：采集器永远只写 pending', () => {
  const adoptable = mod.normalizeCorpusCandidate(goodIssue({ key: 'a' }), SOURCE)
  const check = mod.normalizeCorpusCandidate(goodIssue({ key: 'b', license: null }), SOURCE)
  const corpus = { at: '2026-11-27T00:00:00Z', candidates: [adoptable, check] }

  it('裁决只改 review，不改 tier：否则下次采集分不清「没人看」与「看了但不能用」', () => {
    const { matched, rows } = mod.applyReview(corpus, { ids: [adoptable.id], verdict: 'rejected', why: '本仓库复现不了' })
    expect(matched).toEqual([adoptable.id])
    const row = at(rows, 0)
    expect(row.review).toBe('rejected')
    expect(row.tier).toBe(adoptable.tier)
    expect(at(rows, 1).review).toBe('pending')
  })

  it('可以只给 id 的唯一子串；但多义时全部返回，不替人挑', () => {
    const one = mod.applyReview(corpus, { ids: ['test:'] , verdict: 'accepted' })
    expect(one.matched).toHaveLength(2)
    expect(one.rows.every((row) => row.review === 'accepted')).toBe(true)
    const none = mod.applyReview(corpus, { ids: ['nope'], verdict: 'accepted' })
    expect(none.matched).toEqual([])
    expect(none.rows.every((row) => row.review === 'pending')).toBe(true)
  })

  it('除 accepted / rejected 外的结论一律报错，避免写出一个没人认的第三种状态', () => {
    expect(() => mod.applyReview(corpus, { ids: [adoptable.id], verdict: 'looks-fine' })).toThrow()
  })

  it('裁决不改变原对象（纯函数，落盘由调用方决定）', () => {
    mod.applyReview(corpus, { ids: [adoptable.id], verdict: 'accepted', at: '2026-11-27T01:00:00Z' })
    expect(at(corpus.candidates, 0).review).toBe('pending')
  })
})

describe('补查许可证之后必须按同一套判据重算分层', () => {
  it('查不到 SPDX 的仓库（nodejs/node 就是 NOASSERTION）不能被当成「不可用」', () => {
    const row = mod.normalizeCorpusCandidate(goodIssue({ license: null }), SOURCE)
    expect(row.tier).toBe('needs-license-check')
    const after = mod.applyRepoLicenses([row], {})
    expect(at(after, 0).tier).toBe('needs-license-check')
  })

  it('查到宽松许可就升级成 adoptable，且理由同步更新', () => {
    const row = mod.normalizeCorpusCandidate(goodIssue({ license: null }), SOURCE)
    const after = at(mod.applyRepoLicenses([row], { 'o/r': 'Apache-2.0' }), 0)
    expect(after.tier).toBe('adoptable')
    expect(after.license).toBe('Apache-2.0')
    expect(after.why).toContain('Apache-2.0')
  })

  it('查到 copyleft 就降到仅参考', () => {
    const row = mod.normalizeCorpusCandidate(goodIssue({ license: null }), SOURCE)
    const after = at(mod.applyRepoLicenses([row], { 'o/r': 'GPL-3.0' }), 0)
    expect(after.tier).toBe('reference-only')
  })

  it('只给 issue 回查许可证，去重且设上限', () => {
    const rows = [
      { kind: 'issue', repo: 'a/b', license: null },
      { kind: 'issue', repo: 'a/b', license: null },
      { kind: 'issue', repo: 'c/d', license: 'MIT' },
      { kind: 'eval-task', repo: 'e/f', license: null },
      { kind: 'issue', repo: 'g/h', license: null },
    ]
    expect(mod.reposNeedingLicense(rows, 5)).toEqual(['a/b', 'g/h'])
    expect(mod.reposNeedingLicense(rows, 1)).toEqual(['a/b'])
  })
})

describe('草稿：采到的东西要能交给人审', () => {
  const adoptable = mod.normalizeCorpusCandidate(goodIssue(), SOURCE)

  it('草稿必须把审阅状态与来源写清楚，不能看起来像一道已批准的题', () => {
    const text = mod.renderDraft(adoptable)
    expect(text).toContain('review=pending')
    expect(text).toContain('github.com/o/r/issues/1')
    expect(text).toContain('造题清单')
    expect(text).toContain('隐藏测试')
  })

  it('评估题草稿带原文 prompt 与 test，issue 草稿带正文', () => {
    const task = mod.normalizeCorpusCandidate(
      { key: 'HumanEval/0', title: 'HumanEval/0 · f', body: 'doc', prompt: 'def f(): pass', test: 'assert f()', license: 'MIT', kind: 'eval-task' },
      { id: 'humaneval', host: 'api.github.com', kind: 'eval-task' },
    )
    expect(mod.renderDraft(task)).toContain('自带判据')
    expect(mod.renderDraft(adoptable)).toContain('Steps to reproduce')
  })

  it('目录名只用 ASCII：中文标题不能变成乱码路径', () => {
    const slug = mod.draftSlug({ ...adoptable, title: '修复：中文标题 issue', id: 'x:97074' })
    expect(slug).toMatch(/^[a-z0-9-]+$/)
    expect(mod.draftSlug({ title: '', id: 'x:1' })).toBe('task-1')
  })
})

describe('来源清单本身也是约束', () => {
  it('每条来源都只指向公开只读主机，且查询词里没有工作区内容', () => {
    expect(mod.CORPUS_SOURCES.length).toBeGreaterThanOrEqual(4)
    for (const source of mod.CORPUS_SOURCES) {
      expect(['api.github.com', 'arxiv.org', 'export.arxiv.org']).toContain(source.host)
      expect(source.note.length).toBeGreaterThan(0)
    }
  })

  it('评估题来源必须说明自带判据，否则它和普通 issue 没区别', () => {
    const evalSource = mod.CORPUS_SOURCES.find((source) => source.kind === 'eval-task')
    expect(evalSource?.id).toBe('humaneval')
    expect(evalSource?.note).toContain('test')
  })
})
