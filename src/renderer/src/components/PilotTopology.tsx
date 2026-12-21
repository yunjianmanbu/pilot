/**
 * 多 Pilot 拓扑图：以本机为中心，把「本机接入的远程 Pilot」「已允许反控本机的
 * Pilot」和「已连接的移动端」画成一张星型关系图，箭头标出每条连接的方向。
 *
 * 数据全部取自远程面板已有的两份列表（`RemoteHostView` / `RemoteReversePeer`）
 * 和手机连接服务的配对列表（`CompanionStatus.phones`），不额外请求主进程：
 * 每台 Pilot 只知道自己配对过的对象，跨机器继续转发的关系目前没有上报通道，
 * 所以图里只画本机这一跳。
 *
 * 视觉：每个节点是一个等轴测立体方块，方块顶上是圆形状态徽标（蓝=本机、
 * 绿=在线、琥珀=连接中、红=失败、灰=离线），名字与状态在方块下方；连线是
 * 一带二的弧形虚线，线上有信号点。所有坐标由 `buildPilotTopology` 定死，
 * 渲染只按坐标落笔，方便测试直接断言模型。
 *
 * 远程主机按「电脑」分组：同一台电脑上的一个或多个 Pilot（比如正式版与开发版）
 * 共用一个电脑图标，它们的立方体缩小后并排挂在图标下方，图标底座用虚线连到
 * 每个立方体的顶部徽标，表明归属。徽标里是字母 P：在线亮 P，不在线暗 P；开发
 * 版的状态行带「开发版」。节点名按宽度折行完整显示，不再截断。
 */
import type { ReactElement } from 'react'
import type {
  CompanionPhone,
  RemoteHostView,
  RemoteReversePeer,
} from '../../../shared/types'
import { DEV_DEVICE_ID_SUFFIX } from '../../../shared/build-channel'
import { t } from '../i18n'

export const TOPOLOGY_WIDTH = 720
export const TOPOLOGY_HEIGHT = 430

export type TopologyNodeKind = 'self' | 'host' | 'reverse' | 'mobile'
export type TopologyNodeState = 'online' | 'connecting' | 'error' | 'offline'
export type TopologyEdgeKind = 'control' | 'reverse' | 'attach'

export interface TopologyNode {
  id: string
  kind: TopologyNodeKind
  /** 节点显示名（本机留空，渲染时按当前语言取「本机」）。 */
  name: string
  state: TopologyNodeState
  /** 远程主机是命令行节点（`pilot serve` 登记，没有界面）。 */
  cli: boolean
  /**
   * 对端是开发版（Pilot Dev）。同一台电脑上可以同时装着 Pilot 与 Pilot Dev 两个
   * 版本，它们各自是一条独立的主机记录，设备标识只差 `-dev` 后缀；节点上标出
   * 「开发版」，免得把两个版本当成两台机器。
   */
  dev: boolean
  /**
   * 所属电脑的标识：去掉 `-dev` 后缀的 deviceId，同一台电脑上的一个或多个 Pilot
   * 共用同一个电脑图标；反控对端与移动端为 `null`。
   */
  machineId: string | null
  /** 这台电脑上还有另一个版本的 Pilot（正式版与开发版成对出现时为 true）。 */
  sameMachine: boolean
  /** 不直接画在节点上、只进悬浮提示的身份信息（对端地址、平台或设备标识）。 */
  detail: string
  x: number
  y: number
  /** 节点本体（立方体 + 顶部徽标）的包围盒半宽 / 半高，连线按它裁到边框。 */
  halfWidth: number
  halfHeight: number
}

export interface TopologyEdge {
  id: string
  kind: TopologyEdgeKind
  /** 起点 / 终点节点 id：控制与反控靠它区分方向，测试也按它断言。 */
  from: string
  to: string
  /** 已经裁到节点边框的二次贝塞尔路径（`M … Q …`），按箭头方向排列。 */
  path: string
  /** 沿曲线摆放的信号点，对应参考图连线上的蓝色圆点。 */
  dots: { x: number; y: number }[]
}

/**
 * 一台电脑：同一台电脑上的一个或多个 Pilot（立方体）挂在电脑图标下方，
 * 图标底座用归属连线连到每个立方体的顶部徽标。
 */
export interface TopologyMachineGroup {
  /** 电脑标识：去掉了开发版后缀的 deviceId。 */
  id: string
  /** 电脑显示名（组内正式版优先）。 */
  name: string
  /** 组内任一 Pilot 在线即在线；否则按连接中、失败、离线的顺序取。 */
  state: TopologyNodeState
  /** 电脑图标中心坐标；所属立方体的 y 在它下方 `TOPOLOGY_ICON_OFFSET` 处。 */
  x: number
  y: number
  nodeIds: string[]
  /** 图标底座 → 各立方体徽标顶的归属连线。 */
  links: { x1: number; y1: number; x2: number; y2: number }[]
  /** 整组占位盒（电脑图标 + 立方体 + 名称与状态行），摆位时用它避免与邻组重叠。 */
  box: Box
}

export interface PilotTopologyModel {
  width: number
  height: number
  nodes: TopologyNode[]
  edges: TopologyEdge[]
  machineGroups: TopologyMachineGroup[]
}

