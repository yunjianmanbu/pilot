/**
 * 「远程 Pilot」管理面板：作为控制端（A 端）的一站式入口。
 *
 * 侧栏的 `RemoteHostsGroup` 只能显示在线主机的会话树，配对入口藏在一个小小的
 * 「＋」按钮里，反控开关和移除藏在右键菜单里，未连接的机器几乎看不到配置。
 * 这个面板把这些集中到一页：接入、连接/断开、反控开关、移除，以及这台机器上
 * 的会话入口；面板里也写清楚会话里怎么调用远程能力（`remote_pilot` /
 * `remote_ssh`，后者每次调用前都会弹框请用户授权）。
 */
import type { ReactElement } from 'react'
import type { RemoteHostView, RemoteSessionSummary } from '../../../shared/types'
import { PlugIcon, PlusIcon, RefreshIcon, TrashIcon } from '../icons'
import { t } from '../i18n'
import { formatRelative } from '../ui'

interface RemotePilotsPanelProps {
  hosts: RemoteHostView[]
  /** 每台机器上的会话；未连接时为空。 */
  sessions: Record<string, RemoteSessionSummary[]>
  /** 正在连接/断开的那台机器。 */
  busyId: string | null
  onPair: () => void
  onRefresh: () => Promise<RemoteHostView[] | void> | void
  onConnect: (hostId: string) => void
  onDisconnect: (hostId: string) => void
  onRemove: (host: RemoteHostView) => void
  onSetReverse: (hostId: string, enabled: boolean) => void
  /** 在本机打开系统终端，ssh 到这台远程电脑。 */
  onOpenSshTerminal: (hostId: string) => void
  onSelectSession: (hostId: string, session: RemoteSessionSummary) => void
}

function stateLabel(host: RemoteHostView): string {
  if (host.state === 'online') return t('已连接')
  if (host.state === 'connecting') return t('连接中')
  if (host.state === 'error') return t('连接失败')
  return t('未连接')
}

