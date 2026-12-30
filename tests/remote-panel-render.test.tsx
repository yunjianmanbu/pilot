import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { setLocale } from '../src/renderer/src/i18n'
import { RemotePilotsPanel } from '../src/renderer/src/components/RemotePilotsPanel'
import type {
  CompanionPhone,
  RemoteHostView,
  RemoteReversePeer,
  RemoteSessionSummary,
  RemoteSshFix,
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
  sshNotice: {
    hostId: string
    level: 'info' | 'error'
    text: string
    fix?: RemoteSshFix | null
  } | null = null,
  reversePeers: RemoteReversePeer[] = [],
  phones: CompanionPhone[] = [],
  /** 产品化版不传 onOpenDesktop（App.tsx 只在开发版传），用来验远程桌面入口收起。 */
  desktop = true,
): string {
  return renderToStaticMarkup(
    <RemotePilotsPanel
      hosts={hosts}
      reversePeers={reversePeers}
      phones={phones}
      sessions={sessions}
      busyId={busyId}
      onPair={() => {}}
      onRefresh={() => {}}
      onConnect={() => {}}
      onDisconnect={() => {}}
      onRemove={() => {}}
      onSetReverse={() => {}}
      onOpenSshTerminal={() => {}}
      {...(desktop ? { onOpenDesktop: () => {} } : {})}
      onRename={async () => true}
      sshNotice={sshNotice}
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
    expect(online).toContain('在本机内嵌终端里 ssh 到这台机器')
    const offline = renderPanel([host({ state: 'idle' })], {}, null)
    expect(offline).toContain('先连上这台机器再打开 SSH 终端')
    expect(offline).toMatch(/disabled=""[^>]*title="先连上这台机器再打开 SSH 终端"/)
  })

  it('每台机器都有「远程桌面」按钮，离线时禁用并提示先连接', () => {
    const online = renderPanel([host({ state: 'online' })], {}, null)
    expect(online).toContain('远程桌面')
    expect(online).toContain('经已建立的连接看对端屏幕并操作它')
    const offline = renderPanel([host({ state: 'idle' })], {}, null)
    expect(offline).toContain('先连上这台机器再打开远程桌面')
    expect(offline).toMatch(/disabled=""[^>]*title="先连上这台机器再打开远程桌面"/)
  })

  it('没给 onOpenDesktop 时整条「远程桌面」入口不渲染（产品化版用这个收起入口）', () => {
    const html = renderPanel([host({ state: 'online' })], {}, null, null, [], [], false)
    expect(html).not.toContain('远程桌面')
    // 其它操作不受影响，列表照常出来。
    expect(html).toContain('打开 SSH 终端')
    expect(html).toContain('断开连接')
  })

  it('每台机器都能改名：标题旁有铅笔按钮，离线时也可用', () => {
    const offline = renderPanel([host({ state: 'idle' })], {}, null)
    expect(offline).toContain('plugins-card-rename-btn')
    expect(offline).toContain('aria-label="修改远程连接名称"')
    expect(offline).toContain('title="修改远程连接显示的名称"')
  })

  it('卡片标题显示服务层给的名称（改过名就是别名）', () => {
    const html = renderPanel([host({ deviceName: '研发机 2 号' })])
    expect(html).toContain('<h3>研发机 2 号')
  })

  it('点击「打开 SSH 终端」的结果直接显示在对应卡片的提示里', () => {
    const ok = renderPanel([host()], {}, null, {
      hostId: 'host-1',
      level: 'info',
      text: '已在新终端里打开 SSH：user@192.168.0.112',
    })
    expect(ok).toContain('plugins-ssh-notice')
    expect(ok).toContain('已在新终端里打开 SSH：user@192.168.0.112')
    const failed = renderPanel([host()], {}, null, {
      hostId: 'host-1',
      level: 'error',
      text: '打开 SSH 终端失败：没装 sshd',
    })
    expect(failed).toContain('打开 SSH 终端失败：没装 sshd')
    expect(failed).not.toContain('plugins-ssh-notice')
  })

  it('别的机器上的 SSH 提示不串到这张卡片', () => {
    const html = renderPanel([host({ id: 'host-2', deviceName: '另一台' })], {}, null, {
      hostId: 'host-1',
      level: 'error',
      text: '打开 SSH 终端失败：没装 sshd',
    })
    expect(html).not.toContain('打开 SSH 终端失败：没装 sshd')
  })

  it('别的 Pilot 打开反控后，本机面板列出它（在线标已连接）', () => {
    const peer: RemoteReversePeer = {
      phoneId: 'peer-1',
      name: '楼上的 Windows',
      online: true,
      pairedAt: new Date(Date.now() - 60_000).toISOString(),
      lastSeen: new Date().toISOString(),
    }
    const html = renderPanel([], {}, null, null, [peer])
    expect(html).toContain('已允许反控本机的 Pilot')
    expect(html).toContain('楼上的 Windows')
    expect(html).toContain('已连接')
    expect(html).toContain('反控对端')
    expect(html).toContain('peer-1')
    // 反向对端没有连出去的主机那套按钮：不能出现「打开 SSH 终端」/「移除」。
    expect(html).not.toContain('打开 SSH 终端')
  })

  it('反向对端离线时标未连接', () => {
    const peer: RemoteReversePeer = {
      phoneId: 'peer-2',
      name: '楼下笔记本',
      online: false,
      pairedAt: new Date().toISOString(),
      lastSeen: null,
    }
    const html = renderPanel([], {}, null, null, [peer])
    expect(html).toContain('楼下笔记本')
    expect(html).toContain('未连接')
  })

  it('没有反向对端时不渲染这一节', () => {
    const html = renderPanel([host()])
    expect(html).not.toContain('已允许反控本机的 Pilot')
  })

  it('对方没开 SSH 且对端支持远程打开设置页时，提示旁出现「打开设置页」按钮', () => {
    const html = renderPanel([host({ state: 'online' })], {}, null, {
      hostId: 'host-1',
      level: 'error',
      text: '打开 SSH 终端失败：22 端口没有 sshd',
      fix: {
        kind: 'open-ssh-settings',
        label: '在对方 Mac 上打开「共享」设置页',
        platform: 'darwin',
      },
    })
    expect(html).toContain('打开 SSH 终端失败：22 端口没有 sshd')
    expect(html).toContain('plugins-ssh-fix-button')
    expect(html).toContain('在对方 Mac 上打开「共享」设置页')
  })

  it('没有修复动作（旧版对端或 Linux）时不渲染按钮', () => {
    const html = renderPanel([host({ state: 'online' })], {}, null, {
      hostId: 'host-1',
      level: 'error',
      text: '打开 SSH 终端失败：没装 sshd',
      fix: null,
    })
    expect(html).not.toContain('plugins-ssh-fix-button')
  })

  it('有远程主机时渲染多 Pilot 拓扑图，空态时不渲染', () => {
    const withHosts = renderPanel([host({ reverse: true })], {}, null, null, [
      {
        phoneId: 'phone-1',
        name: '家里笔记本',
        online: true,
        pairedAt: '2026-11-01T00:00:00.000Z',
        lastSeen: null,
      },
    ])
    expect(withHosts).toContain('多 Pilot 拓扑图')
    expect(withHosts).toContain('topo-canvas')
    expect(withHosts).toContain('办公室 Mac')
    expect(withHosts).toContain('家里笔记本')

    const empty = renderPanel([])
    expect(empty).not.toContain('多 Pilot 拓扑图')
  })

  it('连了移动端时拓扑图也渲染，手机节点带平台信息', () => {
    const withPhone = renderPanel([], {}, null, null, [], [
      {
        phoneId: 'phone-1',
        name: '我的手机',
        platform: 'android',
        online: true,
        pairedAt: '2026-11-01T00:00:00.000Z',
        lastSeen: null,
      },
    ])
    expect(withPhone).toContain('多 Pilot 拓扑图')
    expect(withPhone).toContain('我的手机')
    expect(withPhone).toContain('移动端')
    expect(withPhone).toContain('android')
  })
})