const CENTER_X = TOPOLOGY_WIDTH / 2
/** 摆位：上带（电脑组）、中带（本机）、下带（反控对端与移动端）三段之间的容差。 */
const ROW_GAP = 14
const MIN_SELF_GAP = 22
const MAX_SELF_GAP = 64
const SELF_HALF_W = 10
const SELF_HALF_H = 18
const NODE_HALF_W = 10
const NODE_HALF_H = 18
/** 同一台电脑上相邻立方体中心的水平间距：留出完整名称的宽度。 */
const CUBE_SPACING = 96
/** 曲线鼓出量的上下限与弦长比例：分层后连线多是短斜线，弯度收小更清爽。 */
const BEND_MIN = 8
const BEND_MAX = 24
const BEND_RATIO = 0.16
/** 节点实体（立方体 + 顶部徽标）的裁剪矩形：连线到实体边缘为止，不穿过下方的名字。 */
const CROP_HALF_W = 10
const CROP_HALF_TOP = 18
const CROP_HALF_BOTTOM = 18
/** 立方体几何：顶面半宽 9、顶面半高 5、侧面高 9（约为原先的一半，面积四分之一）。 */
const CUBE_HALF_W = 9
const CUBE_TOP_HALF_H = 5
const CUBE_SIDE_H = 9
/** 徽标中心在立方体中心上方 12、外圈 / 内盘半径 4.5 / 3.6；阴影在中心下方 15。 */
const BADGE_OFFSET = 12
const BADGE_RING = 4.5
const BADGE_DISC = 3.6
const SHADOW_OFFSET = 15
const SHADOW_RX = 8
const SHADOW_RY = 1.8
/** 徽标内图标的缩放：徽标整体缩成一半，图标跟着缩。 */
const BADGE_GLYPH_SCALE = 0.5
/** 节点名首行基线、行高与状态行与末行的间距；名字与立方体阴影留出空隙。 */
const NAME_OFFSET = 28
const NAME_LINE_HEIGHT = 12
const STATE_OFFSET = 12
/** 节点名每行最多占多少 em 宽（中文 1em、字母数字 0.6em）。 */
const NAME_LINE_UNITS = 8
/** 电脑图标中心在所属立方体中心正上方 46；图标半宽 18，向上 12 到屏幕顶，
 *  中心向下 17.5 到底座底边。 */
export const TOPOLOGY_ICON_OFFSET = 46
export const TOPOLOGY_BADGE_OFFSET = BADGE_OFFSET
export const TOPOLOGY_BADGE_RING = BADGE_RING
const ICON_OFFSET = TOPOLOGY_ICON_OFFSET
const ICON_HALF_W = 18
const ICON_TOP = 12
const ICON_BOTTOM = 17.5
/** 相邻两个单元之间至少留的间隙（名字之间要看得出来分属两台机器），以及占位盒到画布边缘的距离。 */
const GROUP_GAP = 24
const CANVAS_MARGIN = 4
const EDGE_KINDS: readonly TopologyEdgeKind[] = ['control', 'reverse', 'attach']

function round1(value: number): number {
  return Math.round(value * 10) / 10
}

function hostNodeState(state: RemoteHostView['state']): TopologyNodeState {
  return state === 'idle' ? 'offline' : state
}

/** 一台电脑的图标状态：组内任一 Pilot 在线即在线；否则按连接中、失败、离线的顺序取。 */
function machineGroupState(nodes: TopologyNode[]): TopologyNodeState {
  if (nodes.some((node) => node.state === 'online')) return 'online'
  if (nodes.some((node) => node.state === 'connecting')) return 'connecting'
  if (nodes.some((node) => node.state === 'error')) return 'error'
  return 'offline'
}

/** 去掉开发版后缀后的电脑标识：同一台电脑上的 Pilot 与 Pilot Dev 共用它。 */
export function machineIdOf(deviceId: string): string {
  const id = deviceId.trim().toLowerCase()
  const suffix = DEV_DEVICE_ID_SUFFIX.toLowerCase()
  return id.endsWith(suffix) ? id.slice(0, -suffix.length) : id
}

/**
 * 名称归一化：去掉开发版尾巴（`-dev`、` dev`、`(dev)`、`开发版`），压成小写。
 *
 * deviceId 是每次安装随机生成的 UUID，同一台电脑上的正式版与开发版只有开发版的
 * UUID 尾部多一个 `-dev`，彼此不相同；但设备名（自报主机名或用户改的别名）通常
 * 只差一个 `-dev` 后缀（`mac-mini` / `mac-mini-dev`、`192.168.0.105` / `192.168.0.105-dev`），
 * 靠它把两个版本归到同一台电脑。
 */
export function machineNameKeyOf(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[\s\-_]*[\(\uff08]?(?:dev|开发版)[\)\uff09]?$/, '')
    .trim()
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

/**
 * 浏览器网页会话（`via: 'browser'` / `platform: 'browser'`）不是移动端，不画进
 * 拓扑图；判定口径与设置页「网页服务」分节一致。
 */
export function isMobilePhone(phone: CompanionPhone): boolean {
  return phone.via !== 'browser' && phone.platform !== 'browser'
}