export function RemotePilotsPanel({
  hosts,
  sessions,
  busyId,
  onPair,
  onRefresh,
  onConnect,
  onDisconnect,
  onRemove,
  onSetReverse,
  onOpenSshTerminal,
  onSelectSession,
}: RemotePilotsPanelProps): ReactElement {
  const onlineCount = hosts.filter((host) => host.state === 'online').length
  const reverseCount = hosts.filter((host) => host.reverse).length

  return (
    <div className="page panel-page plugins-page">
      <div className="page-head">
        <div>
          <div className="page-eyebrow">
            <PlugIcon width={13} height={13} />
            {t('远程 Pilot')}
          </div>
          <h1>{t('远程 Pilot 管理')}</h1>
          <p>
            {t(
              '在这里接入、连接和配置别的电脑上的 Pilot。连上之后可以在会话里直接让它干活：派任务用 remote_pilot，执行命令或 SSH 用 remote_ssh（每次调用前会弹框请你授权）。',
            )}
          </p>
        </div>
        <div className="stat-strip">
          <div className="stat">
            <strong>{hosts.length}</strong>
            <span>{t('台已接入')}</span>
          </div>
          <div className="stat">
            <strong>{onlineCount}</strong>
            <span>{t('台在线')}</span>
          </div>
          <div className="stat">
            <strong>{reverseCount}</strong>
            <span>{t('台允许反控')}</span>
          </div>
        </div>
      </div>

      {hosts.length === 0 ? (
        <div className="empty-panel">
          <PlugIcon width={22} height={22} />
          <strong>{t('还没有接入远程 Pilot')}</strong>
          <p>
            {t(
              '在被控那台电脑的「手机连接」里生成接入码，再回到这里点「接入远程电脑」；没有界面的命令行节点可以在同一个弹框里登记。',
            )}
          </p>
          <button type="button" className="button primary" onClick={onPair}>
            <PlusIcon width={14} height={14} /> {t('接入远程电脑')}
          </button>
        </div>
      ) : (
        <>
          <div className="plugins-actions">
            <button type="button" className="button primary" onClick={onPair}>
              <PlusIcon width={14} height={14} /> {t('接入远程电脑')}
            </button>
            <button
              type="button"
              className="button ghost"
              onClick={() => void onRefresh()}
            >
              <RefreshIcon width={14} height={14} /> {t('刷新状态')}
            </button>
          </div>

          <div className="plugins-grid">
            {hosts.map((host) => {
              const online = host.state === 'online'
              const busy = busyId === host.id
              const list = sessions[host.id] ?? []
              return (
                <article className="plugins-card" key={host.id}>
                  <div className="plugins-card-head">
                    <div>
                      <h3>{host.deviceName}</h3>
                      <div className="plugins-meta">
                        <span
                          className={`tools-chip${online ? ' ok' : host.state === 'error' ? ' warn' : ''}`}
                        >
                          {stateLabel(host)}
                        </span>
                        <span className="tools-chip">
                          {host.kind === 'cli' ? t('命令行节点') : t('桌面端')}
                        </span>
                        <span className={`tools-chip${host.reverse ? ' ok' : ''}`}>
                          {host.reverse ? t('已允许反控') : t('反控关闭')}
                        </span>
                        {online && host.load ? (
                          <span className="tools-chip">
                            {t('运行 {v1} 个会话', { v1: host.load.activeRuns })}
                          </span>
                        ) : null}
                      </div>
                    </div>
                  </div>

                  <p className="plugins-summary">
                    {host.reverse
                      ? t(
                          '反控已开启：这台机器可以反向连回本机执行 ssh，每次调用都要在本机弹框授权。',
                        )
                      : t(
                          '反控关闭：本机可以控制它；打开后它也能反向在本机执行 ssh 命令。',
                        )}
                  </p>

                  <div className="plugins-facts">
                    <div>
                      <span>{t('中继')}</span>
                      <code>{host.relayHost}</code>
                    </div>
                    <div>
                      <span>{t('设备标识')}</span>
                      <code>{host.deviceId}</code>
                    </div>
                    <div>
                      <span>{t('接入时间')}</span>
                      <code>{formatRelative(host.addedAt)}</code>
                    </div>
                    {host.connectedAt ? (
                      <div>
                        <span>{t('本次连接')}</span>
                        <code>{formatRelative(host.connectedAt)}</code>
                      </div>
                    ) : null}
                  </div>

                  {host.error ? (
                    <div className="tools-error plugins-alert">{host.error}</div>
                  ) : null}

                  <div className="plugins-actions">
                    {online ? (
                      <button
                        type="button"
                        className="button ghost"
                        disabled={busy}
                        onClick={() => onDisconnect(host.id)}
                      >
                        {busy ? t('处理中…') : t('断开连接')}
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="button primary"
                        disabled={busy}
                        onClick={() => onConnect(host.id)}
                      >
                        {busy ? t('处理中…') : t('连接')}
                      </button>
                    )}
                    <button
                      type="button"
                      className="button ghost"
                      disabled={busy || !online}
                      title={
                        online
                          ? undefined
                          : t('先连上这台机器再切换反控开关')
                      }
                      onClick={() => onSetReverse(host.id, !host.reverse)}
                    >
                      {host.reverse ? t('关闭反控') : t('开启反控')}
                    </button>
                    <button
                      type="button"
                      className="button ghost"
                      disabled={busy || !online}
                      title={online ? t('在系统终端里 ssh 到这台机器') : t('先连上这台机器再打开 SSH 终端')}
                      onClick={() => onOpenSshTerminal(host.id)}
                    >
                      {t('打开 SSH 终端')}
                    </button>
                    <button
                      type="button"
                      className="button ghost small danger"
                      disabled={busy}
                      onClick={() => onRemove(host)}
                    >
                      <TrashIcon width={13} height={13} /> {t('移除')}
                    </button>
                  </div>

                  {online && list.length > 0 ? (
                    <div className="plugins-sessions">
                      <span>{t('会话')}</span>
                      <div className="plugins-sessions-list">
                        {list.slice(0, 6).map((session) => {
                          const title = session.title || t('未命名会话')
                          return (
                            <button
                              key={session.id}
                              type="button"
                              className="button ghost small"
                              title={title}
                              onClick={() => onSelectSession(host.id, session)}
                            >
                              <span className="plugins-session-title">{title}</span>
                            </button>
                          )
                        })}
                      </div>
                    </div>
                  ) : null}
                </article>
              )
            })}
          </div>
        </>
      )}
    </div>
  )
}
