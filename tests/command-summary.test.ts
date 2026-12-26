import { describe, expect, it } from 'vitest'
import { setLocale } from '../src/renderer/src/i18n'
import { summarizeTool, type ToolView } from '../src/renderer/src/ui'

// These assertions pin the Chinese source copy; the effective locale depends
// on navigator.language, which is en-US on the Linux CI runner.
setLocale('zh-CN')

function view(name: string, args: Record<string, unknown>): ToolView {
  return { id: 'call-1', name, args, risk: 'exec', status: 'ok' }
}

describe('command tool summaries show the full command line', () => {
  it('joins command and args for run_command', () => {
    expect(
      summarizeTool(
        view('run_command', {
          command: 'node',
          args: ['scripts/package-dev.mjs', '--notes=设置页与左下角入口页统一风格'],
          cwd: 'pilot/pilot',
        }),
      ),
    ).toBe('node scripts/package-dev.mjs --notes=设置页与左下角入口页统一风格')
  })

  it('keeps run_shell as the complete command line', () => {
    expect(summarizeTool(view('run_shell', { command: 'npm test -- --run' }))).toBe(
      'npm test -- --run',
    )
  })

  it('shows a remote_ssh host and its command', () => {
    expect(
      summarizeTool(view('remote_ssh', { hostId: 'mac-mini', command: 'pnpm build' })),
    ).toBe('远程终端 mac-mini · pnpm build')
  })

  it('summarizes run_e2e by file and grep, and drive_run by recipe or step count', () => {
    expect(summarizeTool(view('run_e2e', { file: 'e2e/login.spec.ts' }))).toBe(
      '端到端测试 · e2e/login.spec.ts',
    )
    expect(summarizeTool(view('run_e2e', { file: 'e2e/login.spec.ts', grep: '登录' }))).toBe(
      '端到端测试 · e2e/login.spec.ts · "登录"',
    )
    expect(summarizeTool(view('run_e2e', {}))).toBe('端到端测试')
    expect(summarizeTool(view('drive_run', { recipe: 'deep-link' }))).toBe('deep-link')
    expect(summarizeTool(view('drive_run', { steps: [{ kind: 'click' }, { kind: 'wait' }] }))).toBe(
      '2 项步骤',
    )
  })

  it('shows the target of drive_probe instead of raw args', () => {
    expect(summarizeTool(view('drive_probe', { url: 'http://127.0.0.1:5173' }))).toBe(
      'http://127.0.0.1:5173',
    )
    expect(summarizeTool(view('drive_probe', { command: 'npm run dev' }))).toBe('npm run dev')
    expect(summarizeTool(view('drive_probe', { port: 9335 }))).toBe(':9335')
  })
})

describe('process control tool summaries', () => {
  it('names the process id for read_process_output and stop_process', () => {
    expect(summarizeTool(view('read_process_output', { id: 'proc-29' }))).toBe(
      '读取进程输出 · proc-29',
    )
    expect(summarizeTool(view('stop_process', { id: 'proc-29' }))).toBe('停止进程 · proc-29')
  })

  it('labels list_processes', () => {
    expect(summarizeTool(view('list_processes', {}))).toBe('列出长驻进程')
  })
})
