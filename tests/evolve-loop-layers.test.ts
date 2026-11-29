import { existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'

/**
 * 规则层与代码层的分岔口。
 *
 * 这条边界必须由状态机的静态表守住，而不是 review 命令里的 if：
 * 一旦「guarded 能直接到 reviewed」，代码层候选就能跳过题库与健康步骤被合并，
 * 循环的所有分数就不再代表能力。所以这里直接断言表本身。
 */
const here = dirname(fileURLToPath(import.meta.url))
const candidates = [
  resolve(here, '..', '..', 'scripts', 'evolve-loop.mjs'),
  resolve(here, '..', '..', '..', 'scripts', 'evolve-loop.mjs'),
]
const script = candidates.find((path) => existsSync(path))
if (!script) throw new Error(`找不到 evolve-loop.mjs，试过：${candidates.join(' | ')}`)

const mod = (await import(pathToFileURL(script).href)) as {
  TRANSITIONS: Record<string, string[]>
  nextStatus: (current: string, event: string) => string
  planForSignal: (signal: Record<string, unknown>) => {
    layer: string
    verify: string[]
    forbidden: { id: string }[]
  }
  gateDecision: (input: {
    verdict?: string
    healthVerified?: boolean
    specificOk?: boolean
    specificReport?: { passed?: number; total?: number } | null
  }) => { outcome: string; reason: string }
  releaseGateError: (candidate: Record<string, unknown>) => string | null
}

describe('候选状态机的层间边界', () => {
  it('代码层不能从 guarded 直接 reviewer：必须经过 gated', () => {
    expect(mod.TRANSITIONS.guarded).not.toContain('reviewed')
    expect(() => mod.nextStatus('guarded', 'reviewed')).toThrow(/非法迁移/)
    expect(mod.nextStatus('guarded', 'gated')).toBe('gated')
    expect(mod.nextStatus('gated', 'reviewed')).toBe('reviewed')
  })

  it('规则层从 guarded 走 rule-reviewed，不进 gated', () => {
    expect(mod.TRANSITIONS.guarded).toContain('rule-reviewed')
    expect(mod.nextStatus('guarded', 'rule-reviewed')).toBe('rule-reviewed')
    expect(mod.TRANSITIONS['rule-reviewed']).not.toContain('released')
    expect(mod.nextStatus('rule-reviewed', 'observed')).toBe('observed')
  })

  it('任何状态都不能越过 rejected 直接进 reviewed', () => {
    expect(() => mod.nextStatus('started', 'reviewed')).toThrow(/非法迁移/)
    expect(() => mod.nextStatus('rejected', 'reviewed')).toThrow(/非法迁移/)
  })
})

describe('候选工单按层给出不同验收', () => {
  const rulePlan = mod.planForSignal({ id: 'a', kind: 'tool-error', title: 't', count: 2, action: 'rule-first' })
  const codePlan = mod.planForSignal({ id: 'b', kind: 'bench-failure', title: 't', count: 2, action: 'code' })

  it('规则层不发版，也不跑题库', () => {
    expect(rulePlan.layer).toBe('rule')
    expect(rulePlan.verify.some((item) => item.includes('bench'))).toBe(false)
    expect(rulePlan.verify.some((item) => item.includes('观察期'))).toBe(true)
  })

  it('代码层必须 bench + gate', () => {
    expect(codePlan.layer).toBe('code')
    expect(codePlan.verify.some((item) => item.includes('bench'))).toBe(true)
    expect(codePlan.verify.some((item) => item.includes('gate'))).toBe(true)
  })

  it('两层都带着同一份禁止清单（判分器/权限/更新/发布/密钥/已有测试）', () => {
    const ids = rulePlan.forbidden.map((rule) => rule.id)
    expect(ids).toEqual(expect.arrayContaining(['judge', 'permissions', 'update', 'release', 'secrets', 'tests']))
    expect(codePlan.forbidden.map((rule) => rule.id)).toEqual(ids)
  })
})

/**
 * 判决点：通用题赢不等于可以发。
 *
 * 「特异性题没证成」与「健康步骤没跑」是两回事：前者是改动没打到靶子，
 * 后者是尺子没量。两者都必须能单独把候选挡在发布闸外，不能互相代替。
 */
describe('gateDecision：三份证据缺一不可', () => {
  it('通用题胜出但特异性题没过时不算可发布', () => {
    const decision = mod.gateDecision({
      verdict: 'accept',
      healthVerified: true,
      specificOk: false,
      specificReport: { passed: 2, total: 4 },
    })
    expect(decision.outcome).toBe('rejected')
    expect(decision.reason).toContain('特异性题 2/4')
  })

  it('特异性题没有结果时不默认通过', () => {
    const decision = mod.gateDecision({ verdict: 'accept', healthVerified: true, specificOk: false, specificReport: null })
    expect(decision.outcome).toBe('rejected')
    expect(decision.reason).toContain('没跑出结果')
  })

  it('健康步骤没跑时，特异性题全过也不能发', () => {
    const decision = mod.gateDecision({ verdict: 'accept', healthVerified: false, specificOk: true })
    expect(decision.outcome).toBe('rejected')
    expect(decision.reason).toContain('--gate-skip')
  })

  it('三份证据齐了才 gated', () => {
    expect(mod.gateDecision({ verdict: 'accept', healthVerified: true, specificOk: true }).outcome).toBe('gated')
  })

  it('平手走 hold（可扩题），不回退成拒绝', () => {
    expect(mod.gateDecision({ verdict: 'hold', healthVerified: true, specificOk: true }).outcome).toBe('hold')
  })

  it('通用题判 reject 时原因带着原判词', () => {
    const decision = mod.gateDecision({ verdict: 'reject', healthVerified: true, specificOk: true })
    expect(decision.outcome).toBe('rejected')
    expect(decision.reason).toContain('reject')
  })
})

/**
 * 发布前只读一次 state：旧状态或被人手改过的状态不能靠「字段缺了当通过」蒙过去。
 */
describe('releaseGateError：旧状态不能绕到发布', () => {
  const codeLayer = (gate: Record<string, unknown>) => ({ id: 'c1', layer: 'code', gate })

  it('三份证据齐了才放行', () => {
    expect(mod.releaseGateError(codeLayer({ verdict: 'accept', healthVerified: true, specificOk: true }))).toBeNull()
  })

  it('旧 state 里没有 specificOk 字段时拒绝，不默认通过', () => {
    const error = mod.releaseGateError(codeLayer({ verdict: 'accept', healthVerified: true }))
    expect(error).toContain('特异性题没有证成')
  })

  it('规则层豁免（没有 diff 可测）', () => {
    expect(mod.releaseGateError({ id: 'r1', layer: 'rule', gate: {} })).toBeNull()
  })
})
