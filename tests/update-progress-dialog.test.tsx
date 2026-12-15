import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { setLocale } from '../src/renderer/src/i18n'
import {
  UpdateProgressDialog,
  updateProgressPhase,
} from '../src/renderer/src/components/UpdateProgressDialog'
import type { UpdateState } from '../src/shared/types'

// 断言钉的是中文原文，先把语言固定住。
setLocale('zh-CN')

function state(overrides: Partial<UpdateState> = {}): UpdateState {
  return {
    status: 'downloading',
    currentVersion: '2.3.2',
    channel: 'production',
    release: {
      version: '2.4.0',
      url: 'https://download.medpilot.cc/pilot/Pilot-2.4.0-x64-setup.exe',
      size: 120 * 1024 * 1024,
      sha256: 'b'.repeat(64),
      notes: '',
    },
    progress: 0.25,
    transferred: 30 * 1024 * 1024,
    total: 120 * 1024 * 1024,
    message: '',
    checkedAt: '2026-12-11T02:00:00.000Z',
    canInstall: false,
    elevationRequired: false,
    relocatingToUserDir: false,
    ...overrides,
  } as UpdateState
}

function render(
  update: UpdateState,
  quiet = false,
  attention: { phase: 'downloading' | 'installing'; at: number } | null = null,
): string {
  return renderToStaticMarkup(
    <UpdateProgressDialog update={update} quiet={quiet} attention={attention} />,
  )
}

/**
 * 弹框只覆盖两段：下载（有百分比）与安装（静默安装器，只能给遮罩）。
 * 其余状态一个像素都不该挡在界面上。
 */
describe('update progress dialog', () => {
  it('maps only downloading and installing to a dialog phase', () => {
    expect(updateProgressPhase(state({ status: 'downloading' }))).toBe('downloading')
    expect(updateProgressPhase(state({ status: 'installing' }))).toBe('installing')
    for (const status of ['idle', 'checking', 'up-to-date', 'available', 'ready', 'error'] as const) {
      expect(updateProgressPhase(state({ status }))).toBe('none')
      expect(render(state({ status }))).toBe('')
    }
  })

  it('shows the install overlay even when the update panel is open', () => {
    const html = render(state({ status: 'installing' }), true)
    expect(html).toContain('正在安装更新')
    expect(html).toContain('v2.3.2')
    expect(html).toContain('v2.4.0')
    // 安装阶段不给退路：窗口本来就要关，关闭按钮会让人以为能取消。
    expect(html).not.toContain('后台继续')
    expect(html).toContain('请不要手动结束安装程序')
    expect(html).toContain('update-dialog-track indeterminate')
  })

  it('does not pop up the download dialog inside the first 350ms', () => {
    // 开发版取本机构建只有几百毫秒，静态渲染（未跑定时器）必须是空的。
    expect(render(state())).toBe('')
  })

  it('brings the download dialog back when the window close was refused', () => {
    // 用户可能已经点过「后台继续」把弹框收起来了，又去关窗口；这时必须重新拿出来。
    const html = render(state(), false, { phase: 'downloading', at: 1 })
    expect(html).toContain('正在下载更新')
    expect(html).toContain('窗口在升级完成前不会关闭')
    // 仍然给出路：后台继续会把弹框收进顶栏，下载不中断。
    expect(html).toContain('后台继续')
  })

  it('wins over the update panel so the refusal is always explained', () => {
    const html = render(state(), true, { phase: 'downloading', at: 1 })
    expect(html).toContain('窗口在升级完成前不会关闭')
  })

  it('ignores a reminder that belongs to a different phase', () => {
    // 安装阶段的提醒落到已回到「待安装」的界面上（状态刚变），不该凭空构出一个弹框。
    expect(render(state({ status: 'ready' }), false, { phase: 'installing', at: 1 })).toBe('')
  })
})