/**
 * 从节点中心朝目标点画线，返回直线与节点实体（方块 + 徽标）矩形的交点。
 * 裁剪矩形用 `CROP_HALF_W` / `CROP_HALF_H`，比节点包围盒略小：线头贴着方块边缘，
 * 不会越过到方块下方的名字与状态文字上。
 */
function borderPoint(
  node: TopologyNode,
  targetX: number,
  targetY: number,
): { x: number; y: number } {
  const dx = targetX - node.x
  const dy = targetY - node.y
  if (dx === 0 && dy === 0) return { x: node.x, y: node.y }
  const halfH = dy < 0 ? CROP_HALF_TOP : CROP_HALF_BOTTOM
  const scaleX = dx !== 0 ? CROP_HALF_W / Math.abs(dx) : Number.POSITIVE_INFINITY
  const scaleY = dy !== 0 ? halfH / Math.abs(dy) : Number.POSITIVE_INFINITY
  const scale = Math.min(scaleX, scaleY)
  return { x: node.x + dx * scale, y: node.y + dy * scale }
}

interface Box {
  x1: number
  y1: number
  x2: number
  y2: number
}

/** 单个字符占的宽度（em）：中文全角 1，字母数字 0.6。 */
function charUnits(ch: string): number {
  return (ch.codePointAt(0) ?? 0) > 0x2e7f ? 1 : 0.6
}

function textUnits(text: string): number {
  let total = 0
  for (const ch of text) total += charUnits(ch)
  return total
}

/** 节点显示名按宽度折成的多行（本机取当前语言的「本机」，无名节点取「未命名」）。 */
function nodeLabelLines(node: TopologyNode): string[] {
  if (node.kind === 'self') return [t('本机')]
  const lines = wrapTopologyName(node.name)
  return lines.length > 0 ? lines : [t('未命名')]
}

/**
 * 把本机的远程列表、反控对端与移动端配对列表合成拓扑模型。
 *
 * 方向口径与面板一致：
 * - 远程主机（本机接入、本机是控制端）：本机 → 主机 = 控制；主机打开了反控时加一条
 *   主机 → 本机 = 反向控制。
 * - 反控对端（别的 Pilot 连入本机、并允许本机反控它）：对端 → 本机 = 连入本机；
 *   本机 → 对端 = 反向控制。
 * - 移动端（手机扫码接入本机）：手机 → 本机 = 连入本机。
 */
