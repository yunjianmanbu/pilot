import { describe, expect, it } from 'vitest'
import { setLocale } from '../src/renderer/src/i18n'
import { summarizeTool, type ToolView } from '../src/renderer/src/ui'

// These assertions pin the Chinese source copy; the effective locale depends
// on navigator.language, which is en-US on the Linux CI runner.
setLocale('zh-CN')

function view(args: Record<string, unknown>): ToolView {
  return {
    id: 'call-1',
    name: 'start_process',
    args,
    risk: 'exec',
    status: 'ok',
  }
}

describe('start_process tool card summary', () => {
  it('shows the label and the joined command line instead of an args JSON blob', () => {
    const summary = summarizeTool(
      view({
        label: 'Pilot Dev 开发版打包',
        command: 'node',
        args: ['scripts/package-dev.mjs', '--notes=设置页与左下角入口页统一风格'],
      }),
    )
    expect(summary).toBe(
      'Pilot Dev 开发版打包 · node scripts/package-dev.mjs --notes=设置页与左下角入口页统一风格',
    )
  })

  it('falls back to the command line when no label is given', () => {
    expect(summarizeTool(view({ command: 'npm', args: ['run', 'dev'] }))).toBe('npm run dev')
  })

  it('keeps a bare command and an empty call readable', () => {
    expect(summarizeTool(view({ command: 'electron' }))).toBe('electron')
    expect(summarizeTool(view({ label: '开发服务' }))).toBe('开发服务')
    expect(summarizeTool(view({}))).toBe('')
  })
})
