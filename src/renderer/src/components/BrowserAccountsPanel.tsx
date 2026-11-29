import { useCallback, useEffect, useMemo, useState } from 'react'
import type {
  BrowserAccountView,
  BrowserAccountsSnapshot,
  BrowserBindResponse,
  BrowserKind,
  BrowserProfileCandidate,
} from '../../../shared/browser-accounts'
import { PLATFORM_PRESETS } from '../../../shared/browser-accounts'
import {
  CheckIcon,
  GlobeIcon,
  PlayIcon,
  PlusIcon,
  RefreshIcon,
  StopIcon,
  TrashIcon,
} from '../icons'
import { formatRelative } from '../ui'
import { t } from '../i18n'
import { notifyBrowserAccountsChanged } from '../browser-accounts-sync'

/** 一个平台的账号归到一组，同平台多号是这里唯一需要人来做决定的地方。 */
interface PlatformGroup {
  platform: string
  label: string
  accounts: BrowserAccountView[]
}

function groupByPlatform(accounts: BrowserAccountView[]): PlatformGroup[] {
  const groups = new Map<string, PlatformGroup>()
  for (const account of accounts) {
    const group = groups.get(account.platform) ?? {
      platform: account.platform,
      label: account.platformLabel,
      accounts: [],
    }
    group.accounts.push(account)
    groups.set(account.platform, group)
  }
  return [...groups.values()].sort((a, b) => b.accounts.length - a.accounts.length || a.label.localeCompare(b.label))
}

function stateLabel(account: BrowserAccountView, sessionId: string): string {
  // 租约先于端口判定：窗口开着但归别的会话用时，用户最需要知道的是「谁在用」，
  // 而不是「已打开」这种看起来可以随便点的状态。
  if (account.lease && account.lease.sessionId !== sessionId) {
    return t('会话 {v1} 正在用', { v1: account.lease.sessionId })
  }
  if (!account.running) return account.profileExists ? t('待打开') : t('未初始化')
  return account.owned ? t('已打开') : t('端口被别的窗口占着')
}

/** 只把租约算进来的「被别人占着」：与端口占用是两件事，处置方式也不同。 */
function leasedElsewhere(account: BrowserAccountView, sessionId: string): boolean {
  return Boolean(account.lease && account.lease.sessionId !== sessionId)
}

/**
 * 绑定 / 打开的结果里带了被顶掉的同平台账号时，要在提示里把它说出来。
 *
 * 绑定语义是「本会话这个平台只留一个号」，所以绑第二个会把第一个解掉；如果只报
 * 「已绑定」，用户会以为两个都绑上了，而实际的发布对象已经换了人。
 */
function replacedNotice(result: unknown, head: string): string {
  const replaced = (result as Partial<BrowserBindResponse> | null)?.replaced ?? []
  if (replaced.length === 0) return head
  const names = replaced.map((item) => item.label).join('、')
  return `${head}${t('本会话的同平台旧号「{v1}」已解绑：每个平台只绑一个。', { v1: names })}`
}

/**
 * 左下角「账号」：浏览器多账号登录态的总览。
 *
 * 为什么值得单独一页而不是塞进设置：这里回答的是「我现在有哪些号、各自在哪、
 * 哪个开着」，以及最要紧的一条——同一个会话绑了同平台两个以上账号时，明确提醒
 * 用户点名用哪个。账号库本身是全局的，所以同一工作区不同会话、不同工作区的会话，
 * 拿到的候选完全一样，差别只在会话绑定了哪些。
 */
