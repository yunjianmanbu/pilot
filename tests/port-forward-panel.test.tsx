import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { setLocale } from '../src/renderer/src/i18n'
import {
  PortForwardPanel,
  checkPortRows,
  parsePortRows,
  publicAddress,
  serializePortRows,
} from '../src/renderer/src/components/PortForwardPanel'
import type { PluginRecordView } from '../src/shared/types'

setLocale('zh-CN')

/**
 * 内网穿透的管理页是一张多端口表。表格读写的那套纯函数必须与插件
 * `parsePortSpec` 的语法完全对齐：拆开、拼回去不能丢东西，否则用户只是点开
 * 详情页再保存，配置就被悄悄改了。
 */

function portForwardPlugin(portsText: string, https: boolean, relayUrl = 'wss://relay.example/tunnel'): PluginRecordView {
  return {
    id: 'port-forward',
    name: '内网穿透',
    version: 1,
    description: '',
    dir: '/ws/.pilot/plugins/port-forward',
    entry: 'index.mjs',
    permissions: [],
    roles: [],
    routes: [],
    tools: [],
    settings: [
      {
        key: 'relayUrl',
        label: '中继器地址',
        type: 'url',
        required: false,
        placeholder: 'wss://example.test/tunnel',
        description: '',
        value: relayUrl,
      },
      {
        key: 'accessKey',
        label: '准入码',
        type: 'password',
        required: false,
        placeholder: '',
        description: '',
        value: '',
      },
      {
        key: 'deviceName',
        label: '设备名称',
        type: 'text',
        required: false,
        placeholder: '',
        description: '',
        value: '家里的电脑',
      },
      {
        key: 'clientId',
        label: '设备标识',
        type: 'text',
        required: false,
        placeholder: '',
        description: '',
        value: 'dev-1',
      },
      {
        key: 'ports',
        label: '端口映射',
        type: 'text',
        required: false,
        placeholder: '',
        description: '',
        value: portsText,
      },
      {
        key: 'https',
        label: '开启 https',
        type: 'boolean',
        required: false,
        placeholder: '',
        description: '',
        value: https,
      },
    ],
    triggers: [],
    providesSession: false,
    enabled: true,
    granted: [],
    signature: null,
    error: null,
  }
}

