import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { PluginRecordView } from '../../../shared/types'
import { copyText } from '../clipboard'
import { t } from '../i18n'
import { CopyIcon, PlusIcon, RefreshIcon, TrashIcon } from '../icons'
import { SelectMenu } from './SelectMenu'
import { Toggle } from './form-fields'
import {
  CHANNEL_TONE,
  PORT_STATE_TONE,
  channelStateLabel,
  isChannelOnline,
  normalizeTunnelStatus,
  portStateLabel,
  type TunnelPortView,
  type TunnelStatusView,
} from './TunnelStatusPanel'

/**
 * 内置插件「内网穿透」的管理页：一张多端口映射表 + 可折叠的连接设置 + 穿透状态。
 *
 * 以前设置是一个文本框，让人手写 `21081=3000, 21082=192.168.1.10:3389@独立 https`，
 * 状态又要滚到下面另一块去看，端口一多就对不上号。现在每行就是一条映射：
 * 公网端口 → 本机主机 + 本机端口，协议、通道各占一列，行尾直接显示这个端口在
 * 中继器上的授权状态；公网地址点一下即复制，加一行、删一行（可撤销）都不必记语法。
 *
 * 连接设置默认折叠：已经填过中继器地址的人打开这一页，第一眼看到的是端口表；
 * 没填过的人第一次打开时它是展开的，按「先连上中继器、再添端口」的顺序来。
 *
 * 落盘格式没有变：保存时仍然把这张表拼回插件本来就认的 `ports` 字符串，所以
 * 手机端、旧版客户端和插件本身读到的还是同一份配置。
 * 纯函数（解析 / 序列化 / 校验 / 拼公网地址）都导出，测试可以只测它们。
 */

/** 一条端口映射在编辑表里的一行。`id` 只给 React 当 key，不会写进设置。 */
export interface PortRow {
  id: string
  publicPort: string
  /** 本机主机，留空即 127.0.0.1；填了别的就是同一局域网的另一台机器。 */
  localHost: string
  localPort: string
  /** 空串 = 跟随全局「开启 https」开关；`https` / `http` = 这个端口单独指定。 */
  tls: '' | 'http' | 'https'
  /** 单开一条独立穿透通道。 */
  dedicated: boolean
}

const HOST_RE = /^[A-Za-z0-9._:-]{1,64}$/

let rowSeq = 0
function newRowId(): string {
  rowSeq += 1
  return `pf-row-${rowSeq}`
}

/** 「3000」→ 主机空（即 127.0.0.1）、端口 3000；「192.168.1.10:3389」→ 原样拆开。 */
export function splitTarget(text: string): { host: string; port: string } {
  const raw = text.trim()
  if (!raw) return { host: '', port: '' }
  const colon = raw.lastIndexOf(':')
  if (colon > 0 && !raw.includes('::') && !/^\d+$/.test(raw)) {
    return { host: raw.slice(0, colon).trim(), port: raw.slice(colon + 1).trim() }
  }
  return { host: '', port: raw }
}

/** 主机为空或 127.0.0.1 时只写端口，与插件文档里的简写 `21081=3000` 一致。 */
export function joinTarget(host: string, port: string): string {
  const cleanHost = host.trim()
  const cleanPort = port.trim()
  if (!cleanHost || cleanHost === '127.0.0.1') return cleanPort
  return `${cleanHost}:${cleanPort}`
}

/**
 * 把设置里的 `ports` 文本拆成表格行。语法与插件 `parsePortSpec` 一致：
 * 逗号 / 分号 / 换行分隔，`#` 开头是注释，末尾 `@独立 https` 这类标记用空格叠加。
 * 写错的行也照样搬进表格（不丢用户的字），由行内校验标红让他改。
 */
