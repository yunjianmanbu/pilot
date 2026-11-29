import { describe, expect, it } from 'vitest'
import {
  buildHealPrompt,
  classifyHealable,
  extractFiles,
  healFingerprint,
  healSignalText,
  normalizeHealError,
  ruleDiagnose,
  sanitizeSelfHealRecord,
  type SelfHealRecord,
} from '../src/shared/self-heal'

const BASE: SelfHealRecord = {
  id: 'heal_1',
  at: '2026-01-01T00:00:00.000Z',
  workspacePath: 'E:/work/demo',
  workspace: 'demo',
  sessionId: 's1',
  runId: 'r1',
  error: "error TS2322: Type 'string' is not assignable to type 'number'",
  kind: 'type',
  diagnose: '按 type 类失败处理',
  plan: ['先跑类型检查（tsc --noEmit），按报错逐个修'],
  files: ['src/a.ts'],
  status: 'pending',
  attempts: 0,
  evidence: [],
  source: 'runner',
}

describe('classifyHealable', () => {
  it('recognises the common failure kinds', () => {
    expect(classifyHealable({ error: BASE.error }).kind).toBe('type')
    expect(classifyHealable({ error: 'Test Files  1 failed (1)' }).kind).toBe('test')
    expect(classifyHealable({ error: 'vite build failed: cannot resolve ./x' }).kind).toBe('build')
    expect(classifyHealable({ error: 'eslint: no-unused-vars' }).kind).toBe('lint')
    expect(classifyHealable({ error: 'ENOENT: no such file or directory' }).kind).toBe('tool')
    expect(classifyHealable({ error: 'socket hang up' }).kind).toBe('runtime')
  })

  it('falls back to tool when the run only had failed tool calls', () => {
    const verdict = classifyHealable({ error: '命令返回 1', toolErrors: 2 })
    expect(verdict).toMatchObject({ healable: true, kind: 'tool' })
  })

  it('refuses the cases where fixing code cannot help', () => {
    expect(classifyHealable({ error: 'x', cancelled: true })).toMatchObject({ healable: false })
    expect(classifyHealable({ error: 'x', paused: true })).toMatchObject({ healable: false })
    expect(classifyHealable({ error: 'x', fatal: true })).toMatchObject({ healable: false })
    expect(classifyHealable({ error: 'x', sessionKind: 'review' })).toMatchObject({ healable: false })
    expect(classifyHealable({ error: '' })).toMatchObject({ healable: false })
    expect(classifyHealable({ error: 'context length exceeded' })).toMatchObject({ healable: false })
    expect(classifyHealable({ error: '额度已用尽' })).toMatchObject({ healable: false })
  })

  // 真跑回归：隔离实例里用一个无效密钥跑一轮，401 被当成 runtime 类失败弹出了
  // 「自动修复」弹框，修复步骤还是「先看日志定位抛错的那一行」——改代码修不好
  // 一个失效的密钥。调用方忘了传 fatal 时，原文也必须自己拦住。
  it('refuses provider failures even when the caller forgets fatal', () => {
    const keyError =
      'DeepSeek rejected the API key (401). Check it in Settings. Authentication Fails, Your api key: ****test is invalid'
    expect(classifyHealable({ error: keyError })).toMatchObject({ healable: false, kind: 'unknown' })
    expect(classifyHealable({ error: 'DeepSeek reports insufficient balance (402).' })).toMatchObject({
      healable: false,
    })
    expect(
      classifyHealable({ error: 'DeepSeek denied access to this model (403). Check the model name.' }),
    ).toMatchObject({ healable: false })
    // 可重试的网络错误仍应进自愈：换一条链路就能改观。
    expect(classifyHealable({ error: 'fetch failed: socket hang up' })).toMatchObject({
      healable: true,
      kind: 'runtime',
    })
  })
})

describe('normalizeHealError', () => {
  it('collapses whitespace and truncates', () => {
    expect(normalizeHealError('  a\n\n b\t c ')).toBe('a b c')
    expect(normalizeHealError('x'.repeat(700))).toHaveLength(600)
    expect(normalizeHealError(undefined)).toBe('')
    expect(normalizeHealError({ a: 1 })).toBe('[object Object]')
  })
})

