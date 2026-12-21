/**
 * 侧栏里的「远程执行机」区块，三层：设备 → 工作区 → 会话。
 *
 * 中间那层是后补的。此前每台机器只有一个组头（设备名），机器上的会话平铺在
 * 下面，工作区只能由会话行自己用一行小字说明；对方开着好几个项目时，那一列
 * 小字就是唯一的区分，扫一眼看不出哪些会话属于同一个项目。现在机器组内部再按
 * 工作区收一层组，组头与本地工作区组同形（`session-group-header` +
 * `session-group-head` + 计数），行内那行小字因此去掉。
 *
 * 三层的缩进必须只有一层：设备行本身直接借用本地段头那套 `local-section-head` /
 * `local-section-toggle`（小字、muted、整行可点），它下面**直接**排工作区组，
 * 中间不再套 `.session-group-items`。此前设备组是一张卡片组、内部又是一层
 * `.session-group-items`（9px margin + 13px padding + 左边框），工作区组头和
 * 会话行因此比本地多缩进 22px 和 44px——「和本地分组样式一致」就不成立。
 * 现在远程工作区组的左边缘、组头高度、会话行缩进都等于本地那一段。
 *
 * 一级（段头「远程执行机」）与设备行都是本地那套 muted 小字行，层级靠字号与
 * 颜色区分；卡片只留给工作区组，也就是本地唯一的「组」。差异只用一处 `remote`
 * 徽标和设备行上的连接状态点表达。
 *
 * 设备行里只留一个按钮（本地段头是「＋」，这里是插头）——多摆一个按钮就会把
 * 设备名提前截断一截。低频且破坏性的「移除这台电脑」因此移到右键菜单里。
 */
import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import type {
  RemoteHostView,
  RemoteHostLoad,
  RemoteReversePeer,
  RemoteSessionSummary,
} from '../../../shared/types'
import { hostPressure } from '../../../shared/remote-load'
import { ChevronDownIcon, MonitorIcon, PlugIcon, TrashIcon } from '../icons'
import { t } from '../i18n'
import { Highlighted } from '../search-highlight'
import { buildRemoteWorkspaceGroups, type RemoteWorkspaceGroup } from '../remote-workspace-groups'
import { SessionRow } from './SessionRow'

const COLLAPSED_KEY = 'pilot.remote-groups.v1'
/**
 * 机器组内部「工作区组」的折叠状态。与机器折叠分开存：换了版本、清了机器状态
 * 也不该把用户手收起来的项目一起展开。
 */
const WORKSPACE_COLLAPSED_KEY = 'pilot.remote-workspace-groups.v1'
const SECTION_COLLAPSED_KEY = 'pilot.remote-section-collapsed.v1'

interface RemoteHostsGroupProps {
  hosts: RemoteHostView[]
  /** 每台机器上的会话；未连接或还没拉到时为空。 */
  sessions: Record<string, RemoteSessionSummary[]>
  active: { hostId: string; sessionId: string } | null
  /** 正在连接/断开的那台机器，组头按钮据此禁用并转圈。 */
  busyId: string | null
  /** 搜索或筛选时强制展开，与本地工作区分组的行为一致。 */
  forceExpand: boolean
  /** 侧栏搜索词：只用来高亮机器名上的命中，不参与过滤。 */
  query?: string
  onPair: () => void
  onConnect: (hostId: string) => void
  onDisconnect: (hostId: string) => void
  onRemove: (host: RemoteHostView) => void
  onSelectSession: (hostId: string, session: RemoteSessionSummary) => void
  /** 删除对方电脑上的一条会话。与本地会话行的删除按钮同一个控件、同一条链路。 */
  onDeleteSession: (hostId: string, session: RemoteSessionSummary) => void
  /** 反控开关：开启后对方（被控端）也能反过来控制/SSH 回本机。仅在已连接时可用。 */
  onSetReverse?: (hostId: string, enabled: boolean) => void
  /**
   * 打开远程桌面：经这条已建立的连接看对端屏幕并操作它。
   * 要不要开、对端插件就绪与否由弹窗自己检查，这里只负责入口。
   */
  onOpenDesktop?: (host: RemoteHostView) => void
  /**
   * 已允许反控本机的设备（被控端视角）。
   *
   * 方向与 `hosts` 相反：这些是主动连到本机、并在它那边打开反控的 Pilot，
   * 本机不能连接或移除它们，只显示在列表里和上线状态；为空就不渲染这一段。
   */
  reversePeers?: RemoteReversePeer[]
}

