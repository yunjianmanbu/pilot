import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  CompanionExpiredPhone,
  CompanionPairing,
  CompanionStatus,
  LocalPermissionId,
  LocalPermissionItem,
} from '../../../shared/types'
import {
  OFFICIAL_RELAY_URL,
  RELAY_DOWNLOADS,
  isOfficialRelay,
  type RelayCapacity,
} from '../../../shared/relay'
import { copyText } from '../clipboard'
import { scrollBehaviorNow } from '../a11y/reduced-motion'
import { useEscapeClose } from './useEscapeClose'
import { LocalPermissionsSection } from './LocalPermissionsSection'
import {
  CopyIcon,
  DevicesIcon,
  DownloadIcon,
  LinkIcon,
  PhoneIcon,
  QrIcon,
  RefreshIcon,
  TerminalIcon,
  TrashIcon,
  XIcon,
} from '../icons'
import { t } from '../i18n'

/** 中继区的三个可选方式：官方中继、仅局域网、自建地址。 */
type RelayPick = 'official' | 'lan' | 'custom'

interface CompanionDialogProps {
  open: boolean
  onClose: () => void
  onError: (message: string) => void
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function relativeTime(value: string | null): string {
  if (!value) return t("尚未连接")
  const time = new Date(value).getTime()
  if (!Number.isFinite(time)) return t("未知")
  const diff = Date.now() - time
  if (diff < 60_000) return t("刚刚")
  if (diff < 3_600_000) return t("{v1} 分钟前", { v1: Math.floor(diff / 60_000) })
  if (diff < 86_400_000) return t("{v1} 小时前", { v1: Math.floor(diff / 3_600_000) })
  return t("{v1} 天前", { v1: Math.floor(diff / 86_400_000) })
}

function initial(name: string): string {
  return name.trim().slice(0, 1).toUpperCase() || 'P'
}

/** 9 位唯一码按 3-3-3 分组，方便逐段核对与口述。 */
function spacedCode(code: string): string {
  return code.replace(/(\d{3})(?=\d)/g, '$1 ')
}

/** 本地时区的 YYYY-MM-DD：墓碑里的时间要能跟用户日历对上。 */
function dayLabel(value: string): string {
  const time = new Date(value).getTime()
  if (!Number.isFinite(time)) return t("未知")
  const date = new Date(time)
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}

/** 快到期才提醒：还剩 2 天以内或已经超期时给一句话，其余情况保持安静。 */
export function idleWarning(idleExpiresAt: string | undefined): string | null {
  if (!idleExpiresAt) return null
  const deadline = new Date(idleExpiresAt).getTime()
  if (!Number.isFinite(deadline)) return null
  const remaining = deadline - Date.now()
  if (remaining <= 0) return t("已过 7 天未连接，下次连接时这条记录会被移除")
  const days = Math.ceil(remaining / 86_400_000)
  if (days > 2) return null
  return t("{v1} 天后将自动移除", { v1: String(days) })
}

/**
 * 「已自动移除」：设备从主列表消失后，这里是唯一能回答「它怎么没了」的地方。
 * 独立成组件只为了能直接静态渲染验收，行为与嵌在主弹框里完全一致。
 */
export function CompanionExpiredDevices({ records }: { records: CompanionExpiredPhone[] }) {
  if (records.length === 0) return null
  return (
    <section className="companion-section">
      <div className="companion-section-head">
        <div>
          <h3>{t("已自动移除")}</h3>
          <p>{t("这些设备连续 7 天没有连接，配对记录已被自动清理；重新扫码即可恢复。")}</p>
        </div>
      </div>
      <div className="companion-devices">
        {records.map((record) => (
          <div className="companion-device is-expired" key={record.phoneId}>
            <span className="companion-device-avatar">{initial(record.name)}</span>
            <div className="companion-device-body">
              <strong>{record.name}</strong>
              <span>
                {t("最后一次连接 {v1}", { v1: relativeTime(record.lastSeen) })}
                {' · '}
                {t("已于 {v1} 移除", { v1: dayLabel(record.expiredAt) })}
              </span>
            </div>
          </div>
        ))}
      </div>
    </section>
  )
}

export function CompanionDialog({ open, onClose, onError }: CompanionDialogProps) {
  useEscapeClose(onClose, open)
  const [status, setStatus] = useState<CompanionStatus | null>(null)
  const [pairing, setPairing] = useState<CompanionPairing | null>(null)
  const [appQr, setAppQr] = useState<{ url: string; qrDataUrl: string } | null>(null)
  const [loading, setLoading] = useState(false)
  const [pairingLoading, setPairingLoading] = useState(false)
  const [copied, setCopied] = useState(false)
  const [copiedCode, setCopiedCode] = useState<'code' | 'password' | ''>('')
  const [now, setNow] = useState(Date.now())
  const [relayInput, setRelayInput] = useState('')
  const [relaySaving, setRelaySaving] = useState(false)
  const [relaySaved, setRelaySaved] = useState(false)
  const [relayError, setRelayError] = useState('')
  // 中继的空闲通道数：来自中继自己的 /capacity。null 表示探测失败或还没返回，
  // 界面显示「容量未知」而不是 0 —— 0 会让人以为中继已满。
  const [capacity, setCapacity] = useState<RelayCapacity | null>(null)
  const [capacityBusy, setCapacityBusy] = useState(false)
  const [customOpen, setCustomOpen] = useState(false)
  const [cloudDomain, setCloudDomain] = useState('')
  const [cloudEmail, setCloudEmail] = useState('')
  const [copiedCommand, setCopiedCommand] = useState(false)
  // 二维码放大的浮层：屏幕反光、系统缩放或手机镜头太远时，204px 的码常常扫不上，
  // 点一下就能放到接近屏幕宽度，不用先去调窗口大小。
  const [qrZoom, setQrZoom] = useState(false)
  const [roots, setRoots] = useState<string[]>([])
  const [rootBusy, setRootBusy] = useState(false)
  // 本机权限自检：每一项能不能自动打开设置页、状态如何，由主进程按平台算好。
  const [permissions, setPermissions] = useState<LocalPermissionItem[]>([])
  const [permissionBusy, setPermissionBusy] = useState<LocalPermissionId | null>(null)
  const [permissionNotice, setPermissionNotice] = useState('')
  const pairingRef = useRef<HTMLElement | null>(null)
  const relayInitialized = useRef(false)

  const refresh = useCallback(async () => {
    try {
      const next = await window.pilot.companionStatus()
      setStatus(next)
      if (!relayInitialized.current) {
        relayInitialized.current = true
        setRelayInput(next.relayUrl ?? '')
      }
      return next
    } catch (error) {
      onError(errorMessage(error))
      return null
    }
  }, [onError])

  useEffect(() => {
    if (!open) return
    setLoading(true)
    void refresh().finally(() => setLoading(false))
    const timer = window.setInterval(() => void refresh(), 3000)
    return () => window.clearInterval(timer)
  }, [open, refresh])

  const refreshPermissions = useCallback(async () => {
    try {
      setPermissions(await window.pilot.localPermissions())
    } catch {
      // 探测失败时保留上一次结果，不把区块整个抹掉。
    }
  }, [])

  // 打开时查一次；从系统设置页授权回来（窗口重新获得焦点）再查一次。
  useEffect(() => {
    if (!open) return
    void refreshPermissions()
    const onFocus = () => void refreshPermissions()
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [open, refreshPermissions])

  const openLocalPermission = useCallback(async (id: LocalPermissionId) => {
    setPermissionBusy(id)
    setPermissionNotice('')
    try {
      const result = await window.pilot.openLocalPermission(id)
      if (result.opened && result.message) {
        setPermissionNotice(
          id === 'session-proxy'
            ? t('登录窗口会话代理已安装（随 Pilot 自己运行）：锁屏或登录窗口时也能抓屏并输入密码解锁。')
            : t(result.message),
        )
      } else if (result.opened) {
        setPermissionNotice(t('已打开对应的系统设置页，请在该页里开启或勾选后回到这里。'))
      } else {
        const reason = result.reason || t('没能打开系统设置页，请手动打开系统设置')
        setPermissionNotice(result.hint ? `${reason} — ${result.hint}` : reason)
      }
    } catch (error) {
      setPermissionNotice(errorMessage(error))
    } finally {
      setPermissionBusy(null)
      void refreshPermissions()
    }
  }, [refreshPermissions])

  useEffect(() => {
    if (!open) return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [open])

  useEffect(() => {
    if (!open) return
    let cancelled = false
    void window.pilot
      .companionAppQr()
      .then((value) => {
        if (!cancelled) setAppQr(value)
      })
      .catch(() => {
        // The pairing QR still works when the public app URL is unavailable.
      })
    return () => {
      cancelled = true
    }
  }, [open])

  useEffect(() => {
    if (!open) return
    let cancelled = false
    void window.pilot
      .companionRoots()
      .then((value) => {
        if (!cancelled) setRoots(Array.isArray(value) ? value : [])
      })
      .catch(() => {
        // 手机连接未初始化时，授权列表保持为空即可。
      })
    return () => {
      cancelled = true
    }
  }, [open])

  useEffect(() => {
    if (!open) {
      setPairing(null)
      setCopied(false)
      setCopiedCode('')
      setQrZoom(false)
      relayInitialized.current = false
      setRelaySaved(false)
      setRelayError('')
      setCopiedCommand(false)
    }
  }, [open])

  useEffect(() => {
    if (!pairing || !pairingRef.current) return
    const frame = window.requestAnimationFrame(() => {
      pairingRef.current?.scrollIntoView({
        block: 'nearest',
        behavior: scrollBehaviorNow(),
      })
    })
    return () => window.cancelAnimationFrame(frame)
  }, [pairing])

  const toggle = useCallback(
    async (enabled: boolean) => {
      setLoading(true)
      try {
        const next = await window.pilot.setCompanionEnabled(enabled)
        setStatus(next)
        if (!enabled) setPairing(null)
      } catch (error) {
        onError(errorMessage(error))
      } finally {
        setLoading(false)
      }
    },
    [onError],
  )

  const createPairing = useCallback(async () => {
    setPairingLoading(true)
    setCopied(false)
    try {
      const next = await window.pilot.createCompanionPairing()
      setPairing(next)
      await refresh()
    } catch (error) {
      onError(errorMessage(error))
    } finally {
      setPairingLoading(false)
    }
  }, [onError, refresh])

  // 自动出码：手机连接已开启时，打开对话框就直接显示配对二维码，省掉「先点
  // 生成」这一步。扫码本来就容易失败，不该再让用户先找一个按钮。每次打开只
  // 自动生成一次：手动「重新生成」与过期后的重建仍由用户决定，不会被这里抢。
  const autoPairedRef = useRef(false)
  useEffect(() => {
    if (!open) {
      autoPairedRef.current = false
      return
    }
    if (autoPairedRef.current || pairing || pairingLoading) return
    if (!status?.enabled) return
    autoPairedRef.current = true
    void createPairing()
  }, [open, status?.enabled, pairing, pairingLoading, createPairing])

  const revoke = useCallback(
    async (phoneId: string) => {
      try {
        const next = await window.pilot.revokeCompanion(phoneId)
        setStatus(next)
      } catch (error) {
        onError(errorMessage(error))
      }
    },
    [onError],
  )

  const copy = useCallback(async () => {
    if (!pairing) return
    try {
      if (!(await copyText(pairing.url))) throw new Error(t("剪贴板不可用"))
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1800)
    } catch (error) {
      onError(t("复制失败：{v1}", { v1: errorMessage(error) }))
    }
  }, [onError, pairing])

  const openLocal = useCallback(async () => {
    try {
      const url = await window.pilot.companionLocalUrl()
      if (url) window.open(url, '_blank')
    } catch (error) {
      onError(errorMessage(error))
    }
  }, [onError])

  const applyRelay = useCallback(
    async (value: string) => {
      if (relaySaving) return
      setRelaySaving(true)
      setRelayError('')
      setRelaySaved(false)
      try {
        const next = await window.pilot.setCompanionRelay(value)
        setStatus(next)
        setRelayInput(next.relayUrl ?? '')
        // The old pairing offer points at the previous endpoint.
        setPairing(null)
        setRelaySaved(true)
        window.setTimeout(() => setRelaySaved(false), 2400)
      } catch (error) {
        const message = errorMessage(error)
        setRelayError(message)
        onError(message)
      } finally {
        setRelaySaving(false)
      }
    },
    [onError, relaySaving],
  )

  const saveRelay = useCallback(() => applyRelay(relayInput), [applyRelay, relayInput])

  const envLocked = status?.relaySource === 'env'
  // 当前生效的中继方式以「已保存地址」为准，而不是输入框里的临时文本，否则
  // 还没保存就会把某一项显示成选中。
  const relayPick: RelayPick = isOfficialRelay(status?.relayUrl)
    ? 'official'
    : status?.relayUrl
      ? 'custom'
      : 'lan'

  const probeCapacity = useCallback(async (url?: string) => {
    setCapacityBusy(true)
    try {
      setCapacity(await window.pilot.relayCapacity(url))
    } catch {
      // 查不到就是查不到：保持 null，界面显示「容量未知」而不是 0。
      setCapacity(null)
    } finally {
      setCapacityBusy(false)
    }
  }, [])

  // 只有官方中继的容量会影响「该选哪一个」，所以打开对话框就查一次；自建
  // 地址由列表下方的「重新查询容量」按需触发。
  useEffect(() => {
    if (!open) return
    void probeCapacity(OFFICIAL_RELAY_URL)
  }, [open, probeCapacity])

  const pickRelay = useCallback(
    (kind: RelayPick) => {
      if (relaySaving || envLocked) return
      if (kind === 'custom') {
        setCustomOpen(true)
        return
      }
      // 切到官方或仅局域网时收起地址框，否则看过的输入框会一直挂在下面。
      setCustomOpen(false)
      const next = kind === 'official' ? OFFICIAL_RELAY_URL : ''
      // 已经是这一项时不要重存：保存会清掉当前配对二维码。
      if ((status?.relayUrl ?? '') === next) return
      void applyRelay(next)
    },
    [applyRelay, envLocked, relaySaving, status?.relayUrl],
  )

  const addRoot = useCallback(async () => {
    if (rootBusy) return
    try {
      const path = await window.pilot.pickFolder(t("选择手机可创建的工作区目录"))
      if (!path) return
      setRootBusy(true)
      setRoots(await window.pilot.addCompanionRoot(path))
    } catch (error) {
      onError(errorMessage(error))
    } finally {
      setRootBusy(false)
    }
  }, [onError, rootBusy])

  const removeRoot = useCallback(
    async (path: string) => {
      try {
        setRoots(await window.pilot.removeCompanionRoot(path))
      } catch (error) {
        onError(errorMessage(error))
      }
    },
    [onError],
  )

  const installCommand = useMemo(() => {
    const parts = [`curl -fsSL ${RELAY_DOWNLOADS.installScript} | sudo bash -s --`]
    const domain = cloudDomain.trim()
    const email = cloudEmail.trim()
    if (domain) parts.push(`--domain '${domain.replace(/'/g, '')}'`)
    if (email) parts.push(`--email '${email.replace(/'/g, '')}'`)
    return parts.join(' ')
  }, [cloudDomain, cloudEmail])

  const copyInstallCommand = useCallback(async () => {
    try {
      if (!(await copyText(installCommand))) throw new Error(t("剪贴板不可用"))
      setCopiedCommand(true)
      window.setTimeout(() => setCopiedCommand(false), 1800)
    } catch (error) {
      onError(t("复制失败：{v1}", { v1: errorMessage(error) }))
    }
  }, [installCommand, onError])

  const expiresIn = useMemo(() => {
    if (!pairing) return ''
    const remaining = Math.max(0, new Date(pairing.expiresAt).getTime() - now)
    if (remaining <= 0) return t("二维码已过期")
    const minutes = Math.floor(remaining / 60_000)
    const seconds = Math.floor((remaining % 60_000) / 1000)
    return t("{v1}:{v2} 后过期", { v1: minutes, v2: String(seconds).padStart(2, '0') })
  }, [now, pairing])

  const uniqueCode = status?.uniqueCode ?? null
  const codeRemaining = useMemo(() => {
    if (!uniqueCode) return 0
    return Math.max(0, Math.ceil((new Date(uniqueCode.expiresAt).getTime() - now) / 1000))
  }, [now, uniqueCode])

  const copyUniqueCode = useCallback(
    async (text: string, kind: 'code' | 'password') => {
      try {
        if (!(await copyText(text))) throw new Error(t("剪贴板不可用"))
        setCopiedCode(kind)
        window.setTimeout(() => setCopiedCode(''), 1800)
      } catch (error) {
        onError(t("复制失败：{v1}", { v1: errorMessage(error) }))
      }
    },
    [onError],
  )

  const cloudPhones = status?.cloudPhones ?? 0
  // Paired over the cloud but the desktop currently has no relay address: the
  // phones spin on "正在连接" until one is filled in again.
  const relayMissing = cloudPhones > 0 && !status?.relayUrl
  // The field is about to be cleared while cloud-paired phones still rely on it.
  const relayAboutToClear =
    cloudPhones > 0 && Boolean(status?.relayUrl) && !relayInput.trim()

  if (!open) return null

  const running = status?.running ?? false
  const enabled = status?.enabled ?? false
  const phones = status?.phones ?? []
  // 被自动移除的记录：列表里已经看不到它们，不给这一块用户就只能看到
  // 「设备不见了」和「连不上」。
  const expiredPhones = status?.expiredPhones ?? []

  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={onClose}>
      <div
        className="modal companion-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="companion-title"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="modal-head">
          <div className="companion-heading">
            <span className="companion-heading-icon">
              <DevicesIcon width={19} height={19} />
            </span>
            <div>
              <h2 id="companion-title">{t("Pilot 设备互联")}</h2>
              <p>{t("手机、浏览器和其他电脑上的客户端都可以接入这台电脑，继续会话、查看执行过程并审批工具调用。消息端到端加密。")}</p>
            </div>
          </div>
          <button type="button" className="modal-close" onClick={onClose} aria-label={t("关闭")}>
            <XIcon width={15} height={15} />
          </button>
        </div>

        <div className="modal-body companion-body">
          <div className="companion-hero">
            <div>
              <span className={`companion-status-dot${running ? ' is-on' : ''}`} />
              <strong>{running ? t("设备互联已开启") : t("设备互联已关闭")}</strong>
              <p>
                {running
                  ? status?.relayUrl
                    ? t("手机与电脑可以不在同一网络。中继器只转发端到端加密的密文；关闭电脑或退出 Pilot 后会断开。")
                    : t("手机与电脑需要连接同一个局域网。关闭电脑或退出 Pilot 后会自动断开。")
                  : t("开启后 Pilot 会在本机启动配对服务。同一局域网可直接连接，跨网络可选用官方中继或自建中继器。")}
              </p>
            </div>
            <button
              type="button"
              className={`companion-switch${enabled ? ' is-on' : ''}`}
              role="switch"
              aria-checked={enabled}
              aria-label={t("开启设备互联")}
              disabled={loading}
              onClick={() => void toggle(!enabled)}
            >
              <span />
            </button>
          </div>

          {status?.error ? <div className="companion-error">{status.error}</div> : null}

          {appQr ? (
            <div className="companion-app-card">
              <img src={appQr.qrDataUrl} alt={t("Pilot 手机 App 下载二维码")} width={96} height={96} />
              <div>
                <div className="companion-app-head">
                  <strong>{t("Pilot 手机 App")}</strong>
                  <span
                    className={`companion-relay-pill${status?.relayConnected ? ' is-on' : ''}`}
                  >
                    {status?.relayUrl
                      ? !status.running
                        ? t("中继器待命")
                        : status.relayConnected
                          ? t("中继器已连接")
                          : t("中继器连接中")
                      : t("局域网直连")}
                  </span>
                </div>
                <p>{t("扫码下载安卓 App。安装后打开 App，用里面的「扫一扫」扫描下方配对二维码；也可以直接用浏览器打开网页版。")}</p>
                <code>{appQr.url}</code>
              </div>
            </div>
          ) : null}

          <section className="companion-section relay-section">
            <div className="companion-section-head">
              <div>
                <h3>
                  <LinkIcon width={15} height={15} />
                  {t("中继服务器")}</h3>
                <p>
                  {t("手机与电脑不在同一网络时需要中继：直接用官方中继（推荐），或部署你自己的 Pilot Link 中继器。两者都只按房间转发端到端加密的密文，不保存会话。")}</p>
              </div>
              <span className={`companion-relay-pill${status?.relayUrl ? ' is-on' : ''}`}>
                {status?.relayUrl ? t("已配置") : t("仅局域网")}
              </span>
            </div>

            <div className="relay-downloads">
              <a
                className="button ghost small"
                href={RELAY_DOWNLOADS.windows}
                target="_blank"
                rel="noreferrer"
              >
                <DownloadIcon width={14} height={14} />
                {t("Windows 版")}</a>
              <a
                className="button ghost small"
                href={RELAY_DOWNLOADS.linux}
                target="_blank"
                rel="noreferrer"
              >
                <DownloadIcon width={14} height={14} />
                {t("Linux 版")}</a>
              <span className="relay-download-note">
                v{RELAY_DOWNLOADS.version} {t("· 需要 Node.js 22+ · 含部署示例")}</span>
            </div>

            <div className="relay-picks" role="radiogroup" aria-label={t("中继方式")}>
              <button
                type="button"
                role="radio"
                aria-checked={relayPick === 'official'}
                className={`relay-pick${relayPick === 'official' ? ' is-active' : ''}${
                  !status?.relayUrl && relayPick === 'lan' ? ' is-default' : ''
                }`}
                disabled={relaySaving || envLocked}
                onClick={() => pickRelay('official')}
              >
                <span className="relay-pick-mark" aria-hidden="true" />
                <span className="relay-pick-body">
                  <span className="relay-pick-title">
                    {t("官方中继")}
                    <span className="relay-pick-tag">{t("推荐")}</span>
                    <span
                      className={`relay-capacity${
                        capacityBusy
                          ? ' is-busy'
                          : capacity
                            ? capacity.free === 0
                              ? ' is-full'
                              : ''
                            : ' is-unknown'
                      }`}
                    >
                      {capacityBusy
                        ? t("查询中…")
                        : capacity
                          ? t("空闲 {v1} 位", { v1: capacity.free })
                          : t("容量未知")}
                    </span>
                  </span>
                  <span className="relay-pick-note">
                    {t("无需自建服务器，点一下即保存生效；只转发端到端加密的密文。")}</span>
                </span>
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={relayPick === 'lan'}
                className={`relay-pick${relayPick === 'lan' ? ' is-active' : ''}`}
                disabled={relaySaving || envLocked}
                onClick={() => pickRelay('lan')}
              >
                <span className="relay-pick-mark" aria-hidden="true" />
                <span className="relay-pick-body">
                  <span className="relay-pick-title">{t("仅局域网")}</span>
                  <span className="relay-pick-note">
                    {t("不经过任何中继，手机与电脑必须连接同一个局域网。")}</span>
                </span>
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={relayPick === 'custom'}
                className={`relay-pick${relayPick === 'custom' ? ' is-active' : ''}`}
                disabled={relaySaving || envLocked}
                onClick={() => pickRelay('custom')}
              >
                <span className="relay-pick-mark" aria-hidden="true" />
                <span className="relay-pick-body">
                  <span className="relay-pick-title">{t("自建中继器")}</span>
                  <span className="relay-pick-note">
                    {t("填写自己部署的中继地址，可带 #k= 准入码。")}</span>
                </span>
              </button>
            </div>

            <div className="relay-picks-foot">
              <button
                type="button"
                className="button ghost small"
                onClick={() => void probeCapacity(OFFICIAL_RELAY_URL)}
                disabled={capacityBusy}
              >
                <RefreshIcon width={14} height={14} />
                {capacityBusy ? t("查询中…") : t("重新查询容量")}
              </button>
              <span className="relay-picks-hint">
                {capacity
                  ? t("官方中继共 {v1} 条通道，已用 {v2} 条。", {
                      v1: capacity.total,
                      v2: capacity.used,
                    })
                  : t("没有取到官方中继的容量信息，可能是网络不通或中继未升级。")}
              </span>
            </div>

            {customOpen || relayPick === 'custom' ? (
            <label className="relay-field">
              <span>{t("中继地址")}</span>
              <div className="relay-input-row">
                <input
                  className="text-input mono"
                  value={relayInput}
                  onChange={(event) => setRelayInput(event.target.value)}
                  placeholder="wss://relay.example.com/c/9f3a2c7e…#k=home:7d1c9e04…"
                  disabled={relaySaving || status?.relaySource === 'env'}
                  spellCheck={false}
                />
                <button
                  type="button"
                  className="button primary small"
                  onClick={() => void saveRelay()}
                  disabled={relaySaving || status?.relaySource === 'env'}
                >
                  {relaySaving ? <i className="spinner small" /> : null}
                  {t("保存")}</button>
              </div>
            </label>
            ) : null}

            <div className="relay-status">
              {status?.relaySource === 'env' ? (
                <span>{t("地址由 PILOT_RELAY_URL 环境变量指定，界面中的修改不会生效。")}</span>
              ) : status?.relayUrl ? (
                <span>
                  {t("当前使用")}<code>{status.relayUrl}</code>
                  {status.relayAccess ? (
                    <span className="relay-access-note">
                      {t("· 已带准入码（#k=，不会显示在界面上）")}</span>
                  ) : null}
                </span>
              ) : (
                <span>
                  {t("未配置中继地址；手机与电脑只能在同一局域网内连接。手机端要求 wss://。")}</span>
              )}
              {relaySaved ? <span className="relay-saved">{t("已保存，下次配对生效。")}</span> : null}
            </div>
            {relayMissing ? (
              <div className="relay-warning" role="alert">
                <p>
                  {t("有")}{cloudPhones} {t("台手机是通过自建中继器配对的，但电脑当前没有填写中继地址， 这些手机会一直停在“正在连接”。填写地址后手机会自动恢复。")}</p>
                {status?.lastRelayUrl ? (
                  <button
                    type="button"
                    className="button ghost small"
                    onClick={() => void applyRelay(status.lastRelayUrl ?? '')}
                    disabled={relaySaving}
                  >
                    {t("恢复")}{status.lastRelayUrl}
                  </button>
                ) : null}
              </div>
            ) : relayAboutToClear ? (
              <div className="relay-warning" role="alert">
                <p>
                  {t("有")}{cloudPhones} {t("台手机通过自建中继器配对；清空地址后它们将无法跨网络连接。")}</p>
              </div>
            ) : null}
            {relayError ? <p className="relay-error">{relayError}</p> : null}
            {status?.relayError ? <p className="relay-error">{status.relayError}</p> : null}

            <details className="relay-cloud">
              <summary>
                <TerminalIcon width={14} height={14} />
                {t("云服务器一键安装")}</summary>
              <p>
                {t("适用于 Ubuntu / Debian 云服务器。填写域名与邮箱后复制命令，在服务器上以 root 执行；脚本会安装 Node.js、中继器与 systemd，中继器自己申请并加载 HTTPS 证书（不需要 nginx）。")}</p>
              <div className="relay-cloud-fields">
                <label>
                  {t("域名")}<input
                    className="text-input mono"
                    value={cloudDomain}
                    onChange={(event) => setCloudDomain(event.target.value)}
                    placeholder="relay.example.com"
                    spellCheck={false}
                  />
                </label>
                <label>
                  {t("邮箱")}<input
                    className="text-input mono"
                    value={cloudEmail}
                    onChange={(event) => setCloudEmail(event.target.value)}
                    placeholder="you@example.com"
                    spellCheck={false}
                  />
                </label>
              </div>
              <div className="relay-command">
                <code>{installCommand}</code>
                <button
                  type="button"
                  className="button ghost small"
                  onClick={() => void copyInstallCommand()}
                >
                  <CopyIcon width={14} height={14} />
                  {copiedCommand ? t("已复制") : t("复制命令")}
                </button>
              </div>
              <p className="relay-cloud-note">
                {t("域名需已解析到这台服务器，并开放 80/443 端口。安装完成后把脚本输出的整条 wss:// 连接串（含 #k= 准入码）填到上方；准入码未强制时脚本会提示何时切换成强制。只想手动部署时，可下载 Linux 包按包内 README 操作。")}</p>
            </details>
          </section>

          <section className="companion-section">
            <div className="companion-section-head">
              <div>
                <h3>{t("手机可创建的工作区")}</h3>
                <p>
                  {t("手机端默认只能在电脑已打开的工作区里新建会话。把目录授权在这里后， 手机可以在这些目录下新建子文件夹作为工作区；访问范围仍然限制在新工作区内。")}</p>
              </div>
              <button
                type="button"
                className="button ghost small"
                disabled={rootBusy}
                onClick={() => void addRoot()}
              >
                {rootBusy ? <i className="spinner small" /> : null}
                {t("添加目录")}</button>
            </div>
            {roots.length === 0 ? (
              <div className="companion-empty compact">
                <span>{t("未授权任何目录。手机端只能在电脑已打开的工作区里新建会话。")}</span>
              </div>
            ) : (
              <div className="companion-devices">
                {roots.map((root) => (
                  <div className="companion-device" key={root}>
                    <div className="companion-device-body">
                      <strong>{root.split(/[\\/]/).filter(Boolean).pop() || root}</strong>
                      <span className="companion-root-path">{root}</span>
                    </div>
                    <button
                      type="button"
                      className="companion-revoke"
                      title={t("移除授权")}
                      aria-label={t("移除 {v1} 的授权", { v1: root })}
                      onClick={() => void removeRoot(root)}
                    >
                      <TrashIcon width={15} height={15} />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </section>

          <LocalPermissionsSection
            items={permissions}
            busyId={permissionBusy}
            notice={permissionNotice}
            onOpen={(id) => void openLocalPermission(id)}
          />

          {running ? (
            <>
              <div className="companion-address">
                <span className="companion-address-icon">
                  <LinkIcon width={15} height={15} />
                </span>
                <div>
                  <small>{t("手机页面")}</small>
                  <code>{status?.address ?? ''}</code>
                </div>
                <button type="button" className="button ghost small" onClick={() => void openLocal()}>
                  {t("本机预览")}</button>
              </div>

              {uniqueCode ? (
                <section className="companion-section">
                  <div className="companion-section-head">
                    <div>
                      <h3>
                        <PhoneIcon width={15} height={15} />
                        {t("唯一码直连")}</h3>
                      <p>
                        {t("在手机「添加电脑 → 唯一码直连」里输入下面的唯一码和当前密码即可连接，无需在电脑上确认。密码每 5 分钟自动更换。")}</p>
                    </div>
                  </div>
                  <div className="companion-code-grid">
                    <div className="companion-code-card">
                      <small>{t("唯一码")}</small>
                      <strong>{spacedCode(uniqueCode.code)}</strong>
                      <button
                        type="button"
                        className="button ghost small"
                        onClick={() => void copyUniqueCode(uniqueCode.code, 'code')}
                      >
                        <CopyIcon width={14} height={14} />
                        {copiedCode === 'code' ? t("已复制") : t("复制唯一码")}
                      </button>
                    </div>
                    <div className="companion-code-card">
                      <small>{t("当前密码")}</small>
                      <strong className="is-password">{uniqueCode.password}</strong>
                      <span className="companion-code-countdown">
                        {codeRemaining > 0
                          ? t("{v1} 秒后更换", { v1: codeRemaining })
                          : t("正在更新密码…")}
                      </span>
                      <button
                        type="button"
                        className="button ghost small"
                        onClick={() => void copyUniqueCode(uniqueCode.password, 'password')}
                      >
                        <CopyIcon width={14} height={14} />
                        {copiedCode === 'password' ? t("已复制") : t("复制密码")}
                      </button>
                    </div>
                  </div>
                  {!status?.relayUrl ? (
                    <p className="companion-code-note">
                      {t("当前没有配置中继地址：唯一码直连需要手机通过中继访问这台电脑，请在下方选择官方中继或填写自建地址。")}</p>
                  ) : null}
                </section>
              ) : null}

              <section className="companion-section" ref={pairingRef}>
                <div className="companion-section-head">
                  <div>
                    <h3>
                      <QrIcon width={15} height={15} />
                      {t("扫描二维码配对")}</h3>
                    <p>
                      {t("用手机扫描二维码，在手机上确认后即可连接。")}{pairing?.mode === 'cloud' ? t("当前通过自建中继器跨网络配对。") : ''}
                    </p>
                  </div>
                  <button
                    type="button"
                    className="button primary small"
                    disabled={pairingLoading}
                    onClick={() => void createPairing()}
                  >
                    {pairingLoading ? (
                      <i className="spinner small" />
                    ) : (
                      <RefreshIcon width={14} height={14} />
                    )}
                    {pairing ? t("重新生成") : t("生成二维码")}
                  </button>
                </div>

                {pairing ? (
                  <div className="companion-pair-grid">
                    <div className="companion-qr">
                      <button
                        type="button"
                        className="companion-qr-button"
                        onClick={() => setQrZoom(true)}
                        title={t("点击放大二维码")}
                        aria-label={t("放大配对二维码")}
                      >
                        <img src={pairing.qrDataUrl} alt={t("Pilot 设备互联配对二维码")} />
                      </button>
                      <small className="companion-qr-hint">
                        {t("扫不上？点二维码放大")}</small>
                    </div>
                    <div className="companion-pair-meta">
                      <span className="companion-expiry">{expiresIn}</span>
                      <p>
                        {t("扫码打开 Pilot Link，确认后即可配对。二维码一次性有效，过期请点「重新生成」。")}</p>
                      <div className="companion-pair-actions">
                        <button type="button" className="button ghost small" onClick={() => void copy()}>
                          <CopyIcon width={14} height={14} />
                          {copied ? t("已复制") : t("复制链接")}
                        </button>
                      </div>
                    </div>
                  </div>
                ) : (
                  <div className="companion-empty">
                    <QrIcon width={24} height={24} />
                    <span>{t("生成二维码后，用手机扫描即可打开 Pilot Link。")}</span>
                  </div>
                )}
              </section>

              <section className="companion-section">
                <div className="companion-section-head">
                  <div>
                    <h3>{t("已配对设备")}</h3>
                    <p>
                      {t("共")}{phones.length} {t("台")}{phones.length > 0 ? t("，{v1} 台在线", { v1: phones.filter((phone) => phone.online).length }) : ''}
                      {t("。连续 7 天未使用会自动失效。")}</p>
                  </div>
                </div>
                {phones.length === 0 ? (
                  <div className="companion-empty compact">
                    <PhoneIcon width={20} height={20} />
                    <span>{t("还没有手机完成配对。")}</span>
                  </div>
                ) : (
                  <div className="companion-devices">
                    {phones.map((phone) => (
                      <div className="companion-device" key={phone.phoneId}>
                        <span className="companion-device-avatar">{initial(phone.name)}</span>
                        <div className="companion-device-body">
                          <strong>{phone.name}</strong>
                          <span>
                            <i className={`companion-status-dot small${phone.online ? ' is-on' : ''}`} />
                            {phone.online ? t("在线") : t("最后活动 {v1}", { v1: relativeTime(phone.lastSeen) })}
                            {' · '}
                            {phone.platform || 'mobile'}
                          </span>
                          {idleWarning(phone.idleExpiresAt) ? (
                            <span className="is-warn">{idleWarning(phone.idleExpiresAt)}</span>
                          ) : null}
                        </div>
                        <button
                          type="button"
                          className="companion-revoke"
                          title={t("解除配对")}
                          aria-label={t("解除 {v1} 的配对", { v1: phone.name })}
                          onClick={() => void revoke(phone.phoneId)}
                        >
                          <TrashIcon width={15} height={15} />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </section>

              {/* 「它怎么没了」：过期清理后留下的记录只在这里能解释原因。 */}
              <CompanionExpiredDevices records={expiredPhones} />
            </>
          ) : (
            <div className="companion-offline-card">
              <PhoneIcon width={26} height={26} />
              <div>
                <strong>{t("开启后即可配对")}</strong>
                <p>{t("Pilot 不会上传会话或 API Key；连接器只负责转发端到端加密后的密文。")}</p>
              </div>
            </div>
          )}

          <div className="companion-note">
            <strong>{t("安全说明")}</strong>
            <p>
              {t("手机与电脑之间使用 ECDH P-256 + HKDF + AES-256-GCM 端到端加密。中继器只转发密文， 无法读取会话、命令或 API Key；配对凭证保存在电脑用户数据目录，可随时在这里解除。")}</p>
          </div>
        </div>

        <div className="modal-footer companion-footer">
          <span className="companion-device-id">
            {t("电脑标识")}{status?.deviceName ?? ''} · {status?.deviceId.slice(0, 8) ?? ''}
          </span>
          <button type="button" className="button" onClick={onClose}>
            {t("完成")}</button>
        </div>
      </div>

      {pairing && qrZoom ? (
        <div
          className="companion-qr-zoom"
          role="dialog"
          aria-label={t("配对二维码")}
          onMouseDown={(event) => {
            event.stopPropagation()
            setQrZoom(false)
          }}
        >
          <img src={pairing.qrDataUrl} alt={t("Pilot 设备互联配对二维码")} />
          <span>{t("点任意位置关闭")}</span>
        </div>
      ) : null}
    </div>
  )
}
