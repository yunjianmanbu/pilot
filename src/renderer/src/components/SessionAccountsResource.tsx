/**
 * 会话资源 →「会话账号」。
 *
 * 这一页回答的是「这个会话这次用哪个号」，数据只有一处来源：账号库快照
 * （`window.pilot.browserAccounts.list()`），按「会话 × 平台」过滤。刻意不把账号
 * 复制进会话——账号库是唯一真相，会话只记 id；否则账号页改了绑定，这里会显示旧值。
 *
 * 拆成 hook + 两个展示组件，是因为抽屉把列表和预览并排放在两个容器里，它们必须
 * 共用同一份快照和同一个「正在忙」标记，各拉一次会出现「左边已解开、右边还绑定中」。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type {
  BrowserAccountView,
  BrowserAccountsSnapshot,
  BrowserProfileCandidate,
} from '../../../shared/browser-accounts'
import { BROWSER_ACCOUNTS_CHANGED, notifyBrowserAccountsChanged } from '../browser-accounts-sync'
import {
  clearAccountsSnapshot,
  peekAccountsSnapshot,
  readAccountsSnapshot,
} from '../session-resources-cache'
import { loadAccountsSnapshot } from '../session-resources-load'
import { GlobeIcon, UsersIcon } from '../icons'
import { t } from '../i18n'
import { accountState, ACCOUNT_STATE_TEXT, sessionAccountGroups, unboundSessionAccounts, type SessionAccountGroup } from '../session-resources'

export interface SessionAccountsController {
  loading: boolean
  groups: SessionAccountGroup<BrowserAccountView>[]
  /**
   * 磁盘上已有一份登录态、但还没登记进账号库的 profile 目录。
   *
   * 这正好解释「我明明登录过，会话账号里却没有」：登录态在目录里，账号库没有
   * 这条记录，所以按会话绑定就展不出来。这里直接列出来并给一键收编，
   * 只报个数字等于让用户自己去「账号」页翻。
   */
  importable: BrowserProfileCandidate[]
  /**
   * 账号库里已登记、但没绑到本会话的账号。
   *
   * 这是「明明登录过却看不到」的另一个来源：账号已经在库里，只是没绑到眼前这个
   * 会话。只列已绑定的号，它就两头不着边地消失了。
   */
  unbound: BrowserAccountView[]
  /** 正在等主进程回应的项：账号 id，或 `import:<profileDir>`。 */
  busyId: string | null
  open: (account: BrowserAccountView) => void
  unbind: (account: BrowserAccountView) => void
  /** 把库里已有的账号绑到本会话（不打开窗口）。 */
  attach: (account: BrowserAccountView) => void
  /** 收编一个未登记的目录，并直接绑到本会话。 */
  importCandidate: (candidate: BrowserProfileCandidate) => void
}

/**
 * 账号状态的一句话。和会话顶部那条账号条（SessionAccountBar）逐字一致：
 * 同一件事在两处叫两个名字，用户就会当成两件事。
 */
function stateText(account: BrowserAccountView, sessionId: string): string {
  return t(ACCOUNT_STATE_TEXT[accountState(account, sessionId)])
}

/** 登录态标签。`unknown` 单独一档，否则没开窗口也会被读成「掉登录」。 */
function authText(state: BrowserAccountView['authState']): string {
  if (state === 'signed-in') return t('已登录')
  if (state === 'signed-out') return t('登录态已失效')
  return t('登录态未知')
}

function messageOf(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason)
}

/**
 * 读本会话的账号绑定。
 *
 * 账号库快照是抽屉里唯一「贵」的一类：`list()` 要逐号探端口。但它又是分类计数
 * 的一份，所以不能等用户点进那个 tab 才拉——改为抽屉打开就要，靠 30 秒快照时间窗
 * 摊掉重复探测（`readAccountsSnapshot`）。同一窗口内关掉重开、切到别的分类再回来，
 * 都不会再探一次。
 *
 * 监听 `BROWSER_ACCOUNTS_CHANGED`：账号页改了绑定，抽屉开着或下一个 30 秒窗口里
 * 必须当场跟着变，否则用户会看到「明明已经解绑，这里还说在用」。事件到达时先清缓存
 * 再重拉，下一次打开抽屉拿到的就是新快照。
 */