/** 折叠状态都存成字符串数组；读坏了就当没折叠，不让侧栏因为一段脏数据不渲染。 */
function readSet(key: string): Set<string> {
  try {
    const raw = window.localStorage.getItem(key)
    if (!raw) return new Set()
    const parsed: unknown = JSON.parse(raw)
    return new Set(Array.isArray(parsed) ? parsed.filter((item) => typeof item === 'string') : [])
  } catch {
    return new Set()
  }
}

function writeSet(key: string, value: Set<string>): void {
  try {
    window.localStorage.setItem(key, JSON.stringify([...value]))
  } catch {
    // 存储不可用时只留内存里的折叠状态，不影响使用。
  }
}

function readSectionCollapsed(): boolean {
  try {
    return window.localStorage.getItem(SECTION_COLLAPSED_KEY) === '1'
  } catch {
    return false
  }
}

function stateLabel(host: RemoteHostView): string {
  if (host.state === 'online') return t('已连接')
  if (host.state === 'connecting') return t('连接中')
  if (host.state === 'error') return t('连接失败')
  return t('未连接')
}

/**
 * 对方自己报的资源里，值得在侧栏占一行的部分。
 *
 * 只在「派过去会排队」时才显示：空闲的机器多写一行字，只是把会话列表往下推。
 * 阈值与专员调度共用一份（`shared/remote-load.ts`），界面说忙就是调度说的忙。
 */
function loadNote(load: RemoteHostLoad | undefined): string | null {
  if (!load) return null
  const { level } = hostPressure(load)
  if (level !== 'busy' && level !== 'overloaded') return null
  return t('对方也在忙：运行 {v1} 个会话、排队 {v2} 条', {
    v1: load.activeRuns,
    v2: load.queuedMessages,
  })
}

