/**
 * 侧栏工作区段的「锁定展开」判据回归。
 *
 * 事故：点某一档筛选后 Sidebar 的 forceExpanded 把本地段头与每个工作区组头都
 * disabled，用户反馈「左侧工作区条点击无法收拢」。只有搜索词与按工作区筛选才该锁展开。
 */
import { describe, expect, it } from 'vitest'
import { localSectionLockedOpen } from '../src/renderer/src/sidebar-groups'

describe('侧栏折叠锁定只跟搜索词和工作区筛选走', () => {
  it('无搜索、无工作区筛选时不锁', () => {
    expect(localSectionLockedOpen('', '')).toBe(false)
    expect(localSectionLockedOpen('', '   ')).toBe(false)
  })

  it('搜索词或按工作区筛选时锁住展开，命中结果必须可见', () => {
    expect(localSectionLockedOpen('', 'needle')).toBe(true)
    expect(localSectionLockedOpen('E:\\code\\demo', '')).toBe(true)
  })
})
