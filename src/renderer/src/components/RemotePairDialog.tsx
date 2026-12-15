/**
 * 「接入一台远程电脑」的粘贴框，以及「登记一台没有界面的节点」。
 *
 * 接入码就是 B 端「手机连接」里那条 `pilot://pair#p=...`：手机扫码用的是它，
 * 另一台 Pilot 接进来用的也是它，所以 B 端不需要为「另一台电脑接入」多开一个
 * 开关，A 端也不需要另记一套地址。这里只做一件事：把这段文本交给主进程，
 * 由 `parseRemotePairingText` 做真正的校验。
 *
 * 第二个页签解决的是另一半场景：被控端是 `pilot serve`（CLI、没有窗口），
 * 它前面没有人能点「允许」。于是反过来——这里生成一张**登记码**，在被控机
 * 上执行 `pilot remote enroll <登记码>`，它把自报身份提交过来，等本机点批准。
 * 批准时本机会真的反连过去，连不上就把原因回给被控端，而不是留一条离线记录。
 */
import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react'
import type {
  RemoteEnrollAsk,
  RemoteEnrollInvite,
  RemoteEnrollSelfResult,
} from '../../../shared/types'
import { GlobeIcon, TerminalIcon, XIcon } from '../icons'
import { copyText } from '../clipboard'
import { formatRelative } from '../ui'
import { t } from '../i18n'

interface RemotePairDialogProps {
  open: boolean
  /** 正在配对：按钮转圈并禁止重复提交，因为一次配对会真的去中继上开房间。 */
  busy: boolean
  error: string
  onClose: () => void
  onSubmit: (linkText: string) => void
  /** 唯一码直连：9 位唯一码 + 6 位动态密码。 */
  onSubmitCode: (code: string, password: string) => void
  /** 出一张登记码（`autoApprove + enrollOnly` 的一次性码）。 */
  onEnrollInvite: () => Promise<RemoteEnrollInvite>
  /** 正在等本机批准的被控节点；没有时返回 null。 */
  onEnrollPending: () => Promise<RemoteEnrollAsk | null>
  /** 批准/拒绝；批准成功返回节点名，失败抛出带原因的错误。 */
  onEnrollDecide: (requestId: string, approved: boolean) => Promise<string | null>
  /**
   * 反向：把**这台电脑**登记到另一台 Pilot（与 `pilot remote enroll` 同一实现）。
   * 客户端也能被控，不只是 CLI。
   */
  onEnrollSelf: (invite: string) => Promise<RemoteEnrollSelfResult>
  /** 取消还在等对方批准的那次登记；没有时返回 false。 */
  onEnrollSelfCancel: () => Promise<boolean>
}

type Mode = 'link' | 'code' | 'node' | 'self'

