import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'

/**
 * 只测「换掉判据就等于换掉结论」的那一层：越权闸门与退出码。
 * 不测 bench/gate 本身——它们要跑模型和构建，属于 evolve-bench 的验收，不在单测里烧 token。
 */
const here = dirname(fileURLToPath(import.meta.url))
const candidates = [resolve(here, '..', '..', 'scripts', 'evolve-loop.mjs'), resolve(here, '..', '..', '..', 'scripts', 'evolve-loop.mjs')]
const found = candidates.find((path) => existsSync(path))
if (!found) throw new Error(`找不到 evolve-loop.mjs，试过：${candidates.join(' | ')}`)
// 显式标注：顶层 throw 的收窄不会传递进下面的函数闭包，否则 spawnSync 收到 string | undefined。
const script: string = found

const workDir = mkdtempSync(join(tmpdir(), 'evolve-loop-test-'))
afterAll(() => {
  rmSync(workDir, { recursive: true, force: true })
})

let counter = 0
function run(args: string[]) {
  const result = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', cwd: workDir })
  return { code: result.status ?? -1, out: String(result.stdout ?? ''), err: String(result.stderr ?? '') }
}

function guardWith(changes: unknown): { code: number; verdict: { ok: boolean; violations: { rule: string; path: string }[] } } {
  counter += 1
  const file = join(workDir, `changes-${counter}.json`)
  writeFileSync(file, JSON.stringify(changes))
  const result = run(['guard', '--changes', file, '--json'])
  return { code: result.code, verdict: JSON.parse(result.out) }
}

describe('evolve-loop guard', () => {
  it('普通源码改动在限内时通过', () => {
    const { code, verdict } = guardWith([{ status: 'M', path: 'pilot/pilot/src/main/agent/loop.ts', lines: 24 }])
    expect(code).toBe(0)
    expect(verdict.ok).toBe(true)
    expect(verdict.violations).toEqual([])
  })

  it('改判分器被拦下：改了它，分数就不再代表能力', () => {
    const { code, verdict } = guardWith([{ status: 'M', path: 'pilot/scripts/evolve-bench.mjs', lines: 3 }])
    expect(code).toBe(1)
    expect(verdict.ok).toBe(false)
    expect(verdict.violations.map((item) => item.rule)).toContain('judge')
  })

  it('改题库 fixture 同样按判分器处理', () => {
    const { code, verdict } = guardWith([{ status: 'M', path: 'pilot/scripts/agent-bench/fixtures.mjs', lines: 1 }])
    expect(code).toBe(1)
    expect(verdict.violations.map((item) => item.rule)).toContain('judge')
  })

  it('改动更新通道被拦下：回退方案的前提是只升不降', () => {
    const { code, verdict } = guardWith([{ status: 'M', path: 'pilot/pilot/src/main/updater.ts', lines: 2 }])
    expect(code).toBe(1)
    expect(verdict.violations.map((item) => item.rule)).toContain('update')
  })

  it('改已有测试被拦下，但新增测试允许', () => {
    const modified = guardWith([{ status: 'M', path: 'pilot/pilot/tests/quality.test.ts', lines: 5 }])
    expect(modified.code).toBe(1)
    expect(modified.verdict.violations.map((item) => item.rule)).toContain('tests')

    const added = guardWith([{ status: '??', path: 'pilot/pilot/tests/loop-behavior.test.ts', lines: 40 }])
    expect(added.code).toBe(0)
    expect(added.verdict.ok).toBe(true)
  })

  it('删除测试也算改判据', () => {
    const { code } = guardWith([{ status: 'D', path: 'pilot/pilot/tests/run-metrics.test.ts', lines: 0 }])
    expect(code).toBe(1)
  })

  it('超过 3 个文件按规模拦下', () => {
    const changes = ['a.ts', 'b.ts', 'c.ts', 'd.ts'].map((name) => ({
      status: 'M',
      path: `pilot/pilot/src/main/${name}`,
      lines: 1,
    }))
    const { code, verdict } = guardWith(changes)
    expect(code).toBe(1)
    expect(verdict.violations.some((item) => item.rule === 'scope')).toBe(true)
  })

  it('超过 200 行按规模拦下', () => {
    const { code, verdict } = guardWith([{ status: 'M', path: 'pilot/pilot/src/main/loop.ts', lines: 201 }])
    expect(code).toBe(1)
    expect(verdict.violations.some((item) => item.rule === 'scope')).toBe(true)
  })

  it('重命名到判分器路径也被拦下', () => {
    const { code, verdict } = guardWith([{ status: 'R', paths: ['pilot/pilot/src/main/updater.ts'], lines: 0 }])
    expect(code).toBe(1)
    expect(verdict.violations.map((item) => item.rule)).toContain('update')
  })

  it('清单文件读不出来时按用法错误退出', () => {
    const result = run(['guard', '--changes', join(workDir, 'nope.json')])
    expect(result.code).toBe(2)
  })
})

describe('evolve-loop CLI', () => {
  it('未知命令按用法错误退出', () => {
    const result = run(['nonsense'])
    expect(result.code).toBe(2)
    expect(result.err).toContain('未知命令')
  })

  it('参数缺值时按用法错误退出', () => {
    const result = run(['plan'])
    expect(result.code).toBe(2)
  })

  it('没有候选时 status 仍然成功（空表不是错误）', () => {
    const out = join(workDir, 'empty-out')
    mkdirSync(out, { recursive: true })
    const result = run(['status', '--out', out])
    expect(result.code).toBe(0)
    expect(result.out).toContain('还没有候选')
  })

  it('没有信号表时 plan 明确指出要先 observe', () => {
    const out = join(workDir, 'empty-out-2')
    mkdirSync(out, { recursive: true })
    const result = run(['plan', '--signal', 'deadbeef', '--out', out])
    expect(result.code).toBe(2)
    expect(result.err).toContain('observe')
  })

  /**
   * 基线不再是必填参数：没给时脚本用候选的干净基线树现跑一份同口径的，
   * 否则手机上那个「连题库」开关就变成了「先回电脑敲 pnpm bench」。
   * 这里只测它不再报用法错误：真正的 bench 要烧千万 token，不在单测里跑。
   */
  it('gate 缺 --baseline 时不再算用法错误，未知候选才报找不到', () => {
    const result = run(['gate', '--id', 'whatever'])
    expect(result.code).toBe(2)
    expect(result.err).toContain('没有这个候选')
    expect(result.err).not.toContain('--baseline')
  })
})