export function buildPilotTopology(
  hosts: RemoteHostView[],
  reversePeers: RemoteReversePeer[],
  phones: CompanionPhone[] = [],
): PilotTopologyModel {
  const self: TopologyNode = {
    id: 'self',
    kind: 'self',
    name: '',
    state: 'online',
    cli: false,
    dev: false,
    machineId: null,
    sameMachine: false,
    detail: '',
    x: CENTER_X,
    y: 0,
    halfWidth: SELF_HALF_W,
    halfHeight: SELF_HALF_H,
  }

  const mobiles = phones.filter(isMobilePhone)

  const hostNodes: TopologyNode[] = hosts.map((host) => ({
    id: `host:${host.id}`,
    kind: 'host' as const,
    name: host.deviceName,
    state: hostNodeState(host.state),
    cli: host.kind === 'cli',
    dev: host.deviceId.toLowerCase().endsWith(DEV_DEVICE_ID_SUFFIX),
    machineId: null,
    sameMachine: false,
    detail: host.relayHost,
    x: 0,
    y: 0,
    halfWidth: NODE_HALF_W,
    halfHeight: NODE_HALF_H,
  }))

  // 远程主机按电脑分组：同一台电脑上的 Pilot 与 Pilot Dev 共用同一个电脑标识与
  // 同一个电脑图标。
  // - 先按 deviceId 去 `-dev` 后缀分组：老数据里两个版本的 UUID 可能相同，只差后缀。
  // - deviceId 是每次安装随机生成的 UUID，真实设备上两个版本并不相同，所以再按
  //   名称归并：全是开发版的组，若它的设备名去掉 `-dev` 尾巴后与某个正式版组的
  //   设备名（或别名）一致，就并进那个正式版组。
  // `sameMachine` 只在成对的「正式版 + 开发版」上标，供悬浮提示区分同一台电脑上的两个版本。
  const hostNodesByMachine = new Map<string, TopologyNode[]>()
  hosts.forEach((host, index) => {
    const node = hostNodes[index]!
    const key = machineIdOf(host.deviceId)
    node.machineId = key
    const list = hostNodesByMachine.get(key)
    if (list) list.push(node)
    else hostNodesByMachine.set(key, [node])
  })
  const releaseGroupByName = new Map<string, string>()
  for (const [key, list] of hostNodesByMachine) {
    if (list.every((node) => node.dev)) continue
    for (const node of list) {
      const nameKey = machineNameKeyOf(node.name)
      if (nameKey.length > 0 && !releaseGroupByName.has(nameKey)) {
        releaseGroupByName.set(nameKey, key)
      }
    }
  }
  for (const [key, list] of [...hostNodesByMachine]) {
    if (!list.every((node) => node.dev)) continue
    const target = list
      .map((node) => releaseGroupByName.get(machineNameKeyOf(node.name)))
      .find((candidate): candidate is string => Boolean(candidate) && candidate !== key)
    if (!target) continue
    const merged = hostNodesByMachine.get(target)
    if (!merged) continue
    hostNodesByMachine.delete(key)
    for (const node of list) {
      node.machineId = target
      merged.push(node)
    }
  }
  for (const [, list] of hostNodesByMachine) {
    if (list.length < 2) continue
    const hasDev = list.some((node) => node.dev)
    const hasRelease = list.some((node) => !node.dev)
    if (!hasDev || !hasRelease) continue
    for (const node of list) node.sameMachine = true
  }

  const satellites: TopologyNode[] = [
    ...hostNodes,
    ...reversePeers.map((peer) => ({
      id: `peer:${peer.phoneId}`,
      kind: 'reverse' as const,
      name: peer.name,
      state: peer.online ? ('online' as const) : ('offline' as const),
      cli: false,
      dev: false,
      machineId: null,
      sameMachine: false,
      detail: peer.phoneId,
      x: 0,
      y: 0,
      halfWidth: NODE_HALF_W,
      halfHeight: NODE_HALF_H,
    })),
    ...mobiles.map((phone) => ({
      id: `mobile:${phone.phoneId}`,
      kind: 'mobile' as const,
      name: phone.name,
      state: phone.online ? ('online' as const) : ('offline' as const),
      cli: false,
      dev: false,
      machineId: null,
      sameMachine: false,
      detail: [phone.platform, phone.address].filter(Boolean).join(' · '),
      x: 0,
      y: 0,
      halfWidth: NODE_HALF_W,
      halfHeight: NODE_HALF_H,
    })),
  ]

  // 主机按电脑分组：一组 = 一个电脑图标 + 它的一个或多个 Pilot 立方体；反控对端与
  // 移动端各自单独占一个单元。
  interface OrbitUnit {
    machineId: string | null
    nodes: TopologyNode[]
    group: TopologyMachineGroup | null
  }
  const orbitUnits: OrbitUnit[] = []
  for (const [, list] of hostNodesByMachine) {
    const machineId = list[0]!.machineId as string
    orbitUnits.push({
      machineId,
      nodes: list,
      group: {
        id: machineId,
        name: (list.find((node) => !node.dev) ?? list[0]!).name,
        state: machineGroupState(list),
        x: 0,
        y: 0,
        nodeIds: list.map((node) => node.id),
        links: [],
        box: { x1: 0, y1: 0, x2: 0, y2: 0 },
      },
    })
  }
  for (const node of satellites) {
    if (node.kind !== 'host') orbitUnits.push({ machineId: null, nodes: [node], group: null })
  }
  const machineGroups: TopologyMachineGroup[] = []
  const onlineHosts = hosts.filter((host) => host.state === 'online').length

  /** 节点文字占位：名称折行后的半宽，以及状态行底边到立方体中心的距离。 */
  const labelMetrics = (node: TopologyNode): { halfWidth: number; bottom: number } => {
    const lines = nodeLabelLines(node)
    const nameWidth = Math.max(
      ...lines.map((line) => textUnits(line) * (node.kind === 'self' ? 13 : 12)),
    )
    const stateText =
      node.kind === 'self'
        ? `${onlineHosts}/${hosts.length} ${t('台在线')}`
        : `${stateLabel(node.state)}${node.dev ? ` · ${t('开发版')}` : ''}`
    return {
      halfWidth: Math.max(nameWidth, textUnits(stateText) * 10) / 2,
      bottom: NAME_OFFSET + (lines.length - 1) * NAME_LINE_HEIGHT + STATE_OFFSET + 3,
    }
  }

  /** 一个轨位单元的整体占位盒（含电脑图标、立方体、名称与状态行）。 */
  const unitBox = (unit: OrbitUnit, ux: number, uy: number): Box => {
    if (unit.group) {
      let halfWidth = ICON_HALF_W
      let bottom = NAME_OFFSET + STATE_OFFSET + 3
      unit.nodes.forEach((node, slot) => {
        const offset = (slot - (unit.nodes.length - 1) / 2) * CUBE_SPACING
        const metrics = labelMetrics(node)
        halfWidth = Math.max(halfWidth, Math.abs(offset) + Math.max(CROP_HALF_W, metrics.halfWidth))
        bottom = Math.max(bottom, metrics.bottom)
      })
      return {
        x1: ux - halfWidth,
        x2: ux + halfWidth,
        y1: uy - ICON_OFFSET - ICON_TOP,
        y2: uy + bottom,
      }
    }
    const node = unit.nodes[0]!
    const metrics = labelMetrics(node)
    const halfWidth = Math.max(CROP_HALF_W, metrics.halfWidth)
    return {
      x1: ux - halfWidth,
      x2: ux + halfWidth,
      y1: uy - CROP_HALF_TOP,
      y2: uy + metrics.bottom,
    }
  }

  /** 摆位结果：单元基准点（组中心 x 与立方体 y）。 */
  interface UnitPlace {
    unit: OrbitUnit
    ux: number
    uy: number
  }

  // 摆位分三带，不再绕本机排一圈：
  // - 上带：电脑组（电脑图标 + 它的一到多个 Pilot 立方体）
  // - 中间：本机
  // - 下带：反控对端与移动端
  // 每带内按占位盒实际宽度从左到右排，放不下就换行，行内水平居中；上下带相对
  // 本机对称拉开。所有连线都从同一侧汇入本机，不会横穿整张图，相邻单元之间
  // 至少隔 GROUP_GAP，名字不会互相压住。
  const AVAIL_WIDTH = TOPOLOGY_WIDTH - CANVAS_MARGIN * 2
  const SELF_LABEL_BOTTOM = NAME_OFFSET + STATE_OFFSET + 3
  const SELF_BLOCK = CROP_HALF_TOP + SELF_LABEL_BOTTOM

  const bandTopUnits = orbitUnits.filter((unit) => unit.group !== null)
  const bandBottomUnits = orbitUnits.filter((unit) => unit.group === null)

  /** 按可用宽度把一带的单元分成若干行，返回每行与整带高度。 */
  const packRows = (units: OrbitUnit[]): { rows: OrbitUnit[][]; height: number } => {
    const rows: OrbitUnit[][] = []
    let current: OrbitUnit[] = []
    let currentWidth = 0
    for (const unit of units) {
      const box = unitBox(unit, 0, 0)
      const width = box.x2 - box.x1
      const needed = current.length > 0 ? currentWidth + GROUP_GAP + width : width
      if (current.length > 0 && needed > AVAIL_WIDTH) {
        rows.push(current)
        current = []
        currentWidth = 0
      }
      currentWidth += (current.length > 0 ? GROUP_GAP : 0) + width
      current.push(unit)
    }
    if (current.length > 0) rows.push(current)
    let height = 0
    rows.forEach((row, index) => {
      const rowHeight = Math.max(
        ...row.map((unit) => {
          const box = unitBox(unit, 0, 0)
          return box.y2 - box.y1
        }),
      )
      height += rowHeight + (index > 0 ? ROW_GAP : 0)
    })
    return { rows, height }
  }

  const topBand = packRows(bandTopUnits)
  const bottomBand = packRows(bandBottomUnits)
  const contentHeight = topBand.height + SELF_BLOCK + bottomBand.height
  // 内容装得下就用默认画布高，装不下就按需加高（模型把实际高度交给渲染做 viewBox）。
  const needHeight = contentHeight + MIN_SELF_GAP * 2 + CANVAS_MARGIN * 2
  const height = Math.max(TOPOLOGY_HEIGHT, needHeight)
  const freeHeight = height - CANVAS_MARGIN * 2 - contentHeight
  const selfGap = clamp(freeHeight / 2, MIN_SELF_GAP, MAX_SELF_GAP)
  const contentTop = Math.max(CANVAS_MARGIN, (height - contentHeight - selfGap * 2) / 2)

  const places: UnitPlace[] = []
  /** 把一带有序地摆到 [top, …] 上，返回带底 y。 */
  const layBand = (rows: OrbitUnit[][], top: number): number => {
    let cursorY = top
    for (const row of rows) {
      const dims = row.map((unit) => {
        const box = unitBox(unit, 0, 0)
        return {
          unit,
          width: box.x2 - box.x1,
          height: box.y2 - box.y1,
          relTop: box.y1,
          relCenterX: (box.x1 + box.x2) / 2,
        }
      })
      const rowHeight = Math.max(...dims.map((d) => d.height))
      const rowWidth =
        dims.reduce((sum, d) => sum + d.width, 0) + GROUP_GAP * (dims.length - 1)
      let cursorX = (TOPOLOGY_WIDTH - rowWidth) / 2
      for (const d of dims) {
        const boxCenterX = cursorX + d.width / 2
        places.push({
          unit: d.unit,
          ux: round1(boxCenterX - d.relCenterX),
          uy: round1(cursorY + (rowHeight - d.height) / 2 - d.relTop),
        })
        cursorX += d.width + GROUP_GAP
      }
      cursorY += rowHeight + ROW_GAP
    }
    return cursorY - (rows.length > 0 ? ROW_GAP : 0)
  }

  layBand(topBand.rows, contentTop)
  self.x = CENTER_X
  self.y = round1(contentTop + topBand.height + selfGap + CROP_HALF_TOP)
  layBand(bottomBand.rows, contentTop + topBand.height + selfGap + SELF_BLOCK + selfGap)

  places.forEach((place) => {
    const unit = place.unit
    unit.nodes.forEach((node, slot) => {
      const offset = (slot - (unit.nodes.length - 1) / 2) * CUBE_SPACING
      node.x = round1(place.ux + offset)
      node.y = round1(place.uy)
    })
    const group = unit.group
    if (!group) return
    group.x = round1(place.ux)
    group.y = round1(place.uy - ICON_OFFSET)
    group.box = unitBox(unit, place.ux, place.uy)
    group.links = [...unit.nodes]
      .sort((a, b) => a.x - b.x)
      .map((node) => ({
        x1: group.x,
        y1: round1(group.y + ICON_BOTTOM),
        x2: node.x,
        y2: round1(node.y - BADGE_OFFSET - BADGE_RING),
      }))
    machineGroups.push(group)
  })

  const nodes = [self, ...satellites]
  const byId = new Map(nodes.map((node) => [node.id, node]))

  /** 节点实体占位（方块 + 徽标），曲线中段不能穿进去。 */
  const solids: Box[] = nodes.map((node) => ({
    x1: node.x - CROP_HALF_W,
    y1: node.y - CROP_HALF_TOP,
    x2: node.x + CROP_HALF_W,
    y2: node.y + CROP_HALF_BOTTOM,
  }))

  interface EdgeRequest {
    kind: TopologyEdgeKind
    from: TopologyNode
    to: TopologyNode
  }
  const requests: EdgeRequest[] = []
  hosts.forEach((host) => {
    const node = byId.get(`host:${host.id}`)
    if (!node) return
    requests.push({ kind: 'control', from: self, to: node })
    if (host.reverse === true) requests.push({ kind: 'reverse', from: node, to: self })
  })
  reversePeers.forEach((peer) => {
    const node = byId.get(`peer:${peer.phoneId}`)
    if (!node) return
    requests.push({ kind: 'attach', from: node, to: self })
    requests.push({ kind: 'reverse', from: self, to: node })
  })
  mobiles.forEach((phone) => {
    const node = byId.get(`mobile:${phone.phoneId}`)
    if (!node) return
    requests.push({ kind: 'attach', from: node, to: self })
  })

  const edges: TopologyEdge[] = []
  // 同一对节点往返的两条边要分居弦的两侧，用「无序对」记录已用过的侧向。
  const usedSideByPair = new Map<string, Set<1 | -1>>()

  for (const request of requests) {
    const { kind, from, to } = request
    const start = borderPoint(from, to.x, to.y)
    const end = borderPoint(to, from.x, from.y)
    const dx = end.x - start.x
    const dy = end.y - start.y
    const length = Math.hypot(dx, dy) || 1
    const mid = { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2 }
    // 法线先指向远离画布中心的一侧作为「向外」。
    let nx = dy / length
    let ny = -dx / length
    // 同一条弦在 from→to 与 to→from 两种方向上算出的法线互为相反数；先按节点 id
    // 把法线的正方向定下来，下面「两条反向边分居弦两侧」用的 side 才是同一个几何侧。
    if (from.id > to.id) {
      nx = -nx
      ny = -ny
    }
    if ((mid.x - CENTER_X) * nx + (mid.y - height / 2) * ny < 0) {
      nx = -nx
      ny = -ny
    }
    const bend = Math.min(BEND_MAX, Math.max(BEND_MIN, length * BEND_RATIO))
    const controlOf = (side: 1 | -1, scale: number): { x: number; y: number } => ({
      x: mid.x + nx * bend * scale * side,
      y: mid.y + ny * bend * scale * side,
    })
    const sampleAt = (
      control: { x: number; y: number },
      progress: number,
    ): { x: number; y: number } => {
      const rest = 1 - progress
      return {
        x: rest * rest * start.x + 2 * rest * progress * control.x + progress * progress * end.x,
        y: rest * rest * start.y + 2 * rest * progress * control.y + progress * progress * end.y,
      }
    }
    /** 曲线中段（去掉两头靠近节点的部分）穿进了多少个节点实体。 */
    const crossings = (control: { x: number; y: number }): number => {
      let count = 0
      for (const progress of [0.25, 0.4, 0.5, 0.6, 0.75]) {
        const point = sampleAt(control, progress)
        for (const box of solids) {
          if (point.x > box.x1 && point.x < box.x2 && point.y > box.y1 && point.y < box.y2) count++
        }
      }
      return count
    }
    const pairKey = [from.id, to.id].sort().join('|')
    const usedSides = usedSideByPair.get(pairKey) ?? new Set<1 | -1>()
    // 优先：不穿节点、且同一对节点还没用过的侧；其次不穿节点的任意侧；
    // 再次用未用过的侧但把弯度收窄；实在不行才接受穿节点。
    const candidates: { side: 1 | -1; scale: number }[] = [
      { side: 1, scale: 1 },
      { side: -1, scale: 1 },
    ]
    candidates.sort((a, b) => {
      const missA = usedSides.has(a.side) ? 1 : 0
      const missB = usedSides.has(b.side) ? 1 : 0
      if (missA !== missB) return missA - missB
      return crossings(controlOf(a.side, a.scale)) - crossings(controlOf(b.side, b.scale))
    })
    let chosen = candidates[0] as { side: 1 | -1; scale: number }
    if (crossings(controlOf(chosen.side, chosen.scale)) > 0) {
      // 不穿节点的侧都被占时，试一下把弯度收窄。
      const narrow = crossings(controlOf(chosen.side, 0.55))
      if (narrow <= crossings(controlOf(chosen.side, chosen.scale))) {
        chosen = { side: chosen.side, scale: 0.55 }
      }
    }
    usedSides.add(chosen.side)
    usedSideByPair.set(pairKey, usedSides)
    const control = controlOf(chosen.side, chosen.scale)
    const id = `${kind}:${from.id}->${to.id}`
    const dotAt = (progress: number): { x: number; y: number } => {
      const point = sampleAt(control, progress)
      return { x: round1(point.x), y: round1(point.y) }
    }
    edges.push({
      id,
      kind,
      from: from.id,
      to: to.id,
      path:
        `M ${round1(start.x)} ${round1(start.y)} ` +
        `Q ${round1(control.x)} ${round1(control.y)} ${round1(end.x)} ${round1(end.y)}`,
      dots: [dotAt(0.5)],
    })
  }

  return { width: TOPOLOGY_WIDTH, height, nodes, edges, machineGroups }
}

