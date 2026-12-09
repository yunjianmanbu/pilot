import { renderToStaticMarkup } from 'react-dom/server'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { setLocale } from '../src/renderer/src/i18n'
import { Composer } from '../src/renderer/src/components/chat/composer'
import type { Session } from '../src/shared/types'

/**
 * 输入框下方那一段上下文用量（专业模式下才显示）。
 *
 * 钉住两件事：
 * 1. 只显示缩写数字（`上下文 ≈ 1.2k`），不再把 `tokens` 这个单位词铺在输入栏上——
 *    那一排本来就挤，单位由悬停说明承担；
 * 2. 中英文两种语言都不出现 `tokens`。
 */

setLocale('zh-CN')

afterAll(() => {
  setLocale('zh-CN')
})

function markup(contextUsage: { tokens: number; messages: number } | null, uiMode: 'daily' | 'pro' = 'pro'): string {
  const session = { id: 's1', todos: [] } as unknown as Session
  const noop = vi.fn()
  return renderToStaticMarkup(
    <Composer
      session={session}
      workspaces={[]}
      running={false}
      planSettled
      hasKey
      hideKeyWarning
      uiMode={uiMode}
      contextUsage={contextUsage}
      panels={{ todos: true, schedule: true, batches: true }}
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

/** 取出 `.context-tokens` 的可见文本与 title，避免把类名 `context-tokens` 当成文案。 */
function contextLabel(html: string): { text: string; title: string } {
  const match = /<span class="context-tokens" title="([^"]*)">([^<]*)<\/span>/.exec(html)
  if (!match) return { text: '', title: '' }
  return { text: match[2], title: match[1] }
}

describe('composer context usage label', () => {
  it('shows the abbreviated count without the word "tokens" in Chinese', () => {
    const label = contextLabel(markup({ tokens: 1234, messages: 3 }))
    expect(label.text).toBe('上下文 ≈ 1.2k')
    expect(label.text).not.toContain('tokens')
    expect(label.title).not.toContain('tokens')
  })

  it('shows the abbreviated count without the word "tokens" in English', () => {
    setLocale('en')
    const label = contextLabel(markup({ tokens: 69000, messages: 12 }))
    expect(label.text).toBe('Context ≈ 69k')
    expect(label.text).not.toContain('tokens')
    expect(label.title).not.toContain('tokens')
  })

  it('stays hidden in daily mode and when the transcript is empty', () => {
    expect(markup({ tokens: 1234, messages: 3 }, 'daily')).not.toContain('context-tokens')
    expect(markup(null)).not.toContain('context-tokens')
  })
})
