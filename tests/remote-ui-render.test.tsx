import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { setLocale } from '../src/renderer/src/i18n'
import { RemoteHostsGroup } from '../src/renderer/src/components/RemoteHostsGroup'
import { RemoteChatView } from '../src/renderer/src/components/RemoteChatView'
import { RemotePairDialog } from '../src/renderer/src/components/RemotePairDialog'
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
    // 设备行不再是一张卡片组，而是本地段头那一行；卡片只留给工作区组。
    expect(html).toContain('session-group remote-host')
    expect(html).toContain('local-section-head remote-host-head')
    expect(html).toContain('class="local-section-toggle"')
    expect(html).toContain('办公室 Mac')
    // 连上时组头不再多写「已连接」：本地工作区分组这里只有一个计数，多一个字
    // 就把设备名挤窄一截。在线状态由绿点与计数表达。
    expect(html).toContain('remote-dot is-online')
    expect(html).not.toContain('remote-group-state')
    // 会话行标出「这条在哪执行」，这是方案 A 的核心可见性。
    expect(html).toContain('session-badge remote')
    expect(html).toContain('修一下登录页')
    // 组头只留一个操作按钮，和本地工作区分组的「＋」同形同位；
    // 连接/断开在这里，「移除这台电脑」移到组头右键菜单。
    expect(html).toContain('remote-group-toggle')
    expect(html).not.toContain('remote-group-remove')
  })

  it('设备行下面直接排工作区组，不再套一层 .session-group-items', () => {
    // 这一层是「和本地分组样式一致」的根：`.session-group-items` 自带
    // 9px margin + 13px padding + 左边框，设备组里再套一层，工作区组头就比本地
    // 多缩进 22px、会话行多缩进 44px；用户看到的「分组不清晰」正是这两级缩进叠起来。
    const html = renderGroup(
      [host()],
      {
        'host-1': [
          summary({ id: 's-1', workspacePath: '/home/me/project' }),
          summary({ id: 's-2', workspacePath: '/home/me/site', title: '官网文案' }),
        ],
      },
    )
    expect(html).toContain('remote-host-body"><div class="session-group remote-workspace-group')
    // 两个工作区各一个缩进容器，设备层不再贡献第三个。
    expect(html.match(/session-group-items/g)).toHaveLength(2)
    expect(html.match(/session-group remote-workspace-group/g)).toHaveLength(2)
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
    expect(html).toContain('remote-workspace-group is-current')
    expect(html).toContain('session-item is-active')
  })
})

describe('RemotePairDialog：三个方向的入口都在同一个弹框里', () => {
  const html = renderToStaticMarkup(
    <RemotePairDialog
      open
      busy={false}
      error=""
      onClose={() => {}}
      onSubmit={() => {}}
      onSubmitCode={() => {}}
      onEnrollInvite={() => Promise.reject(new Error('unused'))}
      onEnrollPending={() => Promise.resolve(null)}
      onEnrollDecide={() => Promise.resolve(null)}
      onEnrollSelf={() => Promise.reject(new Error('unused'))}
      onEnrollSelfCancel={() => Promise.resolve(false)}
    />,
  )

  it('「让对方控制本机」是客户端自己的入口，不是只能用在命令行节点上', () => {
    expect(html).toContain('让对方控制本机')
    // 三个页签缺一不可：接别人、登记命令行节点、把本机交出去。
    expect(html).toContain('粘接入码')
    expect(html).toContain('命令行节点')
    expect(html).toContain('remote-pair-tabs')
  })

  it('唯一码直连是第四个页签：没有接入码时凭 9 位唯一码 + 动态密码也能接入', () => {
    expect(html).toContain('唯一码直连')
    // 默认停在粘接入码那页，唯一码输入框只在切到该页签后才出现。
    expect(html).not.toContain('9 位唯一码')
  })

  it('默认停在粘接入码那一页，不会把本机误交给对方', () => {
    expect(html).toContain('粘贴到下面，然后在对方电脑上确认这次接入。')
  })
})

describe('RemoteChatView：设备的身份信息在顶栏与正文底部', () => {
  it('正文不再自带身份条，身份由本机那条顶栏承担；底部仍声明执行位置', () => {
    const html = renderToStaticMarkup(
      <RemoteChatView host={host()} sessionId="session-1" onError={() => {}} />,
    )
    // 顶栏只有本机那一条（App.tsx 里的 .topbar），会话区不能再来一行。
    expect(html).not.toContain('remote-identity')
    expect(html).toContain('办公室 Mac')
    expect(html).toContain('wss://relay.example.com:8443')
    // 底部再声明一次执行位置，滚动到末尾也不会误当成本机结果。
    expect(html).toContain('任务在 办公室 Mac（wss://relay.example.com:8443）上执行，本机只显示结果。')
  })

  it('没连上时输入框禁用并说明原因', () => {
    const html = renderToStaticMarkup(
      <RemoteChatView
        host={host({ state: 'error', error: '中继超时' })}
        sessionId="session-1"
        onError={() => {}}
      />,
    )
    expect(html).toContain('中继超时')
    expect(html).toContain('连接断开后不能发送消息')
    expect(html).toContain('disabled')
  })
})
