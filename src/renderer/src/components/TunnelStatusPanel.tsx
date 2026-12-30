import { useCallback, useEffect, useState } from 'react'
import { t } from '../i18n'

/**
 * 内置插件「内网穿透」的穿透状态面。
 *
 * 它读插件自己声明的 `GET status`：中继器地址、设备名、每条通道的状态、
 * 每个端口是「待授权 / 已授权 / 已撤销 / 已拒绝」。授权按钮在服务器端的
 * `/console` 里——授权状态写在中继器一侧，客户端这边只读不写，所以这里只
 * 提供「重新连接」一个写操作（`POST reconnect`）。
 *
 * 视图与取数分开：`TunnelStatusPanel` 负责轮询，`TunnelStatusView` 是纯渲染，
 * 测试直接渲染它，不用起 IPC。
 */

export interface TunnelPortView {
  publicPort: number
  localHost: string
  localPort: number
  /** `default` | `dedicated` */
  mode: string
  /** `http` | `https`：https 由中继器在公网端口上终结 TLS（自签名证书） */
  tls: string
  /** `pending` | `approved` | `revoked` | `rejected` | `upstream-down` | `idle` */
  state: string
  note: string
  channel: string | null
}

export interface TunnelChannelView {
  key: string
  /** `default` | `dedicated` */
  scope: string
  state: string
  lastError: string | null
  ports: number[]
  activeStreams: number
}

