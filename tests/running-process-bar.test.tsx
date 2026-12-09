import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { readStylesSource } from './helpers/styles-source'
import { RunningProcessBar, orderProcessesForSession, scopeProcessesToWorkspace } from '../src/renderer/src/components/RunningProcessBar'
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
  it('keeps other sessions of the same workspace on the bar and puts the current session first', () => {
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

/**
 * 进程条的工作区边界。
 *
 * 曾经是「全部进程都显示，本会话排前面」，于是两个工作区同时开着时，A 的会话
 * 顶部会列着 B 的 dev server，关掉它等于打断另一边的活。这几条锁住新口径：
 * 同一工作区的会话共享，跨工作区看不见。
 */
describe('process bar scope', () => {
  const sessions = [
    { id: 'a1', workspacePath: 'E:/work/alpha' },
    { id: 'a2', workspacePath: 'E:/work/alpha/' },
    { id: 'b1', workspacePath: 'E:/work/beta' },
    // 任务目录会话：自己一个 TASK 目录，但归主工作区。
    { id: 'a-task', workspacePath: 'E:/work/alpha/TASK-1', parentWorkspacePath: 'E:/work/alpha' },
  ]

  it('shares one workspace between its sessions, and hides other workspaces', () => {
    const alpha = process({ processId: 'proc-a', sessionId: 'a1' })
    const beta = process({ processId: 'proc-b', sessionId: 'b1' })
    const visible = scopeProcessesToWorkspace([alpha, beta], sessions, 'E:/work/alpha', 'a2')
    expect(visible.map((entry) => entry.processId)).toEqual(['proc-a'])
    // 反过来：在 beta 的会话里只看得到 beta 的进程。
    expect(scopeProcessesToWorkspace([alpha, beta], sessions, 'E:/work/beta', 'b1')).toEqual([beta])
  })

  it('counts a TASK folder session as its parent workspace, on both sides', () => {
    const task = process({ processId: 'proc-task', sessionId: 'a-task' })
    // 任务目录会话的进程出现在主工作区的会话顶部。
    expect(scopeProcessesToWorkspace([task], sessions, 'E:/work/alpha', 'a1')).toEqual([task])
    // 反过来也成立：盯着那个 TASK 会话时，主工作区的进程同样在。
    const alpha = process({ processId: 'proc-a', sessionId: 'a1' })
    expect(scopeProcessesToWorkspace([task, alpha], sessions, 'E:/work/alpha/TASK-1', 'a-task')).toEqual([
      task,
      alpha,
    ])
  })

  it('keeps processes whose session is gone visible instead of dropping them', () => {
    // 会话被删而进程还活着：查不到归属时宁可显示，也不要让它从界面上消失。
    const orphan = process({ processId: 'proc-orphan', sessionId: 'deleted-session' })
    expect(scopeProcessesToWorkspace([orphan], sessions, 'E:/work/alpha', 'a1')).toEqual([orphan])
  })

  it('does not filter when there is no workspace context yet', () => {
    const alpha = process({ processId: 'proc-a', sessionId: 'a1' })
    const beta = process({ processId: 'proc-b', sessionId: 'b1' })
    // 首屏还没拿到会话/工作区时不能闪成空白。
    expect(scopeProcessesToWorkspace([alpha, beta], [], null, null)).toEqual([alpha, beta])
  })

  it('renders only the current workspace on the bar, even with another workspace running', () => {
    // 用户看到的那一行：两个工作区各有一个 dev server，在 alpha 的会话里只能看到 alpha 的。
    const alpha = process({ processId: 'proc-a', label: 'alpha server', sessionId: 'a1' })
    const beta = process({ processId: 'proc-b', label: 'beta server', sessionId: 'b1' })
    const visible = orderProcessesForSession(
      scopeProcessesToWorkspace([alpha, beta], sessions, 'E:/work/alpha', 'a2'),
      'a2',
    )
    const markup = renderToStaticMarkup(<RunningProcessBar processes={visible} onClose={() => {}} />)
    expect(markup).toContain('alpha server')
    expect(markup).not.toContain('beta server')
    // 计数也跟着变：不能写「2」而只列一条。
    expect(markup).toContain('running-process-count')
    expect(markup).toContain('>1<')
  })
})

/**
 * 展开收起与详情入口。
 * 仓库没有 jsdom，所以这里只做静态渲染断言；点标题收起、点芯片开弹层这两段
 * 交互由真实客户端实例人工看一遍，样式则用 CSS 文本锁住——上一版的 bug 正是
 * 类名写了但 `process-detail-*` 一条样式也没有。
 */
describe('process bar expand/collapse and details', () => {
  it('collapses to a single scrollable row by default', () => {
    const markup = renderToStaticMarkup(
      <RunningProcessBar processes={[process(), process({ processId: 'proc-2' })]} onClose={() => {}} />,
    )
    // 标题是一个开关，不是一个装饰性标签。
    expect(markup).toContain('running-process-bar-title')
    expect(markup).toContain('aria-expanded="false"')
    expect(markup).toContain('展开进程列表')
    // 常态就是那一行：芯片一直在，不在收起时消失，也不换行。
    expect(markup).toContain('running-process-row')
    expect(markup).toContain('running-process-list')
    expect(markup.match(/running-process-chip-main/g) ?? []).toHaveLength(2)
    expect(markup).toContain('running-process-chevron')
    // 收起态不渲染下拉面板：它是要用户点出来的。
    expect(markup).not.toContain('running-process-panel')
  })

  it('opens a downward preview panel with command, cwd and status', () => {
    const markup = renderToStaticMarkup(
      <RunningProcessBar
        processes={[process(), process({ processId: 'proc-2', label: 'watcher', ready: false })]}
        defaultOpen
        onClose={() => {}}
      />,
    )
    expect(markup).toContain('aria-expanded="true"')
    // 未就绪的那条在面板里显示为「运行中」，已就绪的显示「已就绪」。
    expect(markup).toContain('运行中 · PID 4242')
    expect(markup.match(/running-process-panel-row/g) ?? []).toHaveLength(2)
    // 面板要能一眼看清「跑的什么命令、在哪个目录、什么状态」。
    expect(markup).toContain('node server.js')
    expect(markup).toContain('E:/work/demo')
    expect(markup).toContain('已就绪')
    expect(markup).toContain('running-process-panel-cwd')
    // 面板里每行也各自能关，不要求先回到芯片行。
    expect(markup.match(/running-process-panel-close/g) ?? []).toHaveLength(2)
  })

  it('puts a details button on each chip, separate from the close button', () => {
    const markup = renderToStaticMarkup(
      <RunningProcessBar
        processes={[process(), process({ processId: 'proc-2', label: 'watcher' })]}
        onClose={() => {}}
      />,
    )
    // 点整块打开详情，关闭键单独留在右端：两个动作不能压成一个。
    expect(markup.match(/running-process-chip-main/g) ?? []).toHaveLength(2)
    expect(markup.match(/running-process-close/g) ?? []).toHaveLength(2)
    expect(markup).toContain('查看 dev server 的详情')
    expect(markup).toContain('查看 watcher 的详情')
  })

  it('keeps the count visible so a one-line bar still says something is running', () => {
    const markup = renderToStaticMarkup(
      <RunningProcessBar
        processes={[process(), process({ processId: 'proc-2' })]}
        onClose={() => {}}
      />,
    )
    expect(markup).toContain('running-process-count')
    expect(markup).toContain('>2<')
  })
})

describe('process bar styles', () => {
  it('pins the bar outside the scrolling transcript', () => {
    // 进程条在 `.messages-scroll` 之外：正文滚走时它还在，否则用户找不到关闭入口。
    expect(CSS).toContain('.running-process-bar')
    expect(CSS).toMatch(/\.running-process-close:disabled/)
    expect(CSS).toMatch(/\.running-process-dot\.live/)
  })

  it('styles the collapse chevron and the details dialog', () => {
    // 类名在组件里出现、样式表里没有，界面上就是「点了没反应」：下面几条锁住它。
    expect(CSS).toMatch(/\.running-process-chevron\.is-open/)
    expect(CSS).toMatch(/\.running-process-chip-main:focus-visible/)
    for (const className of [
      '.process-detail-modal',
      '.process-detail-facts',
      '.process-detail-output',
      '.process-detail-copy',
      '.process-detail-error',
      '.process-detail-foot',
    ]) {
      expect(CSS).toContain(className)
    }
  })

  it('keeps the row single-line and floats the panel below it', () => {
    // 两件容易改错的事：芯片行必须横向滚动而不是换行；面板必须脱离布局流，
    // 展开时正文不能被挤短（那正是这一版要修掉的形态）。
    expect(CSS).toMatch(/\.running-process-list \{[^}]*overflow-x: auto/)
    expect(CSS).toMatch(/\.running-process-list \{[^}]*flex-wrap: nowrap/)
    expect(CSS).toMatch(/\.running-process-bar \{[^}]*flex-direction: column/)
    expect(CSS).toMatch(/\.running-process-panel \{[^}]*position: absolute/)
    expect(CSS).toMatch(/\.running-process-panel \{[^}]*max-height/)
  })
})
