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

  it('keeps that skeleton for a remote row and adds the badge plus workspace name', () => {
    const html = renderRow(
      <SessionRow
        session={remote()}
        active={false}
        remote
        workspaceName="pilot-link"
        onSelect={() => undefined}
      />,
    )
    expect(html).toContain('session-item is-remote')
    expect(html).toContain('class="session-main"')
    expect(html).toContain('class="session-title"')
    expect(html).toContain('class="session-meta"')
    expect(html).toContain('class="session-time"')
    expect(html).toContain('session-badge remote')
    expect(html).toContain('class="session-workspace"')
    expect(html).toContain('pilot-link')
  })

  it('never shows the remote badge without a workspace name', () => {
    // 工作区名缺失时列一行空壳也算「有工作区」，测试直接把缺口摆出来：
    // 远程行必须给 workspaceName，否则这一行只剩设备名，看不出属于哪个项目。
    const html = renderRow(
      <SessionRow session={remote()} active={false} remote onSelect={() => undefined} />,
    )
    expect(html).not.toContain('class="session-workspace"')
  })
})

describe('remote hosts group reuses the local workspace group', () => {
  const hosts = [host()]

  function renderGroup(
    sessions: Record<string, RemoteSessionSummary[]>,
    overrides: Partial<RemoteHostView> = {},
  ): string {
    return renderToStaticMarkup(
      <RemoteHostsGroup
        hosts={[host(overrides)]}
        sessions={sessions}
        active={null}
        busyId={null}
        forceExpand
        onPair={() => undefined}
        onConnect={() => undefined}
        onDisconnect={() => undefined}
        onRemove={() => undefined}
        onSelectSession={() => undefined}
      />,
    )
  }

  it('wraps the device in the same session-group structure as a local workspace', () => {
    const html = renderGroup({ 'host-1': [remote()] })
    expect(html).toContain('session-group remote-group')
    expect(html).toContain('class="session-group-header"')
    expect(html).toContain('class="session-group-head"')
    expect(html).toContain('class="session-group-name"')
    expect(html).toContain('class="session-group-items"')
    expect(html).toContain('legion-r7000')
  })

  it('gives every remote session row its workspace name from the peer snapshot', () => {
    const html = renderGroup({
      'host-1': [
        remote({ id: 'r-1', workspaceName: 'pilot-link' }),
        remote({ id: 'r-2', workspaceName: 'pilot', title: '桌面端排障' }),
      ],
    })
    expect(html.match(/class="session-workspace"/g)).toHaveLength(2)
    expect(html).toContain('pilot-link')
    expect(html).toContain('桌面端排障')
    expect(html.match(/session-item is-remote/g)).toHaveLength(2)
  })

  it('keeps the group header when the peer is offline and shows no session rows', () => {
    const html = renderGroup({}, { state: 'idle' })
    expect(html).toContain('class="session-group-head"')
    expect(html).not.toContain('session-item')
    expect(html).toContain('未连接')
  })
})
