import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  sessionAmbiguities,
  type BrowserAccountView,
  type BrowserAccountsSnapshot,
} from '../../../shared/browser-accounts'
import { BROWSER_ACCOUNTS_CHANGED, notifyBrowserAccountsChanged } from '../browser-accounts-sync'
import { CheckIcon, GlobeIcon, UsersIcon } from '../icons'
import { t } from '../i18n'
import { ACCOUNT_STATE_TEXT, accountState } from '../session-resources'

/** 本地时间到分钟，用于「从几点起占着」。 */
function clock(iso: string): string {
  return iso ? iso.slice(0, 16).replace('T', ' ') : ''
}

/**
 * 账号状态的文案。判定与措辞都不在这里：账号条与抽屉里的「会话账号」说的是
 * 同一件事，两边各写一份就会在改动后叫出两个名字。
 */
function stateOf(account: BrowserAccountView, sessionId = ''): string {
  return t(ACCOUNT_STATE_TEXT[accountState(account, sessionId)])
}

/**
 * 会话内的账号条：把「这次该用哪个号」放在用户真正要发内容的地方回答。
 *
 * 绑定粒度是「会话 × 平台 = 一个账号」，所以正常状态下每个平台只剩一个小签，
 * 不占会话高度；只有旧数据遗留的同平台多号才展开成候选，点一下用 `choose` 收敛
 * 到单号（同平台其余解绑），下一条消息里模型不必再问一遍。
 *
 * 一个号都没绑时完全不渲染。
 */
export function SessionAccountBar({
  sessionId,
  active,
  onOpenAccounts,
  onNotice,
  onError,
}: {
  sessionId?: string
  /** 本轮是否在跑：跑完可能刚绑过账号，用它当刷新信号。 */
  active: boolean
  onOpenAccounts: () => void
  onNotice: (message: string) => void
  onError: (message: string) => void
}) {
  const [snap, setSnap] = useState<BrowserAccountsSnapshot | null>(null)
  const [busy, setBusy] = useState('')

  const load = useCallback(() => {
    if (!sessionId) return
    window.pilot.browserAccounts
      .list()
      .then((next) => setSnap(next))
      .catch((reason: unknown) =>
        onError(reason instanceof Error ? reason.message : String(reason)),
      )
  }, [onError, sessionId])

  useEffect(() => {
    load()
  }, [load, active])

  useEffect(() => {
    if (!sessionId) return
    window.addEventListener(BROWSER_ACCOUNTS_CHANGED, load)
    return () => window.removeEventListener(BROWSER_ACCOUNTS_CHANGED, load)
  }, [load, sessionId])

  const accounts = snap?.accounts ?? []
  const bound = useMemo(
    () => (sessionId ? accounts.filter((account) => account.sessions.includes(sessionId)) : []),
    [accounts, sessionId],
  )
  const ambiguous = useMemo(
    () => sessionAmbiguities(accounts, sessionId),
    [accounts, sessionId],
  )

  const choose = useCallback(
    (account: BrowserAccountView) => {
      if (!sessionId) return
      setBusy(account.id)
      window.pilot.browserAccounts
        .choose(sessionId, account.id)
        .then((next) => {
          setSnap(next)
          notifyBrowserAccountsChanged()
          const replaced = next.replaced.map((item) => item.label).join('、')
          onNotice(
            replaced
              ? t('本会话的{v1}已定为「{v2}」，旧号「{v3}」已解绑。', {
                  v1: account.platformLabel,
                  v2: account.label,
                  v3: replaced,
                })
              : t('本会话的{v1}已定为「{v2}」。', {
                  v1: account.platformLabel,
                  v2: account.label,
                }),
          )
        })
        .catch((reason: unknown) =>
          onError(reason instanceof Error ? reason.message : String(reason)),
        )
        .finally(() => setBusy(''))
    },
    [onError, onNotice, sessionId],
  )

  /** 接管：另一个会话正占着这个账号的窗口，用户确认后抢过来。 */
  const takeOver = useCallback(
    (account: BrowserAccountView) => {
      setBusy(account.id)
      window.pilot.browserAccounts
        .open(account.id, {
          ...(sessionId ? { bindSessionId: sessionId } : {}),
          takeOver: true,
        })
        .then(() => {
          notifyBrowserAccountsChanged()
          return load()
        })
        .then(() => onNotice(t('已接管「{v1}」的窗口。', { v1: account.label })))
        .catch((reason: unknown) =>
          onError(reason instanceof Error ? reason.message : String(reason)),
        )
        .finally(() => setBusy(''))
    },
    [load, onError, onNotice, sessionId],
  )

  if (!sessionId || bound.length === 0) return null

  // 旧数据遗留的同平台多号：逐平台列出候选，等人点名。这里不给「默认用第一个」。
  if (ambiguous.length > 0) {
    return (
      <div className="session-accounts is-ambiguous" role="group" aria-label={t('这次用哪个账号')}>
        {ambiguous.map((group) => (
          <div className="session-accounts-row" key={group.platform}>
            <span className="session-accounts-mark">
              <UsersIcon width={15} height={15} />
            </span>
            <div className="session-accounts-body">
              <div className="session-accounts-ask">
                {t('本会话还留着 {v1} 个{v2}账号，这次用哪个？', {
                  v1: group.accounts.length,
                  v2: group.platformLabel,
                })}
              </div>
              <div className="session-accounts-choices">
                {group.accounts.map((account) => (
                  <button
                    key={account.id}
                    type="button"
                    className="session-account-choice"
                    disabled={busy === account.id}
                    onClick={() => choose(account)}
                    title={`${account.id} · ${t('端口 {v1}', { v1: account.port })}`}
                  >
                    <CheckIcon width={12} height={12} />
                    <strong>{account.label}</strong>
                    <em className={account.running && !account.owned ? 'is-warn' : undefined}>
                      {stateOf(account, sessionId ?? '')}
                    </em>
                  </button>
                ))}
              </div>
            </div>
            <button type="button" className="session-accounts-more" onClick={onOpenAccounts}>
              {t('管理账号')}
            </button>
          </div>
        ))}
      </div>
    )
  }

  // 正常状态：每个平台一个小签，点开账号页。
  return (
    <div className="session-accounts" role="group" aria-label={t('本会话的浏览器账号')}>
      <span className="session-accounts-mark">
        <GlobeIcon width={14} height={14} />
      </span>
      <div className="session-accounts-chips">
        {bound.map((account) => {
          const busyHere = accountState(account, sessionId ?? '') === 'busy-elsewhere'
          return (
            <button
              key={account.id}
              type="button"
              className={`session-account-chip${account.running && !account.owned ? ' is-warn' : ''}${
                busyHere ? ' is-busy' : ''
              }`}
              onClick={() => (busyHere ? takeOver(account) : onOpenAccounts())}
              disabled={busy === account.id}
              title={
                busyHere
                  ? t(
                      '「{v1}」正在另一个会话里操作这个账号的窗口，同时用会互相打断。等它做完，或者点这里接管。',
                      { v1: account.lease ? clock(account.lease.since) : '' },
                    )
                  : `${account.id} · ${t('端口 {v1}', { v1: account.port })}`
              }
            >
              {account.platformLabel} · {account.label}
              <em>{stateOf(account, sessionId ?? '')}</em>
            </button>
          )
        })}
      </div>
      <button type="button" className="session-accounts-more" onClick={onOpenAccounts}>
        {t('管理账号')}
      </button>
    </div>
  )
}
