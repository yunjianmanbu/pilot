import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { setLocale } from '../src/renderer/src/i18n'
import { UpdatePanel } from '../src/renderer/src/components/UpdatePanel'
import type { UpdateState } from '../src/shared/types'

// 断言钉的是中文原文，先把语言固定住。
setLocale('zh-CN')

function state(overrides: Partial<UpdateState> = {}): UpdateState {
  return {
    status: 'ready',
    currentVersion: '1.8.9',
    channel: 'production',
    release: {
      version: '1.9.0',
      url: 'https://download.medpilot.cc/pilot/Pilot-1.9.0-x64-setup.exe',
      size: 90 * 1024 * 1024,
      sha256: 'a'.repeat(64),
      notes: '',
    },
    progress: 1,
    transferred: 90 * 1024 * 1024,
    total: 90 * 1024 * 1024,
    message: '',
    checkedAt: '2026-12-03T02:00:00.000Z',
    canInstall: true,
    elevationRequired: false,
    relocatingToUserDir: false,
    ...overrides,
  } as UpdateState
}

function render(update: UpdateState, running = 0): string {
  return renderToStaticMarkup(
    <UpdatePanel
      update={update}
      running={running}
      onClose={() => {}}
      onCheckUpdate={() => {}}
      onDownloadUpdate={() => {}}
      onInstallUpdate={() => {}}
      onInstallUpdateWhenIdle={() => {}}
      onCancelIdleInstall={() => {}}
    />,
  )
}

/**
 * 「空闲时重启」的三个界面状态，缺哪个用户都会卡住：
 * 空闲时是原来的「安装并重启」；有任务时换成「空闲时重启」；排定之后变成「取消」。
 */
describe('UpdatePanel idle restart', () => {
  it('offers the plain install button while nothing is running', () => {
    const html = render(state(), 0)
    expect(html).toContain('重启并安装')
    expect(html).not.toContain('空闲时重启')
  })

  it('swaps to the idle button and explains why when a task is running', () => {
    const html = render(state({ activeRuns: 2 }), 0)
    expect(html).toContain('空闲时重启')
    expect(html).toContain('个任务执行中')
  })

  it('shows the queue as queued, with a cancel entry', () => {
    const html = render(state({ activeRuns: 2, installWhenIdle: true }), 0)
    expect(html).toContain('已排定空闲重启')
    expect(html).toContain('取消空闲重启')
  })

  it('trusts the main process count over the sidebar count', () => {
    // 侧边栏只数当前工作区：它说 2 个在跑，但主进程说全局 0 个，就该给立即安装。
    const html = render(state({ activeRuns: 0 }), 2)
    expect(html).toContain('重启并安装')
    expect(html).not.toContain('空闲时重启')
    // 反过来：侧边栏没看到，别的工件区在跑，也不能直接装。
    expect(render(state({ activeRuns: 3 }), 0)).toContain('空闲时重启')
  })
})
