/**
 * 「接入一台远程电脑」的粘贴框。
 *
 * 接入码就是 B 端「手机连接」里那条 `pilot://pair#p=...`：手机扫码用的是它，
 * 另一台 Pilot 接进来用的也是它，所以 B 端不需要为「另一台电脑接入」多开一个
 * 开关，A 端也不需要另记一套地址。这里只做一件事：把这段文本交给主进程，
 * 由 `parseRemotePairingText` 做真正的校验。
 */
import { useEffect, useRef, useState, type ReactElement } from 'react'
import { GlobeIcon, XIcon } from '../icons'
import { t } from '../i18n'

interface RemotePairDialogProps {
  open: boolean
  /** 正在配对：按钮转圈并禁止重复提交，因为一次配对会真的去中继上开房间。 */
  busy: boolean
  error: string
  onClose: () => void
  onSubmit: (linkText: string) => void
}

export function RemotePairDialog({
  open,
  busy,
  error,
  onClose,
  onSubmit,
}: RemotePairDialogProps): ReactElement | null {
  const [text, setText] = useState('')
  const areaRef = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    if (!open) {
      setText('')
      return
    }
    const timer = window.setTimeout(() => areaRef.current?.focus(), 40)
    return () => window.clearTimeout(timer)
  }, [open])

  useEffect(() => {
    if (!open) return
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && !busy) onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, busy, onClose])

  if (!open) return null

  const submit = (): void => {
    const value = text.trim()
    if (!value || busy) return
    onSubmit(value)
  }

  return (
    <div className="modal-backdrop" role="presentation">
      <div
        className="modal remote-pair-modal"
        role="dialog"
        aria-modal="true"
        aria-label={t('接入远程电脑')}
      >
        <div className="modal-head">
          <div>
            <h2>
              <GlobeIcon width={15} height={15} /> {t('接入远程电脑')}
            </h2>
            <p>
              {t(
                '接入后，这里的会话列表会多出一组远程电脑：任务在对方电脑上执行，本机只负责显示和输入。',
              )}
            </p>
          </div>
          <button
            type="button"
            className="modal-close"
            aria-label={t('关闭')}
            onClick={onClose}
            disabled={busy}
          >
            <XIcon />
          </button>
        </div>

        <div className="modal-body">
          <ol className="remote-pair-steps">
            <li>{t('在要执行任务的那台电脑上打开 Pilot，点顶栏的手机连接按钮。')}</li>
            <li>{t('复制其中的接入码（以 pilot://pair# 开头）。')}</li>
            <li>{t('粘贴到下面，然后在对方电脑上确认这次接入。')}</li>
          </ol>
          <textarea
            ref={areaRef}
            className="remote-pair-input"
            rows={3}
            spellCheck={false}
            value={text}
            placeholder="pilot://pair#p=..."
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                event.preventDefault()
                submit()
              }
            }}
          />
          {error ? <p className="remote-pair-error">{error}</p> : null}
        </div>

        <div className="modal-footer">
          <span className="remote-pair-note">
            {t('凭据只保存在这台电脑上，并且加密存放；随时可以移除。')}
          </span>
          <div className="modal-actions">
            <button type="button" className="button ghost" onClick={onClose} disabled={busy}>
              {t('取消')}
            </button>
            <button
              type="button"
              className="button primary"
              onClick={submit}
              disabled={busy || !text.trim()}
            >
              {busy ? <i className="spinner small" /> : null}
              {busy ? t('正在配对…') : t('接入')}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
