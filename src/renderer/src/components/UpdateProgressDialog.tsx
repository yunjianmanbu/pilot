import { useEffect, useRef, useState } from 'react'
import type { UpdateState } from '../../../shared/types'
import { DownloadIcon, UpdateIcon, XIcon } from '../icons'
import { t } from '../i18n'

/**
 * 升级过程分两段，用户对它们的感知完全不同：
 * - 下载：有真实进度，能算速度与剩余时间，也允许收到后台去；
 * - 安装：安装器是静默的（Windows `/S`），Pilot 一退出就没有任何界面，
 *   所以这一步必须给一块遮罩，让「窗口关掉」看起来是安排好的，而不是崩溃。
 */
export type UpdateProgressPhase = 'none' | 'downloading' | 'installing'

export function updateProgressPhase(update: UpdateState): UpdateProgressPhase {
  if (update.status === 'installing') return 'installing'
  if (update.status === 'downloading') return 'downloading'
  return 'none'
}

/**
 * 下载弹框不是一进 downloading 就画：开发版取本机构建只花几百毫秒，
 * 立刻弹一个再立刻消失的框只会闪一下。超过这个时间才值得打断用户。
 */
const DOWNLOAD_DIALOG_DELAY_MS = 350

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB'
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${Math.max(1, Math.round(bytes / 1024))} KB`
}

function formatEta(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return t('即将完成')
  if (seconds < 60) return t('约 {v1} 秒完成', { v1: Math.max(1, Math.ceil(seconds)) })
  const minutes = Math.floor(seconds / 60)
  const rest = Math.round(seconds % 60)
  return rest > 0
    ? t('约 {v1} 分 {v2} 秒完成', { v1: minutes, v2: rest })
    : t('约 {v1} 分完成', { v1: minutes })
}

interface Rate {
  speed: string
  eta: string
}

/**
 * 主进程每 150ms 推一次 `transferred`，这里按两次采样的差值算速度。
 * 采样间隔不到 400ms 就不更新，否则末位数字会跳得没法读。
 */
function useTransferRate(update: UpdateState): Rate | null {
  const [rate, setRate] = useState<Rate | null>(null)
  const sample = useRef<{ at: number; bytes: number } | null>(null)

  useEffect(() => {
    if (update.status !== 'downloading') {
      sample.current = null
      setRate(null)
      return
    }
    const now = Date.now()
    const previous = sample.current
    if (!previous) {
      sample.current = { at: now, bytes: update.transferred }
      return
    }
    const elapsedMs = now - previous.at
    if (elapsedMs < 400) return
    const delta = update.transferred - previous.bytes
    sample.current = { at: now, bytes: update.transferred }
    if (delta <= 0) return
    const bytesPerSecond = (delta / elapsedMs) * 1000
    const remaining = Math.max(0, update.total - update.transferred)
    setRate({
      speed: `${formatBytes(bytesPerSecond)}/s`,
      eta: formatEta(remaining > 0 ? remaining / bytesPerSecond : 0),
    })
  }, [update.status, update.transferred, update.total])

  return rate
}

export function UpdateProgressDialog({
  update,
  quiet = false,
  attention = null,
}: {
  update: UpdateState
  /** 用户已经打开更新面板时，下载阶段不再叠一个弹框；安装阶段仍要弹。 */
  quiet?: boolean
  /**
   * 升级中用户去关窗口被拦下时的一次提醒。带上时间戳，重复点关闭键也能再次
   * 把弹框推回最前面（用户可能已经点过「后台继续」把弹框收起来了）。
   */
  attention?: { phase: UpdateProgressPhase; at: number } | null
}) {
  const phase = updateProgressPhase(update)
  const [dismissed, setDismissed] = useState(false)
  const [showDownload, setShowDownload] = useState(false)
  const rate = useTransferRate(update)

  useEffect(() => {
    // 离开下载阶段就复位：下一次下载（或下一版更新）应该重新弹出来。
    if (phase === 'none') setDismissed(false)
  }, [phase])

  useEffect(() => {
    if (phase !== 'downloading') {
      setShowDownload(false)
      return
    }
    const timer = setTimeout(() => setShowDownload(true), DOWNLOAD_DIALOG_DELAY_MS)
    return () => clearTimeout(timer)
  }, [phase])

  // 关窗被拦下时：不管之前是不是点过「后台继续」，都把弹框重新拿出来。
  const forced = Boolean(attention) && attention?.phase === phase && phase !== 'none'
  useEffect(() => {
    if (!forced) return
    setDismissed(false)
    setShowDownload(true)
  }, [forced, attention?.at])

  const visible =
    phase === 'installing' ||
    (phase === 'downloading' && (forced || (showDownload && !dismissed && !quiet)))
  if (!visible) return null

  const version = update.release?.version ?? ''
  const percent = Math.round(Math.max(0, Math.min(1, update.progress)) * 100)
  const installing = phase === 'installing'

  return (
    <div className={`modal-backdrop update-dialog-backdrop ${phase}`}>
      <div
        className={`modal update-dialog ${phase}`}
        role="dialog"
        aria-modal="true"
        aria-label={installing ? t('正在安装更新') : t('正在下载更新')}
      >
        <div className="update-dialog-head">
          <span className={`update-dialog-icon ${phase}`}>
            {installing ? (
              <UpdateIcon width={17} height={17} />
            ) : (
              <DownloadIcon width={17} height={17} />
            )}
          </span>
          <div className="update-dialog-titles">
            <strong>{installing ? t('正在安装更新') : t('正在下载更新')}</strong>
            <span className="update-dialog-version">
              v{update.currentVersion}
              {version ? ` → v${version}` : ''}
            </span>
          </div>
          {installing ? null : (
            <button
              type="button"
              className="update-panel-close"
              onClick={() => setDismissed(true)}
              title={t('下载在后台继续，顶栏仍显示百分比')}
              aria-label={t('在后台继续下载')}
            >
              <XIcon width={14} height={14} />
            </button>
          )}
        </div>

        <div className="update-dialog-body">
          <div className={`update-progress-track update-dialog-track${installing ? ' indeterminate' : ''}`}>
            <i style={installing ? undefined : { width: `${percent}%` }} />
          </div>
          {installing ? (
            <p className="update-dialog-note">
              {t('Pilot 会先退出，把文件交给安装程序；这时窗口消失是正常的。')}
            </p>
          ) : (
            <div className="update-dialog-stats">
              <strong>{percent}%</strong>
              <span>
                {formatBytes(update.transferred)} / {formatBytes(update.total)}
              </span>
              {rate ? (
                <span className="update-dialog-rate">
                  {rate.speed} · {rate.eta}
                </span>
              ) : null}
            </div>
          )}
        </div>

        <div className="update-dialog-foot">
          <p>
            {installing
              ? t('安装通常需要 10–60 秒，完成后 Pilot 会自动重新打开，请不要手动结束安装程序。')
              : forced
                ? t('窗口在升级完成前不会关闭：关掉窗口就会连进度一起看不到。可以点「后台继续」把弹框收进顶栏，下载会继续进行。')
                : t('下载在后台进行，不影响当前会话；安装前会再问你一次。')}
          </p>
          {installing ? null : (
            <button type="button" className="button primary" onClick={() => setDismissed(true)}>
              {t('后台继续')}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
