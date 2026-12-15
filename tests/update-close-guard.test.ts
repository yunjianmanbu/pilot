import { describe, expect, it } from 'vitest'
import { upgradeBlocksClose, upgradePhaseOf } from '../src/main/update/close-guard'
import type { UpdateStatus } from '../src/shared/types'

/**
 * 关窗拦截只在「有进度可看」的两段生效。放开会退回到「一关窗口弹框就跟着没了」，
 * 收紧则会把检查更新、下载完成待安装这些普通状态也变成关不掉窗口。
 */
describe('upgrade close guard', () => {
  it('blocks closing while downloading or installing', () => {
    expect(upgradePhaseOf('downloading')).toBe('downloading')
    expect(upgradePhaseOf('installing')).toBe('installing')
    expect(upgradeBlocksClose('downloading')).toBe(true)
    expect(upgradeBlocksClose('installing')).toBe(true)
  })

  it('lets every other status close normally', () => {
    const open: UpdateStatus[] = [
      'disabled',
      'idle',
      'checking',
      'up-to-date',
      'available',
      'ready',
      'error',
    ]
    for (const status of open) {
      expect(upgradePhaseOf(status)).toBeNull()
      expect(upgradeBlocksClose(status)).toBe(false)
    }
  })

  it('treats a missing updater as "not upgrading"', () => {
    expect(upgradePhaseOf(undefined)).toBeNull()
    expect(upgradePhaseOf(null)).toBeNull()
    expect(upgradeBlocksClose(undefined)).toBe(false)
  })
})
