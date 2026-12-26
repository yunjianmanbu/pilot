import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { setLocale } from '../src/renderer/src/i18n'
import { Composer } from '../src/renderer/src/components/chat/composer'
import {
  COMPOSER_PANELS_KEY,
  persistComposerPanels,
  readComposerPanels,
  type ComposerPanelStorage,
} from '../src/renderer/src/components/chat/composer-state'
import type { Session } from '../src/shared/types'

/**
 * 输入框上方的两块面板（待办 / 定时任务）由输入框下方的两颗圆点控制显隐。
 *
 * 钉住三件事：
 * 1. 默认开启——面板是入口不是噪声，第一次打开就藏起来，用户不会知道待办和
 *    定时任务在这儿；
 * 2. 选择落盘并在「重启」后回显——换一个全新的模块实例读同一个存储，等价冷启动；
 * 3. 关掉后面板整块不渲染，而圆点自己还在（否则关掉就再也打不开）。
 */

setLocale('zh-CN')

/** 只实现 getItem/setItem 的最小存储；raw 供断言写进去的原始字节。 */
function memoryStorage(seed: Record<string, string> = {}): ComposerPanelStorage & {
  raw: Map<string, string>
} {
  const raw = new Map<string, string>(Object.entries(seed))
  return {
    raw,
    getItem: (key) => raw.get(key) ?? null,
    setItem: (key, value) => {
      raw.set(key, value)
    },
  }
}

function composer(
  panels: { todos: boolean; schedule: boolean; batches: boolean },
  extra: {
    uiMode?: 'daily' | 'pro'
    contextUsage?: { tokens: number; messages: number } | null
    session?: Record<string, unknown>
    running?: boolean
    planSettled?: boolean
  } = {},
): string {
  const session = { id: 's1', todos: [], ...(extra.session ?? {}) } as unknown as Session
  const noop = vi.fn()
  return renderToStaticMarkup(
    <Composer
      session={session}
      workspaces={[]}
      running={extra.running ?? false}
      planSettled={extra.planSettled ?? true}
      hasKey
      hideKeyWarning
      uiMode={extra.uiMode ?? 'pro'}
      contextUsage={extra.contextUsage ?? null}
      panels={panels}
      onTogglePanel={noop}
      composerSeed={null}
      onSend={noop}
      onStop={noop}
      onPause={noop}
      onOpenSettings={noop}
      onAddTodo={async () => undefined}
      onUpdateTodo={async () => undefined}
      onRemoveTodo={async () => undefined}
      onSendTodo={async () => undefined}
      onSendAllTodos={async () => undefined}
      onClearSentTodos={async () => undefined}
      onScheduleTodo={noop}
      onSetTodoPriority={async () => undefined}
      scheduleSeed={null}
      onScheduleSeedUsed={noop}
      onConvertTodoToSchedule={async () => null}
      onConvertScheduleToTodo={async () => undefined}
      onNotice={noop}
    />,
  )
}