export function RemotePairDialog({
  open,
  busy,
  error,
  onClose,
  onSubmit,
  onSubmitCode,
  onEnrollInvite,
  onEnrollPending,
  onEnrollDecide,
  onEnrollSelf,
  onEnrollSelfCancel,
}: RemotePairDialogProps): ReactElement | null {
  const [text, setText] = useState('')
  const [codeText, setCodeText] = useState('')
  const [passwordText, setPasswordText] = useState('')
  const [mode, setMode] = useState<Mode>('link')
  const [invite, setInvite] = useState<RemoteEnrollInvite | null>(null)
  const [inviteBusy, setInviteBusy] = useState(false)
  const [inviteError, setInviteError] = useState('')
  const [ask, setAsk] = useState<RemoteEnrollAsk | null>(null)
  const [decideBusy, setDecideBusy] = useState(false)
  const [decided, setDecided] = useState('')
  const [selfText, setSelfText] = useState('')
  const [selfBusy, setSelfBusy] = useState(false)
  const [selfError, setSelfError] = useState('')
  const [selfDone, setSelfDone] = useState('')
  const areaRef = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    if (!open) {
      setText('')
      setCodeText('')
      setPasswordText('')
      setMode('link')
      setInvite(null)
      setInviteError('')
      setAsk(null)
      setDecided('')
      setSelfText('')
      setSelfError('')
      setSelfDone('')
      return
    }
    const timer = window.setTimeout(() => areaRef.current?.focus(), 40)
    // 有节点在等批准就直接翻到那一页：人点「接入」时想看的多半就是它，
    // 否则一条十分钟的待批请求会被藏在另一个页签后面。
    void onEnrollPending()
      .then((pending) => {
        if (!pending) return
        setAsk(pending)
        setMode('node')
      })
      .catch(() => undefined)
    return () => window.clearTimeout(timer)
  }, [open, onEnrollPending])

  useEffect(() => {
    if (!open) return
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && !busy) onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, busy, onClose])

  // 关掉弹框就不要再占着一条等待连接：对方那边虽然不会自动撤回，但本机
  // 不该在无人看着的时候还持着那张一次性接入码。
  useEffect(() => {
    if (open) return
    void onEnrollSelfCancel().catch(() => undefined)
  }, [open, onEnrollSelfCancel])

  const poll = useCallback(async (): Promise<void> => {
    try {
      const next = await onEnrollPending()
      setAsk(next)
    } catch {
      // 轮询失败不打断界面：登记码还有效，人可以在被控端重试。
    }
  }, [onEnrollPending])

  // 只有停在「命令行节点」页签才轮询：待批请求的有效期是十分钟，而这里
  // 两秒一次足够让人一提交就看到，也避免关着弹框时一直占着主进程。
  useEffect(() => {
    if (!open || mode !== 'node') return
    void poll()
    const timer = window.setInterval(() => void poll(), 2_000)
    return () => window.clearInterval(timer)
  }, [open, mode, poll])

  if (!open) return null

  const submit = (): void => {
    const value = text.trim()
    if (!value || busy) return
    onSubmit(value)
  }

  // 唯一码只留数字，密码去空格/连字符并转大写（与电脑端 normalise 一致）。
  const codeDigits = codeText.replace(/\D+/g, '')
  const codePassword = passwordText.replace(/[\s-]+/g, '').toUpperCase()
  const codeReady = codeDigits.length === 9 && codePassword.length === 6

  const submitCode = (): void => {
    if (!codeReady || busy) return
    onSubmitCode(codeDigits, codePassword)
  }

  const createInvite = async (): Promise<void> => {
    setInviteBusy(true)
    setInviteError('')
    setDecided('')
    try {
      setInvite(await onEnrollInvite())
    } catch (caught) {
      setInviteError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setInviteBusy(false)
    }
  }

  const decide = async (approved: boolean): Promise<void> => {
    if (!ask) return
    setDecideBusy(true)
    setInviteError('')
    try {
      const name = await onEnrollDecide(ask.requestId, approved)
      setAsk(null)
      if (approved) {
        setDecided(name ?? ask.deviceName)
        setInvite(null)
      }
    } catch (caught) {
      setInviteError(caught instanceof Error ? caught.message : String(caught))
      void poll()
    } finally {
      setDecideBusy(false)
    }
  }

  const submitSelf = async (): Promise<void> => {
    const value = selfText.trim()
    if (!value || selfBusy) return
    setSelfBusy(true)
    setSelfError('')
    setSelfDone('')
    try {
      const result = await onEnrollSelf(value)
      setSelfDone(result.controller || t('对方电脑'))
      setSelfText('')
    } catch (caught) {
      setSelfError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setSelfBusy(false)
    }
  }

  const enrollCommand = invite ? `pilot remote enroll ${invite.url}` : ''
  const minutesLeft = invite
    ? Math.max(1, Math.round((new Date(invite.expiresAt).getTime() - Date.now()) / 60_000))
    : 0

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

        <div className="remote-pair-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'link'}
            className={mode === 'link' ? 'remote-pair-tab active' : 'remote-pair-tab'}
            onClick={() => setMode('link')}
          >
            <GlobeIcon width={13} height={13} /> {t('粘接入码')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'code'}
            className={mode === 'code' ? 'remote-pair-tab active' : 'remote-pair-tab'}
            onClick={() => setMode('code')}
          >
            <GlobeIcon width={13} height={13} /> {t('唯一码直连')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'node'}
            className={mode === 'node' ? 'remote-pair-tab active' : 'remote-pair-tab'}
            onClick={() => setMode('node')}
          >
            <TerminalIcon width={13} height={13} /> {t('命令行节点')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'self'}
            className={mode === 'self' ? 'remote-pair-tab active' : 'remote-pair-tab'}
            onClick={() => setMode('self')}
          >
            <TerminalIcon width={13} height={13} /> {t('让对方控制本机')}
          </button>
        </div>

        <div className="modal-body">
          {mode === 'link' ? (
            <>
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
            </>
          ) : mode === 'code' ? (
            <>
              <ol className="remote-pair-steps">
                <li>{t('在对方电脑上打开 Pilot 的「手机连接」，点「唯一码直连」看它的 9 位唯一码和当前密码。')}</li>
                <li>{t('密码每 5 分钟自动更换，过期就重新看一遍对方屏幕上显示的当前密码。')}</li>
                <li>{t('输入后点接入；对方无需再点确认，凭据之后可以随时移除。')}</li>
              </ol>
              <input
                className="remote-pair-input"
                inputMode="numeric"
                autoComplete="off"
                spellCheck={false}
                maxLength={20}
                placeholder={t('9 位唯一码')}
                aria-label={t('唯一码')}
                value={codeText}
                onChange={(event) => setCodeText(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    submitCode()
                  }
                }}
              />
              <input
                className="remote-pair-input remote-pair-code-password"
                autoComplete="off"
                spellCheck={false}
                maxLength={12}
                placeholder={t('6 位动态密码')}
                aria-label={t('动态密码')}
                value={passwordText}
                onChange={(event) => setPasswordText(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    submitCode()
                  }
                }}
              />
              {error ? <p className="remote-pair-error">{error}</p> : null}
            </>
          ) : mode === 'node' ? (
            <>
              <ol className="remote-pair-steps">
                <li>
                  {t('点下面的「生成登记码」，把命令复制到那台机器上执行（需要能访问同一个中继）。')}
                </li>
                <li>{t('被控端会连回本机提交登记，这里出现一条待批准请求。')}</li>
                <li>{t('批准后本机反连它完成配对，之后它一直等你的指令，不需要人在它前面点确认。')}</li>
              </ol>

              {decided ? (
                <p className="remote-pair-decided">
                  {t('「{v1}」已登记，可以在侧栏的远程电脑里连上它了。', { v1: decided })}
                </p>
              ) : null}

              {ask ? (
                <div className="remote-pair-ask">
                  <div className="remote-pair-ask-head">
                    <strong>{ask.deviceName}</strong>
                    <span className="remote-pair-ask-kind">
                      {ask.kind === 'cli' ? t('命令行节点') : t('桌面端')}
                    </span>
                  </div>
                  <p>
                    {t('来源：{v1} · 发起于 {v2}', {
                      v1: ask.via,
                      v2: formatRelative(ask.requestedAt),
                    })}
                  </p>
                  <div className="remote-pair-ask-actions">
                    <button
                      type="button"
                      className="button ghost"
                      onClick={() => void decide(false)}
                      disabled={decideBusy}
                    >
                      {t('拒绝')}
                    </button>
                    <button
                      type="button"
                      className="button primary"
                      onClick={() => void decide(true)}
                      disabled={decideBusy}
                    >
                      {decideBusy ? <i className="spinner small" /> : null}
                      {decideBusy ? t('正在连接…') : t('批准并接入')}
                    </button>
                  </div>
                </div>
              ) : null}

              {invite ? (
                <>
                  <textarea
                    className="remote-pair-input"
                    rows={3}
                    readOnly
                    spellCheck={false}
                    value={enrollCommand}
                    onFocus={(event) => event.currentTarget.select()}
                  />
                  <p className="remote-pair-note-line">
                    {t('登记码 {v1} 分钟内有效，只能用于登记一次。', { v1: minutesLeft })}
                    {invite.mode === 'lan'
                      ? t(' 当前只能局域网直连：控制和我都在同一网络时才能登记。')
                      : ''}
                  </p>
                  <div className="remote-pair-ask-actions">
                    <button
                      type="button"
                      className="button ghost"
                      onClick={() => {
                        void copyText(enrollCommand).then((ok) => {
                          if (!ok) setInviteError(t('剪贴板不可用'))
                        })
                      }}
                    >
                      {t('复制命令')}
                    </button>
                    <button
                      type="button"
                      className="button ghost"
                      onClick={() => void createInvite()}
                      disabled={inviteBusy}
                    >
                      {t('重新生成')}
                    </button>
                  </div>
                </>
              ) : (
                <button
                  type="button"
                  className="button primary"
                  onClick={() => void createInvite()}
                  disabled={inviteBusy}
                >
                  {inviteBusy ? <i className="spinner small" /> : null}
                  {inviteBusy ? t('正在生成…') : t('生成登记码')}
                </button>
              )}

              {inviteError ? <p className="remote-pair-error">{inviteError}</p> : null}
            </>
          ) : (
            <>
              <ol className="remote-pair-steps">
                <li>
                  {t(
                    '在要控制这台电脑的那台 Pilot 上打开「接入远程电脑」→「命令行节点」，点「生成登记码」。',
                  )}
                </li>
                <li>{t('把登记码（以 pilot://pair# 开头）粘到下面：本机把控制权交给对方。')}</li>
                <li>
                  {t(
                    '对方点批准后本机就登记完成，不需要这边再确认；随时可以断开或在连接设置里停用。',
                  )}
                </li>
              </ol>

              {selfDone ? (
                <p className="remote-pair-decided">
                  {t('已交给「{v1}」控制，可以在对方电脑的远程列表里看到本机。', { v1: selfDone })}
                </p>
              ) : null}

              <textarea
                className="remote-pair-input"
                rows={3}
                spellCheck={false}
                value={selfText}
                placeholder="pilot://pair#p=..."
                onChange={(event) => setSelfText(event.target.value)}
                disabled={selfBusy}
              />

              {selfBusy ? (
                <p className="remote-pair-note-line">
                  {t('已提交，正在等对方批准（最多十分钟）；关掉这个弹框就取消这次等待。')}
                </p>
              ) : null}

              <div className="remote-pair-ask-actions">
                {selfBusy ? (
                  <button
                    type="button"
                    className="button ghost"
                    onClick={() => void onEnrollSelfCancel()}
                  >
                    {t('取消等待')}
                  </button>
                ) : null}
                <button
                  type="button"
                  className="button primary"
                  onClick={() => void submitSelf()}
                  disabled={selfBusy || !selfText.trim()}
                >
                  {selfBusy ? <i className="spinner small" /> : null}
                  {selfBusy ? t('等待批准…') : t('请求登记')}
                </button>
              </div>

              {selfError ? <p className="remote-pair-error">{selfError}</p> : null}
            </>
          )}
        </div>

        <div className="modal-footer">
          <span className="remote-pair-note">
            {mode === 'link' || mode === 'code'
              ? t('凭据只保存在这台电脑上，并且加密存放；随时可以移除。')
              : mode === 'node'
                ? t('登记同样是一次批准：没人点批准，被控端十分钟后自己放弃。')
                : t('批准之前对方执行不了任何指令；登记成功后可在对方的远程列表里移除。')}
          </span>
          <div className="modal-actions">
            {mode === 'link' || mode === 'code' ? (
              <>
                <button type="button" className="button ghost" onClick={onClose} disabled={busy}>
                  {t('取消')}
                </button>
                <button
                  type="button"
                  className="button primary"
                  onClick={mode === 'code' ? submitCode : submit}
                  disabled={busy || (mode === 'code' ? !codeReady : !text.trim())}
                >
                  {busy ? <i className="spinner small" /> : null}
                  {busy ? t('正在配对…') : t('接入')}
                </button>
              </>
            ) : (
              <button type="button" className="button ghost" onClick={onClose}>
                {t('完成')}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