export function useSessionAccounts(
  sessionId: string | null,
  enabled: boolean,
  onError: (message: string) => void,
  onNotice: (message: string) => void,
): SessionAccountsController {
  // 时间窗内的快照直接当初始值：hooks 第一次渲染就能给出计数，不会先空一拍。
  // 窗口过了也算：过期只说明该重拉，旧数字比空白有用，后台换上新的即可。
  const [snapshot, setSnapshot] = useState<BrowserAccountsSnapshot | null>(() =>
    enabled ? readAccountsSnapshot() ?? peekAccountsSnapshot() : null,
  )
  const [loading, setLoading] = useState(false)
  const [busyId, setBusyId] = useState<string | null>(null)
  // 回调身份会随父组件重渲染变化；放进 ref 就不会连带触发重新拉取。
  const errorRef = useRef(onError)
  const noticeRef = useRef(onNotice)
  errorRef.current = onError
  noticeRef.current = onNotice

  useEffect(() => {
    if (!enabled) return
    // 窗口内已有快照：一个端口都不探，也不闪 loading。
    const cached = readAccountsSnapshot()
    if (cached) {
      setSnapshot(cached)
      return
    }
    // 窗口过了但手里还有上一份：先把数字顶上去，后台重拉；只有真的从来没拉过
    // （例如刚装好、预热也还没跑完）才进 loading。
    const stale = peekAccountsSnapshot()
    if (stale) setSnapshot(stale)
    let cancelled = false
    setLoading(!stale)
    // 走 `loadAccountsSnapshot`：App 的预热如果在飞，这里等的是同一个 Promise，
    // 不会为了同一个数字再探一遍端口。
    loadAccountsSnapshot()
      .then((next) => {
        if (cancelled) return
        setSnapshot(next)
      })
      .catch((reason: unknown) => {
        if (!cancelled) errorRef.current(messageOf(reason))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [enabled])

  useEffect(() => {
    if (!enabled) return
    const reload = (): void => {
      // 绑定变了：旧的 30 秒窗口不再可信，先作废再拉。
      clearAccountsSnapshot()
      loadAccountsSnapshot()
        .then((next) => setSnapshot(next))
        .catch((reason: unknown) => errorRef.current(messageOf(reason)))
    }
    window.addEventListener(BROWSER_ACCOUNTS_CHANGED, reload)
    return () => window.removeEventListener(BROWSER_ACCOUNTS_CHANGED, reload)
  }, [enabled])

  const accounts = useMemo(() => snapshot?.accounts ?? [], [snapshot])
  const groups = useMemo(() => sessionAccountGroups(accounts, sessionId), [accounts, sessionId])
  const unbound = useMemo(() => unboundSessionAccounts(accounts, sessionId), [accounts, sessionId])

  const open = useCallback(
    (account: BrowserAccountView) => {
      if (!sessionId) return
      const outside = accountState(account, sessionId) === 'busy-elsewhere'
      setBusyId(account.id)
      window.pilot.browserAccounts
        .open(account.id, {
          bindSessionId: sessionId,
          // 另一个会话正持着租约：用户在这一页点了「接管」才带这个标记过去。
          ...(outside ? { takeOver: true } : {}),
        })
        .then((result) => {
          // 打开顺带改了绑定与租约，快照靠这个广播自己重拉（本组件也监听着）。
          notifyBrowserAccountsChanged()
          const replaced = (result.replaced ?? []).map((item) => item.label).join('、')
          if (replaced) {
            noticeRef.current(
              t('本会话的{v1}改用「{v2}」，旧号「{v3}」已解绑。', {
                v1: account.platformLabel,
                v2: account.label,
                v3: replaced,
              }),
            )
            return
          }
          noticeRef.current(
            outside
              ? t('已接管「{v1}」的窗口。', { v1: account.label })
              : t('已打开「{v1}」，并绑定到本会话。', { v1: account.label }),
          )
        })
        .catch((reason: unknown) => errorRef.current(messageOf(reason)))
        .finally(() => setBusyId(null))
    },
    [sessionId],
  )

  const unbind = useCallback(
    (account: BrowserAccountView) => {
      if (!sessionId) return
      setBusyId(account.id)
      window.pilot.browserAccounts
        .bind(sessionId, account.id, false)
        .then((next) => {
          setSnapshot((current) =>
            current ? { ...current, accounts: next.accounts ?? current.accounts } : current,
          )
          notifyBrowserAccountsChanged()
          noticeRef.current(t('「{v1}」已与本会话解除绑定。', { v1: account.label }))
        })
        .catch((reason: unknown) => errorRef.current(messageOf(reason)))
        .finally(() => setBusyId(null))
    },
    [sessionId],
  )

  /** 只改绑定，不碰窗口：用户想把现成的号指给这个会话，而不是现在就发东西。 */
  const attach = useCallback(
    (account: BrowserAccountView) => {
      if (!sessionId) return
      setBusyId(account.id)
      window.pilot.browserAccounts
        .bind(sessionId, account.id, true)
        .then((next) => {
          setSnapshot(next)
          notifyBrowserAccountsChanged()
          const replaced = (next.replaced ?? []).map((item) => item.label).join('、')
          noticeRef.current(
            replaced
              ? t('本会话的{v1}改用「{v2}」，旧号「{v3}」已解绑。', {
                  v1: account.platformLabel,
                  v2: account.label,
                  v3: replaced,
                })
              : t('「{v1}」已绑定到本会话。', { v1: account.label }),
          )
        })
        .catch((reason: unknown) => errorRef.current(messageOf(reason)))
        .finally(() => setBusyId(null))
    },
    [sessionId],
  )

  /** 未登记目录那一行用的忙标记；与账号 id 不会撞，因为带前缀。 */
  const importCandidate = useCallback(
    (candidate: BrowserProfileCandidate) => {
      if (!sessionId) return
      let platform = candidate.platform
      if (!platform) {
        const answer = window.prompt(
          t('这个目录里的登录态是哪个平台？填名字或 slug，比如 小红书 / xiaohongshu'),
          '',
        )
        platform = (answer ?? '').trim()
        if (!platform) return
      }
      const name = candidate.profileDir.split(/[\\/]/).filter(Boolean).pop() ?? platform
      const normalized = candidate.profileDir.replace(/\\/g, '/').toLowerCase()
      setBusyId(`import:${candidate.profileDir}`)
      window.pilot.browserAccounts
        .save({ platform, label: name, profileDir: candidate.profileDir })
        // 先登记再绑定：不登记就拿不到 id，绑定也无处可绑。
        .then(async (saved) => {
          const imported =
            saved.accounts.find(
              (item) => item.profileDir.replace(/\\/g, '/').toLowerCase() === normalized,
            ) ?? null
          if (!imported) {
            setSnapshot(saved)
            errorRef.current(t('导入后没在账号库里找到这份目录，请在「账号」页确认。'))
            return
          }
          const bound = await window.pilot.browserAccounts.bind(sessionId, imported.id, true)
          // bind 的返回是整份快照（见 BrowserBindResponse），直接拿去刷新。
          setSnapshot(bound)
          notifyBrowserAccountsChanged()
          const replaced = (bound.replaced ?? []).map((item) => item.label).join('、')
          noticeRef.current(
            replaced
              ? t('本会话的{v1}改用「{v2}」，旧号「{v3}」已解绑。', {
                  v1: imported.platformLabel,
                  v2: name,
                  v3: replaced,
                })
              : t('已导入「{v1}」{v2}，登录态直接从原目录继承，不用重新扫码。', {
                  v1: name,
                  v2: t('并绑定到本会话'),
                }),
          )
        })
        .catch((reason: unknown) => errorRef.current(messageOf(reason)))
        .finally(() => setBusyId(null))
    },
    [sessionId],
  )

  return {
    loading,
    groups,
    importable: snapshot?.importable ?? [],
    unbound,
    busyId,
    open,
    unbind,
    attach,
    importCandidate,
  }
}

/** 抽屉左列：本会话绑定的账号，一个平台一行。 */
export function SessionAccountsList({
  sessionId,
  controller,
  activeId,
  onSelect,
}: {
  sessionId: string | null
  controller: SessionAccountsController
  activeId: string | null
  onSelect: (account: BrowserAccountView) => void
}): ReactNode {
  if (!sessionId) {
    return (
      <div className="empty-panel compact resources-empty">
        <UsersIcon width={26} height={26} />
        <strong>{t('还没有选中的会话')}</strong>
        <span>{t('选择会话后，这里会列出本会话用到的账号。')}</span>
      </div>
    )
  }
  // 推不出平台的目录（tmp 下历史 UI 测试留下的 edge-profile 之类）不往列表里堆：
  // 猜不出该归哪个平台，导入时还得问人，混进来只会把真账号洗下去。
  const named = controller.importable.filter((candidate) => candidate.platform !== '')
  const unnamed = controller.importable.length - named.length
  if (controller.loading && controller.groups.length === 0 && controller.importable.length === 0) {
    return (
      <div className="drawer-loading">
        <i className="spinner" />
        {t('载入账号…')}
      </div>
    )
  }
  if (controller.groups.length === 0 && controller.importable.length === 0) {
    return (
      <div className="empty-panel compact resources-empty">
        <UsersIcon width={26} height={26} />
        <strong>{t('本会话还没有绑定账号')}</strong>
        <span>{t('在「账号」页登录一次后绑定到这里；一个会话在每个平台只留一个号。')}</span>
      </div>
    )
  }
  return (
    <div className="file-list">
      {/* 空绑定但盘上有登录态：先说清楚这些目录是什么，再给一键收编。 */}
      {controller.groups.length === 0 ? (
        <div className="resource-note">
          {t('这些目录里已经有一份登录态（比如以前手工起的浏览器），导入后不用重新扫码')}
        </div>
      ) : null}
      {controller.groups.map((group) => (
        <div key={group.platform}>
          <div className="resource-section-head account-group-head">{group.platformLabel}</div>
          {group.accounts.map((account) => (
            <button
              type="button"
              key={account.id}
              className={`resource-row${account.id === activeId ? ' is-active' : ''}`}
              onClick={() => onSelect(account)}
              title={account.id}
            >
              <span className="file-icon">
                <GlobeIcon width={15} height={15} />
              </span>
              <span className="resource-row-main">
                <span className="resource-row-title">{account.label}</span>
                <span className="resource-row-sub">
                  {stateText(account, sessionId)} · {account.port}
                </span>
              </span>
              {group.accounts.length > 1 ? (
                <span className="resource-row-badge">×{group.accounts.length}</span>
              ) : null}
            </button>
          ))}
        </div>
      ))}
      {/* 已在账号库里、但没绑到本会话：直接给一键绑定，不再让人去「账号」页碰运气。 */}
      {controller.unbound.length > 0 ? (
        <div>
          <div className="resource-section-head account-group-head">
            {t('账号库里已有 {v1} 个账号没绑到本会话', { v1: controller.unbound.length })}
          </div>
          {controller.unbound.map((account) => {
            const busy = controller.busyId === account.id
            return (
              <div className="resource-row" key={account.id}>
                <span className="file-icon">
                  <GlobeIcon width={15} height={15} />
                </span>
                <span className="resource-row-main" title={account.profileDir}>
                  <span className="resource-row-title">{account.label}</span>
                  <span className="resource-row-sub">
                    {account.platformLabel}
                    {' · '}
                    {account.sessions.length > 0
                      ? t('已绑在 {v1} 个其他会话', { v1: account.sessions.length })
                      : t('还没绑定到任何会话')}
                    {` · ${account.port}`}
                  </span>
                </span>
                <button
                  type="button"
                  className="button small"
                  disabled={busy || !sessionId}
                  onClick={() => controller.attach(account)}
                >
                  {busy ? <i className="spinner tiny" /> : null}
                  {t('绑定到本会话')}
                </button>
              </div>
            )
          })}
        </div>
      ) : null}
      {named.length > 0 ? (
        <div>
          <div className="resource-section-head account-group-head">
            {t('发现 {v1} 个未登记的登录态目录', { v1: named.length })}
          </div>
          {named.map((candidate) => {
            const busy = controller.busyId === `import:${candidate.profileDir}`
            return (
              <div className="resource-row" key={candidate.profileDir}>
                <span className="file-icon">
                  <GlobeIcon width={15} height={15} />
                </span>
                <span className="resource-row-main" title={candidate.profileDir}>
                  <span className="resource-row-title">
                    {candidate.platformLabel || t('平台未知')}
                  </span>
                  <span className="resource-row-sub">
                    {candidate.sessionCookies > 0
                      ? t('含登录凭据')
                      : t('未见登录凭据')}
                    {candidate.source ? ` · ${candidate.source}` : ''}
                    {` · ${candidate.profileDir.split(/[\\/]/).filter(Boolean).pop() ?? ''}`}
                  </span>
                </span>
                <button
                  type="button"
                  className="button small"
                  disabled={busy || !sessionId}
                  onClick={() => controller.importCandidate(candidate)}
                >
                  {busy ? <i className="spinner tiny" /> : null}
                  {t('导入并绑定本会话')}
                </button>
              </div>
            )
          })}
        </div>
      ) : null}
      {unnamed > 0 ? (
        <div className="resource-note">
          {t('另有 {v1} 个目录里也有登录态，但从名字看不出是哪个平台：到「账号」页导入时可以手动填。', {
            v1: unnamed,
          })}
        </div>
      ) : null}
    </div>
  )
}

/** 抽屉右侧：选中账号的详情与操作。只读信息在上，动作沉到最下面。 */
export function SessionAccountsPreview({
  sessionId,
  controller,
  account,
  onOpenAccounts,
}: {
  sessionId: string | null
  controller: SessionAccountsController
  account: BrowserAccountView | null
  onOpenAccounts: () => void
}): ReactNode {
  if (!account) {
    return (
      <div className="resource-hint">
        {controller.groups.length === 0
          ? t('本会话还没有绑定账号，去「账号」页登记并登录一个。')
          : t('从左侧选择一个账号查看详情。')}
      </div>
    )
  }
  const outside = accountState(account, sessionId ?? '') === 'busy-elsewhere'
  const busy = controller.busyId === account.id
  const rows: Array<[string, ReactNode]> = [
    [t('平台'), account.platformLabel],
    [t('状态'), stateText(account, sessionId ?? '')],
    [t('端口'), String(account.port)],
    [t('登录态'), authText(account.authState)],
  ]
  if (account.authCheckedAt) {
    rows.push([t('上次检测'), account.authCheckedAt.slice(0, 16).replace('T', ' ')])
  }
  rows.push([t('绑定会话'), String(account.sessions.length)])
  if (account.notes) rows.push([t('备注'), account.notes])

  return (
    <div className="resource-detail">
      <div className="resource-detail-head">
        <span className="resource-detail-title">{account.label}</span>
        <span className="resource-detail-actions">
          <span className={`resource-chip${outside ? ' warn' : ''}`}>
            {stateText(account, sessionId ?? '')}
          </span>
          <span className="resource-chip">{authText(account.authState)}</span>
        </span>
      </div>

      <div className="resource-facts">
        <span>{account.id}</span>
      </div>

      <div className="resource-section">
        <div className="resource-section-head">{t('账号信息')}</div>
        <dl className="resource-kv">
          {rows.map(([label, value]) => (
            <div className="resource-kv-pair" key={label}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
      </div>

      <div className="resource-section">
        <div className="resource-section-head">{t('登录态目录')}</div>
        <p className="resource-context mono">{account.profileDir}</p>
        <div className="resource-note">
          {t('登录态只存在这份目录里，与别的账号不共享；关掉窗口也不会丢。')}
        </div>
      </div>

      <div className="resource-actions">
        <button type="button" className="button small" disabled={busy} onClick={() => controller.open(account)}>
          {busy ? <i className="spinner tiny" /> : null}
          {outside ? t('接管并打开') : t('打开浏览器')}
        </button>
        <button
          type="button"
          className="button small ghost"
          disabled={busy}
          onClick={() => controller.unbind(account)}
        >
          {t('解除绑定')}
        </button>
        <button type="button" className="button small ghost" onClick={onOpenAccounts}>
          {t('管理账号')}
        </button>
      </div>
    </div>
  )
}