/**
 * 节点名折行：按 `maxUnits`（每行多少 em 宽）优先在空格处断行，单个词超长时按字符切，
 * 保证节点名完整显示不截断。空名返回空数组。
 */
export function wrapTopologyName(name: string, maxUnits = NAME_LINE_UNITS): string[] {
  const text = name.trim()
  if (!text) return []
  const lines: string[] = []
  let line = ''
  let width = 0
  const flush = (): void => {
    if (line.trim().length > 0) lines.push(line.trim())
    line = ''
    width = 0
  }
  for (const word of text.split(/\s+/)) {
    if (!word) continue
    const wordWidth = textUnits(word)
    if (line.length > 0) {
      if (width + 0.6 + wordWidth <= maxUnits) {
        line += ` ${word}`
        width += 0.6 + wordWidth
        continue
      }
      if (wordWidth <= maxUnits) {
        flush()
        line = word
        width = wordWidth
        continue
      }
    }
    for (const ch of word) {
      const w = charUnits(ch)
      if (width + w > maxUnits && line.length > 0) flush()
      line += ch
      width += w
    }
  }
  flush()
  return lines
}

function stateLabel(state: TopologyNodeState): string {
  if (state === 'online') return t('已连接')
  if (state === 'connecting') return t('连接中')
  if (state === 'error') return t('连接失败')
  return t('未连接')
}

