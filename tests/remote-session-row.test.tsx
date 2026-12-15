import './locale-zh.mjs'
import type { ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { RemoteHostsGroup } from '../src/renderer/src/components/RemoteHostsGroup'
import { SessionRow } from '../src/renderer/src/components/SessionRow'
import type {
  RemoteHostView,
  RemoteSessionSummary,
  SessionSummary,
} from '../src/shared/types'

const NOW = new Date('2026-01-08T10:00:00.000Z').toISOString()

function summary(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: 's-1',
    title: '整理发版清单',
    workspacePath: 'E:\\code\\agent\\manbu-agent-workspace',
    createdAt: NOW,
    updatedAt: NOW,
    running: false,
    paused: false,
    canContinue: false,
    messageCount: 4,
    instructionCount: 2,
    queueCount: 0,
    todoCount: 0,
    approvalMode: 'auto',
    sessionModelId: '',
    plan: null,
    kind: 'coding',
    review: null,
    reviewReport: null,
    ...overrides,
  }
}

function remote(overrides: Partial<RemoteSessionSummary> = {}): RemoteSessionSummary {
  return {
    ...summary({ id: 'r-1', title: '远程整理发版清单' }),
    workspaceName: 'pilot-link',
    ...overrides,
  }
}

function host(overrides: Partial<RemoteHostView> = {}): RemoteHostView {
  return {
    id: 'host-1',
    deviceId: 'dev-1',
    deviceName: 'legion-r7000',
    relayHost: 'wss://relay.pilot.medpilot.cc',
    addedAt: NOW,
    state: 'online',
    kind: 'desktop',
    ...overrides,
  }
}

/** 侧栏里本地与远程共用的那一行：不给回调就只渲染 DOM。 */
function renderRow(element: ReactElement): string {
  return renderToStaticMarkup(element)
}

describe('session row shared by local and remote lists', () => {
  it('renders the same skeleton for a local row', () => {
    const html = renderRow(<SessionRow session={summary()} active={false} onSelect={() => undefined} />)
    expect(html).toContain('class="session-item"')
    expect(html).toContain('class="session-main"')
    expect(html).toContain('class="session-title"')
    expect(html).toContain('class="session-meta"')
    expect(html).toContain('class="session-time"')
    // 本地行不该出现「远程」徽标，也不该自己带工作区名：分组头已经写了。
    expect(html).not.toContain('session-badge remote')
    expect(html).not.toContain('session-workspace')
  })

  it('keeps that skeleton for a remote row and only adds the badge', () => {
    // 工作区名由组头说（机器组里面又按工作区收了一层），行内不再重复一行小字。
    const html = renderRow(
      <SessionRow session={remote()} active={false} remote onSelect={() => undefined} />,
    )
    expect(html).toContain('session-item is-remote')
    expect(html).toContain('class="session-main"')
    expect(html).toContain('class="session-title"')
    expect(html).toContain('class="session-meta"')
    expect(html).toContain('class="session-time"')
    expect(html).toContain('session-badge remote')
    expect(html).not.toContain('class="session-workspace"')
  })

  it('keeps the local skeleton when the same row is rendered without the remote flag', () => {
    const html = renderRow(
      <SessionRow session={summary()} active onSelect={() => undefined} />,
    )
    expect(html).toContain('session-item is-active')
    expect(html).not.toContain('is-remote')
  })
})

describe('remote hosts group reuses the local workspace group', () => {
  const hosts = [host()]

  function renderGroup(
    sessions: Record<string, RemoteSessionSummary[]>,
    overrides: Partial<RemoteHostView> = {},
    forceExpand = true,
  ): string {
    return renderToStaticMarkup(
      <RemoteHostsGroup
        hosts={[host(overrides)]}
        sessions={sessions}
        active={null}
        busyId={null}
        forceExpand={forceExpand}
        onPair={() => undefined}
        onConnect={() => undefined}
        onDisconnect={() => undefined}
        onRemove={() => undefined}
        onSelectSession={() => undefined}
      />,
    )
  }

  it('专员/执行中筛选下段头与组头不禁用，用户能自己收起远程分组', () => {
    // 远程机器不属于任何本地工作区，所以本地那套筛选对它没有意义。此前
    // 传的是 `forceExpanded`（含专员/执行中筛选），一进专员 tab 就把折叠
    // 按钮全部 disabled，点了没反应——用户看到的就是「远程分组收不起来」。
    const html = renderGroup({ 'host-1': [remote()] }, {}, false)
    expect(html).not.toContain('disabled')
    expect(html).toContain('aria-expanded="true"')
    expect(html).toContain('title="收起远程执行机会话"')
  })

  it('renders the device row with the local section-head, not a second card group', () => {
    const html = renderGroup({ 'host-1': [remote()] })
    // 设备是一台电脑，工作区是一个项目：只有工作区穿卡片组那套（`session-group-header`），
    // 设备行用本地段头，否则两层组头长成同一个控件，靠缩进才分得出来。
    expect(html).toContain('session-group remote-host')
    expect(html).toContain('local-section-head remote-host-head')
    expect(html).toContain('session-group remote-workspace-group')
    expect(html).toContain('class="session-group-header"')
    expect(html).toContain('class="session-group-head"')
    expect(html).toContain('legion-r7000')
  })

  it('gives every remote session row the shared skeleton, with workspaces grouped above', () => {
    const html = renderGroup({
      'host-1': [
        remote({ id: 'r-1', workspaceName: 'pilot-link', workspacePath: 'E:\\code\\pilot-link' }),
        remote({
          id: 'r-2',
          workspaceName: 'pilot',
          workspacePath: 'E:\\code\\pilot',
          title: '桌面端排障',
        }),
      ],
    })
    // 行里不再写工作区名，两个工作区各自变成一个组头。
    expect(html).not.toContain('class="session-workspace"')
    // 只有工作区组带缩进容器；设备层不再叠第二层（那会让组头多缩 22px）。
    expect(html.match(/session-group-items/g)).toHaveLength(2)
    expect(html).toContain('pilot-link')
    expect(html).toContain('桌面端排障')
    expect(html.match(/session-item is-remote/g)).toHaveLength(2)
  })

  it('puts sessions of one workspace into a single group', () => {
    const html = renderGroup({
      'host-1': [
        remote({ id: 'r-1', title: '甲', workspaceName: 'pilot', workspacePath: 'E:\\code\\pilot' }),
        remote({ id: 'r-2', title: '乙', workspaceName: 'pilot', workspacePath: 'E:\\code\\pilot' }),
      ],
    })
    // 设备行 + 一个工作区组 = 一个缩进容器、两行会话。
    expect(html.match(/session-group-items/g)).toHaveLength(1)
    expect(html.match(/session-item is-remote/g)).toHaveLength(2)
    expect(html.match(/class="session-group-head"/g)).toHaveLength(1)
  })

  it('keeps the device row when the peer is offline and shows no session rows', () => {
    const html = renderGroup({}, { state: 'idle' })
    expect(html).toContain('local-section-toggle')
    expect(html).not.toContain('session-item')
    expect(html).toContain('未连接')
  })
})
