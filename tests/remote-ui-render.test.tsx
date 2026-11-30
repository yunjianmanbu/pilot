import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { setLocale } from '../src/renderer/src/i18n'
import { RemoteHostsGroup } from '../src/renderer/src/components/RemoteHostsGroup'
import { RemoteChatView } from '../src/renderer/src/components/RemoteChatView'
import type { RemoteHostView, SessionSummary } from '../src/shared/types'

// 断言里写的是中文文案，先把语言钉死，免得别的用例切换后串味。
setLocale('zh-CN')

function host(overrides: Partial<RemoteHostView> = {}): RemoteHostView {
  return {
    id: 'host-1',
    deviceId: 'device-1',
    deviceName: '办公室 Mac',
    relayHost: 'wss://relay.example.com:8443',
    addedAt: '2026-11-01T00:00:00.000Z',
    state: 'online',
    ...overrides,
  }
}

function summary(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: 'session-1',
    title: '修一下登录页',
    workspacePath: '/home/me/project',
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: new Date().toISOString(),
    running: false,
    paused: false,
    canContinue: false,
    ...overrides,
  } as SessionSummary
}

function renderGroup(
  hosts: RemoteHostView[],
  sessions: Record<string, SessionSummary[]> = {},
  active: { hostId: string; sessionId: string } | null = null,
): string {
  return renderToStaticMarkup(
    <RemoteHostsGroup
      hosts={hosts}
      sessions={sessions}
      active={active}
      busyId={null}
      forceExpand={false}
      onPair={() => {}}
      onConnect={() => {}}
      onDisconnect={() => {}}
      onRemove={() => {}}
      onSelectSession={() => {}}
    />,
  )
}

describe('RemoteHostsGroup：侧栏里的远程执行机分组', () => {
  it('已连接的机器按工作区分组的样式列出会话，并带 remote 徽标', () => {
    const html = renderGroup([host()], { 'host-1': [summary()] })
    // 组头沿用本地工作区的类名，两边间距与 hover 才一致。
    expect(html).toContain('session-group remote-group')
    expect(html).toContain('办公室 Mac')
    expect(html).toContain('已连接')
    // 会话行标出「这条在哪执行」，这是方案 A 的核心可见性。
    expect(html).toContain('session-badge remote')
    expect(html).toContain('修一下登录页')
    // 组头有连接/断开与移除两个操作。
    expect(html).toContain('remote-group-toggle')
    expect(html).toContain('remote-group-remove')
  })

  it('未连接时只给占位说明，不显示对方的会话列表', () => {
    const html = renderGroup([host({ state: 'idle' })], { 'host-1': [summary()] })
    expect(html).toContain('未连接')
    expect(html).toContain('连上后才会显示对方的会话')
    expect(html).not.toContain('session-badge remote')
  })

  it('连接失败时把原因写在组里，而不是只留一个红点', () => {
    const html = renderGroup([host({ state: 'error', error: '中继拒绝了这次连接' })])
    expect(html).toContain('remote-group-error')
    expect(html).toContain('中继拒绝了这次连接')
  })

  it('正在看的远程会话在侧栏里保持选中态', () => {
    const html = renderGroup([host()], { 'host-1': [summary()] }, {
      hostId: 'host-1',
      sessionId: 'session-1',
    })
    expect(html).toContain('remote-group is-current')
    expect(html).toContain('session-item is-active')
  })
})

describe('RemoteChatView：远程会话的机器身份条', () => {
  it('身份条全程给出设备名、中继地址与连接状态', () => {
    const html = renderToStaticMarkup(
      <RemoteChatView
        host={host()}
        sessionId="session-1"
        title="修一下登录页"
        onBack={() => {}}
        onDisconnect={() => {}}
        onError={() => {}}
      />,
    )
    expect(html).toContain('remote-identity')
    expect(html).toContain('办公室 Mac')
    expect(html).toContain('wss://relay.example.com:8443')
    expect(html).toContain('已连接')
    // 底部再声明一次执行位置，滚动到末尾也不会误当成本机结果。
    expect(html).toContain('任务在 办公室 Mac（wss://relay.example.com:8443）上执行，本机只显示结果。')
    expect(html).toContain('本机会话')
  })

  it('没连上时输入框禁用并说明原因', () => {
    const html = renderToStaticMarkup(
      <RemoteChatView
        host={host({ state: 'error', error: '中继超时' })}
        sessionId="session-1"
        title=""
        onBack={() => {}}
        onDisconnect={() => {}}
        onError={() => {}}
      />,
    )
    expect(html).toContain('中继超时')
    expect(html).toContain('连接断开后不能发送消息')
    expect(html).toContain('disabled')
  })
})
