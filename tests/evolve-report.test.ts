import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { existsSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

/**
 * 报告是给人看的那一层，所以这里只锁三件「看错就等于看假」的事：
 *   1. 回退命令必须能直接粘贴执行，且不能把「撤一条提交」写成「回到某版本」；
 *   2. 发布前也要能说清「发出去长什么样」，不能只留一句「还没有版本号」；
 *   3. 报告里不能出现 `[object Object]` 这类把内部结构漏给读者的东西。
 */
const here = dirname(fileURLToPath(import.meta.url))
const candidates = [resolve(here, '..', '..', 'scripts', 'evolve-report.mjs'), resolve(here, '..', '..', '..', 'scripts', 'evolve-report.mjs')]
const script = candidates.find((path) => existsSync(path))
if (!script) throw new Error(`找不到 evolve-report.mjs，试过：${candidates.join(' | ')}`)

type Report = {
  version?: Record<string, unknown> | null
  versionPreview?: Record<string, unknown> | null
  renderReport?: (report: unknown) => string
  summarizeDiff?: (input: { files?: unknown[]; diffText?: string }) => { files: string[] }
  versionEntryOf?: (report: unknown, input: { id?: string; version?: string }) => Record<string, string>
  buildReport?: (input: { out: string; id: string }) => Report | null
}

const mod = (await import(pathToFileURL(script).href)) as unknown as Report
const roots: string[] = []

/** 一个最小候选目录：够 buildReport 取到门禁与特异性题，不碰真实 ledger。 */
function makeOut() {
  const root = mkdtempSync(join(tmpdir(), 'evolve-report-'))
  roots.push(root)
  const out = join(root, 'loop')
  const dir = join(out, 'candidates', 'probe-report-c1')
  mkdirSync(join(dir, 'gate'), { recursive: true })
  const json = (file: string, value: unknown) => writeFileSync(file, JSON.stringify(value))
  json(join(out, 'state.json'), {
    candidates: { 'probe-report-c1': { id: 'probe-report-c1', title: '超时不再重试', layer: 'code', status: 'merged' } },
  })
  json(join(dir, 'gate', 'gate-1.json'), {
    verdict: 'accept',
    health: { verified: true },
    comparison: {
      baseline: { validPassRate: 0.5 },
      candidate: { validPassRate: 0.75 },
      comparable: ['t1', 't2'],
      gained: [{ task: 't2', before: false, after: true }],
      regressed: [],
      cost: { stepGrowth: 0, tokenGrowth: 0, toolErrorGrowth: 0 },
    },
  })
  json(join(dir, 'specificity.json'), { ok: true, total: 2, passed: 2, discriminating: 2, items: [] })
  return out
}

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

describe('回退命令写成可执行的那一条', () => {
  const entry = mod.versionEntryOf!({ title: 'x', layer: 'code', comparison: null, specific: null }, { id: 'probe-report-c1', version: '1.4.5' })

  it('撤这次改动用 --id ... --apply', () => {
    expect(entry!.revert).toBe('node pilot/scripts/evolve-loop.mjs revert --id probe-report-c1 --apply')
  })

  it('不把 --id 与 --to 混在一条里（revertMode 只认 --id）', () => {
    expect(entry!.revert).not.toContain('--to')
  })

  it('版本级回退单独给一条', () => {
    expect(entry!.revertToVersion).toBe('node pilot/scripts/evolve-loop.mjs revert --to 1.4.5')
  })
})

describe('第 5 节在发布前后都有话说', () => {
  let out = ''
  beforeAll(() => {
    out = makeOut()
  })

  it('台账里还没有这个候选时给出预览行，而不是「还没有版本号」', () => {
    const report = mod.buildReport!({ out, id: 'probe-report-c1' })!
    expect(report.version).toBeNull()
    expect(report.versionPreview).toBeTruthy()
    const text = mod.renderReport!(report)
    expect(text).toContain('确认发布后，这条会写进')
    expect(text).toContain('通用题：50% → 75%（2 题）')
  })

  it('报告里不出现 [object Object]', () => {
    const report = mod.buildReport!({ out, id: 'probe-report-c1' })!
    expect(mod.renderReport!(report)).not.toContain('[object Object]')
  })
})

describe('diff 摘要吃对象数组也不漏结构', () => {
  it('{path} 形式归一成路径', () => {
    const diff = mod.summarizeDiff!({ files: [{ path: 'pilot/pilot/src/a.ts' }, 'pilot/pilot/src/b.ts'] })
    expect(diff.files).toEqual(['pilot/pilot/src/a.ts', 'pilot/pilot/src/b.ts'])
  })
})