export function BrowserAccountsPanel({
  sessionId,
  sessionTitle,
  onError,
  onNotice,
}: {
  sessionId?: string
  sessionTitle?: string
  onError: (message: string) => void
  onNotice: (message: string) => void
}) {
  const [snap, setSnap] = useState<BrowserAccountsSnapshot | null>(null)
  const [busy, setBusy] = useState('')
  const [formOpen, setFormOpen] = useState(false)
  const [platform, setPlatform] = useState('xiaohongshu')
  const [label, setLabel] = useState('')
  const [browser, setBrowser] = useState<BrowserKind>('edge')

  const fail = useCallback(
    (reason: unknown) => onError(reason instanceof Error ? reason.message : String(reason)),
    [onError],
  )

  const load = useCallback(() => {
    window.pilot.browserAccounts
      .list()
      .then((next) => setSnap(next))
      .catch(fail)
  }, [fail])
  useEffect(() => {
    load()
  }, [load])

  // 探测到的浏览器里优先选 edge，与「Windows 自带」这条默认一致。
  useEffect(() => {
    const first = snap?.browsers.find((item) => item.kind === 'edge') ?? snap?.browsers[0]
    if (first) setBrowser(first.kind)
  }, [snap])

  const accounts = useMemo(() => snap?.accounts ?? [], [snap])
  const groups = useMemo(() => groupByPlatform(accounts), [accounts])

  const counts = useMemo(() => {
    return {
      total: accounts.length,
      running: accounts.filter((account) => account.running).length,
      platforms: groups.length,
    }
  }, [accounts, groups])

  /** 本会话已绑定的账号按平台分组；某组超过一个只可能是旧数据遗留。 */
  const sessionHint = useMemo(() => {
    if (!sessionId) return ''
    const bound = accounts.filter((account) => account.sessions.includes(sessionId))
    const byPlatform = groupByPlatform(bound).filter((group) => group.accounts.length > 1)
    if (byPlatform.length === 0) return ''
    return byPlatform
      .map((group) => {
        const names = group.accounts.map((account) => account.label).join(' / ')
        return t(
          '这个会话还留着 {v1} 个{v2}账号（{v3}），是旧版本留下的。每个平台只该留一个，点其中一个的「只用它」即可收敛。',
          { v1: group.accounts.length, v2: group.label, v3: names },
        )
      })
      .join(' ')
  }, [accounts, sessionId])

  const run = useCallback(
    async (key: string, action: () => Promise<unknown>, done?: string | ((result: unknown) => string)) => {
      setBusy(key)
      try {
        const result = await action()
        if (done) onNotice(typeof done === 'function' ? done(result) : done)
        load()
        // 会话页那条提醒读的是同一份快照，改完要让它们立刻重读。
        notifyBrowserAccountsChanged()
      } catch (reason) {
        fail(reason)
      } finally {
        setBusy('')
      }
    },
    [fail, load, onNotice],
  )

  const create = useCallback(() => {
    const asked = platform.trim()
    const name = label.trim()
    if (!asked) {
      onError(t('先选一个平台：直接写平台名或 slug，比如 小红书 / xiaohongshu。'))
      return
    }
    if (!name) {
      onError(t('给这个号起个名字，登录后才能分清是谁。'))
      return
    }
    setBusy('create')
    window.pilot.browserAccounts
      .save({ platform: asked, label: name, browser })
      .then((next) => {
        setSnap(next)
        setLabel('')
        setFormOpen(false)
        notifyBrowserAccountsChanged()
        onNotice(t('已登记账号「{v1}」。点「打开」拉起它自己的浏览器窗口，登录一次即可长期保留。', { v1: name }))
      })
      .catch(fail)
      .finally(() => setBusy(''))
  }, [browser, fail, label, onError, onNotice, platform])

  const openAccount = useCallback(
    (account: BrowserAccountView) => {
      void run(
        `open:${account.id}`,
        () =>
          window.pilot.browserAccounts.open(
            account.id,
            sessionId ? { bindSessionId: sessionId } : undefined,
          ),
        (result) =>
          replacedNotice(
            result,
            t('「{v1}」的浏览器已拉起，登录一次就长期有效。', { v1: account.label }),
          ),
      )
    },
    [run, sessionId],
  )

  const toggleBind = useCallback(
    (account: BrowserAccountView, bound: boolean) => {
      if (!sessionId) {
        onError(t('先打开一个会话，再决定这个账号归它用。'))
        return
      }
      void run(
        `bind:${account.id}`,
        () => window.pilot.browserAccounts.bind(sessionId, account.id, bound),
        (result) => {
          if (!bound) return t('「{v1}」已从本会话解绑。', { v1: account.label })
          return replacedNotice(result, t('「{v1}」已绑定到本会话。', { v1: account.label }))
        },
      )
    },
    [onError, run, sessionId],
  )

  /** 窗口被别的会话占着时接管：用户明确点了才算同意，否则两边会互相打断。 */
  const takeOverAccount = useCallback(
    (account: BrowserAccountView) => {
      if (!sessionId) {
        onError(t('先打开一个会话，再决定这个账号归它用。'))
        return
      }
      void run(
        `take:${account.id}`,
        () =>
          window.pilot.browserAccounts.open(account.id, {
            bindSessionId: sessionId,
            takeOver: true,
          }),
        t('已接管「{v1}」的窗口，原会话再来操作时会先看到占用提示。', { v1: account.label }),
      )
    },
    [onError, run, sessionId],
  )

  /** 同平台多绑定时留一个：其余的解绑，省掉每次都要点名的来回。 */
  const keepOnly = useCallback(
    (group: PlatformGroup, keep: BrowserAccountView) => {
      if (!sessionId) return
      void run(
        `keep:${keep.id}`,
        () => window.pilot.browserAccounts.choose(sessionId, keep.id),
        (result) =>
          replacedNotice(
            result,
            t('本会话的{v1}只留「{v2}」。', { v1: group.label, v2: keep.label }),
          ),
      )
    },
    [run, sessionId],
  )

  /** 端口上有浏览器但不是本账号起的那一个：由人确认后才能复用。 */
  const adoptAccount = useCallback(
    (account: BrowserAccountView) => {
      void run(
        `adopt:${account.id}`,
        () => window.pilot.browserAccounts.adopt(account.id),
        t('已把端口 {v1} 上的窗口认定为「{v2}」。下次打开会直接复用这个窗口。', {
          v1: account.port,
          v2: account.label,
        }),
      )
    },
    [run],
  )

  const removeAccount = useCallback(
    (account: BrowserAccountView) => {
      if (
        !window.confirm(
          t('删除账号「{v1}」？它独占的 profile 目录 {v2} 会一起删掉，登录态随之失效。', {
            v1: account.label,
            v2: account.profileDir,
          }),
        )
      ) {
        return
      }
      void run(
        `remove:${account.id}`,
        () => window.pilot.browserAccounts.remove(account.id, true),
        t('已删除「{v1}」。', { v1: account.label }),
      )
    },
    [run],
  )

  /**
   * 把磁盘上已有的 profile 目录收编成一个正式账号。
   *
   * 不自动做：这些目录里可能有别的工具（比如 zhua-zhua 的脚本）正在用的登录态，
   * 两个工具抢同一份 profile 会互相顶号。平台猜不出时必须问人，猜错平台比多问
   * 一句贵得多——内容会发到另一个网站去。
   */
  const importCandidate = useCallback(
    (candidate: BrowserProfileCandidate) => {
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
      void run(
        `import:${candidate.profileDir}`,
        async () => {
          const next = await window.pilot.browserAccounts.save({
            platform,
            label: name,
            profileDir: candidate.profileDir,
          })
          const imported =
            next.accounts.find((item) => item.profileDir.replace(/\\/g, '/').toLowerCase() === normalized) ??
            null
          if (imported && sessionId) {
            await window.pilot.browserAccounts.bind(sessionId, imported.id, true)
          }
          return imported
        },
        (result) =>
          result
            ? t('已导入「{v1}」{v2}，登录态直接从原目录继承，不用重新扫码。', {
                v1: name,
                v2: sessionId ? t('并绑定到本会话') : '',
              })
            : t('已导入「{v1}」。', { v1: name }),
      )
    },
    [run, sessionId],
  )

  if (!snap) {
    return (
      <div className="page panel-page">
        <div className="page-head">
          <div>
            <div className="page-eyebrow">
              <GlobeIcon width={13} height={13} />
              {t('多账号登录')}
            </div>
            <h1>{t('浏览器账号')}</h1>
          </div>
        </div>
        <div className="all-todos-empty">
          <i className="spinner" />
          {t('正在读取账号库…')}
        </div>
      </div>
    )
  }

  return (
    <div className="page panel-page browser-accounts-page">
      <div className="page-head">
        <div>
          <div className="page-eyebrow">
            <GlobeIcon width={13} height={13} />
            {t('多账号登录')}
          </div>
          <h1>{t('浏览器账号')}</h1>
          <p>
            {t('一个账号一份独立的浏览器 profile 加一个固定调试端口，登录态互不覆盖——所以同一个平台可以同时登几个号。账号库全局共享，任何工作区、任何会话都能用。')}
          </p>
        </div>
        <div className="stat-strip">
          <div className="stat">
            <strong>{counts.total}</strong>
            <span>{t('个账号')}</span>
          </div>
          <div className="stat">
            <strong>{counts.running}</strong>
            <span>{t('个已打开')}</span>
          </div>
          <div className="stat">
            <strong>{counts.platforms}</strong>
            <span>{t('个平台')}</span>
          </div>
        </div>
      </div>

      <div className="page-tabs" role="tablist" aria-label={t('账号操作')}>
        <button
          type="button"
          className={`page-tab${formOpen ? ' is-active' : ''}`}
          onClick={() => setFormOpen((open) => !open)}
        >
          {t('登记账号')}
        </button>
        <button
          type="button"
          className="page-tabs-refresh"
          title={t('重新读取账号状态')}
          aria-label={t('刷新')}
          onClick={load}
        >
          <RefreshIcon width={14} height={14} />
        </button>
      </div>

      {formOpen ? (
        <div className="browser-account-form">
          <div className="browser-account-field">
            <label htmlFor="browser-account-platform">{t('平台')}</label>
            <input
              className="text-input"
              id="browser-account-platform"
              value={platform}
              placeholder={t('小红书 / xiaohongshu')}
              onChange={(event) => setPlatform(event.target.value)}
            />
          </div>
          <div className="browser-account-presets">
            {PLATFORM_PRESETS.slice(0, 8).map((preset) => (
              <button
                key={preset.slug}
                type="button"
                className={`button tiny${platform === preset.slug ? ' primary' : ' ghost'}`}
                onClick={() => setPlatform(preset.slug)}
              >
                {preset.label}
              </button>
            ))}
          </div>
          <div className="browser-account-field">
            <label htmlFor="browser-account-label">{t('账号名')}</label>
            <input
              className="text-input"
              id="browser-account-label"
              value={label}
              placeholder={t('登录后看到的昵称，比如 慵懒的嘿')}
              onChange={(event) => setLabel(event.target.value)}
            />
          </div>
          <div className="browser-account-field">
            <label htmlFor="browser-account-browser">{t('浏览器')}</label>
            <select
              className="text-input"
              id="browser-account-browser"
              value={browser}
              onChange={(event) => setBrowser(event.target.value === 'chrome' ? 'chrome' : 'edge')}
            >
              {snap.browsers.length === 0 ? (
                <option value="edge">{t('未探测到 Edge / Chrome，先装一个再来')}</option>
              ) : (
                snap.browsers.map((item) => (
                  <option key={item.kind} value={item.kind}>
                    {item.label}
                  </option>
                ))
              )}
            </select>
          </div>
          <div className="browser-account-form-foot">
            <button
              type="button"
              className="button primary"
              onClick={create}
              disabled={busy === 'create'}
            >
              {busy === 'create' ? <i className="spinner" /> : <PlusIcon width={15} height={15} />}
              {t('登记这个账号')}
            </button>
            <span className="browser-account-hint">
              {t('profile 目录会自动建在 {v1} 下，不随工作区清理而丢。', { v1: snap.profileRoot })}
            </span>
          </div>
        </div>
      ) : null}

      {sessionHint ? (
        <div className="browser-account-warn" role="status">
          <strong>{t('本会话有同平台多个账号')}</strong>
          <span>{sessionHint}</span>
        </div>
      ) : null}

      {snap.importable.length > 0 ? (
        <section className="browser-account-group browser-account-importable">
          <div className="browser-account-group-head">
            <h2>{t('发现 {v1} 个未登记的登录态目录', { v1: snap.importable.length })}</h2>
            <span>
              {t('这些目录里已经有一份登录态（比如以前手工起的浏览器），导入后不用重新扫码')}
            </span>
          </div>
          <div className="browser-account-list">
            {snap.importable.map((candidate) => (
              <article key={candidate.profileDir} className="browser-account-card">
                <div className="browser-account-card-head">
                  <div>
                    <h3>{candidate.platformLabel || t('平台未知')}</h3>
                    <span className="browser-account-id">{candidate.profileDir}</span>
                  </div>
                  <span className="browser-account-state">{t('未登记')}</span>
                </div>
                <div className="browser-account-meta">
                  <span>{t('来源 {v1}', { v1: candidate.source })}</span>
                  {candidate.modifiedAt ? (
                    <span>{t('最后写入 {v1}', { v1: formatRelative(candidate.modifiedAt) })}</span>
                  ) : null}
                </div>
                <div className="browser-account-actions">
                  <button
                    type="button"
                    className="button small"
                    onClick={() => importCandidate(candidate)}
                    disabled={busy === `import:${candidate.profileDir}`}
                  >
                    {busy === `import:${candidate.profileDir}` ? (
                      <i className="spinner tiny" />
                    ) : (
                      <PlusIcon width={14} height={14} />
                    )}
                    {sessionId ? t('导入并绑定本会话') : t('导入这个账号')}
                  </button>
                </div>
              </article>
            ))}
          </div>
        </section>
      ) : null}

      {accounts.length === 0 ? (
        <div className="all-todos-empty">
          <GlobeIcon width={26} height={26} />
          <strong>{t('还没有登记账号')}</strong>
          <span>{t('先「登记账号」，再点「打开」拉起它自己的浏览器窗口，在里面登录一次。')}</span>
        </div>
      ) : (
        <div className="browser-account-groups">
          {groups.map((group) => (
            <section key={group.platform} className="browser-account-group">
              <div className="browser-account-group-head">
                <h2>{group.label}</h2>
                <span>
                  {group.accounts.length > 1
                    ? t('{v1} 个号 · 各自独立的登录态，会话里每个平台只绑一个', {
                        v1: group.accounts.length,
                      })
                    : t('{v1} 个号', { v1: group.accounts.length })}
                </span>
              </div>
              <div className="browser-account-list">
                {group.accounts.map((account) => {
                  const bound = sessionId ? account.sessions.includes(sessionId) : false
                  const busyElsewhere = leasedElsewhere(account, sessionId ?? '')
                  const samePlatformBound =
                    sessionId !== undefined &&
                    group.accounts.filter((item) => item.sessions.includes(sessionId)).length > 1
                  return (
                    <article key={account.id} className="browser-account-card">
                      <div className="browser-account-card-head">
                        <div>
                          <h3>{account.label}</h3>
                          <span className="browser-account-id">{account.id}</span>
                        </div>
                        <span
                          className={`browser-account-state${account.running ? ' is-running' : ''}${
                            (account.running && !account.owned) || busyElsewhere ? ' is-warn' : ''
                          }`}
                        >
                          {stateLabel(account, sessionId ?? '')}
                        </span>
                      </div>
                      <div className="browser-account-meta">
                        <span>{t('端口 {v1}', { v1: account.port })}</span>
                        <span title={account.profileDir}>
                          {account.profileExists ? t('profile 已就绪') : t('profile 目录不存在')}
                        </span>
                        <span>
                          {account.sessions.length > 0
                            ? t('绑定 {v1} 个会话', { v1: account.sessions.length })
                            : t('未绑定会话')}
                        </span>
                        {account.lastOpenedAt ? (
                          <span>{t('上次打开 {v1}', { v1: formatRelative(account.lastOpenedAt) })}</span>
                        ) : null}
                        {busyElsewhere && account.lease ? (
                          <span>
                            {t('窗口被会话 {v1} 从 {v2} 起占着', {
                              v1: account.lease.sessionId,
                              v2: account.lease.since.slice(0, 16).replace('T', ' '),
                            })}
                          </span>
                        ) : null}
                      </div>
                      {account.notes ? <p className="browser-account-notes">{account.notes}</p> : null}
                      <div className="browser-account-actions">
                        <button
                          type="button"
                          className="button small"
                          onClick={() => openAccount(account)}
                          disabled={busy === `open:${account.id}`}
                        >
                          {busy === `open:${account.id}` ? (
                            <i className="spinner tiny" />
                          ) : (
                            <PlayIcon width={14} height={14} />
                          )}
                          {account.running ? t('切到窗口') : t('打开')}
                        </button>
                        {account.running ? (
                          <button
                            type="button"
                            className="button small ghost"
                            onClick={() =>
                              void run(
                                `close:${account.id}`,
                                () => window.pilot.browserAccounts.close(account.id),
                                t('已关闭「{v1}」的浏览器。', { v1: account.label }),
                              )
                            }
                            disabled={busy === `close:${account.id}`}
                          >
                            <StopIcon width={14} height={14} />
                            {t('关闭')}
                          </button>
                        ) : null}
                        {sessionId ? (
                          <button
                            type="button"
                            className={`button small${bound ? ' ghost' : ''}`}
                            onClick={() => toggleBind(account, !bound)}
                            disabled={busy === `bind:${account.id}`}
                          >
                            <CheckIcon width={14} height={14} />
                            {bound ? t('解除本会话绑定') : t('绑定到本会话')}
                          </button>
                        ) : null}
                        {samePlatformBound && bound ? (
                          <button
                            type="button"
                            className="button small ghost"
                            onClick={() => keepOnly(group, account)}
                            disabled={busy === `keep:${account.id}`}
                          >
                            {t('本会话只用这个')}
                          </button>
                        ) : null}
                        {busyElsewhere ? (
                          <button
                            type="button"
                            className="button small ghost"
                            onClick={() => takeOverAccount(account)}
                            disabled={busy === `take:${account.id}`}
                          >
                            {t('接管这个窗口')}
                          </button>
                        ) : null}
                        {account.running && !account.owned ? (
                          <button
                            type="button"
                            className="button small ghost"
                            onClick={() => adoptAccount(account)}
                            disabled={busy === `adopt:${account.id}`}
                          >
                            {t('认领这个窗口')}
                          </button>
                        ) : null}
                        <button
                          type="button"
                          className="button small danger ghost"
                          onClick={() => removeAccount(account)}
                          disabled={busy === `remove:${account.id}`}
                        >
                          <TrashIcon width={14} height={14} />
                          {t('删除')}
                        </button>
                      </div>
                    </article>
                  )
                })}
              </div>
            </section>
          ))}
        </div>
      )}

      <div className="tools-note">
        {sessionTitle
          ? t('「{v1}」这个会话绑了 {v2} 个账号，每个平台最多一个；绑定只影响选择，登录态始终按账号自己的 profile 保存。', {
              v1: sessionTitle,
              v2: accounts.filter((account) => sessionId && account.sessions.includes(sessionId)).length,
            })
          : t('绑定会话只影响「这次该用哪个号」的选择；一个会话可以绑多个平台，但每个平台只绑一个号。')}
      </div>
    </div>
  )
}
