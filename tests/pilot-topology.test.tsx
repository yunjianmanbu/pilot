import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { setLocale } from '../src/renderer/src/i18n'
import {
  buildPilotTopology,
  machineNameKeyOf,
  PilotTopology,
  TOPOLOGY_BADGE_OFFSET,
  TOPOLOGY_BADGE_RING,
  TOPOLOGY_HEIGHT,
  TOPOLOGY_ICON_OFFSET,
  TOPOLOGY_WIDTH,
  wrapTopologyName,
} from '../src/renderer/src/components/PilotTopology'
import type {
  CompanionPhone,
  RemoteHostView,
  RemoteReversePeer,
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

function peer(overrides: Partial<RemoteReversePeer> = {}): RemoteReversePeer {
  return {
    phoneId: 'phone-1',
    name: '家里笔记本',
    online: true,
    pairedAt: '2026-11-01T00:00:00.000Z',
    lastSeen: null,
    ...overrides,
  }
}

function mobile(overrides: Partial<CompanionPhone> = {}): CompanionPhone {
  return {
    phoneId: 'mobile-1',
    name: '我的手机',
    platform: 'android',
    online: true,
    pairedAt: '2026-11-01T00:00:00.000Z',
    lastSeen: null,
    ...overrides,
  }
}

function edgeIds(model: ReturnType<typeof buildPilotTopology>): string[] {
  return model.edges.map((edge) => `${edge.kind}:${edge.from}->${edge.to}`)
}

describe('buildPilotTopology：多 Pilot 拓扑模型', () => {
  it('没有任何远程 Pilot 时只有本机节点，没有连线', () => {
    const model = buildPilotTopology([], [])
    expect(model.nodes).toHaveLength(1)
    expect(model.nodes[0]).toMatchObject({ id: 'self', kind: 'self', state: 'online' })
    expect(model.edges).toEqual([])
  })

  it('本机接入的主机：控制边由本机指向主机；打开反控再加一条主机指向本机', () => {
    const model = buildPilotTopology(
      [
        host({ id: 'a', reverse: false }),
        host({ id: 'b', deviceName: '书房 Windows', reverse: true }),
      ],
      [],
    )
    expect(model.nodes).toHaveLength(3)
    const edges = edgeIds(model)
    expect(edges).toContain('control:self->host:a')
    expect(edges).not.toContain('reverse:host:a->self')
    expect(edges).toContain('control:self->host:b')
    expect(edges).toContain('reverse:host:b->self')
    // 双向关系是两条独立的边，各自带方向，不能压成一条。
    expect(model.edges.filter((edge) => edge.to === 'host:b' || edge.from === 'host:b')).toHaveLength(2)
  })

  it('连接状态原样映射到节点状态（idle 视作未连接）', () => {
    const model = buildPilotTopology(
      [
        host({ id: 'a', state: 'idle' }),
        host({ id: 'b', state: 'connecting' }),
        host({ id: 'c', state: 'error' }),
        host({ id: 'd', state: 'online' }),
      ],
      [],
    )
    const stateOf = (id: string) => model.nodes.find((node) => node.id === id)?.state
    expect(stateOf('host:a')).toBe('offline')
    expect(stateOf('host:b')).toBe('connecting')
    expect(stateOf('host:c')).toBe('error')
    expect(stateOf('host:d')).toBe('online')
  })

  it('命令行节点带 cli 标记，中继地址作为悬浮详情', () => {
    const model = buildPilotTopology([host({ kind: 'cli' })], [])
    const node = model.nodes.find((entry) => entry.id === 'host:host-1')
    expect(node?.cli).toBe(true)
    expect(node?.detail).toBe('wss://relay.example.com:8443')
  })

  it('反控对端：连入边由对端指向本机，反向控制边由本机指向对端', () => {
    const model = buildPilotTopology([], [peer({ phoneId: 'p1', online: true }), peer({ phoneId: 'p2', online: false })])
    const edges = edgeIds(model)
    expect(edges).toContain('attach:peer:p1->self')
    expect(edges).toContain('reverse:self->peer:p1')
    expect(edges).toContain('attach:peer:p2->self')
    expect(edges).toContain('reverse:self->peer:p2')
    expect(model.nodes.find((node) => node.id === 'peer:p1')?.state).toBe('online')
    expect(model.nodes.find((node) => node.id === 'peer:p2')?.state).toBe('offline')
    expect(model.nodes.find((node) => node.id === 'peer:p1')?.detail).toBe('p1')
  })

  it('控制端与反控对端同时存在时都画进同一张图', () => {
    const model = buildPilotTopology([host({ id: 'a' })], [peer({ phoneId: 'p1' })])
    expect(model.nodes.map((node) => node.id)).toEqual(['self', 'host:a', 'peer:p1'])
  })

  it('移动端画成 mobile 节点，连入边从手机指向本机', () => {
    const model = buildPilotTopology(
      [],
      [],
      [
        mobile({ phoneId: 'm1', online: true, platform: 'android' }),
        mobile({ phoneId: 'm2', name: '平板', online: false, platform: 'ios', address: '192.168.0.7' }),
      ],
    )
    expect(model.nodes.map((node) => node.id)).toEqual(['self', 'mobile:m1', 'mobile:m2'])
    const edges = edgeIds(model)
    expect(edges).toEqual(['attach:mobile:m1->self', 'attach:mobile:m2->self'])
    const online = model.nodes.find((node) => node.id === 'mobile:m1')
    const offline = model.nodes.find((node) => node.id === 'mobile:m2')
    expect(online?.kind).toBe('mobile')
    expect(online?.state).toBe('online')
    expect(online?.detail).toBe('android')
    expect(offline?.state).toBe('offline')
    expect(offline?.detail).toBe('ios · 192.168.0.7')
  })

  it('浏览器网页会话不算移动端，不画进拓扑图', () => {
    const model = buildPilotTopology(
      [],
      [],
      [
        mobile({ phoneId: 'web-1', via: 'browser' }),
        mobile({ phoneId: 'web-2', platform: 'browser' }),
        mobile({ phoneId: 'phone-1', via: 'qr', platform: 'ios' }),
      ],
    )
    expect(model.nodes.map((node) => node.id)).toEqual(['self', 'mobile:phone-1'])
    expect(model.edges).toHaveLength(1)
  })

  it('远程主机、反控对端与移动端同时存在时三类节点都在同一张图', () => {
    const model = buildPilotTopology(
      [host({ id: 'a' })],
      [peer({ phoneId: 'p1' })],
      [mobile({ phoneId: 'm1' })],
    )
    expect(model.nodes.map((node) => node.kind)).toEqual(['self', 'host', 'reverse', 'mobile'])
    expect(model.edges).toHaveLength(4)
  })

  it('卫星节点沿椭圆排开并全部落在画布内', () => {
    const model = buildPilotTopology(
      [
        host({ id: 'a', deviceId: 'device-a' }),
        host({ id: 'b', deviceId: 'device-b' }),
        host({ id: 'c', deviceId: 'device-c' }),
        host({ id: 'd', deviceId: 'device-d' }),
        host({ id: 'e', deviceId: 'device-e' }),
      ],
      [peer({ phoneId: 'p1' }), peer({ phoneId: 'p2' })],
    )
    const satellites = model.nodes.filter((node) => node.kind !== 'self')
    expect(satellites).toHaveLength(7)
    for (const node of satellites) {
      expect(node.x).toBeGreaterThanOrEqual(0)
      expect(node.x + node.halfWidth).toBeLessThanOrEqual(TOPOLOGY_WIDTH)
      expect(node.y - node.halfHeight).toBeGreaterThanOrEqual(0)
      expect(node.y + node.halfHeight).toBeLessThanOrEqual(TOPOLOGY_HEIGHT)
    }
    // 没有两个卫星节点的中心重合。
    const positions = new Set(satellites.map((node) => `${node.x},${node.y}`))
    expect(positions.size).toBe(satellites.length)
  })

  it('只有一个卫星时放在本机正上方，弧线从节点边框出发而不是穿过节点中心', () => {
    const model = buildPilotTopology([host({ id: 'a' })], [])
    const center = model.nodes[0]!
    const node = model.nodes[1]!
    expect(node.x).toBe(center.x)
    expect(node.y).toBeLessThan(center.y)
    const edge = model.edges[0]!
    // 路径是二次贝塞尔：M x y Q cx cy x y，共 6 个数，首两个是起点、末两个是终点。
    expect(edge.path).toContain(' Q ')
    const numbers = (edge.path.match(/-?\d+(?:\.\d+)?/g) ?? []).map(Number)
    expect(numbers).toHaveLength(6)
    const [x1, y1] = numbers as [number, number, number, number, number, number]
    const [x2, y2] = numbers.slice(-2) as [number, number]
    // 起点在本机上边框（中心 y - 半高），终点在卫星节点下边框（中心 y + 半高）。
    expect(y1).toBeCloseTo(center.y - center.halfHeight, 0)
    expect(x1).toBeCloseTo(center.x, 0)
    expect(x2).toBeCloseTo(node.x, 0)
    expect(y2).toBeCloseTo(node.y + node.halfHeight, 0)
    // 弧线上有信号点，且全部落在画布内。
    expect(edge.dots.length).toBeGreaterThan(0)
    for (const dot of edge.dots) {
      expect(dot.x).toBeGreaterThanOrEqual(0)
      expect(dot.x).toBeLessThanOrEqual(TOPOLOGY_WIDTH)
      expect(dot.y).toBeGreaterThanOrEqual(0)
      expect(dot.y).toBeLessThanOrEqual(TOPOLOGY_HEIGHT)
    }
  })
})

describe('wrapTopologyName：节点名折行完整显示', () => {
  it('短名字一行原样返回，去掉首尾空白', () => {
    expect(wrapTopologyName('  办公室 Mac  ')).toEqual(['办公室 Mac'])
  })

  it('空名返回空数组', () => {
    expect(wrapTopologyName('   ')).toEqual([])
  })

  it('长名字按空格折行，所有字都保留', () => {
    const name = '办公室里的那台 MacBook Pro 16 寸'
    expect(wrapTopologyName(name)).toEqual(['办公室里的那台', 'MacBook Pro', '16 寸'])
  })

  it('超长的单个词按字符切，不丢字、不加省略号', () => {
    const name = 'supercalifragilisticexpialidocious'
    const lines = wrapTopologyName(name, 6)
    expect(lines.length).toBeGreaterThan(1)
    expect(lines.join('')).toBe(name)
    expect(lines.every((line) => line.length <= 10)).toBe(true)
    expect(lines.join('')).not.toContain('…')
  })
})

describe('pilot-topology：同机判断', () => {
  it('名称去掉开发版后缀后归一化，用来合并 UUID 不同的同一台电脑', () => {
    expect(machineNameKeyOf('Mac mini-dev')).toBe('mac mini')
    expect(machineNameKeyOf('Mac mini')).toBe('mac mini')
    expect(machineNameKeyOf('192.168.0.105-dev')).toBe('192.168.0.105')
    expect(machineNameKeyOf(' Mac mini ')).toBe('mac mini')
    expect(machineNameKeyOf('Mac mini（开发版）')).toBe('mac mini')
    expect(machineNameKeyOf('mini dev')).toBe('mini')
    expect(machineNameKeyOf('mac-pro')).toBe('mac-pro')
  })

  it('真实设备：正式版与开发版 UUID 不同、名字只差 -dev 后缀，仍归同一台电脑一个图标', () => {
    const model = buildPilotTopology(
      [
        host({
          id: 'mini',
          deviceId: 'eca0c210-5db7-4da4-982c-a2c060dbb869',
          deviceName: 'mac-mini',
          state: 'error',
        }),
        host({
          id: 'mini-dev',
          deviceId: '4e63ed8d-18b4-4947-8372-5ba6958b44b6-dev',
          deviceName: 'mac-mini-dev',
          state: 'online',
        }),
      ],
      [],
    )
    expect(model.machineGroups).toHaveLength(1)
    const group = model.machineGroups[0]!
    expect(group.nodeIds).toEqual(['host:mini', 'host:mini-dev'])
    expect(group.name).toBe('mac-mini')
    const release = model.nodes.find((node) => node.id === 'host:mini')!
    const devNode = model.nodes.find((node) => node.id === 'host:mini-dev')!
    expect(release.machineId).toBe('eca0c210-5db7-4da4-982c-a2c060dbb869')
    expect(devNode.machineId).toBe(release.machineId)
    expect(release.sameMachine).toBe(true)
    expect(devNode.sameMachine).toBe(true)
    expect(release.y).toBe(devNode.y)
    expect(Math.abs(release.x - devNode.x)).toBe(96)
    expect(group.links).toHaveLength(2)
  })

  it('没有正式版同名主机时，开发版单独一组不误合并', () => {
    const model = buildPilotTopology(
      [host({ id: 'solo', deviceId: 'uuid-solo-dev', deviceName: 'Mac mini-dev' })],
      [],
    )
    expect(model.machineGroups).toHaveLength(1)
    expect(model.machineGroups[0]!.nodeIds).toEqual(['host:solo'])
    expect(model.nodes.find((node) => node.id === 'host:solo')!.sameMachine).toBe(false)
  })
})

describe('PilotTopology：SVG 渲染', () => {
  it('渲染本机、远程节点、三类方向标签与图例', () => {
    const html = renderToStaticMarkup(
      <PilotTopology
        hosts={[host({ reverse: true }), host({ id: 'cli', deviceName: '机房 CLI', kind: 'cli', state: 'idle' })]}
        reversePeers={[peer()]}
      />,
    )
    expect(html).toContain('role="img"')
    expect(html).toContain('aria-label="多 Pilot 拓扑图"')
    expect(html).toContain('本机')
    expect(html).toContain('1/2 台在线')
    expect(html).toContain('办公室 Mac')
    expect(html).toContain('机房 CLI')
    expect(html).toContain('家里笔记本')
    expect(html).toContain('命令行节点')
    expect(html).toContain('反控对端')
    expect(html).toContain('wss://relay.example.com:8443')
    expect(html).toContain('控制')
    expect(html).toContain('反向控制')
    expect(html).toContain('连入本机')
    expect(html).toContain('topo-legend')
    // 立体方块节点、顶部徽标与弧线上的信号点。
    expect(html).toContain('topo-cube')
    expect(html).toContain('topo-cube-top')
    expect(html).toContain('topo-badge')
    expect(html).toContain('topo-badge-disc')
    expect(html).toContain('topo-glyph-p')
    expect(html).toContain('>P</text>')
    expect(html).toContain('topo-dot')
    expect(html).toContain(' Q ')
  })

  it('长设备名在节点里折行完整显示，不截断', () => {
    const longName = '办公室里的那台 MacBook Pro 16 寸'
    const html = renderToStaticMarkup(
      <PilotTopology hosts={[host({ deviceName: longName })]} reversePeers={[]} />,
    )
    const lines = wrapTopologyName(longName)
    expect(lines.length).toBeGreaterThan(1)
    for (const line of lines) expect(html).toContain(`>${line}</tspan>`)
    expect(html).not.toContain('…')
    expect(html).toContain(`<title>${longName} · 已连接 · wss://relay.example.com:8443</title>`)
  })

  it('连接失败的节点显示失败文案', () => {
    const html = renderToStaticMarkup(
      <PilotTopology hosts={[host({ state: 'error' })]} reversePeers={[]} />,
    )
    expect(html).toContain('连接失败')
    expect(html).toContain('topo-node host error')
  })

  it('同一台电脑上的 Pilot 与 Pilot Dev 挂在同一个电脑图标下，开发版带「开发版」标记', () => {
    const model = buildPilotTopology(
      [
        host({ id: 'mini', deviceId: 'device-mini', deviceName: 'Mac mini' }),
        host({ id: 'mini-dev', deviceId: 'device-mini-dev', deviceName: 'Mac mini-dev' }),
      ],
      [],
    )
    expect(model.nodes.map((node) => node.id)).toEqual(['self', 'host:mini', 'host:mini-dev'])
    expect(model.nodes.find((node) => node.id === 'host:mini')?.dev).toBe(false)
    expect(model.nodes.find((node) => node.id === 'host:mini-dev')?.dev).toBe(true)
    // 同机：一个电脑图标，两个立方体并排挂在图标下方，各有一条归属连线。
    const release = model.nodes.find((node) => node.id === 'host:mini')!
    const devNode = model.nodes.find((node) => node.id === 'host:mini-dev')!
    expect(release.sameMachine).toBe(true)
    expect(devNode.sameMachine).toBe(true)
    expect(release.machineId).toBe('device-mini')
    expect(devNode.machineId).toBe('device-mini')
    expect(release.y).toBe(devNode.y)
    expect(Math.abs(release.x - devNode.x)).toBe(96)
    expect(model.machineGroups).toHaveLength(1)
    const group = model.machineGroups[0]!
    expect(group.nodeIds).toEqual(['host:mini', 'host:mini-dev'])
    expect(group.links).toHaveLength(2)
    expect(group.name).toBe('Mac mini')
    expect(group.state).toBe('online')
    // 立方体在电脑图标下方（图标中心到立方体中心 TOPOLOGY_ICON_OFFSET），水平居中对齐图标。
    expect(release.y - group.y).toBeCloseTo(TOPOLOGY_ICON_OFFSET, 1)
    expect(group.x).toBeCloseTo((release.x + devNode.x) / 2, 1)
    for (const link of group.links) {
      expect(link.x1).toBe(group.x)
      expect(link.y1).toBeCloseTo(group.y + 17.5, 1)
      expect(link.y2).toBeCloseTo(group.y + TOPOLOGY_ICON_OFFSET - TOPOLOGY_BADGE_OFFSET - TOPOLOGY_BADGE_RING, 1)
    }
    const html = renderToStaticMarkup(
      <PilotTopology
        hosts={[
          host({ id: 'mini', deviceId: 'device-mini', deviceName: 'Mac mini' }),
          host({ id: 'mini-dev', deviceId: 'device-mini-dev', deviceName: 'Mac mini-dev' }),
        ]}
        reversePeers={[]}
      />,
    )
    expect(html).toContain('Mac mini-dev')
    expect(html).toContain('已连接 · 开发版')
    expect(html.match(/topo-machine-icon/g)).toHaveLength(1)
    expect(html.match(/topo-machine-link/g)).toHaveLength(2)
    expect(html).toContain('<title>Mac mini · 电脑</title>')
    expect(html).toContain('topo-machine online')
    expect(html).toContain('topo-node host online dev same-machine')
    expect(html).toContain('同一台电脑的 Pilot 挂在同一个电脑图标下')
    expect(html).toContain(
      '<title>Mac mini · 已连接 · wss://relay.example.com:8443 · 同机</title>',
    )
  })

  it('每台电脑一个电脑图标，各自的 Pilot 立方体挂在对应图标下方', () => {
    const model = buildPilotTopology(
      [
        host({ id: 'pro', deviceId: 'device-pro', deviceName: 'mac-pro' }),
        host({ id: 'mini', deviceId: 'device-mini', deviceName: 'Mac mini' }),
        host({ id: 'mini-dev', deviceId: 'device-mini-dev', deviceName: 'Mac mini-dev' }),
      ],
      [],
    )
    expect(model.machineGroups.map((group) => group.id)).toEqual(['device-pro', 'device-mini'])
    for (const group of model.machineGroups) {
      for (const id of group.nodeIds) {
        const node = model.nodes.find((entry) => entry.id === id)!
        expect(node.y - group.y).toBeCloseTo(TOPOLOGY_ICON_OFFSET, 1)
      }
    }
    const html = renderToStaticMarkup(
      <PilotTopology
        hosts={[
          host({ id: 'pro', deviceId: 'device-pro', deviceName: 'mac-pro' }),
          host({ id: 'mini', deviceId: 'device-mini', deviceName: 'Mac mini' }),
          host({ id: 'mini-dev', deviceId: 'device-mini-dev', deviceName: 'Mac mini-dev' }),
        ]}
        reversePeers={[]}
      />,
    )
    // 两台电脑两个电脑图标；三个 Pilot 三条归属连线。
    expect(html.match(/topo-machine-icon/g)).toHaveLength(2)
    expect(html.match(/topo-machine-link/g)).toHaveLength(3)
  })

  it('同 deviceId 的两条正式版记录归在同一个电脑图标下，但不标「同机」', () => {
    const model = buildPilotTopology(
      [
        host({ id: 'a', deviceId: 'device-1', deviceName: '主机 A' }),
        host({ id: 'b', deviceId: 'device-1', deviceName: '主机 B' }),
      ],
      [],
    )
    expect(model.nodes.every((node) => node.sameMachine === false)).toBe(true)
    expect(model.machineGroups).toHaveLength(1)
    expect(model.machineGroups[0]!.nodeIds).toEqual(['host:a', 'host:b'])
    const html = renderToStaticMarkup(
      <PilotTopology
        hosts={[
          host({ id: 'a', deviceId: 'device-1', deviceName: '主机 A' }),
          host({ id: 'b', deviceId: 'device-1', deviceName: '主机 B' }),
        ]}
        reversePeers={[]}
      />,
    )
    expect(html.match(/topo-machine-icon/g)).toHaveLength(1)
    expect(html).not.toContain(' · 同机</title>')
  })

  it('电脑图标按组内连接状态取色：任一在线即在线，全离线才离线', () => {
    const model = buildPilotTopology(
      [
        host({ id: 'on', deviceId: 'device-x', deviceName: 'X 正式版', state: 'online' }),
        host({ id: 'on-dev', deviceId: 'device-x-dev', deviceName: 'X 开发版', state: 'idle' }),
        host({ id: 'off', deviceId: 'device-y', deviceName: 'Y', state: 'idle' }),
      ],
      [],
    )
    expect(model.machineGroups.find((group) => group.id === 'device-x')?.state).toBe('online')
    expect(model.machineGroups.find((group) => group.id === 'device-y')?.state).toBe('offline')
  })

  it('徽标里的 P 按连接状态分亮暗：在线节点带 online，不在线的是 offline / error / connecting', () => {
    const html = renderToStaticMarkup(
      <PilotTopology
        hosts={[
          host({ id: 'on', deviceId: 'device-on', state: 'online' }),
          host({ id: 'off', deviceId: 'device-off', state: 'idle' }),
          host({ id: 'bad', deviceId: 'device-bad', state: 'error' }),
          host({ id: 'mid', deviceId: 'device-mid', state: 'connecting' }),
        ]}
        reversePeers={[]}
      />,
    )
    // 四个 Pilot 节点都换成字母 P，亮暗由 CSS 按节点的状态类切换。
    expect(html.match(/>P<\/text>/g)).toHaveLength(4)
    // 四台主机各自一个电脑图标。
    expect(html.match(/topo-machine-icon/g)).toHaveLength(4)
    expect(html.match(/topo-glyph-p/g)).toHaveLength(4)
    expect(html).toContain('topo-node host online')
    expect(html).toContain('topo-node host offline')
    expect(html).toContain('topo-node host error')
    expect(html).toContain('topo-node host connecting')
  })

  it('移动端节点渲染名称、在线状态与「移动端」悬浮标记', () => {
    const html = renderToStaticMarkup(
      <PilotTopology
        hosts={[]}
        reversePeers={[]}
        phones={[mobile({ phoneId: 'm1', name: '小明的手机', platform: 'android', online: true })]}
      />,
    )
    expect(html).toContain('小明的手机')
    expect(html).toContain('topo-node mobile online')
    expect(html).toContain('<title>小明的手机 · 移动端 · 已连接 · android</title>')
    expect(html).toContain('pilot-topology-arrow-attach')
    expect(html).toContain('连入本机')
  })
})

describe('拓扑几何：节点、电脑图标与连线互不压住、不出画布', () => {
  /** 整组占位盒（电脑图标 + 立方体 + 名称与状态行）两两不重叠且在画布内。 */
  function expectGroupsClear(model: ReturnType<typeof buildPilotTopology>): void {
    for (const group of model.machineGroups) {
      expect(group.box.x1).toBeGreaterThanOrEqual(0)
      expect(group.box.y1).toBeGreaterThanOrEqual(0)
      expect(group.box.x2).toBeLessThanOrEqual(TOPOLOGY_WIDTH)
      expect(group.box.y2).toBeLessThanOrEqual(TOPOLOGY_HEIGHT)
    }
    for (let i = 0; i < model.machineGroups.length; i++) {
      for (let j = i + 1; j < model.machineGroups.length; j++) {
        const a = model.machineGroups[i]!.box
        const b = model.machineGroups[j]!.box
        const overlapX = Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1)
        const overlapY = Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1)
        const overlap = overlapX > 0 && overlapY > 0
        expect(overlap, `${model.machineGroups[i]!.id} 与 ${model.machineGroups[j]!.id} 重叠`).toBe(
          false,
        )
      }
    }
  }

  /** 取二次贝塞尔路径上的一点：`M x1 y1 Q cx cy x2 y2`。 */
  function quadPoint(path: string, progress: number): { x: number; y: number } {
    const numbers = (path.match(/-?\d+(?:\.\d+)?/g) ?? []).map(Number)
    const [x1, y1, cx, cy, x2, y2] = numbers as [
      number,
      number,
      number,
      number,
      number,
      number,
    ]
    const rest = 1 - progress
    return {
      x: rest * rest * x1 + 2 * rest * progress * cx + progress * progress * x2,
      y: rest * rest * y1 + 2 * rest * progress * cy + progress * progress * y2,
    }
  }

  const scenarios: { label: string; model: ReturnType<typeof buildPilotTopology> }[] = [
    ...[1, 2, 3, 4, 5, 6].map((count) => ({
      label: `${count} 台远程主机`,
      model: buildPilotTopology(
        Array.from({ length: count }, (_, index) =>
          host({
            id: `h${index}`,
            deviceId: `device-${index}`,
            deviceName: `主机 ${index}`,
            reverse: index % 2 === 0,
          }),
        ),
        [],
      ),
    })),
    {
      label: '主机 + 反控对端 + 移动端',
      model: buildPilotTopology([host({ id: 'a', reverse: true })], [peer()], [mobile()]),
    },
    {
      label: '6 台主机 + 2 个移动端（拥挤场景）',
      model: buildPilotTopology(
        Array.from({ length: 6 }, (_, index) =>
          host({
            id: `d${index}`,
            deviceId: `device-${index}`,
            deviceName: index % 2 ? `开发机 ${index}` : `embeddedme-${index}`,
          }),
        ),
        [],
        [mobile({ phoneId: 'p1' }), mobile({ phoneId: 'p2' })],
      ),
    },
    {
      label: '同一台电脑上的 Pilot 与 Pilot Dev',
      model: buildPilotTopology(
        [
          host({ id: 'mini', deviceId: 'device-mini', deviceName: 'Mac mini' }),
          host({ id: 'mini-dev', deviceId: 'device-mini-dev', deviceName: 'Mac mini-dev' }),
        ],
        [],
      ),
    },
  ]

  it('每组占位盒（电脑图标 + 名称）互不重叠且都在画布内', () => {
    for (const scenario of scenarios) expectGroupsClear(scenario.model)
  })

  it.each(scenarios)('$label：节点实体互不重叠且都在画布内', ({ model }) => {
    for (const node of model.nodes) {
      expect(node.x - node.halfWidth).toBeGreaterThanOrEqual(0)
      expect(node.x + node.halfWidth).toBeLessThanOrEqual(TOPOLOGY_WIDTH)
      expect(node.y - node.halfHeight).toBeGreaterThanOrEqual(0)
      expect(node.y + node.halfHeight).toBeLessThanOrEqual(TOPOLOGY_HEIGHT)
    }
    for (let i = 0; i < model.nodes.length; i++) {
      const a = model.nodes[i]!
      for (let j = i + 1; j < model.nodes.length; j++) {
        const b = model.nodes[j]!
        const overlapX = Math.abs(a.x - b.x) < a.halfWidth + b.halfWidth
        const overlapY = Math.abs(a.y - b.y) < a.halfHeight + b.halfHeight
        expect(overlapX && overlapY, `${a.id} 与 ${b.id} 实体重叠`).toBe(false)
      }
    }
  })

  it.each(scenarios)('$label：连线不出画布、中段不穿过其他节点', ({ model }) => {
    for (const edge of model.edges) {
      for (let progress = 0; progress <= 1.0001; progress += 0.05) {
        const point = quadPoint(edge.path, progress)
        expect(point.x).toBeGreaterThanOrEqual(0)
        expect(point.x).toBeLessThanOrEqual(TOPOLOGY_WIDTH)
        expect(point.y).toBeGreaterThanOrEqual(0)
        expect(point.y).toBeLessThanOrEqual(TOPOLOGY_HEIGHT)
      }
      for (let progress = 0.2; progress <= 0.8001; progress += 0.05) {
        const point = quadPoint(edge.path, progress)
        for (const node of model.nodes) {
          if (node.id === edge.from || node.id === edge.to) continue
          const inside =
            Math.abs(point.x - node.x) < node.halfWidth &&
            Math.abs(point.y - node.y) < node.halfHeight
          expect(inside, `${edge.id} 在 ${progress.toFixed(2)} 处压到 ${node.id}`).toBe(false)
        }
      }
    }
  })
})
