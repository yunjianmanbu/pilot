/**
 * 侧栏里的「远程执行机」区块：每台已配对的远程电脑是一个工作区组，
 * 组内是那台机器上的会话。
 *
 * 分组、折叠和会话行都复用本地工作区那套 `session-group-*` / `session-item`
 * 类名，所以两边的间距、hover、当前项高亮保持一致；差异只用一处 `remote`
 * 徽标和组头上的连接状态点表达——「这台机器的活儿在哪执行」是靠着色和
 * 文案说的，不是靠另开一个界面。
 */
import { useEffect, useMemo, useState, type ReactElement } from 'react'
import type { RemoteHostView, SessionSummary } from '../../../shared/types'
import { ChevronDownIcon, PlugIcon, TrashIcon } from '../icons'
import { formatElapsedSince, formatRelative } from '../ui'
import { t } from '../i18n'
import { Highlighted } from '../search-highlight'

const COLLAPSED_KEY = 'pilot.remote-groups.v1'

interface RemoteHostsGroupProps {
  hosts: RemoteHostView[]
  /** 每台机器上的会话；未连接或还没拉到时为空。 */
  sessions: Record<string, SessionSummary[]>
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
  onSelectSession: (hostId: string, session: SessionSummary) => void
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
}: RemoteHostsGroupProps): ReactElement | null {
  const [collapsed, setCollapsed] = useState<Set<string>>(() => readCollapsed())

  useEffect(() => {
    try {
      window.localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...collapsed]))
    } catch {
      // 存储不可用时只留内存里的折叠状态，不影响使用。
    }
  }, [collapsed])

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

  return (
    <div className="remote-section">
      <div className="remote-section-head">
        <span>{t('远程执行机')}</span>
        {/* 这个数字挨着「远程执行机」四个字，读起来就是台数，所以放机器数；
            会话条数放在 title 里，不抢位。 */}
        <span
          className="remote-section-count"
          title={t('{count} 台远程执行机，{sessions} 条远程会话', {
            count: hosts.length,
            sessions: total,
          })}
        >
          {online}/{hosts.length}
        </span>
        <button
          type="button"
          className="remote-section-add"
          title={t('接入远程电脑')}
          onClick={onPair}
        >
          ＋
        </button>
      </div>

      {hosts.map((host) => {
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
            <div className="session-group-header">
              <button
                type="button"
                className="session-group-head"
                disabled={forceExpand}
                aria-expanded={!isCollapsed}
                title={`${host.deviceName}\n${host.relayHost}\n${stateLabel(host)}`}
                onClick={() => toggle(host.id)}
              >
                <ChevronDownIcon width={12} height={12} className="session-group-chevron" />
                <i className={`remote-dot is-${host.state}`} aria-hidden="true" />
                <span className="session-group-name">
                  <Highlighted text={host.deviceName} query={query} />
                </span>
                <span className="remote-group-state">{stateLabel(host)}</span>
                {online ? <span className="session-group-count">{list.length}</span> : null}
              </button>
              <button
                type="button"
                className="session-group-add remote-group-toggle"
                title={online ? t('断开 {v1}', { v1: host.deviceName }) : t('连接 {v1}', { v1: host.deviceName })}
                aria-label={online ? t('断开') : t('连接')}
                disabled={busy}
                onClick={() => (online ? onDisconnect(host.id) : onConnect(host.id))}
              >
                {busy ? <i className="spinner small" /> : <PlugIcon width={12} height={12} />}
              </button>
              <button
                type="button"
                className="session-group-add remote-group-remove"
                title={t('移除这台远程电脑')}
                aria-label={t('移除这台远程电脑')}
                onClick={() => onRemove(host)}
              >
                <TrashIcon width={12} height={12} />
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
                  <div
                    key={session.id}
                    className={`session-item${
                      active?.hostId === host.id && active.sessionId === session.id
                        ? ' is-active'
                        : ''
                    }`}
                  >
                    <button
                      type="button"
                      className="session-main"
                      title={`${session.title}\n${session.workspacePath}`}
                      onClick={() => onSelectSession(host.id, session)}
                    >
                      <span className="session-title">
                        <span className="session-title-text">
                          {/* 远程会话不参与侧栏过滤，但标题里命中搜索词时要看得出来。 */}
                          {session.title ? (
                            <Highlighted text={session.title} query={query ?? ''} />
                          ) : (
                            t('未命名会话')
                          )}
                        </span>
                        <span className="session-badge remote" title={t('在这台远程电脑上执行')}>
                          {t('远程')}
                        </span>
                        {session.running ? <i className="run-dot" title={t('正在执行')} /> : null}
                      </span>
                      <span className="session-meta">
                        <span className="session-time">
                          {session.running && session.runStartedAt
                            ? t('已运行 {v1}', {
                                v1: formatElapsedSince(session.runStartedAt),
                              })
                            : formatRelative(session.updatedAt)}
                        </span>
                      </span>
                    </button>
                  </div>
                ))
              )}
            </div>
          </div>
        )
      })}
    </div>
  )
}
