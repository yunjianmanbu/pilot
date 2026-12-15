import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { setLocale } from '../src/renderer/src/i18n'
import { TurnBatches } from '../src/renderer/src/components/chat/batches'
import type { BatchItem, BatchPlan, BatchStatus } from '../src/shared/types'

// 断言的是中文源文案，先把 locale 钉住。
setLocale('zh-CN')

function plan(statuses: BatchStatus[]): BatchPlan {
  const items: BatchItem[] = statuses.map((status, index) => ({
    id: `b-${index + 1}`,
    index: index + 1,
    title: `第 ${index + 1} 批页面`,
    content: `生成第 ${index + 1} 批页面`,
    status,
  }))
  return { id: 'plan-1', createdAt: '2026-01-01T00:00:00.000Z', autoAdvance: true, items }
}

function render(statuses: BatchStatus[]): string {
  return renderToStaticMarkup(<TurnBatches plan={plan(statuses)} />)
}

/**
 * 分批快照与「本轮计划」同一位置、同一外框，所以这组用例只锁两件事：
 * 折叠行说清「停在哪」，列表里每一批都带状态。
 */
describe('TurnBatches 分批快照', () => {
  it('有失败批次时点名第几批失败，并画成可折叠的详情', () => {
    const html = render(['done', 'failed', 'pending'])
    expect(html).toContain('本轮分批')
    expect(html).toContain('第 2 批失败，链已停下')
    expect(html).toContain('<details class="turn-plan turn-batches"')
    // 折叠行上的 x/N 只数已收尾的批（done + skipped），失败与待跑不算。
    expect(html).toContain('1/3')
  })

  it('链停住但还有没跑的批次：说明还剩几批，逐批状态都在列表里', () => {
    const html = render(['done', 'pending', 'pending'])
    expect(html).toContain('分批链已停下，还有 2 批没跑')
    for (const title of ['第 1 批页面', '第 2 批页面', '第 3 批页面']) {
      expect(html).toContain(title)
    }
    expect(html).toContain('待跑')
  })

  it('全部收尾时写「分批全部结束」，跳过也计入进度', () => {
    const html = render(['done', 'skipped'])
    expect(html).toContain('分批全部结束')
    expect(html).toContain('2/2')
    expect(html).toContain('已跳过')
  })
})
