import './locale-zh.mjs'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import {
  ProcessBox,
  filterProcessParts,
  processFilterChips,
} from '../src/renderer/src/components/ProcessBox'
import type { ProcessPart, ToolView, UIMessage } from '../src/renderer/src/ui'

/**
 * 执行过程框的类型筛选。
 *
 * 一轮跑上十几步以后，工具卡、思考行、说明行混在一条时间线上，想回看「这次到底
 * 改了哪些文件」只能自己往下翻。筛选条把这一轮出现过的类型列出来并带条数，点一类
 * 只看这一类；这里锁三件事：只列出现过的类型、计数与顺序固定、筛选不改写时间线。
 */
type ProcessMessage = Extract<UIMessage, { kind: 'process' }>

function tool(id: string, name: string): ToolView {
  return { id, name, args: {}, risk: 'read', status: 'ok' }
}

const PARTS: ProcessPart[] = [
  { kind: 'reasoning', key: 'r1', text: '先看目录' },
  { kind: 'tool', key: 't1', toolId: 't1' },
  { kind: 'tool', key: 't2', toolId: 't2' },
  { kind: 'note', key: 'n1', text: '开始修改' },
  { kind: 'tool', key: 't3', toolId: 't3' },
]

const TOOLS: ToolView[] = [tool('t1', 'read_file'), tool('t2', 'run_shell'), tool('t3', 'write_file')]

const PROCESS: ProcessMessage = {
  kind: 'process',
  id: 'p1',
  runId: 'run-1',
  text: [],
  reasoning: [],
  tools: TOOLS,
  parts: PARTS,
}

describe('processFilterChips', () => {
  it('lists only the kinds that actually occurred, with their counts', () => {
    expect(processFilterChips(PARTS, TOOLS)).toEqual([
      { key: 'reasoning', count: 1 },
      { key: 'note', count: 1 },
      { key: 'exec', count: 1 },
      { key: 'write', count: 1 },
      { key: 'read', count: 1 },
    ])
  })

  it('keeps a stable order when one kind repeats', () => {
    const parts: ProcessPart[] = [
      { kind: 'tool', key: 'a', toolId: 'a' },
      { kind: 'tool', key: 'b', toolId: 'b' },
      { kind: 'tool', key: 'c', toolId: 'c' },
    ]
    const tools = [tool('a', 'run_shell'), tool('b', 'run_shell'), tool('c', 'read_file')]
    // TOOL_KINDS 的顺序是 exec 在 read 之前：计数为 2 的 exec 排前面。
    expect(processFilterChips(parts, tools)).toEqual([
      { key: 'exec', count: 2 },
      { key: 'read', count: 1 },
    ])
  })

  it('drops a step whose tool card is missing instead of counting it', () => {
    const parts: ProcessPart[] = [{ kind: 'tool', key: 'ghost', toolId: 'ghost' }]
    expect(processFilterChips(parts, TOOLS)).toEqual([])
  })

  it('folds an unknown tool name into the fallback kind', () => {
    const parts: ProcessPart[] = [{ kind: 'tool', key: 'x', toolId: 'x' }]
    expect(processFilterChips(parts, [tool('x', 'some_future_tool')])).toEqual([
      { key: 'tool', count: 1 },
    ])
  })
})

describe('filterProcessParts', () => {
  it('keeps only the chosen kind and leaves the timeline order alone', () => {
    expect(filterProcessParts(PARTS, TOOLS, 'exec').map((part) => part.key)).toEqual(['t2'])
    expect(filterProcessParts(PARTS, TOOLS, 'reasoning').map((part) => part.key)).toEqual(['r1'])
    expect(filterProcessParts(PARTS, TOOLS, 'note').map((part) => part.key)).toEqual(['n1'])
  })

  it('returns the same list for "all" without copying it', () => {
    expect(filterProcessParts(PARTS, TOOLS, 'all')).toBe(PARTS)
  })
})

describe('ProcessBox filter row', () => {
  it('stays out of the collapsed box', () => {
    const html = renderToStaticMarkup(<ProcessBox process={PROCESS} />)
    expect(html).not.toContain('process-filters')
  })

  it('appears once expanded, with counts and the active "all" chip', () => {
    const html = renderToStaticMarkup(<ProcessBox process={PROCESS} initialExpanded showReasoning />)
    expect(html).toContain('process-filters')
    expect(html).toContain('按类型筛选')
    // 「全部」带总条数，默认就选中它。
    expect(html).toContain('process-filter-all on')
    expect(html).toMatch(/process-filter-count">5</)
    // 三类工具与两种非工具步骤都在。
    expect(html).toMatch(/>命令<span/)
    expect(html).toMatch(/>写入<span/)
    expect(html).toMatch(/>读取<span/)
    expect(html).toMatch(/>思考<span/)
    expect(html).toMatch(/>说明<span/)
  })

  it('leaves the thinking chip out while the showReasoning setting is off', () => {
    // 默认关：思考行不展示，筛选条也就不该有一个永远筛出空白的「思考」类。
    const html = renderToStaticMarkup(<ProcessBox process={PROCESS} initialExpanded />)
    expect(html).toContain('process-filters')
    expect(html).not.toMatch(/>思考<span/)
    expect(html).toMatch(/process-filter-count">4</)
    expect(html).toMatch(/>说明<span/)
  })

  it('skips the row when a run only has one kind of step', () => {
    const process: ProcessMessage = {
      ...PROCESS,
      parts: [
        { kind: 'tool', key: 't1', toolId: 't1' },
        { kind: 'tool', key: 't1b', toolId: 't1b' },
      ],
      tools: [tool('t1', 'read_file'), tool('t1b', 'read_file')],
    }
    const html = renderToStaticMarkup(<ProcessBox process={process} initialExpanded />)
    expect(html).not.toContain('process-filters')
  })
})
