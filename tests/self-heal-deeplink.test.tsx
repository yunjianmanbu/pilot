import './locale-zh.mjs'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { EvolutionHub, type EvolutionTab } from '../src/renderer/src/components/EvolutionHub'
import { noticeTargetLabel } from '../src/renderer/src/components/NotificationCenter'

/**
 * 自愈提案不再弹框，唯一的入口变成「设置 → 进化 → 自愈记录」页签，
 * 靠铃铛里那条通知把人带过去。这里盯住深链的两端：
 * 1. 通知目标有自己的名字（不是笼统的「打开设置」）；
 * 2. 进化页能在首帧就停在指定页签，且认不出的页签会回落到第一个。
 */
const tabs: EvolutionTab[] = [
  { id: 'profile', label: '自我进化', content: <p>画像内容</p> },
  { id: 'self-heal', label: '自愈记录', content: <p>自愈内容</p> },
]

describe('自愈通知的深链', () => {
  it('通知目标有专门的名字，且与「打开设置」区分开', () => {
    expect(noticeTargetLabel({ kind: 'self-heal' })).toBe('打开自愈记录')
    expect(noticeTargetLabel({ kind: 'self-heal' })).not.toBe(
      noticeTargetLabel({ kind: 'settings' }),
    )
  })

  it('指定页签时首帧就渲染该页签的内容', () => {
    const html = renderToStaticMarkup(<EvolutionHub tabs={tabs} initialTab="self-heal" />)
    expect(html).toContain('自愈内容')
    expect(html).not.toContain('画像内容')
    expect(html).toContain('aria-selected="true"')
  })

  it('不指定或认不出页签时停在第一个', () => {
    const plain = renderToStaticMarkup(<EvolutionHub tabs={tabs} />)
    expect(plain).toContain('画像内容')
    const unknown = renderToStaticMarkup(<EvolutionHub tabs={tabs} initialTab="nope" />)
    expect(unknown).toContain('画像内容')
  })
})
