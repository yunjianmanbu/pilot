import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'

/**
 * 只测「换掉判据就等于换掉结论」的那一层：--compare 的判决与退出码。
 *
 * 为什么用 CLI 而不是 import：evolve-bench.mjs 是入口脚本，没有任何 export，
 * compareSummaries 无法被直接调用。这里给两份固定 summary 让它自己判，
 * 既不烧 token，也不用先把模型跑起来。
 *
 * 核心断言：repeat < 3 时，「有提升」必须降为 hold。单题是 0/1 硬判定，
 * repeat=1 的「提升」与模型抖动无法区分，据此发版等于把噪声当成果。
 */
const here = dirname(fileURLToPath(import.meta.url))
const candidates = [
  resolve(here, '..', '..', 'scripts', 'evolve-bench.mjs'),
  resolve(here, '..', '..', '..', 'scripts', 'evolve-bench.mjs'),
]
const found = candidates.find((path) => existsSync(path))
if (!found) throw new Error(`找不到 evolve-bench.mjs，试过：${candidates.join(' | ')}`)
const script: string = found

const workDir = mkdtempSync(join(tmpdir(), 'evolve-bench-gate-'))
afterAll(() => {
  rmSync(workDir, { recursive: true, force: true })
})

type Row = { task: string; passRate: number }

/** 只写 compareSummaries 真正读的字段：perTask / 覆盖口径 / 代价指标 / repeat。 */
function summary(label: string, repeat: number, rows: Row[], extra: Record<string, unknown> = {}) {
  const attempts = rows.length * repeat
  return {
    label,
    suite: 'all',
    repeat,
    runs: attempts,
    validRuns: attempts,
    validPassRate: Number((rows.reduce((sum, row) => sum + row.passRate, 0) / rows.length).toFixed(3)),
    avgSteps: 12,
    avgTokens: 4000,
    toolErrors: 0,
    perTask: rows,
    ...extra,
  }
}

const BASE_ROWS: Row[] = [
  { task: 'tax-per-line', passRate: 0 },
  { task: 'csv-quoting', passRate: 1 },
  { task: 'money-rounding', passRate: 1 },
]

let counter = 0
function compare(baseline: unknown, candidate: unknown) {
  counter += 1
  const dir = join(workDir, `case-${counter}`)
  mkdirSync(dir, { recursive: true })
  const baselinePath = join(dir, 'baseline.json')
  const candidatePath = join(dir, 'candidate.json')
  const outDir = join(dir, 'out')
  writeFileSync(baselinePath, JSON.stringify(baseline, null, 2))
  writeFileSync(candidatePath, JSON.stringify(candidate, null, 2))
  const result = spawnSync(process.execPath, [script, '--compare', baselinePath, candidatePath, '--out', outDir], {
    encoding: 'utf8',
    cwd: workDir,
  })
  const files = existsSync(outDir) ? readdirSync(outDir).filter((name) => /^verdict-.*\.json$/.test(name)) : []
  const latest = files.at(-1) ?? ''
  const verdict = latest ? JSON.parse(readFileSync(join(outDir, latest), 'utf8')) : null
  return { code: result.status ?? -1, out: String(result.stdout ?? ''), err: String(result.stderr ?? ''), verdict }
}

describe('evolve-bench --compare 的样本量闸门', () => {
  it('repeat=1 时有提升也只给 hold：0/1 硬判定里「变强」和「抖动」分不开', () => {
    const { code, verdict } = compare(
      summary('baseline', 1, BASE_ROWS),
      summary('candidate', 1, [{ task: 'tax-per-line', passRate: 1 }, ...BASE_ROWS.slice(1)]),
    )
    expect(code).toBe(3)
    expect(verdict?.verdict).toBe('hold')
    expect(verdict?.exitCode).toBe(3)
    expect(verdict?.reason).toContain('repeat 1/1')
    expect(verdict?.warnings.join('\n')).toContain('即使有提升也不判 accept')
  })

  it('候选侧 repeat 不足同样降为 hold（不能只比基线）', () => {
    const { code, verdict } = compare(
      summary('baseline', 3, BASE_ROWS),
      summary('candidate', 1, [{ task: 'tax-per-line', passRate: 1 }, ...BASE_ROWS.slice(1)]),
    )
    expect(code).toBe(3)
    expect(verdict?.verdict).toBe('hold')
    expect(verdict?.reason).toContain('repeat 3/1')
  })

  it('repeat=3 时有提升才是 accept：收益建立在通过率上而不是单次结果上', () => {
    const { code, verdict } = compare(
      summary('baseline', 3, BASE_ROWS),
      summary('candidate', 3, [{ task: 'tax-per-line', passRate: 1 }, ...BASE_ROWS.slice(1)]),
    )
    expect(code).toBe(0)
    expect(verdict?.verdict).toBe('accept')
    expect(verdict?.gained.map((item: Row) => item.task)).toEqual(['tax-per-line'])
    expect(verdict?.warnings.join('\n')).not.toContain('不判 accept')
  })

  it('样本不足不影响拒绝：只要有一题回退，repeat=1 也照样 reject', () => {
    const { code, verdict } = compare(
      summary('baseline', 1, BASE_ROWS),
      summary('candidate', 1, [
        { task: 'tax-per-line', passRate: 1 },
        { task: 'csv-quoting', passRate: 0 },
        { task: 'money-rounding', passRate: 1 },
      ]),
    )
    expect(code).toBe(1)
    expect(verdict?.verdict).toBe('reject-regression')
  })

  it('样本足够但没有提升仍是 hold：hold 不是失败，也不等于可以发版', () => {
    const { code, verdict } = compare(summary('baseline', 3, BASE_ROWS), summary('candidate', 3, BASE_ROWS))
    expect(code).toBe(3)
    expect(verdict?.verdict).toBe('hold')
  })

  it('旧摘要缺 validRuns 时不能报成网络故障：缺字段不等于全部失败', () => {
    const legacy = (label: string, rows: Row[]) => {
      const body = summary(label, 3, rows) as Record<string, unknown>
      delete body.validRuns
      return body
    }
    const { code, verdict } = compare(
      legacy('baseline', BASE_ROWS),
      legacy('candidate', [{ task: 'tax-per-line', passRate: 1 }, ...BASE_ROWS.slice(1)]),
    )
    // 若仍按 0 算覆盖率，这里会是 reject-invalid / exit 1——那是假失败。
    expect(verdict?.verdict).not.toBe('reject-invalid')
    expect(code).toBe(0)
    expect(verdict?.warnings.join('\n')).toContain('摘要缺少 validRuns')
  })
})
