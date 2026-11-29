import './locale-zh.mjs'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { ToolCard, ToolDetail } from '../src/renderer/src/components/ToolCard'
import { buildTranscript, type ToolView } from '../src/renderer/src/ui'
import type { StoredMessage } from '../src/shared/types'

function toolOf(messages: StoredMessage[]): ToolView {
  const block = buildTranscript(messages).find((entry) => entry.kind === 'process')
  if (!block || block.kind !== 'process') throw new Error('missing process block')
  const tool = block.tools[0]
  if (!tool) throw new Error('missing tool')
  return tool
}

function paused(callId: string): StoredMessage[] {
  return [
    {
      id: `a-${callId}`,
      role: 'assistant',
      content: '',
      createdAt: '2026-01-01T00:00:00.000Z',
      runId: 'run-1',
      toolCalls: [{ id: callId, name: 'run_shell', arguments: { command: 'pnpm build' } }],
    },
    {
      id: `t-${callId}`,
      role: 'tool',
      content: 'ERROR: Run cancelled\n\n(no output)',
      toolCallId: callId,
      name: 'run_shell',
      isError: true,
      createdAt: '2026-01-01T00:00:05.000Z',
      runId: 'run-1',
    },
  ]
}

describe('a paused tool call renders as interrupted, not as a red failure', () => {
  it('shows the interrupted label without the error style', () => {
    const html = renderToStaticMarkup(<ToolCard tool={toolOf(paused('call-paused'))} />)
    expect(html).toContain('已中断')
    expect(html).not.toContain('is-error')
  })

  it('never repeats the old raw ERROR line to the user', () => {
    const tool = toolOf(paused('call-legacy'))
    const html = renderToStaticMarkup(<ToolCard tool={tool} />)
    expect(html).not.toContain('ERROR: Run cancelled')
    expect(html).not.toContain('(no output)')
    // 旧记录没有部分输出时，详情区给一句说明，而不是原样的 ERROR 行。
    const detail = renderToStaticMarkup(<ToolDetail tool={tool} />)
    expect(detail).toContain('这一轮被暂停或停止')
    expect(detail).not.toContain('ERROR: Run cancelled')
  })
})