export function RemoteHostsGroup({
  hosts,
  sessions,
  active,
  busyId,
  forceExpand,
  query = '',
  onPair,
  onConnect,
  onDisconnect,
  onRemove,
  onSelectSession,
  onDeleteSession,
  onSetReverse,
  onOpenDesktop,
  reversePeers = [],
}: RemoteHostsGroupProps): ReactElement | null {
  const [collapsed, setCollapsed] = useState<Set<string>>(() => readSet(COLLAPSED_KEY))
  /**
   * 工作区组的折叠状态。键由「机器 id + 组键」拼成：两台电脑都有
   * `E:\code\agent` 时，收起来的不该是两边那一个。
   */
  const [workspaceCollapsed, setWorkspaceCollapsed] = useState<Set<string>>(() =>
    readSet(WORKSPACE_COLLAPSED_KEY),
  )
  const [sectionCollapsed, setSectionCollapsed] = useState<boolean>(() => readSectionCollapsed())
  /** 组头右键菜单：设备级动作（连接/断开、移除）都在这里，组头本身只留一个按钮。 */
  const [menu, setMenu] = useState<{ x: number; y: number; host: RemoteHostView } | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    writeSet(COLLAPSED_KEY, collapsed)
  }, [collapsed])

  useEffect(() => {
    writeSet(WORKSPACE_COLLAPSED_KEY, workspaceCollapsed)
  }, [workspaceCollapsed])

  useEffect(() => {
    try {
      window.localStorage.setItem(SECTION_COLLAPSED_KEY, sectionCollapsed ? '1' : '0')
    } catch {
      // 同上。
    }
  }, [sectionCollapsed])

  useEffect(() => {
    if (!menu) return
    const close = (event: PointerEvent): void => {
      if (menuRef.current?.contains(event.target as Node)) return
      setMenu(null)
    }
    window.addEventListener('pointerdown', close)
    return () => window.removeEventListener('pointerdown', close)
  }, [menu])

  const total = useMemo(
    () => Object.values(sessions).reduce((sum, list) => sum + list.length, 0),
    [sessions],
  )
  const online = useMemo(
    () => hosts.filter((host) => host.state === 'online').length,
    [hosts],
  )
  /**
   * 每台机器上的会话按工作区收成组。
   *
   * 在这里一次算完而不是渲染时逐台算：`hosts.map` 的回调里不能调 hooks，
   * 而这个结果只依赖 `sessions` 整张表。
   */
  const workspaceGroups = useMemo(() => {
    const table: Record<string, RemoteWorkspaceGroup[]> = {}
    for (const [hostId, list] of Object.entries(sessions)) {
      table[hostId] = buildRemoteWorkspaceGroups(list)
    }
    return table
  }, [sessions])

  // 一台机器都没有时整个区块不占位置：入口行由侧栏自己渲染，
  // 这样搜索、按工作区筛选时不会冒出一条空行。只有反控对端时仍要占位，
  // 否则被控端在侧栏里看不到是谁连着自己。
  if (hosts.length === 0 && reversePeers.length === 0) return null

  const toggle = (id: string): void => {
    setCollapsed((previous) => {
      const next = new Set(previous)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const toggleWorkspace = (key: string): void => {
    setWorkspaceCollapsed((previous) => {
      const next = new Set(previous)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const folded = !forceExpand && sectionCollapsed
  const sectionLabel = folded ? t('展开远程执行机会话') : t('收起远程执行机会话')

  return (
    <div className="remote-section">
      {/* 这一段与上面「本地」那段必须是同一个控件：整行是一个可点的收起开关，
          左箭头、名称、右侧计数，加号固定 24×24 站在最右（本地组头同款位置）。 */}
      <div className={`local-section-head remote-section-head${folded ? ' collapsed' : ''}`}>
        <button
          type="button"
          className="local-section-toggle"
          aria-expanded={folded ? 'false' : 'true'}
          aria-label={sectionLabel}
          title={sectionLabel}
          disabled={forceExpand}
          onClick={() => setSectionCollapsed((value) => !value)}
        >
          <ChevronDownIcon width={12} height={12} className="session-group-chevron" />
          <span className="local-section-name">{t('远程执行机')}</span>
          <span
            className="local-section-count"
            title={t('{count} 台远程执行机，{sessions} 条远程会话', {
              count: hosts.length,
              sessions: total,
            })}
          >
            {t('{online}/{count} 台在线 · {sessions} 会话', {
              online,
              count: hosts.length,
              sessions: total,
            })}
          </span>
        </button>
        <button
          type="button"
          className="session-group-add remote-section-add"
          title={t('接入远程电脑')}
          aria-label={t('接入远程电脑')}
          onClick={onPair}
        >
          ＋
        </button>
      </div>

      {folded
        ? null
        : hosts.map((host) => {
            const isCollapsed = !forceExpand && collapsed.has(host.id)
            const list = sessions[host.id] ?? []
            const busy = busyId === host.id
            const online = host.state === 'online'
            return (
              <div
                key={host.id}
                className={`session-group remote-host${isCollapsed ? ' collapsed' : ''}`}
              >
                {/* 设备行就是本地段头那一行：同样的字号、内边距与右对齐计数。
                    它不再是卡片组头，否则设备（一台电脑）与工作区（一个项目）
                    会长成同一个控件，层级靠缩进才分得出来。 */}
                <div
                  className="local-section-head remote-host-head"
                  onContextMenu={(event) => {
                    event.preventDefault()
                    setMenu({ x: event.clientX, y: event.clientY, host })
                  }}
                >
                  <button
                    type="button"
                    className="local-section-toggle"
                    disabled={forceExpand}
                    aria-expanded={!isCollapsed}
                    // 悬浮说明把「连上没」与「还有多大力气」一次说完：侧栏宽度不够
                    // 把两份信息都摆在行内，而挑哪台机器时恰好需要一起看。
                    title={[
                      host.deviceName,
                      host.relayHost,
                      stateLabel(host),
                      online && host.load
                        ? t('运行 {v1} 个会话、排队 {v2} 条（共 {v3} 条）', {
                            v1: host.load.activeRuns,
                            v2: host.load.queuedMessages,
                            v3: host.load.sessions,
                          })
                        : null,
                    ]
                      .filter(Boolean)
                      .join('\n')}
                    onClick={() => toggle(host.id)}
                  >
                    <ChevronDownIcon width={12} height={12} className="session-group-chevron" />
                    <span className="session-group-name">
                      <Highlighted text={host.deviceName} query={query} />
                    </span>
                    {/* 连接状态点排在名字右侧，位置与本机工作组里那颗「当前工作区」
                        点一致。放在名字前面会把设备名整体右移 13px（7px 点 + 6px
                        间距），与上面本地工作区名对不齐——两段列表合起来看，第一
                        眼看到的就是这个缩进差。 */}
                    <i className={`remote-dot is-${host.state}`} aria-hidden="true" />
                    {/* 已连上时不再写「已连接」：本机工作区分组在这里只有一个计数，
                        一个字多出来就把设备名挤窄一截。没连上才必须说清楚——那时
                        组里没有会话，读者得知道是「对方没内容」还是「还没连上」。 */}
                    {online ? null : (
                      <span className="remote-group-state">{stateLabel(host)}</span>
                    )}
                    {online ? <span className="session-group-count">{list.length}</span> : null}
                  </button>
                  <button
                    type="button"
                    className="session-group-add remote-group-toggle"
                    title={
                      online
                        ? t('断开 {v1}', { v1: host.deviceName })
                        : t('连接 {v1}', { v1: host.deviceName })
                    }
                    aria-label={online ? t('断开') : t('连接')}
                    disabled={busy}
                    onClick={() => (online ? onDisconnect(host.id) : onConnect(host.id))}
                  >
                    {busy ? <i className="spinner small" /> : <PlugIcon width={12} height={12} />}
                  </button>
                </div>

                {/* 这里不再包 `.session-group-items`：那一层是「卡片组里的内容」，
                    自带 9px margin + 13px padding + 左边框。设备行已经是一条 muted
                    标签行，它下面直接就是工作区组（与本地那个卡片组同级同 x）。 */}
                <div className="remote-host-body">
                  {host.state === 'error' && host.error ? (
                    <div className="remote-group-error">{host.error}</div>
                  ) : null}
                  {online && loadNote(host.load) ? (
                    <div className="remote-group-load">{loadNote(host.load)}</div>
                  ) : null}
                  {!online ? (
                    <div className="remote-group-placeholder">
                      {host.state === 'connecting'
                        ? t('正在连接…')
                        : t('未连接。点组头的插头按钮连上后才会显示对方的会话。')}
                    </div>
                  ) : list.length === 0 ? (
                    <div className="remote-group-placeholder">{t('这台电脑上还没有会话。')}</div>
                  ) : (
                    (workspaceGroups[host.id] ?? []).map((group) => {
                      const groupKey = `${host.id}\u0000${group.key}`
                      const groupCollapsed = !forceExpand && workspaceCollapsed.has(groupKey)
                      const groupCurrent =
                        active?.hostId === host.id &&
                        group.sessions.some((session) => session.id === active.sessionId)
                      return (
                        <div
                          key={group.key}
                          className={`session-group remote-workspace-group${
                            groupCollapsed ? ' collapsed' : ''
                          }${groupCurrent ? ' is-current' : ''}`}
                        >
                          <div className="session-group-header">
                            <button
                              type="button"
                              className="session-group-head"
                              disabled={forceExpand}
                              aria-expanded={!groupCollapsed}
                              // 组头只放工作区名，完整路径进悬浮说明：对方两个项目
                              // 同名时，光看名字分不出来。
                              title={`${group.name}\n${group.path}`}
                              onClick={() => toggleWorkspace(groupKey)}
                            >
                              <ChevronDownIcon
                                width={12}
                                height={12}
                                className="session-group-chevron"
                              />
                              <span className="session-group-name">
                                <Highlighted text={group.name} query={query} />
                              </span>
                              <span className="session-group-count">
                                {group.sessions.length}
                              </span>
                            </button>
                          </div>
                          {groupCollapsed ? null : (
                            <div className="session-group-items">
                              {group.sessions.map((session) => (
                                <SessionRow
                                  key={session.id}
                                  session={session}
                                  active={
                                    active?.hostId === host.id &&
                                    active.sessionId === session.id
                                  }
                                  query={query}
                                  remote
                                  onSelect={() => onSelectSession(host.id, session)}
                                  onDelete={() => onDeleteSession(host.id, session)}
                                />
                              ))}
                            </div>
                          )}
                        </div>
                      )
                    })
                  )}
                </div>
              </div>
            )
          })}

      {folded || reversePeers.length === 0 ? null : (
        <div className="remote-reverse-section">
          <div className="local-section-head remote-reverse-head">
            <span className="local-section-name">{t('反控本机的设备')}</span>
          </div>
          {reversePeers.map((peer) => (
            <div className="local-section-head remote-reverse-peer" key={peer.phoneId}>
              <span className="remote-reverse-name">
                <Highlighted text={peer.name} query={query} />
              </span>
              <i
                className={`remote-dot ${peer.online ? 'is-online' : 'is-offline'}`}
                aria-hidden="true"
              />
              <span className="remote-reverse-state">
                {peer.online ? t('已连接') : t('未连接')}
              </span>
            </div>
          ))}
        </div>
      )}

      {menu ? (
        <div
          ref={menuRef}
          className="sidebar-context-menu"
          role="menu"
          style={{ left: menu.x, top: menu.y }}
          onPointerDown={(event) => event.stopPropagation()}
        >
          <div className="sidebar-context-path" title={menu.host.relayHost}>
            {menu.host.deviceName}
          </div>
          <button
            type="button"
            role="menuitem"
            className="sidebar-context-item"
            onClick={() => {
              const isOnline = menu.host.state === 'online'
              if (isOnline) onDisconnect(menu.host.id)
              else onConnect(menu.host.id)
              setMenu(null)
            }}
          >
            <PlugIcon width={13} height={13} />
            {menu.host.state === 'online' ? t('断开') : t('连接')}
          </button>
          {onOpenDesktop && menu.host.state === 'online' ? (
            <button
              type="button"
              role="menuitem"
              className="sidebar-context-item"
              onClick={() => {
                onOpenDesktop(menu.host)
                setMenu(null)
              }}
            >
              <MonitorIcon width={13} height={13} />
              {t('远程桌面')}
            </button>
          ) : null}
          {onSetReverse && menu.host.state === 'online' ? (
            <button
              type="button"
              role="menuitem"
              className="sidebar-context-item"
              onClick={() => {
                onSetReverse(menu.host.id, menu.host.reverse !== true)
                setMenu(null)
              }}
            >
              <PlugIcon width={13} height={13} />
              {menu.host.reverse === true
                ? t('关闭反控（对方不能再控制本机）')
                : t('开启反控（允许对方控制本机）')}
            </button>
          ) : null}
          <button
            type="button"
            role="menuitem"
            className="sidebar-context-item"
            onClick={() => {
              onRemove(menu.host)
              setMenu(null)
            }}
          >
            <TrashIcon width={13} height={13} />
            {t('移除这台远程电脑')}
          </button>
        </div>
      ) : null}
    </div>
  )
}
