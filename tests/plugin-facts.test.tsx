import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { setLocale } from '../src/renderer/src/i18n'
import { PluginFacts, triggerLabel } from '../src/renderer/src/components/PluginFacts'
import {
  TunnelStatusView,
  normalizeTunnelStatus,
} from '../src/renderer/src/components/TunnelStatusPanel'
import type { PluginRecordView } from '../src/shared/types'

// The assertions pin the Chinese source copy; navigator.language is en-US on
// the Linux CI runner, so pin the effective locale before rendering.
setLocale('zh-CN')

/**
 * The installed-plugin card is the only place a user can see what a plugin
 * exposes before enabling it. These tests render it directly: driving the whole
 * `PluginsPanel` would need IPC, and the thing under test is the fact block.
 */

function record(partial: Partial<PluginRecordView>): PluginRecordView {
  return {
    id: 'worklog',
    name: '工作日志',
    version: 1,
    description: '',
    dir: '/ws/.pilot/plugins/worklog',
    entry: 'index.mjs',
    permissions: ['entries:read'],
    roles: [],
    routes: [{ method: 'POST', path: 'log', auth: 'required', permission: null, description: '' }],
    tools: [
      { name: 'log', description: '', risk: 'write', route: 'log', method: 'POST' },
      { name: 'recent', description: '', risk: 'read', route: 'recent', method: 'POST' },
    ],
    settings: [],
    triggers: [],
    providesSession: false,
    enabled: true,
    granted: ['entries:read'],
    signature: null,
    error: null,
    ...partial,
  }
}

describe('plugin card facts', () => {
  it('lists tools with their risk so a write tool is visible before enabling', () => {
    const html = renderToStaticMarkup(PluginFacts({ plugin: record({}) }))
    expect(html).toContain('智能体工具')
    expect(html).toContain('log（write）')
    expect(html).toContain('recent（read）')
    expect(html).toContain('POST log')
    expect(html).toContain('entries:read')
  })

  it('says 无 when a plugin exposes nothing', () => {
    const html = renderToStaticMarkup(
      PluginFacts({ plugin: record({ tools: [], routes: [], permissions: [] }) }),
    )
    expect(html).toContain('无')
    expect(html).not.toContain('触发器')
  })

  it('renders a schedule trigger as a sentence, not a code', () => {
    const daily = renderToStaticMarkup(
      PluginFacts({
        plugin: record({ triggers: [{ event: 'schedule', everyMinutes: null, timeOfDay: '18:00' }] }),
      }),
    )
    expect(daily).toContain('触发器')
    expect(daily).toContain('18:00')

    expect(triggerLabel({ event: 'schedule', everyMinutes: 30, timeOfDay: null })).toContain('30')
    expect(triggerLabel({ event: 'run.completed', everyMinutes: null, timeOfDay: null })).toBeTruthy()
    expect(
      triggerLabel({ event: 'session.created', everyMinutes: null, timeOfDay: null }),
    ).toBeTruthy()
  })

  it('renders tunnel ports with their approval state so 待授权 is visible before it works', () => {
    const status = normalizeTunnelStatus({
      configured: true,
      running: true,
      relayUrl: 'wss://relay.example/connector',
      deviceName: '家里的电脑',
      clientId: 'dev-1',
      errors: [],
      channels: [
        { key: 'default', scope: 'default', state: 'connected', lastError: null, ports: [21081], activeStreams: 1 },
        { key: 'dedicated-21082', scope: 'dedicated', state: 'reconnecting', lastError: null, ports: [21082], activeStreams: 0 },
      ],
      ports: [
        { publicPort: 21081, localHost: '127.0.0.1', localPort: 3000, mode: 'default', state: 'pending', note: '', channel: 'default' },
        { publicPort: 21082, localHost: '192.168.1.10', localPort: 3389, mode: 'dedicated', state: 'approved', note: '', channel: 'dedicated-21082' },
      ],
      updatedAt: 1,
    })
    const html = renderToStaticMarkup(TunnelStatusView({ status }))
    expect(html).toContain('穿透状态')
    expect(html).toContain('已连上中继器')
    expect(html).toContain('默认通道')
    expect(html).toContain('独立通道')
    expect(html).toContain('21081 → 127.0.0.1:3000')
    expect(html).toContain('待授权')
    expect(html).toContain('已授权')
    expect(html).toContain('/console')
  })

  it('treats the plugin channel state ready as connected instead of 未启动', () => {
    const status = normalizeTunnelStatus({
      configured: true,
      running: true,
      relayUrl: 'wss://pilot.medpilot.cc/tunnel',
      deviceName: '本机win11',
      clientId: 'dev-1',
      errors: [],
      channels: [{ key: 'default', scope: 'default', state: 'ready', lastError: null, ports: [21081], activeStreams: 0 }],
      ports: [
        { publicPort: 21081, localHost: '127.0.0.1', localPort: 80, mode: 'default', state: 'approved', note: '', channel: 'default' },
      ],
      updatedAt: 1,
    })
    const html = renderToStaticMarkup(TunnelStatusView({ status }))
    expect(html).toContain('已连上中继器')
    expect(html).not.toContain('未连上中继器')
    expect(html).not.toContain('未启动')
  })

  it('surfaces tunnel plugin errors instead of an empty panel', () => {
    const status = normalizeTunnelStatus({
      configured: false,
      running: false,
      relayUrl: null,
      deviceName: '',
      clientId: '',
      errors: ['还没有填写中继器地址', '还没有填写端口映射'],
      ports: [],
      channels: [],
      updatedAt: 1,
    })
    const html = renderToStaticMarkup(TunnelStatusView({ status }))
    expect(html).toContain('未连上中继器')
    expect(html).toContain('还没有填写中继器地址')
    expect(html).not.toContain('待授权')
  })
})
