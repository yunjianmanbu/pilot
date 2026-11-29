import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { setLocale } from '../src/renderer/src/i18n'
import { SelfHealDialog } from '../src/renderer/src/components/SelfHealDialog'
import type { SelfHealRecord } from '../src/shared/self-heal'

// The assertions pin the Chinese source copy, so pin the locale first.
setLocale('zh-CN')

function record(overrides: Partial<SelfHealRecord> = {}): SelfHealRecord {
  return {
    id: 'heal_1',
    at: '2026-01-01T00:00:00.000Z',
    workspacePath: 'E:/work/demo',
    workspace: 'demo',
    sessionId: 'session-1',
    runId: 'run-1',
    error: 'FAIL tests/order.test.ts > keeps totals (1 failed)',
    kind: 'test',
    diagnose: '测试失败：先跑失败的那一条用例',
    plan: ['先跑失败的那一条用例，再跑整个测试文件', '改完重跑确认变绿'],
    files: ['tests/order.test.ts'],
    status: 'pending',
    attempts: 0,
    evidence: ['run_command: exit 1'],
    source: 'runner',
    ...overrides,
  }
}

function render(item: SelfHealRecord): string {
  return renderToStaticMarkup(
    <SelfHealDialog
      record={item}
      onConfirm={async () => {}}
      onDecline={async () => {}}
      onClose={() => {}}
    />,
  )
}

describe('SelfHealDialog', () => {
  it('shows why the run failed, what will be done and how to decide', () => {
    const html = render(record())
    expect(html).toContain('这一轮失败了，要不要自动修？')
    expect(html).toContain('FAIL tests/order.test.ts')
    expect(html).toContain('测试失败：先跑失败的那一条用例')
    expect(html).toContain('tests/order.test.ts')
    expect(html).toContain('改完重跑确认变绿')
    expect(html).toContain('run_command: exit 1')
    // Both exits are offered, and the safe one is not the only one.
    expect(html).toContain('开始修复')
    expect(html).toContain('忽略这条')
    // The promise about sandbox/approval has to be visible before confirming.
    expect(html).toContain('沙箱')
    expect(html).toContain('不提交、不发布')
  })

  it('drops the optional sections when the diagnosis has no files or evidence', () => {
    const html = render(record({ files: [], evidence: [] }))
    expect(html).not.toContain('建议先看')
    expect(html).not.toContain('失败的工具调用')
    expect(html).toContain('修复步骤')
  })

  it('falls back to a placeholder instead of an empty error block', () => {
    const html = render(record({ error: '' }))
    expect(html).toContain('（没有错误信息）')
  })

  it('renders the status a settled record carries', () => {
    const html = render(record({ status: 'healed', outcome: '用例已通过' }))
    expect(html).toContain('已修好')
  })
})
