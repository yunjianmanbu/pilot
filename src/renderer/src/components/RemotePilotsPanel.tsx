/**
 * 「远程 Pilot」管理面板：作为控制端（A 端）的一站式入口。
 *
 * 侧栏的 `RemoteHostsGroup` 只能显示在线主机的会话树，配对入口藏在一个小小的
 * 「＋」按钮里，反控开关和移除藏在右键菜单里，未连接的机器几乎看不到配置。
 * 这个面板把这些集中到一页：接入、连接/断开、反控开关、移除，以及这台机器上
 * 的会话入口；面板里也写清楚会话里怎么调用远程能力（`remote_pilot` /
 * `remote_ssh`，后者每次调用前都会弹框请用户授权）。
 */
import { useEffect, useRef, useState, type ReactElement } from 'react'
import type {
  CompanionPhone,
  RemoteHostView,
  RemoteReversePeer,
  RemoteSessionSummary,
  RemoteSshFix,
} from '../../../shared/types'
import { MonitorIcon, PencilIcon, PlugIcon, PlusIcon, RefreshIcon, TrashIcon } from '../icons'
import { t } from '../i18n'
import { PilotTopology } from './PilotTopology'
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
  /** 在本机内嵌终端面板里 ssh 到这台远程电脑（同局域网直连优先，否则走中继）。 */
  onOpenSshTerminal: (hostId: string) => void
  /** 打开远程桌面：经这条已建立的连接看对端屏幕并操作它（与侧栏右键菜单同一路）。 */
  onOpenDesktop?: (host: RemoteHostView) => void
  /** 停掉这台机器上正在跑的一条会话（对端 `chat.stop`）。 */
  onStopSession?: (hostId: string, sessionId: string) => void
  /** 对方没开 SSH 时可执行的修复动作：让对方那台电脑打开系统授权设置页。 */
  onRunSshFix?: (hostId: string, fix: RemoteSshFix) => void
  /**
   * 给这台远程电脑改本机显示名（空字符串 = 恢复对方自报的名字）。
   * 返回 true 表示已落盘，面板才退出编辑态；false 时保留输入框让用户重试。
   */
  onRename: (hostId: string, name: string) => Promise<boolean>
  /**
   * 最近一次点击「打开 SSH 终端」的结果。
   * 以前结果只进通知历史（铃铛），点了之后卡片上什么都没变，看起来就像按钮没反应。
   */
  sshNotice: {
    hostId: string
    level: 'info' | 'error'
    text: string
    /** 对方没开 SSH 且对端支持远程打开设置页时的修复动作；有才显示按钮。 */
    fix?: RemoteSshFix | null
  } | null
  /** 已允许反控本机的 Pilot（被控端视角）；没有就是空数组。 */
  reversePeers: RemoteReversePeer[]
  /** 已配对的移动端（手机连接服务的设备列表）；拓扑图里画成连入本机的节点。 */
  phones?: CompanionPhone[]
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
  onOpenDesktop,
  onStopSession,
  onRunSshFix,
  onRename,
  sshNotice,
  reversePeers,
  phones = [],
  onSelectSession,
}: RemotePilotsPanelProps): ReactElement {
  const onlineCount = hosts.filter((host) => host.state === 'online').length
  const reverseCount = hosts.filter((host) => host.reverse).length
  /** 正在改名的机器与输入框里的草稿。 */
  const [renaming, setRenaming] = useState<{ id: string; value: string } | null>(null)
  const [savingName, setSavingName] = useState('')
  const renameInputRef = useRef<HTMLInputElement | null>(null)

  /** 改名输入框是点了「修改名称」按钮才出现的；出现后由这里把焦点送进去，
   *  不用 autoFocus（autoFocus 会在挂载时抢底栏方向键的落点）。 */
  useEffect(() => {
    if (renaming) renameInputRef.current?.focus()
  }, [renaming?.id])

  /**
   * 保存改名。空输入 = 清掉别名，恢复显示对方自报的设备名（与后端的口径一致）；
   * 改名只改本机登记表里的显示名，不向对方发请求，所以离线机器也能改。
   */
  const saveRename = async (hostId: string): Promise<void> => {
    if (renaming?.id !== hostId) return
    setSavingName(hostId)
    try {
      const ok = await onRename(hostId, renaming.value.trim())
      if (ok) setRenaming(null)
    } finally {
      setSavingName('')
    }
  }

  return (
    <div className="page panel-page plugins-page unified-page">
      <div className="page-head">
        <div>
          <div className="page-eyebrow">
            <PlugIcon width={13} height={13} />
            {t('远程 Pilot')}
          </div>
          <h1>{t('远程 Pilot 管理')}</h1>
          <p>
            {t(
              '在这里接入、连接和配置别的电脑上的 Pilot。连上之后可以在会话里直接让它干活：派任务用 remote_pilot，执行命令或 SSH 用 remote_ssh（每个任务首次调用前会弹框请你授权，批准后同一次任务内不再重复询问）。',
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

      {hosts.length > 0 || reversePeers.length > 0 || phones.length > 0 ? (
        <section className="plugins-section">
          <div className="plugins-section-head">
            <h3>{t('多 Pilot 拓扑图')}</h3>
          </div>
          <p className="plugins-summary">
            {t(
              '中心是本机：周围是已接入的远程 Pilot、允许反控本机的 Pilot 和已连接的移动端，连线上的箭头标出控制、反向控制与连入本机的方向。',
            )}
          </p>
          <PilotTopology hosts={hosts} reversePeers={reversePeers} phones={phones} />
        </section>
      ) : null}

      {reversePeers.length > 0 ? (
        <section className="plugins-section">
          <div className="plugins-section-head">
            <h3>{t('已允许反控本机的 Pilot')}</h3>
          </div>
          <p className="plugins-summary">
            {t(
              '别的 Pilot 连到本机并打开了反控后会出现在这里：本机可以通过 remote_pilot / remote_ssh 反向调用它们。',
            )}
          </p>
          <div className="plugins-grid">
            {reversePeers.map((peer) => (
              <article className="plugins-card" key={peer.phoneId}>
                <div className="plugins-card-head">
                  <div>
                    <h3>{peer.name}</h3>
                    <div className="plugins-meta">
                      <span className={`tools-chip${peer.online ? ' ok' : ''}`}>
                        {peer.online ? t('已连接') : t('未连接')}
                      </span>
                      <span className="tools-chip">{t('反控对端')}</span>
                    </div>
                  </div>
                </div>
                <div className="plugins-facts">
                  <div>
                    <span>{t('设备标识')}</span>
                    <code>{peer.phoneId}</code>
                  </div>
                  <div>
                    <span>{t('接入时间')}</span>
                    <code>{formatRelative(peer.pairedAt)}</code>
                  </div>
                </div>
              </article>
            ))}
          </div>
        </section>
      ) : null}

      {hosts.length === 0 ? (
        <div className="unified-empty empty-panel">
          <PlugIcon width={22} height={22} />
          <strong>{t('还没有接入远程 Pilot')}</strong>
          <p>
            {t(
              '在被控那台电脑的「设备互联」里生成接入码，再回到这里点「接入远程电脑」；没有界面的命令行节点可以在同一个弹框里登记。',
            )}
          </p>
          <button type="button" className="button primary" onClick={onPair}>
            <PlusIcon width={14} height={14} /> {t('接入远程电脑')}
          </button>
        </div>
      ) : (
        <>
          <div className="unified-toolbar">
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
                      {renaming?.id === host.id ? (
                        <div className="plugins-card-rename">
                          <input
                            className="text-input"
                            aria-label={t('远程连接名称')}
                            value={renaming.value}
                            maxLength={60}
                            placeholder={t('留空则显示对方自报的名字')}
                            ref={renameInputRef}
                            onChange={(event) =>
                              setRenaming({ id: host.id, value: event.target.value })
                            }
                            onKeyDown={(event) => {
                              if (event.key === 'Enter') {
                                event.preventDefault()
                                void saveRename(host.id)
                              } else if (event.key === 'Escape') {
                                event.preventDefault()
                                setRenaming(null)
                              }
                            }}
                          />
                          <button
                            type="button"
                            className="button primary small"
                            disabled={savingName === host.id}
                            onClick={() => void saveRename(host.id)}
                          >
                            {savingName === host.id ? t('保存中…') : t('保存名称')}
                          </button>
                          <button
                            type="button"
                            className="button ghost small"
                            disabled={savingName === host.id}
                            onClick={() => setRenaming(null)}
                          >
                            {t('取消')}
                          </button>
                        </div>
                      ) : (
                        <h3>
                          {host.deviceName}
                          <button
                            type="button"
                            className="todo-action plugins-card-rename-btn"
                            aria-label={t('修改远程连接名称')}
                            title={t('修改远程连接显示的名称')}
                            onClick={() =>
                              setRenaming({ id: host.id, value: host.deviceName })
                            }
                          >
                            <PencilIcon width={12} height={12} />
                          </button>
                        </h3>
                      )}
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

                  {sshNotice && sshNotice.hostId === host.id ? (
                    <div
                      role="status"
                      className={
                        sshNotice.level === 'error'
                          ? 'tools-error plugins-alert'
                          : 'plugins-ssh-notice'
                      }
                    >
                      {sshNotice.text}
                      {sshNotice.fix ? (
                        <button
                          type="button"
                          className="button ghost small plugins-ssh-fix-button"
                          disabled={busy || !online}
                          title={t('在对方电脑上打开系统设置页；仍需对方本人开启 SSH 服务')}
                          onClick={() => onRunSshFix?.(host.id, sshNotice.fix!)}
                        >
                          {t(sshNotice.fix.label)}
                        </button>
                      ) : null}
                    </div>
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
                      title={online ? t('在本机内嵌终端里 ssh 到这台机器') : t('先连上这台机器再打开 SSH 终端')}
                      onClick={() => onOpenSshTerminal(host.id)}
                    >
                      {t('打开 SSH 终端')}
                    </button>
                    {onOpenDesktop ? (
                      <button
                        type="button"
                        className="button ghost"
                        disabled={busy || !online}
                        title={
                          online
                            ? t('经已建立的连接看对端屏幕并操作它')
                            : t('先连上这台机器再打开远程桌面')
                        }
                        onClick={() => onOpenDesktop(host)}
                      >
                        <MonitorIcon width={13} height={13} /> {t('远程桌面')}
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="button ghost small danger"
                      disabled={busy}
                      onClick={() => onRemove(host)}
                    >
                      <TrashIcon width={13} height={13} /> {t('移除')}
                    </button>
                  </div>

                  {online && (host.runningSessions?.length ?? 0) > 0 ? (
                    <div className="plugins-sessions plugins-running-sessions">
                      <span>{t('线上正在跑')}</span>
                      <div className="plugins-sessions-list">
                        {(host.runningSessions ?? []).map((running) => {
                          const title = running.title || t('未命名会话')
                          return (
                            <span
                              key={running.id}
                              className="plugins-running-session"
                              title={running.workspaceName ? `${title} · ${running.workspaceName}` : title}
                            >
                              <span className="plugins-session-title">{title}</span>
                              <button
                                type="button"
                                className="button ghost small danger"
                                title={t('停止这条远程会话')}
                                onClick={() => onStopSession?.(host.id, running.id)}
                              >
                                {t('停止')}
                              </button>
                            </span>
                          )
                        })}
                      </div>
                    </div>
                  ) : null}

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
