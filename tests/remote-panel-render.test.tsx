import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { setLocale } from '../src/renderer/src/i18n'
import { RemotePilotsPanel } from '../src/renderer/src/components/RemotePilotsPanel'
import type {
  RemoteHostView,
  RemoteSessionSummary,
  SessionSummary,
} from '../src/shared/types'

// 断言写的是中文文案，先把语言钉死，避免别的用例切过语言后串味。
setLocale('zh-CN')

function host(overrides: Partial<RemoteHostView> = {}): RemoteHostView {
  return {
    id: 'host-1',
    deviceId: 'device-1',
    deviceName: '办公室 Mac',
    relayHost: 'wss://relay.example.com:8443',
    addedAt: '2026-11-01T00:00:00.000Z',
    state: 'online',
    kind: 'desktop',
    ...overrides,
  }
}

function summary(overrides: Partial<RemoteSessionSummary> = {}): RemoteSessionSummary {
  return {
    id: 'session-1',
    title: '修一下登录页',
    workspacePath: '/home/me/project',
    workspaceName: 'project',
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: new Date().toISOString(),
    running: false,
    paused: false,
    canContinue: false,
    ...overrides,
  } as SessionSummary as RemoteSessionSummary
}

function renderPanel(
  hosts: RemoteHostView[],
  sessions: Record<string, RemoteSessionSummary[]> = {},
  busyId: string | null = null,
): string {
  return renderToStaticMarkup(
    <RemotePilotsPanel
      hosts={hosts}
      sessions={sessions}
      busyId={busyId}
      onPair={() => {}}
      onRefresh={() => {}}
      onConnect={() => {}}
      onDisconnect={() => {}}
      onRemove={() => {}}
      onSetReverse={() => {}}
      onOpenSshTerminal={() => {}}
      onSelectSession={() => {}}
    />,
  )
}

describe('RemotePilotsPanel：远程 Pilot 管理面板', () => {
  it('没有接入任何机器时给出空态与「接入远程电脑」入口', () => {
    const html = renderPanel([])
    expect(html).toContain('远程 Pilot 管理')
    expect(html).toContain('还没有接入远程 Pilot')
    expect(html).toContain('接入远程电脑')
    // 空态下不渲染卡片网格，避免出现一层没有内容的列表头。
    expect(html).not.toContain('plugins-grid')
  })

  it('在线机器列出状态、反控状态、会话入口与断开/反控按钮', () => {
    const html = renderPanel(
      [host({ reverse: true, connectedAt: '2026-11-01T01:00:00.000Z' })],
      { 'host-1': [summary()] },
    )
    expect(html).toContain('办公室 Mac')
    expect(html).toContain('plugins-card')
    expect(html).toContain('已连接')
    expect(html).toContain('已允许反控')
    expect(html).toContain('断开连接')
    expect(html).toContain('关闭反控')
    // 会话入口：点一下进远程会话。
    expect(html).toContain('修一下登录页')
    // 对端地址与设备标识都直接写出来，配置面板不靠右键菜单才看得到。
    expect(html).toContain('wss://relay.example.com:8443')
    expect(html).toContain('device-1')
  })

  it('会话入口用换行标签列，长标题带 title 悬浮看全名', () => {
    const longTitle =
      '我就是想实现前台接洗美单，然后美容师可以确认，便于对账，可以吗'
    const list = Array.from({ length: 7 }, (_, index) =>
      summary({
        id: `session-${index}`,
        title: index === 0 ? longTitle : `会话 ${index}`,
      }),
    )
    const html = renderPanel([host()], { 'host-1': list })
    expect(html).toContain('plugins-sessions-list')
    // 最多列出 6 条，第 7 条不渲染。
    expect(html).toContain('会话 5')
    expect(html).not.toContain('会话 6')
    // 长标题保留完整 title，文字本体包在省略 span 里。
    expect(html).toContain(`title="${longTitle}"`)
    expect(html).toContain('<span class="plugins-session-title">')
  })

  it('离线机器只给「连接」，反控开关置灰并说明原因', () => {
    const html = renderPanel([host({ state: 'idle', reverse: false })])
    expect(html).toContain('未连接')
    expect(html).toContain('反控关闭')
    // 反控按钮离线不可点，title 说明为什么要先连接。
    expect(html).toContain('先连上这台机器再切换反控开关')
    expect(html).toMatch(/disabled=""[^>]*title="先连上这台机器再切换反控开关"/)
  })

  it('连接中的机器显示处理中并禁用操作按钮', () => {
    const html = renderPanel([host({ state: 'connecting' })], {}, 'host-1')
    expect(html).toContain('连接中')
    expect(html).toContain('处理中…')
  })

  it('每台机器都有「打开 SSH 终端」按钮，离线时禁用并提示先连接', () => {
    const online = renderPanel([host({ state: 'online' })], {}, null)
    expect(online).toContain('打开 SSH 终端')
    expect(online).toContain('在系统终端里 ssh 到这台机器')
    const offline = renderPanel([host({ state: 'idle' })], {}, null)
    expect(offline).toContain('先连上这台机器再打开 SSH 终端')
    expect(offline).toMatch(/disabled=""[^>]*title="先连上这台机器再打开 SSH 终端"/)
  })
})
