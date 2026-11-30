import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { readStylesSource } from './helpers/styles-source'
import { RunningProcessBar, orderProcessesForSession } from '../src/renderer/src/components/RunningProcessBar'
import type { RunningProcessSummary } from '../src/shared/types'

/**
 * 聊天区上方的进程条。
 *
 * 它存在是因为一个真实事故：智能体启动的 dev server 以前挂在「一轮对话」上，
 * run 一结束就被清掉，用户看到的是「程序莫名其妙没了」。现在进程跟着 Pilot
 * 活，界面必须能回答两件事——还有哪些在跑、怎么关掉它——所以这里锁住：
 * 空列表不占位；每条都显示能认出来的名字与 pid；关闭按钮对每个进程都可点。
 */
const CSS = readStylesSource()

function process(overrides: Partial<RunningProcessSummary> = {}): RunningProcessSummary {
  return {
    processId: 'proc-1',
    label: 'dev server',
    command: 'node',
    args: ['server.js'],
    cwd: 'E:/work/demo',
    pid: 4242,
    sessionId: 'session-a',
    runId: 'run-1',
    startedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
    ready: true,
    running: true,
    exitCode: null,
    ...overrides,
  }
}

describe('RunningProcessBar', () => {
  it('renders nothing when the session has no live process', () => {
    expect(renderToStaticMarkup(<RunningProcessBar processes={[]} onClose={() => {}} />)).toBe('')
  })

  it('shows the label, pid and a close button per process', () => {
    const markup = renderToStaticMarkup(
      <RunningProcessBar
        processes={[process(), process({ processId: 'proc-2', label: 'watcher', pid: 4243, ready: false })]}
        closing={null}
        onClose={() => {}}
      />,
    )
    expect(markup).toContain('dev server')
    expect(markup).toContain('watcher')
    expect(markup).toContain('PID 4242')
    expect(markup).toContain('PID 4243')
    // 每个进程一个关闭按钮，不能把两个进程压成一个开关。
    expect(markup.match(/running-process-close/g) ?? []).toHaveLength(2)
    // 未就绪的进程用虚线区分：它可能还在编译，用户不该以为它在服务。
    expect(markup).toContain('running-process-chip pending')
  })

  it('disables only the button of the process being closed', () => {
    const markup = renderToStaticMarkup(
      <RunningProcessBar
        processes={[process(), process({ processId: 'proc-2', label: 'watcher' })]}
        closing="proc-1"
        onClose={() => {}}
      />,
    )
    expect(markup.match(/disabled=""/g) ?? []).toHaveLength(1)
  })
  it('keeps other sessions on the bar and puts the current session first', () => {
    // 切到另一个会话不能让之前启动的进程从界面上消失（那看起来像被关了），
    // 但当前会话的那几条要排在前面，因为它们最可能是用户又要关的。
    const mine = process({ processId: 'proc-2', label: 'mine', sessionId: 'session-b' })
    const other = process({ processId: 'proc-1', label: 'other', sessionId: 'session-a' })
    const ordered = orderProcessesForSession([other, mine], 'session-b')
    expect(ordered.map((entry) => entry.processId)).toEqual(['proc-2', 'proc-1'])
    // 没有会话上下文时原样返回，顺序不变。
    expect(orderProcessesForSession([other, mine], null)).toEqual([other, mine])
  })
})

describe('process bar styles', () => {
  it('pins the bar outside the scrolling transcript', () => {
    // 进程条在 `.messages-scroll` 之外：正文滚走时它还在，否则用户找不到关闭入口。
    expect(CSS).toContain('.running-process-bar')
    expect(CSS).toMatch(/\.running-process-close:disabled/)
    expect(CSS).toMatch(/\.running-process-dot\.live/)
  })
})