export function parsePortRows(text: string): PortRow[] {
  const rows: PortRow[] = []
  const entries = String(text ?? '')
    .split(/[,;\n\r]+/)
    .map((item) => item.trim())
    .filter((item) => item && !item.startsWith('#'))
  for (const entry of entries) {
    const at = entry.lastIndexOf('@')
    const main = (at >= 0 ? entry.slice(0, at) : entry).trim()
    const flags = at >= 0 ? entry.slice(at + 1).trim().toLowerCase() : ''
    const eq = main.indexOf('=')
    const publicPort = (eq >= 0 ? main.slice(0, eq) : main).trim()
    const target = eq >= 0 ? main.slice(eq + 1).trim() : ''
    let tls: PortRow['tls'] = ''
    let dedicated = false
    for (const flag of flags.split(/[\s+]+/).filter(Boolean)) {
      if (flag === '独立' || flag === 'dedicated') dedicated = true
      else if (flag === 'https' || flag === 'tls') tls = 'https'
      else if (flag === 'http' || flag === 'plain') tls = 'http'
    }
    const { host, port } = splitTarget(target)
    rows.push({ id: newRowId(), publicPort, localHost: host, localPort: port, tls, dedicated })
  }
  return rows
}

/** 表格行 → 插件认的 `ports` 文本；整行没填公网端口也没填本机端口的丢弃。 */
export function serializePortRows(rows: PortRow[]): string {
  return rows
    .filter((row) => row.publicPort.trim() || row.localPort.trim())
    .map((row) => {
      const body = `${row.publicPort.trim()}=${joinTarget(row.localHost, row.localPort)}`
      const flags: string[] = []
      if (row.dedicated) flags.push('独立')
      if (row.tls) flags.push(row.tls)
      return flags.length > 0 ? `${body}@${flags.join(' ')}` : body
    })
    .join(', ')
}

export interface PortCheck {
  /** 填了但不合法：鼠标离开也还是错，行内标红，保存按钮禁用。 */
  errors: Map<string, string>
  /** 只填了一半（刚点「添加端口」还没填本机端口）：灰字提醒，同样拦住保存。 */
  incomplete: Map<string, string>
}

/**
 * 逐行校验。整行全空的忽略（保存时丢弃）；公网端口重复时两行都标出来。
 * 错误优先于「没填完」：越界的公网端口只说越界，不再叠一句「还缺本机端口」。
 */
export function checkPortRows(rows: PortRow[]): PortCheck {
  const errors = new Map<string, string>()
  const incomplete = new Map<string, string>()
  const counts = new Map<number, number>()
  for (const row of rows) {
    const text = row.publicPort.trim()
    const value = Number(text)
    if (/^\d+$/.test(text) && value >= 1 && value <= 65535) {
      counts.set(value, (counts.get(value) ?? 0) + 1)
    }
  }
  for (const row of rows) {
    const publicText = row.publicPort.trim()
    const localText = row.localPort.trim()
    if (!publicText && !localText && !row.localHost.trim()) continue
    if (!publicText) {
      incomplete.set(row.id, t("还缺公网端口"))
      continue
    }
    const publicPort = Number(publicText)
    if (!/^\d+$/.test(publicText) || publicPort < 1 || publicPort > 65535) {
      errors.set(row.id, t("公网端口需为 1-65535 的整数"))
      continue
    }
    if ((counts.get(publicPort) ?? 0) > 1) {
      errors.set(row.id, t("公网端口 {v1} 重复", { v1: String(publicPort) }))
      continue
    }
    if (!localText) {
      incomplete.set(row.id, t("还缺本机端口"))
      continue
    }
    const localPort = Number(localText)
    if (!/^\d+$/.test(localText) || localPort < 1 || localPort > 65535) {
      errors.set(row.id, t("本机端口需为 1-65535 的整数"))
      continue
    }
    if (row.localHost.trim() && !HOST_RE.test(row.localHost.trim())) {
      errors.set(row.id, t("本机主机名不合法"))
    }
  }
  return { errors, incomplete }
}

/** 只有错误、没有「没填完」的版本；保存判定与旧调用方都用它。 */
export function validatePortRows(rows: PortRow[]): Map<string, string> {
  return checkPortRows(rows).errors
}