export interface TunnelStatusView {
  configured: boolean
  running: boolean
  relayUrl: string | null
  deviceName: string
  clientId: string
  errors: string[]
  ports: TunnelPortView[]
  channels: TunnelChannelView[]
  updatedAt: number
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function asNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

/** 插件 `status` 路由返回的 JSON 转成面板用的形状；字段缺失的按空列表处理。 */
export function normalizeTunnelStatus(raw: unknown): TunnelStatusView {
  const record = asRecord(raw)
  const ports = Array.isArray(record.ports) ? record.ports : []
  const channels = Array.isArray(record.channels) ? record.channels : []
  const errors = Array.isArray(record.errors) ? record.errors : []
  return {
    configured: record.configured === true,
    running: record.running === true,
    relayUrl: typeof record.relayUrl === 'string' ? record.relayUrl : null,
    deviceName: asString(record.deviceName),
    clientId: asString(record.clientId),
    errors: errors.filter((item): item is string => typeof item === 'string'),
    ports: ports.map((item) => {
      const port = asRecord(item)
      return {
        publicPort: asNumber(port.publicPort),
        localHost: asString(port.localHost) || '127.0.0.1',
        localPort: asNumber(port.localPort),
        mode: asString(port.mode) || 'default',
        tls: asString(port.tls) === 'https' ? 'https' : 'http',
        state: asString(port.state) || 'idle',
        note: asString(port.note),
        channel: typeof port.channel === 'string' ? port.channel : null,
      }
    }),
    channels: channels.map((item) => {
      const channel = asRecord(item)
      return {
        key: asString(channel.key),
        scope: asString(channel.scope) || 'default',
        state: asString(channel.state) || 'idle',
        lastError: typeof channel.lastError === 'string' ? channel.lastError : null,
        ports: Array.isArray(channel.ports)
          ? channel.ports.filter((port): port is number => typeof port === 'number')
          : [],
        activeStreams: asNumber(channel.activeStreams),
      }
    }),
    updatedAt: asNumber(record.updatedAt),
  }
}

/** 插件在收到 `tunnel.ready` 后把通道状态记为 `ready`；早先/别处的状态名是 `connected`。 */
export function isChannelOnline(state: string): boolean {
  return state === 'connected' || state === 'ready'
}

export function channelStateLabel(state: string): string {
  if (isChannelOnline(state)) return t("已连上中继器")
  if (state === 'connecting') return t("正在连接中继器")
  if (state === 'reconnecting') return t("断开，正在重连")
  return t("未启动")
}

export function portStateLabel(state: string): string {
  if (state === 'approved') return t("已授权")
  if (state === 'pending') return t("待授权")
  if (state === 'revoked') return t("已撤销")
  if (state === 'rejected') return t("已拒绝")
  // 通道和授权都在，但本机那一端没有服务在监听：公网打不开的根因就在这里。
  if (state === 'upstream-down') return t("本机端口无服务")
  return t("未就绪")
}

export const PORT_STATE_TONE: Record<string, string> = {
  approved: 'ok',
  pending: 'warn',
  revoked: 'warn',
  rejected: 'bad',
  'upstream-down': 'bad',
}

export const CHANNEL_TONE: Record<string, string> = {
  connected: 'ok',
  ready: 'ok',
  connecting: 'warn',
  reconnecting: 'warn',
}

export function TunnelStatusView({ status }: { status: TunnelStatusView }) {
  const online = status.channels.some((channel) => isChannelOnline(channel.state))
  return (
    <div className="plugins-tunnel">
      <div className="plugins-tunnel-head">
        <span>{t("穿透状态")}</span>
        <span className={`tools-chip ${online ? 'ok' : 'warn'}`}>
          {online ? t("已连上中继器") : t("未连上中继器")}
        </span>
        {status.relayUrl ? <code>{status.relayUrl}</code> : null}
        {status.deviceName ? <em>{status.deviceName}</em> : null}
      </div>
      {status.errors.length > 0 ? (
        <ul className="plugins-tunnel-errors">
          {status.errors.map((message, index) => (
            <li key={`${index}-${message}`}>{message}</li>
          ))}
        </ul>
      ) : null}
      {status.channels.length > 0 ? (
        <div className="plugins-tunnel-channels">
          {status.channels.map((channel) => (
            <span
              className={`tools-chip ${CHANNEL_TONE[channel.state] ?? 'warn'}`}
              key={channel.key}
            >
              {channel.scope === 'dedicated' ? t("独立通道") : t("默认通道")} ·{' '}
              {channelStateLabel(channel.state)}
              {channel.activeStreams > 0 ? ` · ${t("{v1} 条活动连接", { v1: String(channel.activeStreams) })}` : ''}
            </span>
          ))}
        </div>
      ) : null}
      {status.ports.length > 0 ? (
        <div className="plugins-tunnel-ports">
          {status.ports.map((port) => (
            <div className="plugins-tunnel-port" key={`${port.mode}-${port.publicPort}`}>
              <code>
                {port.publicPort} → {port.localHost}:{port.localPort}
              </code>
              <span className={`tools-chip ${port.tls === 'https' ? 'ok' : ''}`}>
                {port.tls === 'https' ? 'TCP + TLS' : t("TCP 明文")}
              </span>
              <span className={`tools-chip ${PORT_STATE_TONE[port.state] ?? 'warn'}`}>
                {portStateLabel(port.state)}
              </span>
              {port.mode === 'dedicated' ? <span className="tools-chip">{t("独立通道")}</span> : null}
              {port.note ? <em>{port.note}</em> : null}
            </div>
          ))}
        </div>
      ) : null}
      {status.ports.some((port) => port.tls === 'https') ? (
        <p className="plugins-tunnel-hint">
          {t(
            "TCP + TLS 端口默认用中继器自动生成的自签名证书，浏览器首次打开会提示证书不受信任，继续访问即可；用自签证书时可在中继器的启动环境里设 TUNNEL_PUBLIC_HOST 填你自己的公网域名，证书的 SAN 会自动带上它。想让浏览器直接信任，在中继器的启动环境里设 TUNNEL_TLS_CERT_FILE 与 TUNNEL_TLS_KEY_FILE 指向用你自己域名签发的 PEM 证书和私钥，重启中继器生效。",
          )}
        </p>
      ) : null}
      {status.ports.length > 0 && status.channels.some((channel) => isChannelOnline(channel.state)) ? (
        <p className="plugins-tunnel-hint">
          {t("新端口第一次连接是「待授权」，到中继器控制台 /console 的「内网穿透通道」页签点一次「授权」才会放行。")}
        </p>
      ) : null}
    </div>
  )
}

/**
 * 轮询插件状态的面板。插件停用时什么都不拉——停用后进程已经退出，反复调
 * 只会不断重启它。
 */
export function TunnelStatusPanel({
  workspace,
  enabled,
}: {
  workspace: string
  enabled: boolean
}) {
  const [status, setStatus] = useState<TunnelStatusView | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  const load = useCallback(async (): Promise<void> => {
    try {
      const raw = await window.pilot.plugins.callRoute(workspace, 'port-forward', 'GET', 'status')
      setStatus(normalizeTunnelStatus(raw))
      setError('')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [workspace])

  useEffect(() => {
    if (!enabled) {
      setStatus(null)
      return
    }
    void load()
    const timer = setInterval(() => void load(), 5_000)
    return () => clearInterval(timer)
  }, [enabled, load])

  const reconnect = async (): Promise<void> => {
    setBusy(true)
    try {
      const raw = await window.pilot.plugins.callRoute(workspace, 'port-forward', 'POST', 'reconnect')
      setStatus(normalizeTunnelStatus(raw))
      setError('')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  if (!enabled) return null
  return (
    <div className="plugins-tunnel-wrap">
      {status ? <TunnelStatusView status={status} /> : null}
      {error ? <div className="plugins-tunnel-error">{error}</div> : null}
      <div className="plugins-tunnel-actions">
        <button type="button" className="button ghost" disabled={busy} onClick={() => void reconnect()}>
          {t("重新连接中继器")}
        </button>
      </div>
    </div>
  )
}
