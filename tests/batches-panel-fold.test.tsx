import { renderToStaticMarkup } from 'react-dom/server'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { setLocale } from '../src/renderer/src/i18n'
import {
  BATCH_PANEL_FOLD_INITIAL,
  BatchesPanel,
  foldBatchPanel,
} from '../src/renderer/src/components/BatchesPanel'

/**
 * 分批任务面板什么时候展开。
 *
 * 用户报过两次「没有分批任务，面板却默认打开」：一次是计划被清空后 kept open，
 * 一次是从有计划的会话切到没计划的会话（React 复用组件实例，展开状态被带过去）。
 * 这里把折叠规则钉成一张表，再加一条「刚挂载时是收起的」渲染断言。
 */

setLocale('zh-CN')

afterAll(() => {
  setLocale('zh-CN')
})

describe('foldBatchPanel', () => {
  it('首次读到没有批次时保持收起', () => {
    expect(foldBatchPanel(BATCH_PANEL_FOLD_INITIAL, 0)).toEqual(BATCH_PANEL_FOLD_INITIAL)
  })

  it('读到真有批次时自动展开一次', () => {
    expect(foldBatchPanel(BATCH_PANEL_FOLD_INITIAL, 4)).toEqual({
      open: true,
      hadItems: true,
      autoOpened: true,
    })
  })

  it('用户手动收起后再收到进度广播，不抢回来', () => {
    const opened = foldBatchPanel(BATCH_PANEL_FOLD_INITIAL, 4)
    const closedByUser = { ...opened, open: false }
    expect(foldBatchPanel(closedByUser, 4)).toEqual(closedByUser)
    expect(foldBatchPanel(closedByUser, 5)).toEqual(closedByUser)
  })

  it('计划被清空后收起，并把自动展开还回去', () => {
    const opened = foldBatchPanel(BATCH_PANEL_FOLD_INITIAL, 4)
    const empty = foldBatchPanel(opened, 0)
    expect(empty.open).toBe(false)
    // 同一会话里再建一份计划，仍然会自动展开一次。
    expect(foldBatchPanel(empty, 3).open).toBe(true)
  })

  it('用户自己展开空态面板时不被同一条空计划收起', () => {
    const openedEmpty = { ...BATCH_PANEL_FOLD_INITIAL, open: true }
    expect(foldBatchPanel(openedEmpty, 0)).toEqual(openedEmpty)
  })
})

describe('BatchesPanel 初始渲染', () => {
  it('没有读到计划时渲染成收起状态', () => {
    const html = renderToStaticMarkup(
      <BatchesPanel sessionId="s1" autoStartHint={false} onNotice={vi.fn()} />,
    )
    const details = /<details[^>]*>/.exec(html)?.[0] ?? ''
    expect(details).toContain('batches-panel')
    expect(details).not.toContain('open')
    expect(html).toContain('还没有分批计划')
  })
})
