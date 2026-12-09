/**
 * 侧栏里的「远程执行机」区块：每台已配对的远程电脑是一个工作区组，
 * 组内是那台机器上的会话。
 *
 * 分组、折叠和会话行都复用本地工作区那套 `session-group-*` / `session-item`
 * 类名，所以两边的间距、hover、当前项高亮保持一致；差异只用一处 `remote`
 * 徽标和组头上的连接状态点表达——「这台机器的活儿在哪执行」是靠着色和
 * 文案说的，不是靠另开一个界面。
 *
 * 与本地那一段的对齐在这里是硬要求：块头直接套 `local-section-head` /
 * `local-section-toggle`，组头里只留一个按钮（本地是「＋」，这里是插头）——
 * 多摆一个按钮就会把设备名提前截断一截，两段列表合起来看就像两种控件。
 * 低频且破坏性的「移除这台电脑」因此移到组头右键菜单里。
 */
import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import type { RemoteHostView, RemoteSessionSummary } from '../../../shared/types'
import { ChevronDownIcon, PlugIcon, TrashIcon } from '../icons'
import { t } from '../i18n'
import { Highlighted } from '../search-highlight'
import { SessionRow } from './SessionRow'

const COLLAPSED_KEY = 'pilot.remote-groups.v1'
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
}

function readCollapsed(): Set<string> {
  try {
    const raw = window.localStorage.getItem(COLLAPSED_KEY)
    if (!raw) return new Set()
    const parsed: unknown = JSON.parse(raw)
    return new Set(Array.isArray(parsed) ? parsed.filter((item) => typeof item === 'string') : [])
  } catch {
    return new Set()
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
}: RemoteHostsGroupProps): ReactElement | null {
  const [collapsed, setCollapsed] = useState<Set<string>>(() => readCollapsed())
  const [sectionCollapsed, setSectionCollapsed] = useState<boolean>(() => readSectionCollapsed())
  /** 组头右键菜单：设备级动作（连接/断开、移除）都在这里，组头本身只留一个按钮。 */
  const [menu, setMenu] = useState<{ x: number; y: number; host: RemoteHostView } | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    try {
      window.localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...collapsed]))
    } catch {
      // 存储不可用时只留内存里的折叠状态，不影响使用。
    }
  }, [collapsed])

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

  // 一台机器都没有时整个区块不占位置：入口行由侧栏自己渲染，
  // 这样搜索、按工作区筛选时不会冒出一条空行。
  if (hosts.length === 0) return null

  const toggle = (id: string): void => {
    setCollapsed((previous) => {
      const next = new Set(previous)
      if (next.has(id)) next.delete(id)
      else next.add(id)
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
                className={`session-group remote-group${isCollapsed ? ' collapsed' : ''}${
                  active?.hostId === host.id ? ' is-current' : ''
                }`}
              >
                <div
                  className="session-group-header"
                  onContextMenu={(event) => {
                    event.preventDefault()
                    setMenu({ x: event.clientX, y: event.clientY, host })
                  }}
                >
                  <button
                    type="button"
                    className="session-group-head"
                    disabled={forceExpand}
                    aria-expanded={!isCollapsed}
                    title={`${host.deviceName}\n${host.relayHost}\n${stateLabel(host)}`}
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

                <div className="session-group-items">
                  {host.state === 'error' && host.error ? (
                    <div className="remote-group-error">{host.error}</div>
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
                    list.map((session) => (
                      <SessionRow
                        key={session.id}
                        session={session}
                        active={active?.hostId === host.id && active.sessionId === session.id}
                        query={query}
                        remote
                        workspaceName={session.workspaceName}
                        onSelect={() => onSelectSession(host.id, session)}
                        onDelete={() => onDeleteSession(host.id, session)}
                      />
                    ))
                  )}
                </div>
              </div>
            )
          })}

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