describe('extractFiles', () => {
  it('pulls path:line pairs, de-duplicates and normalises slashes', () => {
    const text = 'src/a.ts:12 and src\\b.tsx:3 and src/a.ts:99 and out/main.js:7'
    expect(extractFiles(text)).toEqual(['src/a.ts', 'src/b.tsx', 'out/main.js'])
  })

  it('caps the list', () => {
    const text = Array.from({ length: 10 }, (_, index) => `f${index}.ts:1`).join(' ')
    expect(extractFiles(text, 3)).toHaveLength(3)
  })
})

describe('ruleDiagnose', () => {
  it('keeps the kind, the first evidence and the files it can see', () => {
    const diagnosis = ruleDiagnose('error TS1005: expected ; at src/a.ts:4', 'type', ['tsc 退出码 2'])
    expect(diagnosis.diagnose).toContain('按type类失败处理')
    expect(diagnosis.diagnose).toContain('tsc 退出码 2')
    expect(diagnosis.files).toEqual(['src/a.ts'])
    // 计划永远包含「先复现 → 最小改动 → 重跑验证 → 修不好就停」
    expect(diagnosis.plan).toHaveLength(4)
    expect(diagnosis.plan[2]).toContain('重跑')
    expect(diagnosis.plan[3]).toContain('停下')
  })
})

describe('buildHealPrompt', () => {
  it('carries the error, the steps and the no-commit boundary', () => {
    const prompt = buildHealPrompt({ ...BASE, evidence: ['apply_patch → Could not find oldText'] })
    expect(prompt).toContain('【自愈】')
    expect(prompt).toContain(BASE.error)
    expect(prompt).toContain('apply_patch → Could not find oldText')
    expect(prompt).toContain('1. 先跑类型检查')
    expect(prompt).toContain('不要提交、不要发布')
    expect(prompt).toContain('自愈结论')
  })
})

describe('healFingerprint', () => {
  it('ignores timestamps, ids and numbers so the same error cools down together', () => {
    const a = healFingerprint('E:/w', 'run 2026-01-01T10:00:00.000Z failed with 42 on abc12345')
    const b = healFingerprint('E:/w', 'run 2026-02-02T11:11:11.000Z failed with 7 on deadbeef')
    expect(a).toBe(b)
    expect(a).not.toBe(healFingerprint('E:/other', 'run 2026-01-01T10:00:00.000Z failed with 42 on abc12345'))
  })
})

describe('sanitizeSelfHealRecord', () => {
  it('fills defaults and drops unusable entries', () => {
    expect(sanitizeSelfHealRecord(null)).toBeNull()
    expect(sanitizeSelfHealRecord({ id: '', workspacePath: 'E:/w' })).toBeNull()
    expect(sanitizeSelfHealRecord({ id: 'h', workspacePath: '' })).toBeNull()

    const record = sanitizeSelfHealRecord({
      id: 'h1',
      workspacePath: 'E:/w/demo',
      kind: 'nonsense',
      status: 'whatever',
      plan: ['a', '', 3],
      evidence: 'not-an-array',
      attempts: -2,
      source: 'manual',
    })
    expect(record).toMatchObject({
      id: 'h1',
      workspace: 'demo',
      kind: 'unknown',
      status: 'pending',
      plan: ['a'],
      evidence: [],
      attempts: 0,
      source: 'manual',
    })
    expect(record?.at).toBe(new Date(0).toISOString())
  })

  it('keeps the fields written by the service', () => {
    const record = sanitizeSelfHealRecord({
      ...BASE,
      healSessionId: 'heal-session',
      finishedAt: '2026-01-02T00:00:00.000Z',
      outcome: '改了两处，typecheck 通过',
      attempts: 1,
    })
    expect(record).toMatchObject({
      healSessionId: 'heal-session',
      outcome: '改了两处，typecheck 通过',
      attempts: 1,
      status: 'pending',
    })
  })
})

describe('healSignalText', () => {
  it('renders a compact material list for evolution', () => {
    const text = healSignalText([
      { ...BASE, status: 'healed', outcome: 'tsc 通过' },
      { ...BASE, id: 'heal_2', status: 'declined' },
    ])
    expect(text.split('\n')).toHaveLength(2)
    expect(text).toContain('[已修好] type：按 type 类失败处理（结论：tsc 通过）')
    expect(text).toContain('[已忽略]')
  })
})