describe('内网穿透端口表', () => {
  it('把 ports 文本拆成「公网端口 → 本机主机 + 本机端口」，再拼回去与原文一致', () => {
    const text = '21081=3000, 21082=192.168.1.10:3389@独立 https'
    const rows = parsePortRows(text)
    expect(rows.map((row) => [row.publicPort, row.localHost, row.localPort, row.tls, row.dedicated])).toEqual([
      ['21081', '', '3000', '', false],
      ['21082', '192.168.1.10', '3389', 'https', true],
    ])
    expect(serializePortRows(rows)).toBe(text)
  })

  it('重复的公网端口两行都标红，越界算错，只填一半算没填完，空行不算错', () => {
    const rows = parsePortRows('21081=3000, 21081=4000, 99999=1, 21083=')
    rows.push({ id: 'blank', publicPort: '', localHost: '', localPort: '', tls: '', dedicated: false })
    rows.push({ id: 'bad-host', publicPort: '21084', localHost: 'bad host', localPort: '3000', tls: '', dedicated: false })
    const check = checkPortRows(rows)
    expect(check.errors.get(rows[0].id)).toBe('公网端口 21081 重复')
    expect(check.errors.get(rows[1].id)).toBe('公网端口 21081 重复')
    expect(check.errors.get(rows[2].id)).toBe('公网端口需为 1-65535 的整数')
    expect(check.incomplete.get(rows[3].id)).toBe('还缺本机端口')
    expect(check.errors.has('blank')).toBe(false)
    expect(check.incomplete.has('blank')).toBe(false)
    expect(check.errors.get('bad-host')).toBe('本机主机名不合法')
  })

  it('按中继器主机名和协议拼出公网地址，443 / 80 省略端口', () => {
    expect(publicAddress('wss://pilot.medpilot.cc/tunnel', '21081', 'https')).toBe(
      'https://pilot.medpilot.cc:21081/',
    )
    expect(publicAddress('wss://relay.example/tunnel', '443', 'https')).toBe('https://relay.example/')
    expect(publicAddress('ws://relay.example/tunnel', '80', 'http')).toBe('http://relay.example/')
    expect(publicAddress('medpilot.cc', '21081', 'http')).toBe('http://medpilot.cc:21081/')
    expect(publicAddress('', '21081', 'http')).toBe('')
  })

  it('渲染成一行一个端口的表：主机列、地址、复制全部地址、添加与保存都在', () => {
    const html = renderToStaticMarkup(
      createElement(PortForwardPanel, {
        workspace: '/ws',
        plugin: portForwardPlugin('21081=3000, 21082=192.168.1.10:3389@独立', false),
        busy: false,
        onSave: () => {},
      }),
    )
    expect(html).toContain('端口映射')
    expect(html).toContain('本机主机')
    expect(html).toContain('本机端口')
    expect(html).toContain('value="192.168.1.10"')
    expect(html).toContain('value="3389"')
    expect(html).toContain('http://relay.example:21081/')
    expect(html).toContain('http://relay.example:21082/')
    expect(html).toContain('复制全部地址')
    expect(html).toContain('添加端口')
    expect(html).toContain('保存并应用')
  })

  it('填过中继器地址时连接设置默认收起，没填过时展开', () => {
    const folded = renderToStaticMarkup(
      createElement(PortForwardPanel, {
        workspace: '/ws',
        plugin: portForwardPlugin('21081=3000', false),
        busy: false,
        onSave: () => {},
      }),
    )
    expect(folded).toContain('wss://relay.example/tunnel')
    expect(folded).not.toContain('准入码')
    expect(folded).toContain('展开')

    const open = renderToStaticMarkup(
      createElement(PortForwardPanel, {
        workspace: '/ws',
        plugin: portForwardPlugin('', false, ''),
        busy: false,
        onSave: () => {},
      }),
    )
    expect(open).toContain('还没填中继器地址')
    expect(open).toContain('准入码')
  })

  it('每个端口可以单独指定 https / http：协议列直接显示这一条最终用的协议（TCP 明文 / TCP + TLS）', () => {
    const off = renderToStaticMarkup(
      createElement(PortForwardPanel, {
        workspace: '/ws',
        plugin: portForwardPlugin('21081=3000, 21082=3001@https, 21083=3002@http', false),
        busy: false,
        onSave: () => {},
      }),
    )
    // 全局 http：21081 跟随全局显示 TCP 明文，21082 单独 TCP + TLS，21083 单独 TCP 明文。
    expect(off.match(/plugins-port-select is-explicit/g)?.length).toBe(2)
    expect(off.match(/select-value">TCP \+ TLS</g)?.length).toBe(1)
    expect(off.match(/select-value">TCP 明文</g)?.length).toBe(2)
    expect(off).toContain('http://relay.example:21081/')
    expect(off).toContain('https://relay.example:21082/')
    expect(off).toContain('http://relay.example:21083/')
    expect(off).toContain('TUNNEL_TLS_CERT_FILE')

    const on = renderToStaticMarkup(
      createElement(PortForwardPanel, {
        workspace: '/ws',
        plugin: portForwardPlugin('21081=3000, 21082=3001@http', true),
        busy: false,
        onSave: () => {},
      }),
    )
    // 全局 https：21081 跟着全局变 TCP + TLS，21082 写死的 http 不被全局开关改掉。
    expect(on.match(/plugins-port-select is-explicit/g)?.length).toBe(1)
    expect(on.match(/select-value">TCP \+ TLS</g)?.length).toBe(1)
    expect(on.match(/select-value">TCP 明文</g)?.length).toBe(1)
    expect(on).toContain('https://relay.example:21081/')
    expect(on).toContain('http://relay.example:21082/')
  })

  it('全部端口都单独选了明文时不再提示 TLS 证书，只有 TCP + TLS 的端口才提示可信证书的做法', () => {
    const plain = renderToStaticMarkup(
      createElement(PortForwardPanel, {
        workspace: '/ws',
        plugin: portForwardPlugin('21081=3000@http', true),
        busy: false,
        onSave: () => {},
      }),
    )
    expect(plain).not.toContain('TUNNEL_TLS_CERT_FILE')

    const tls = renderToStaticMarkup(
      createElement(PortForwardPanel, {
        workspace: '/ws',
        plugin: portForwardPlugin('21081=3000@https', false),
        busy: false,
        onSave: () => {},
      }),
    )
    expect(tls).toContain('TUNNEL_TLS_CERT_FILE')
  })

  it('没有端口时给出下一步和示例地址', () => {
    const html = renderToStaticMarkup(
      createElement(PortForwardPanel, {
        workspace: '/ws',
        plugin: portForwardPlugin('', true),
        busy: false,
        onSave: () => {},
      }),
    )
    expect(html).toContain('还没有端口')
    expect(html).toContain('https://relay.example:21081/')
    expect(html).not.toContain('先在上面的')
  })
})