function edgeLabel(kind: TopologyEdgeKind): string {
  if (kind === 'control') return t('控制')
  if (kind === 'reverse') return t('反向控制')
  return t('连入本机')
}

/** 立方体几何：以节点中心为基准的等轴测方块，顶面半宽 18、顶面半高 10、侧面高 18。 */
function cubePaths(x: number, y: number): { top: string; left: string; right: string } {
  const hw = CUBE_HALF_W
  const th = CUBE_TOP_HALF_H
  const sh = CUBE_SIDE_H
  return {
    top:
      `M ${round1(x)} ${round1(y - th)} L ${round1(x + hw)} ${round1(y)} ` +
      `L ${round1(x)} ${round1(y + th)} L ${round1(x - hw)} ${round1(y)} Z`,
    left:
      `M ${round1(x - hw)} ${round1(y)} L ${round1(x)} ${round1(y + th)} ` +
      `L ${round1(x)} ${round1(y + th + sh)} L ${round1(x - hw)} ${round1(y + sh)} Z`,
    right:
      `M ${round1(x + hw)} ${round1(y)} L ${round1(x)} ${round1(y + th)} ` +
      `L ${round1(x)} ${round1(y + th + sh)} L ${round1(x + hw)} ${round1(y + sh)} Z`,
  }
}