describe('composer panel visibility', () => {
  it('all panels are on when nothing was ever stored', () => {
    expect(readComposerPanels(null)).toEqual({ todos: true, schedule: true, batches: true })
    // 空存储（首次打开）也必须按开启处理。
    expect(readComposerPanels(memoryStorage())).toEqual({
      todos: true,
      schedule: true,
      batches: true,
    })
  })

  it('a closed panel is written as raw JSON and comes back after a restart', () => {
    const storage = memoryStorage()
    persistComposerPanels({ todos: false, schedule: true, batches: true }, storage)
    // 先断言真的写进了存储里的原始字符串，不是只改了内存里的对象。
    expect(storage.raw.get(COMPOSER_PANELS_KEY)).toBe(
      '{"todos":false,"schedule":true,"batches":true}',
    )

    // 换一个全新的存储包装读同一份底层数据 = 冷启动后重新读一遍。
    const restarted = memoryStorage(Object.fromEntries(storage.raw))
    expect(readComposerPanels(restarted)).toEqual({
      todos: false,
      schedule: true,
      batches: true,
    })
  })

  it('only an explicit false closes a panel', () => {
    const on = { todos: true, schedule: true, batches: true }
    const cases: Array<[string, { todos: boolean; schedule: boolean; batches: boolean }]> = [
      ['not json at all', on],
      ['"false"', on],
      ['{"todos":"false","schedule":"no"}', on],
      ['{"todos":0}', on],
      ['{"todos":false}', { ...on, todos: false }],
      // 老数据（只存过 todos/schedule 两个键）里没有 batches，按开处理。
      ['{}', on],
    ]
    for (const [raw, expected] of cases) {
      expect(readComposerPanels(memoryStorage({ [COMPOSER_PANELS_KEY]: raw })), raw).toEqual(
        expected,
      )
    }
  })

  it('a storage that throws does not hide the panels', () => {
    const throwing: ComposerPanelStorage = {
      getItem() {
        throw new Error('quota denied')
      },
      setItem() {
        throw new Error('quota denied')
      },
    }
    expect(readComposerPanels(throwing)).toEqual({ todos: true, schedule: true, batches: true })
  })

  it('renders all panels and their dots when they are on', () => {
    const html = composer({ todos: true, schedule: true, batches: true })
    expect(html).toContain('todo-panel')
    expect(html).toContain('aria-pressed="true"')
    // 圆点带着「点了会发生什么」的名字，读屏用户才知道它们是开关。
    expect(html).toContain('title="隐藏待办面板"')
    expect(html).toContain('title="隐藏定时任务面板"')
    expect(html).toContain('title="隐藏分批任务面板"')
    // 分批面板跟着创建它的那条指令走：这一轮没有建过分批计划时整块不渲染，
    // 连「还没有分批计划」的空占位也不留。
    expect(html).not.toContain('batches-panel')
    expect(html).not.toContain('还没有分批计划')
  })

  it('hides the batches panel but keeps its dot when it is off', () => {
    const html = composer({ todos: true, schedule: true, batches: false })
    expect(html).not.toContain('batches-panel')
    expect(html).toContain('title="显示分批任务面板"')
  })

  it('labels each toggle with its panel title and sits after the attach buttons', () => {
    const html = composer({ todos: true, schedule: true, batches: true })
    // 只有两颗小圆点时没人知道它们管什么，标题文字必须跟着渲染。
    expect(html).toContain('待办</button>')
    expect(html).toContain('定时任务</button>')
    // 位置：排在附件 / 投递方式一排的末尾，不再顶在输入栏最左边。
    const attach = html.indexOf('composer-attach')
    const dots = html.indexOf('composer-panel-dots')
    expect(attach).toBeGreaterThan(-1)
    expect(dots).toBeGreaterThan(attach)
  })

  it('hides the panels but keeps the dots once they are off', () => {
    const html = composer({ todos: false, schedule: false })
    expect(html).not.toContain('todo-panel')
    expect(html).toContain('composer-panel-dot')
    expect(html).toContain('aria-pressed="false"')
    expect(html).toContain('title="显示待办面板"')
    expect(html).toContain('title="显示定时任务面板"')
  })

  it('日常模式不挂上下文用量那一串，专业模式才显示', () => {
    // 那一串是运行细节，普通用户看不懂也不会用；切到专业就回来。
    const usage = { tokens: 12345, messages: 7 }
    const daily = composer({ todos: true, schedule: true }, { uiMode: 'daily', contextUsage: usage })
    expect(daily).not.toContain('context-tokens')
    const pro = composer({ todos: true, schedule: true }, { uiMode: 'pro', contextUsage: usage })
    expect(pro).toContain('context-tokens')
    // 零用量两边都不挂：没对话时多一行「≈ 0 tokens」只是噪声。
    const zero = composer({ todos: true, schedule: true }, { uiMode: 'pro', contextUsage: { tokens: 0, messages: 0 } })
    expect(zero).not.toContain('context-tokens')
  })

  it('no longer prints the approval / project-instruction status line', () => {
    // 那一行（「全部自动 · 本地工作区」「项目指令 · AGENTS.md」）整个去掉了：
    // 审批模式在顶栏和审批卡上都能看到，再挂一行只是占掉输入框正上方一条。
    const html = composer({ todos: true, schedule: true, batches: true })
    expect(html).not.toContain('本地工作区')
    expect(html).not.toContain('项目指令')
    expect(html).not.toContain('composer-hint')
  })
})

describe('composer panel stack compaction', () => {
  const pendingTodo = { id: 't1', text: '下一步', status: 'pending' as const }

  it('静止时四块并排成一条，待发送的待办仍以计数留在条里', () => {
    const html = composer(
      { todos: true, schedule: true, batches: true },
      { session: { todos: [pendingTodo] } },
    )
    expect(html).toContain('data-compact="1"')
    expect(html).toContain('class="todo-count"')
    expect(html).toContain('1 项待发')
  })

  it('会话正在跑时不并排，回到纵向看进度', () => {
    const html = composer(
      { todos: true, schedule: true, batches: true },
      { session: { todos: [pendingTodo] }, running: true },
    )
    expect(html).not.toContain('data-compact')
  })

  it('计划还有未完成项时不并排，结束后回到并排并留下进度', () => {
    const plan = {
      goal: '把四块面板收成一条',
      updatedAt: '2026-01-01T00:00:00.000Z',
      items: [{ id: 'p1', text: '改条件', status: 'in_progress' }],
    }
    const active = composer(
      { todos: true, schedule: true, batches: true },
      { session: { todos: [], plan }, planSettled: false },
    )
    expect(active).not.toContain('data-compact')

    const done = composer(
      { todos: true, schedule: true, batches: true },
      {
        session: {
          todos: [],
          plan: { ...plan, items: [{ id: 'p1', text: '改条件', status: 'done' }] },
        },
        planSettled: true,
      },
    )
    expect(done).toContain('data-compact="1"')
    expect(done).toContain('plan-progress')
    expect(done).toContain('1/1')
  })
})