/**
 * 拼出公网能打开的地址：中继器的公网端口就是它监听的那个端口，主机名取自中继器地址。
 * 443 / 80 时省略端口，免得出现 `https://x:443/` 这种别扭写法。
 * 中继器地址只填了主机名（插件会自动补 wss://）时照样能拼出来。
 */
export function publicAddress(
  relayUrl: string | null | undefined,
  publicPort: string,
  tls: string,
): string {
  const port = Number(String(publicPort).trim())
  if (!relayUrl || !Number.isInteger(port) || port < 1 || port > 65535) return ''
  const text = String(relayUrl).trim()
  if (!text) return ''
  let host = ''
  try {
    host = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`).hostname
  } catch {
    return ''
  }
  if (!host) return ''
  const scheme = tls === 'https' ? 'https' : 'http'
  const defaultPort = scheme === 'https' ? 443 : 80
  const shown = host.includes(':') ? `[${host}]` : host
  return `${scheme}://${shown}${port === defaultPort ? '' : `:${port}`}/`
}

interface Draft {
  relayUrl: string
  accessKey: string
  deviceName: string
  clientId: string
  https: boolean
  rows: PortRow[]
}

const CONNECTION_KEYS = ['relayUrl', 'accessKey', 'deviceName', 'clientId'] as const

function draftFromPlugin(plugin: PluginRecordView): Draft {
  const text = (key: string): string => {
    const setting = plugin.settings.find((item) => item.key === key)
    const value = setting?.value
    return value === null || value === undefined || typeof value === 'boolean' ? '' : String(value)
  }
  const httpsSetting = plugin.settings.find((item) => item.key === 'https')
  return {
    relayUrl: text('relayUrl'),
    accessKey: text('accessKey'),
    deviceName: text('deviceName'),
    clientId: text('clientId'),
    https: httpsSetting?.value === true || httpsSetting?.value === 'true',
    rows: parsePortRows(text('ports')),
  }
}

export function PortForwardPanel({
  workspace,
  plugin,
  busy,
  onSave,
}: {
  workspace: string
  plugin: PluginRecordView
  busy: boolean
  onSave: (config: Record<string, unknown>) => void
}): React.JSX.Element {
  // 父级用 settings 的快照当 key 重挂载本组件，所以初始值取一次就够；它也是「哪些改了」的基准。
  const [initial] = useState<Draft>(() => draftFromPlugin(plugin))
  const [draft, setDraft] = useState<Draft>(() => initial)
  // 没填过中继器地址就先展开连接设置；已经连上的人打开这一页直接看端口表。
  const [showConn, setShowConn] = useState<boolean>(() => !initial.relayUrl.trim())
  const [status, setStatus] = useState<TunnelStatusView | null>(null)
  const [error, setError] = useState('')
  const [statusBusy, setStatusBusy] = useState(false)
  /** 刚复制过的行 id，或 `all`（复制了全部地址）。 */
  const [copied, setCopied] = useState('')
  /** 最近删掉的一行，供「撤销删除」插回原位。 */
  const [removed, setRemoved] = useState<{ row: PortRow; index: number } | null>(null)
  /** 刚添加的行：渲染后把焦点放到它的「本机端口」输入框。 */
  const [focusRow, setFocusRow] = useState('')
  const localPortInputs = useRef(new Map<string, HTMLInputElement>())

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
    if (!plugin.enabled) {
      setStatus(null)
      return
    }
    void load()
    const timer = setInterval(() => void load(), 5_000)
    return () => clearInterval(timer)
  }, [plugin.enabled, load])

  useEffect(() => {
    if (!focusRow) return
    const input = localPortInputs.current.get(focusRow)
    if (!input) return
    input.focus()
    input.scrollIntoView({ block: 'nearest' })
    setFocusRow('')
  }, [focusRow, draft.rows])

  const refresh = async (): Promise<void> => {
    setStatusBusy(true)
    try {
      await load()
    } finally {
      setStatusBusy(false)
    }
  }

  const reconnect = async (): Promise<void> => {
    setStatusBusy(true)
    try {
      const raw = await window.pilot.plugins.callRoute(workspace, 'port-forward', 'POST', 'reconnect')
      setStatus(normalizeTunnelStatus(raw))
      setError('')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setStatusBusy(false)
    }
  }

  const check = useMemo(() => checkPortRows(draft.rows), [draft.rows])
  const portsText = useMemo(() => serializePortRows(draft.rows), [draft.rows])
  const savedPortsText = useMemo(() => serializePortRows(initial.rows), [initial.rows])
  const connDirty =
    draft.relayUrl.trim() !== initial.relayUrl.trim() ||
    draft.accessKey.trim() !== initial.accessKey.trim() ||
    draft.deviceName.trim() !== initial.deviceName.trim() ||
    draft.clientId.trim() !== initial.clientId.trim() ||
    draft.https !== initial.https
  const dirty = connDirty || portsText !== savedPortsText
  const blocked = check.errors.size + check.incomplete.size

  const online = (status?.channels ?? []).some((channel) => isChannelOnline(channel.state))
  const livePorts = useMemo(() => {
    const map = new Map<number, TunnelPortView>()
    for (const port of status?.ports ?? []) map.set(port.publicPort, port)
    return map
  }, [status])
  const approvedCount = (status?.ports ?? []).filter((port) => port.state === 'approved').length
  const pendingCount = (status?.ports ?? []).filter((port) => port.state === 'pending').length

  const relayForAddress = draft.relayUrl.trim() || status?.relayUrl || ''
  const addressMap = useMemo(() => {
    const map = new Map<string, string>()
    for (const row of draft.rows) {
      const tls = row.tls === '' ? (draft.https ? 'https' : 'http') : row.tls
      const address = publicAddress(relayForAddress, row.publicPort, tls)
      if (address) map.set(row.id, address)
    }
    return map
  }, [draft.rows, draft.https, relayForAddress])
  const addressCount = addressMap.size
  const exampleAddress = publicAddress(relayForAddress, '21081', draft.https ? 'https' : 'http')

  const patchRow = (id: string, patch: Partial<PortRow>): void => {
    setDraft((prev) => ({
      ...prev,
      rows: prev.rows.map((row) => (row.id === id ? { ...row, ...patch } : row)),
    }))
  }

  const addRow = (): void => {
    const id = newRowId()
    setDraft((prev) => {
      const used = prev.rows
        .map((row) => Number(row.publicPort.trim()))
        .filter((value) => Number.isInteger(value) && value > 0 && value <= 65535)
      let suggestion = Math.max(21081, ...used.map((value) => value + 1))
      while (used.includes(suggestion) && suggestion < 65535) suggestion += 1
      const row: PortRow = {
        id,
        publicPort: suggestion <= 65535 ? String(suggestion) : '',
        localHost: '',
        localPort: '',
        tls: '',
        dedicated: false,
      }
      return { ...prev, rows: [...prev.rows, row] }
    })
    setRemoved(null)
    setFocusRow(id)
  }

  const removeRow = (id: string): void => {
    const index = draft.rows.findIndex((row) => row.id === id)
    if (index < 0) return
    const row = draft.rows[index]
    if (!row) return
    setDraft((prev) => ({ ...prev, rows: prev.rows.filter((item) => item.id !== id) }))
    setRemoved({ row, index })
  }

  const undoRemove = (): void => {
    if (!removed) return
    setDraft((prev) => {
      if (prev.rows.some((row) => row.id === removed.row.id)) return prev
      const rows = [...prev.rows]
      rows.splice(Math.min(removed.index, rows.length), 0, removed.row)
      return { ...prev, rows }
    })
    setRemoved(null)
  }

  const flashCopied = (mark: string): void => {
    setCopied(mark)
    window.setTimeout(() => setCopied((prev) => (prev === mark ? '' : prev)), 1600)
  }

  const copyAddress = async (rowId: string, address: string): Promise<void> => {
    const ok = await copyText(address)
    if (!ok) {
      setError(t("复制失败，请手动复制地址"))
      return
    }
    flashCopied(rowId)
  }

  const copyAllAddresses = async (): Promise<void> => {
    const list = draft.rows
      .map((row) => addressMap.get(row.id) ?? '')
      .filter((address) => address !== '')
    if (list.length === 0) return
    const ok = await copyText(list.join('\n'))
    if (!ok) {
      setError(t("复制失败，请手动复制地址"))
      return
    }
    flashCopied('all')
  }

  const save = (): void => {
    if (busy || blocked > 0 || !dirty) return
    onSave({
      relayUrl: draft.relayUrl.trim(),
      accessKey: draft.accessKey.trim(),
      deviceName: draft.deviceName.trim(),
      clientId: draft.clientId.trim(),
      https: draft.https,
      ports: serializePortRows(draft.rows),
    })
  }

  const httpsSetting = plugin.settings.find((item) => item.key === 'https')
  // 全局开关只给没单独指定的端口当默认值。每一行的协议列直接显示这一条最终用的协议
  // （TCP 明文 / TCP + TLS），点开可以只改这一行；单独指定的行用强调色描边，和「跟随全局」区分开。
  // 配置里写的 https / http 只是「中继器要不要在这个公网端口上先终结 TLS」：http 那头中继器
  // 原样搬运字节流、不解析 HTTP，所以它就是明文 TCP，SSH、数据库这类裸 TCP 服务直接连同一个
  // 公网端口即可；https 只是多了一层中继器终结的 TLS。界面按用户实际关心的这层意思叫。
  const globalTls = draft.https ? 'https' : 'http'
  const tlsLabel = (tls: string): string => (tls === 'https' ? 'TCP + TLS' : t("TCP 明文"))
  const globalTlsLabel = tlsLabel(globalTls)
  const anyTls =
    draft.rows.length > 0
      ? draft.rows.some((row) => (row.tls || globalTls) === 'https')
      : draft.https
  const tlsOptions = [
    {
      value: '',
      label: t("跟随全局（{v1}）", { v1: globalTlsLabel }),
      triggerLabel: globalTlsLabel,
    },
    { value: 'https', label: t("TCP + TLS（https://）"), triggerLabel: 'TCP + TLS' },
    { value: 'http', label: t("TCP 明文（http://）"), triggerLabel: t("TCP 明文") },
  ]
  const channelOptions = [
    { value: 'default', label: t("默认通道") },
    { value: 'dedicated', label: t("独立通道") },
  ]
  const summaryParts = [t("{v1} 个端口", { v1: String(draft.rows.length) })]
  if (approvedCount > 0) summaryParts.push(t("{v1} 个已授权", { v1: String(approvedCount) }))
  if (pendingCount > 0) summaryParts.push(t("{v1} 个待授权", { v1: String(pendingCount) }))

  return (
    <div className="plugins-port">
      <div className="plugins-port-status">
        <div className="plugins-tunnel-head">
          <span>{t("穿透状态")}</span>
          {plugin.enabled ? (
            <span className={`tools-chip ${online ? 'ok' : 'warn'}`}>
              {online ? t("已连上中继器") : t("未连上中继器")}
            </span>
          ) : (
            <span className="tools-chip warn">{t("插件已停用")}</span>
          )}
          {status?.relayUrl ? <code>{status.relayUrl}</code> : null}
          {status?.deviceName ? <em>{status.deviceName}</em> : null}
          {status?.clientId ? (
            <span className="plugins-port-client">
              {t("设备标识")} <code>{status.clientId}</code>
            </span>
          ) : null}
        </div>
        <div className="plugins-port-status-actions">
          <button
            type="button"
            className="button ghost"
            disabled={statusBusy || !plugin.enabled}
            title={t("立即刷新一次状态")}
            onClick={() => void refresh()}
          >
            <RefreshIcon width={13} height={13} />
            {t("刷新")}
          </button>
          <button
            type="button"
            className="button ghost"
            disabled={statusBusy || !plugin.enabled}
            title={t("立刻断开并重连所有穿透通道")}
            onClick={() => void reconnect()}
          >
            {t("重新连接中继器")}
          </button>
        </div>
      </div>

      {status && status.errors.length > 0 ? (
        <ul className="plugins-tunnel-errors">
          {status.errors.map((message, index) => (
            <li key={`${index}-${message}`}>{message}</li>
          ))}
        </ul>
      ) : null}
      {error ? <div className="plugins-tunnel-error">{error}</div> : null}

      {status && status.channels.length > 0 ? (
        <div className="plugins-tunnel-channels">
          {status.channels.map((channel) => (
            <span className={`tools-chip ${CHANNEL_TONE[channel.state] ?? 'warn'}`} key={channel.key}>
              {channel.scope === 'dedicated' ? t("独立通道") : t("默认通道")} ·{' '}
              {channelStateLabel(channel.state)}
              {channel.activeStreams > 0
                ? ` · ${t("{v1} 条活动连接", { v1: String(channel.activeStreams) })}`
                : ''}
            </span>
          ))}
        </div>
      ) : null}

      <section className="plugins-port-card plugins-port-settings">
        <div className="plugins-port-card-head">
          <h4>{t("连接设置")}</h4>
          <span className="plugins-port-summary">
            {draft.relayUrl.trim() ? (
              <>
                <code>{draft.relayUrl.trim()}</code>
                {draft.deviceName.trim() ? ` · ${draft.deviceName.trim()}` : ''}
                {draft.https ? ' · TLS' : ''}
              </>
            ) : (
              t("还没填中继器地址")
            )}
          </span>
          {connDirty ? <span className="tools-chip warn">{t("未保存")}</span> : null}
          <button
            type="button"
            className="button ghost plugins-port-toggle"
            aria-expanded={showConn}
            title={showConn ? t("收起连接设置") : t("展开连接设置")}
            onClick={() => setShowConn((value) => !value)}
          >
            {showConn ? t("收起") : t("展开")}
          </button>
        </div>
        {showConn ? (
          <>
            <div className="plugins-port-fields">
              {CONNECTION_KEYS.map((key) => {
                const setting = plugin.settings.find((item) => item.key === key)
                if (!setting) return null
                return (
                  <label className="settings-field" key={key}>
                    <span className="field-label">
                      {setting.label}
                      {setting.description ? <small>{setting.description}</small> : null}
                    </span>
                    <input
                      type={setting.type === 'password' ? 'password' : 'text'}
                      value={draft[key]}
                      placeholder={
                        setting.type === 'password' && setting.value !== null
                          ? t("已保存，留空则不改")
                          : setting.placeholder
                      }
                      autoComplete="off"
                      spellCheck={false}
                      onChange={(event) =>
                        setDraft((prev) => ({ ...prev, [key]: event.target.value }))
                      }
                    />
                  </label>
                )
              })}
            </div>
            <Toggle
              checked={draft.https}
              onChange={(value) => setDraft((prev) => ({ ...prev, https: value }))}
              label={httpsSetting?.label ?? t("开启 https")}
              description={t("勾选后端口默认以 https:// 提供：中继器在那个公网端口上终结 TLS，证书自动生成并复用自签名证书。不勾选就是明文 TCP 转发：SSH、数据库这类裸 TCP 服务也走同一个公网端口，不用额外装别的协议。单个端口可在端口表里单独改协议。证书和访问域名都用你自己部署的中继器与域名。")}
            />
          </>
        ) : null}
      </section>

      <section className="plugins-port-card">
        <div className="plugins-port-card-head">
          <h4>{t("端口映射")}</h4>
          <span className="plugins-port-summary">{summaryParts.join(' · ')}</span>
          {addressCount >= 2 ? (
            <button
              type="button"
              className="button ghost plugins-port-toggle"
              title={t("把每个端口的公网地址各占一行复制到剪贴板")}
              onClick={() => void copyAllAddresses()}
            >
              <CopyIcon width={13} height={13} />
              {copied === 'all'
                ? t("已复制 {v1} 个地址", { v1: String(addressCount) })
                : t("复制全部地址")}
            </button>
          ) : null}
          <button type="button" className="button ghost plugins-port-toggle" onClick={addRow}>
            <PlusIcon width={13} height={13} />
            {t("添加端口")}
          </button>
        </div>

        {removed ? (
          <div className="plugins-port-undo">
            <span>{t("已删除端口 {v1}", { v1: removed.row.publicPort.trim() || '—' })}</span>
            <button type="button" className="button ghost plugins-port-toggle" onClick={undoRemove}>
              {t("撤销删除")}
            </button>
          </div>
        ) : null}

        {draft.rows.length > 0 ? (
          <div className="plugins-port-table">
            <div className="plugins-port-cols" aria-hidden="true">
              <span>{t("公网端口")}</span>
              <span />
              <span title={t("留空即 127.0.0.1；填别的 IP 可转发局域网内另一台机器")}>
                {t("本机主机")}
              </span>
              <span>{t("本机端口")}</span>
              <span
                title={t(
                  "每个端口可分别选 TCP 明文或 TCP + TLS；不选时跟随全局「开启 https」开关。SSH、数据库这类裸 TCP 服务选「TCP 明文」后直连同一个公网端口即可。",
                )}
              >
                {t("协议")}
              </span>
              <span>{t("通道")}</span>
              <span>{t("状态")}</span>
              <span />
            </div>
            {draft.rows.map((row) => {
              const issue = check.errors.get(row.id) ?? ''
              const missing = issue ? '' : (check.incomplete.get(row.id) ?? '')
              const live = livePorts.get(Number(row.publicPort.trim()))
              const saved = initial.rows.find((item) => item.id === row.id)
              const changed =
                !saved ||
                saved.publicPort !== row.publicPort ||
                saved.localHost !== row.localHost ||
                saved.localPort !== row.localPort ||
                saved.tls !== row.tls ||
                saved.dedicated !== row.dedicated
              const address = addressMap.get(row.id) ?? ''
              const note = live && live.note && !changed ? live.note : ''
              return (
                <div
                  className={`plugins-port-row${issue ? ' has-error' : ''}${changed ? ' is-dirty' : ''}`}
                  key={row.id}
                >
                  <input
                    className="plugins-port-input is-port"
                    value={row.publicPort}
                    placeholder="21081"
                    inputMode="numeric"
                    aria-label={t("公网端口")}
                    onChange={(event) => patchRow(row.id, { publicPort: event.target.value })}
                  />
                  <span className="plugins-port-arrow" aria-hidden="true">
                    →
                  </span>
                  <input
                    className="plugins-port-input is-host"
                    value={row.localHost}
                    placeholder="127.0.0.1"
                    autoComplete="off"
                    spellCheck={false}
                    aria-label={t("本机主机")}
                    title={t("留空即 127.0.0.1；填别的 IP 可转发局域网内另一台机器")}
                    onChange={(event) => patchRow(row.id, { localHost: event.target.value })}
                  />
                  <input
                    className="plugins-port-input is-port"
                    value={row.localPort}
                    placeholder="3000"
                    inputMode="numeric"
                    aria-label={t("本机端口")}
                    ref={(node) => {
                      if (node) localPortInputs.current.set(row.id, node)
                      else localPortInputs.current.delete(row.id)
                    }}
                    onChange={(event) => patchRow(row.id, { localPort: event.target.value })}
                  />
                  <SelectMenu
                    className={`plugins-port-select${row.tls ? ' is-explicit' : ''}`}
                    value={row.tls}
                    options={tlsOptions}
                    ariaLabel={t("协议")}
                    title={
                      row.tls
                        ? t("这个端口单独指定 {v1}；选「跟随全局」可改回随全局开关", { v1: tlsLabel(row.tls) })
                        : t("跟随全局（{v1}）；点开可只改这一个端口的协议", { v1: globalTlsLabel })
                    }
                    onChange={(value) => patchRow(row.id, { tls: value as PortRow['tls'] })}
                  />
                  <SelectMenu
                    className="plugins-port-select"
                    value={row.dedicated ? 'dedicated' : 'default'}
                    options={channelOptions}
                    ariaLabel={t("通道")}
                    title={t("通道")}
                    onChange={(value) => patchRow(row.id, { dedicated: value === 'dedicated' })}
                  />
                  <span className="plugins-port-state">
                    {changed ? (
                      <span className="tools-chip">{t("保存后生效")}</span>
                    ) : live ? (
                      <span className={`tools-chip ${PORT_STATE_TONE[live.state] ?? 'warn'}`}>
                        {portStateLabel(live.state)}
                      </span>
                    ) : status ? (
                      <span className="tools-chip">{t("未注册")}</span>
                    ) : null}
                  </span>
                  <button
                    type="button"
                    className="button ghost plugins-port-remove"
                    title={t("删除这个端口")}
                    aria-label={t("删除这个端口")}
                    onClick={() => removeRow(row.id)}
                  >
                    <TrashIcon width={13} height={13} />
                  </button>
                  {address || missing || issue || note ? (
                    <div className="plugins-port-row-meta">
                      {address ? (
                        <button
                          type="button"
                          className="plugins-port-address"
                          title={t("点击复制穿透地址")}
                          onClick={() => void copyAddress(row.id, address)}
                        >
                          {copied === row.id ? t("已复制") : address}
                        </button>
                      ) : null}
                      {note ? <em>{note}</em> : null}
                      {missing ? <span className="plugins-port-row-missing">{missing}</span> : null}
                      {issue ? <span className="plugins-port-row-error">{issue}</span> : null}
                    </div>
                  ) : null}
                </div>
              )
            })}
          </div>
        ) : (
          <p className="plugins-port-empty">
            {t("还没有端口：点「添加端口」，填上公网端口和本机端口（例如 公网 21081 → 本机 3000）就行。")}
            {exampleAddress
              ? ` ${t("保存后从外网打开 {v1} 就能访问本机服务。", { v1: exampleAddress })}`
              : ` ${t("先在上面的「连接设置」里填好中继器地址。")}`}
          </p>
        )}
      </section>

      <div className="plugins-port-actions">
        <button
          type="button"
          className="button primary"
          disabled={busy || !dirty || blocked > 0}
          onClick={save}
        >
          {busy ? t("正在保存…") : t("保存并应用")}
        </button>
        {dirty ? (
          <button
            type="button"
            className="button ghost"
            disabled={busy}
            onClick={() => {
              setDraft(initial)
              setRemoved(null)
            }}
          >
            {t("丢弃修改")}
          </button>
        ) : null}
        <span className="plugins-port-hint">
          {check.errors.size > 0
            ? t("有 {v1} 行需要先修正", { v1: String(check.errors.size) })
            : check.incomplete.size > 0
              ? t("有 {v1} 行还没填完", { v1: String(check.incomplete.size) })
              : dirty
                ? t("有未保存的修改；保存后插件会重启并重新连接中继器。")
                : t("保存后插件会重启并重新连接中继器；已保存的设置立即生效。")}
        </span>
      </div>

      {online && draft.rows.length > 0 ? (
        <p className="plugins-tunnel-hint">
          {t("新端口第一次连接是「待授权」，到中继器控制台 /console 的「内网穿透通道」页签点一次「授权」才会放行。")}
        </p>
      ) : null}
      {anyTls ? (
        <p className="plugins-tunnel-hint">
          {t(
            "TCP + TLS 端口默认用中继器自动生成的自签名证书，浏览器首次打开会提示证书不受信任，继续访问即可；用自签证书时可在中继器的启动环境里设 TUNNEL_PUBLIC_HOST 填你自己的公网域名，证书的 SAN 会自动带上它。想让浏览器直接信任，在中继器的启动环境里设 TUNNEL_TLS_CERT_FILE 与 TUNNEL_TLS_KEY_FILE 指向用你自己域名签发的 PEM 证书和私钥，重启中继器生效。",
          )}
        </p>
      ) : null}
    </div>
  )
}