/**
 * 徽标里的图标：本机=单人、移动端=手机、Pilot 节点=字母 P。
 * 正式版是亮 P（白色），开发版是暗 P（深色），颜色由 CSS 按节点上的 `dev` 类切换。
 */
function badgeGlyph(node: TopologyNode): ReactElement {
  if (node.kind === 'self') {
    return (
      <g className="topo-badge-icon" transform={`scale(${BADGE_GLYPH_SCALE})`}>
        <circle className="topo-glyph" cx="0" cy="-2.1" r="2.1" />
        <path className="topo-glyph" d="M -4.2 3.6 C -4.2 1.3 -2.3 0 0 0 C 2.3 0 4.2 1.3 4.2 3.6 Z" />
      </g>
    )
  }
  if (node.kind === 'mobile') {
    return (
      <g className="topo-badge-icon" transform={`scale(${BADGE_GLYPH_SCALE})`}>
        <rect className="topo-glyph-line" x="-3" y="-4.6" width="6" height="9.2" rx="1.5" />
        <circle className="topo-glyph" cx="0" cy="2.6" r="0.8" />
      </g>
    )
  }
  return (
    <g className="topo-badge-icon" transform={`scale(${BADGE_GLYPH_SCALE})`}>
      <text className="topo-glyph-p" x="0" y="0" dy="0.35em" textAnchor="middle">
        P
      </text>
    </g>
  )
}

export interface PilotTopologyProps {
  hosts: RemoteHostView[]
  reversePeers: RemoteReversePeer[]
  phones?: CompanionPhone[]
}

