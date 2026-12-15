import { describe, expect, it } from 'vitest'
import { narrowVerificationHint } from '../src/main/agent/checks'

// The project hint names everything the repo can run. Following it literally
// reruns the whole suite after every edit; these cases pin the narrowing so a
// small change keeps a small check.

describe('narrowVerificationHint', () => {
  it('picks the typecheck entry instead of the whole project chain', () => {
    expect(narrowVerificationHint(['src/main/agent/loop.ts'], 'pnpm typecheck；pnpm test')).toBe(
      'pnpm typecheck',
    )
  })

  it('falls back to the first project entry when nothing narrower exists', () => {
    expect(narrowVerificationHint(['README.md'], 'pnpm build')).toBe('pnpm build')
    expect(narrowVerificationHint(['src/a.ts'], 'pnpm test')).toBe('pnpm test')
  })

  it('runs the edited test files themselves when the runner accepts paths', () => {
    expect(
      narrowVerificationHint(
        ['tests/verification-hint.test.ts', 'src/main/agent/checks.ts'],
        'pnpm typecheck；vitest run tests',
      ),
    ).toBe('npx vitest run tests/verification-hint.test.ts')
  })

  it('does not splice paths onto a chained project script', () => {
    // `pnpm test -- tests/x.test.ts` would land on the first script in the
    // chain (instructions-size, i18n, ...), so the file argument must be dropped.
    expect(narrowVerificationHint(['tests/a.test.ts'], 'pnpm typecheck；pnpm test')).toBe(
      'pnpm typecheck',
    )
  })

  it('asks for one merged launch for visual changes', () => {
    const hint = narrowVerificationHint(['src/renderer/src/App.tsx'], 'pnpm typecheck；pnpm test')
    expect(hint).toContain('pnpm typecheck')
    expect(hint).not.toContain('pnpm test')
    expect(hint).toContain('合并一次启动验收')
  })

  it('keeps the merged-launch advice even when the project names no checks', () => {
    expect(narrowVerificationHint(['src/renderer/src/styles/app.scss'], '')).toBe(
      '界面改动本轮合并一次启动验收，不要每改一处起一次',
    )
  })

  it('stays silent when there is nothing to suggest', () => {
    expect(narrowVerificationHint(['src/a.ts'], '')).toBe('')
    expect(narrowVerificationHint([], 'pnpm typecheck')).toBe('pnpm typecheck')
  })

  it('keeps a hint that already explains itself instead of splitting it', () => {
    // The subagent hint lists alternatives and says outright not to run the suite:
    // taking only its first fragment would drop the other options it offers.
    const subagent =
      '用 run_check 跑最窄的检查，例如 {command:"npx",args:["tsc","--noEmit"]}；不要跑整个套件。'
    expect(narrowVerificationHint(['src/main/a.ts'], subagent)).toBe(subagent)
  })

  it('normalises windows separators before building the command', () => {
    expect(
      narrowVerificationHint(['src\\renderer\\__tests__\\panel.ts'], 'vitest run tests'),
    ).toBe('npx vitest run src/renderer/__tests__/panel.ts')
  })
})