export function PilotTopology({
  hosts,
  reversePeers,
  phones = [],
}: PilotTopologyProps): ReactElement {
  const model = buildPilotTopology(hosts, reversePeers, phones)
  const onlineHosts = hosts.filter((host) => host.state === 'online').length

  return (
    <div className="topo-wrap">
      <svg
        className="topo-canvas"
        viewBox={`0 0 ${model.width} ${model.height}`}
        role="img"
        aria-label={t('多 Pilot 拓扑图')}
        preserveAspectRatio="xMidYMid meet"
      >
        <defs>
          {EDGE_KINDS.map((kind) => (
            <marker
              key={kind}
              id={`pilot-topology-arrow-${kind}`}
              viewBox="0 0 10 10"
              refX="9"
              refY="5"
              markerWidth="6"
              markerHeight="6"
              orient="auto-start-reverse"
            >
              <path d="M 0 1 L 10 5 L 0 9 Z" className={`topo-arrow ${kind}`} />
            </marker>
          ))}
        </defs>

        <g className="topo-edges">
          {model.edges.map((edge) => (
            <g key={edge.id} className={`topo-edge ${edge.kind}`}>
              <path
                d={edge.path}
                className="topo-link"
                markerEnd={`url(#pilot-topology-arrow-${edge.kind})`}
              />
              {edge.dots.map((dot, index) => (
                <circle
                  key={`${edge.id}-dot-${index}`}
                  cx={dot.x}
                  cy={dot.y}
                  r={2.6}
                  className="topo-dot"
                />
              ))}
            </g>
          ))}
        </g>

        <g className="topo-machines">
          {model.machineGroups.map((group) => (
            <g key={group.id} className={`topo-machine ${group.state}`}>
              <title>{`${group.name} · ${t('电脑')}`}</title>
              <g className="topo-machine-icon" transform={`translate(${group.x} ${group.y})`}>
                <rect
                  className="topo-screen"
                  x={-ICON_HALF_W}
                  y={-12}
                  width={ICON_HALF_W * 2}
                  height={24}
                  rx={3}
                />
                <rect
                  className="topo-screen-inner"
                  x={-ICON_HALF_W + 3}
                  y={-9}
                  width={ICON_HALF_W * 2 - 6}
                  height={18}
                  rx={1.5}
                />
                <rect className="topo-stand" x={-3} y={12} width={6} height={3} />
                <rect className="topo-base" x={-11.5} y={15} width={23} height={2.5} rx={1.2} />
              </g>
              {group.links.map((link, index) => (
                <line
                  key={`${group.id}-link-${index}`}
                  className="topo-machine-link"
                  x1={link.x1}
                  y1={link.y1}
                  x2={link.x2}
                  y2={link.y2}
                />
              ))}
            </g>
          ))}
        </g>

        <g className="topo-nodes">
          {model.nodes.map((node) => {
            const labelLines = nodeLabelLines(node)
            const devLabel = node.dev ? ` · ${t('开发版')}` : ''
            const sameLabel = node.sameMachine ? ` · ${t('同机')}` : ''
            const stateText =
              node.kind === 'self'
                ? `${onlineHosts}/${hosts.length} ${t('台在线')}`
                : `${stateLabel(node.state)}${devLabel}`
            const kindLabel =
              node.kind === 'host'
                ? `${node.cli ? ` · ${t('命令行节点')}` : ''}${devLabel}`
                : node.kind === 'reverse'
                  ? ` · ${t('反控对端')}`
                  : node.kind === 'mobile'
                    ? ` · ${t('移动端')}`
                    : ''
            const detail = node.detail ? ` · ${node.detail}` : ''
            const title =
              node.kind === 'self'
                ? `${t('本机')} · ${stateText}`
                : `${node.name}${kindLabel} · ${stateText}${detail}${sameLabel}`
            const cube = cubePaths(node.x, node.y)
            const nodeClass =
              `topo-node ${node.kind} ${node.state}` +
              `${node.dev ? ' dev' : ''}${node.sameMachine ? ' same-machine' : ''}`
            const nameTop = node.y + NAME_OFFSET
            const stateTop = nameTop + (labelLines.length - 1) * NAME_LINE_HEIGHT + STATE_OFFSET
            return (
              <g key={node.id} className={nodeClass}>
                <title>{title}</title>
                <g className="topo-cube">
                  <ellipse
                    className="topo-cube-shadow"
                    cx={node.x}
                    cy={round1(node.y + SHADOW_OFFSET)}
                    rx={SHADOW_RX}
                    ry={SHADOW_RY}
                  />
                  <path className="topo-cube-face topo-cube-left" d={cube.left} />
                  <path className="topo-cube-face topo-cube-right" d={cube.right} />
                  <path className="topo-cube-face topo-cube-top" d={cube.top} />
                </g>
                <g className="topo-badge" transform={`translate(${node.x} ${round1(node.y - BADGE_OFFSET)})`}>
                  <circle className="topo-badge-ring" r={BADGE_RING} />
                  <circle className="topo-badge-disc" r={BADGE_DISC} />
                  {badgeGlyph(node)}
                </g>
                <text
                  x={node.x}
                  y={round1(nameTop)}
                  textAnchor="middle"
                  className="topo-node-name"
                >
                  {labelLines.map((line, index) => (
                    <tspan
                      key={`${node.id}-line-${index}`}
                      x={node.x}
                      dy={index === 0 ? 0 : NAME_LINE_HEIGHT}
                    >
                      {line}
                    </tspan>
                  ))}
                </text>
                <text
                  x={node.x}
                  y={round1(stateTop)}
                  textAnchor="middle"
                  className="topo-node-state"
                >
                  {stateText}
                </text>
              </g>
            )
          })}
        </g>
      </svg>

      <div className="topo-legend">
        {EDGE_KINDS.map((kind) => (
          <span key={kind} className="topo-legend-item">
            <i className={`topo-swatch ${kind}`} aria-hidden="true" />
            {edgeLabel(kind)}
          </span>
        ))}
        {model.machineGroups.length > 0 && (
          <span className="topo-legend-item">
            <i className="topo-swatch machine" aria-hidden="true" />
            {t('同一台电脑的 Pilot 挂在同一个电脑图标下')}
          </span>
        )}
      </div>
    </div>
  )
}
