import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  BrowserAccountView,
  BrowserAccountsSnapshot,
  BrowserAuthCheckAllResponse,
  BrowserAuthCheckResponse,
  BrowserAuthProbe,
  BrowserAuthState,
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

/**
 * 徽标里只留会话 id 的前 8 位。
 *
 * 完整会话 id 是 36 个字符的 UUID（`134e333c-e295-4211-8b53-4c20ec8c5d0a`），
 * 放进右上角徽标后徽标几乎吃掉整张卡的宽度，左侧标题被挤到只剩一个字宽、
 * 变成一字一行的竖排。完整 id 仍在 meta 行的「窗口被会话 … 占着」与 title 提示里。
 */
export function shortSession(id: string): string {
  const clean = typeof id === 'string' ? id.trim() : ''
  return clean.length > 8 ? `${clean.slice(0, 8)}…` : clean
}

function stateLabel(account: BrowserAccountView, sessionId: string): string {
  // 租约先于端口判定：窗口开着但归别的会话用时，用户最需要知道的是「谁在用」，
  // 而不是「已打开」这种看起来可以随便点的状态。
  if (account.lease && account.lease.sessionId !== sessionId) {
    return t('会话 {v1} 正在用', { v1: shortSession(account.lease.sessionId) })
  }
  if (!account.running) return account.profileExists ? t('待打开') : t('未初始化')
  return account.owned ? t('已打开') : t('端口被别的窗口占着')
}

/** 徽标的悬停提示：缩写之后要看全文（截图/日志里对账）就在这里拿。 */
function stateHint(account: BrowserAccountView, sessionId: string): string | undefined {
  return account.lease && account.lease.sessionId !== sessionId ? account.lease.sessionId : undefined
}

/**
 * 自动认号的节流窗：十分钟内查过、而且已经认出昵称的号不再重探。
 *
 * 取值依据：登录态被踢下线、或换了号，都是用户的主动动作，紧接着他就会回来看；
 * 而十分钟足够短，不至于把「昨天掉登录」一直当成已登录。真正不新鲜或有变化的号
 * 一定重探（见 `shouldSkipAuthCheck`），所以这里只是个防抖，不是缓存决策。
 */
const AUTO_CHECK_MAX_AGE_MS = 10 * 60_000

/**
 * 昵称的保险读法：旧版本落盘的账号没有 `authAccountName` 这个字段，
 * 只要有一层漏掉归一，卡片就会退化成「只能靠登记名」而不是报错。
 */
export function plainName(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim() : ''
}

/**
 * 卡片主标题：认出了窗口里的昵称就用它。
 *
 * 「看不出这是哪个号」的根源通常在这里：登记名往往是目录名（导入来的尤其如此），
 * 而真正能认人的是平台自己显示的昵称。登记名降级成副标题保留，信息不丢。
 */
export function accountTitle(account: BrowserAccountView): string {
  return plainName(account.authAccountName) || account.label
}

/** 主标题被昵称占用时，把登记名作为副标题写出来，并说明它只是登记名。 */
export function accountSubtitle(account: BrowserAccountView): string {
  const name = plainName(account.authAccountName)
  return name && name !== account.label ? t('登记名「{v1}」', { v1: account.label }) : account.id
}

/**
 * 登录态徽标，与窗口占用状态并排放在卡片右上角。
 *
 * 只放「短徽标」：能一眼看出能不能用就够了。更长的解释性文案（窗口里登的是谁、
 * 平台为何没给出昵称）走 `AccountWhoNote`，单独占一行，否则会把标题挤没。
 */
export function AccountAuthState({ account }: { account: BrowserAccountView }) {
  return (
    <span className={`browser-account-auth is-${account.authState}`}>
      {authText(account.authState, account.authCheckedAt)}
    </span>
  )
}

/**
 * 「窗口里到底登的是谁」：说明的是身份，不是状态，所以跟在标题下面当一行正文。
 *
 * 单独抽出来是为了能被直接渲染断言：这几个标签是用户判断「该不该用这个号」的
 * 唯一依据，配错色或漏了昵称都会让人误发。
 */
export function AccountWhoNote({ account }: { account: BrowserAccountView }) {
  const name = plainName(account.authAccountName)
  if (name && name !== account.label) {
    return <p className="browser-account-who">{t('窗口里是「{v1}」', { v1: name })}</p>
  }
  // 已登录却读不到昵称：不伪造名字，但要把「为什么只看到登记名」说清楚，
  // 否则用户会以为卡片上的目录名就是平台上的号。
  // 注意要判空：读到了昵称且与登记名相同的话，标题已经就是昵称，再说一遍是冗余。
  if (account.authState === 'signed-in' && !name) {
    return (
      <p className="browser-account-who is-missing">
        {t('平台没给出昵称，这个号登记为「{v1}」', { v1: account.label })}
      </p>
    )
  }
  return null
}

/** 只把租约算进来的「被别人占着」：与端口占用是两件事，处置方式也不同。 */
function leasedElsewhere(account: BrowserAccountView, sessionId: string): boolean {
  return Boolean(account.lease && account.lease.sessionId !== sessionId)
}

/**
 * 登录态徽标文案。
 *
 * 刻意不跟 `unknown` 含糊成「未知」：探针只在真的读到页面时才给结论。但「没查过」
 * 与「查了判不出」必须分开说——前者要用户点一下，后者点多少下都一样（比如窗口
 * 停在别的站点、平台换凭据），混成一句会让人白点。`authCheckedAt` 就是这两者的分界。
 */
function authText(state: BrowserAuthState, checkedAt = ''): string {
  if (state === 'signed-in') return t('已登录')
  if (state === 'signed-out') return t('需要重新登录')
  return checkedAt ? t('判不出登录态') : t('还没检查登录态')
}

/**
 * 一次探测结果的一句话总结：先说「窗口里是谁」，再说凭什么这么判。
 *
 * 账号名优先于登记名——用户真正想知道的是「这个窗口里登的是哪个号」，登记名可能
 * 是导入时按目录名自动起的。
 */
function describeProbe(label: string, probe: BrowserAuthProbe): string {
  const head = probe.accountName
    ? t('「{v1}」这个窗口里是「{v2}」', { v1: label, v2: probe.accountName })
    : t('账号「{v1}」', { v1: label })
  return `${head}：${authText(probe.state, probe.checkedAt)}——${probe.reason}`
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
  /** 本次打开页面后读到的探测依据：只用于说明「凭什么这么判」，不写盘。 */
  const [checked, setChecked] = useState<Record<string, BrowserAuthProbe>>({})
  /** 正在改名的账号；名字是唯一能把这个号和兄弟号区分开的东西，所以改名入口放卡片上。 */
  const [renaming, setRenaming] = useState<{ id: string; value: string } | null>(null)
  /** 自动认号只在本页生命周期内跑一次，避免每次快照刷新又连一遍 CDP。 */
  const autoChecked = useRef(false)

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

  /**
   * 打开这一页就自动把开着的窗口认一遍，用户不必先知道要点「检查登录态」。
   *
   * 不然卡片的登录态与昵称会停在上一次手点的时刻，而「现在到底登的是哪个号」
   * 恰恰是用户打开这一页的唯一目的。失败不弹错：这是背景动作，手动按钮仍在。
   */
  useEffect(() => {
    if (autoChecked.current || !snap) return
    if (!snap.accounts.some((account) => account.running)) return
    autoChecked.current = true
    window.pilot.browserAccounts
      .checkAll({ maxAgeMs: AUTO_CHECK_MAX_AGE_MS })
      .then((result) => {
        setSnap(result.snapshot)
        // 自动检查大多不会弹出提示，但「为什么这个号还看不出是谁」必须能查：
        // 把探测依据一起留下，卡片上的那句说明就是从这里来的。
        if (result.probes.length > 0) {
          setChecked((prev) => {
            const next = { ...prev }
            for (const probe of result.probes) next[probe.accountId] = probe
            return next
          })
          notifyBrowserAccountsChanged()
        }
      })
      .catch(() => undefined)
  }, [snap])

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
      signedIn: accounts.filter((account) => account.authState === 'signed-in').length,
      signedOut: accounts.filter((account) => account.authState === 'signed-out').length,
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

  /**
   * 检查一个号：读它窗口里的页面，回答「登的还是不是这个号」。
   *
   * 结果同时写进账号库（`authState` / `authCheckedAt` / `authAccountName`），所以
   * `run` 里的 `load()` 会把磁盘上的新状态读回来——界面显示的与重启后的必须一致。
   */
  const checkOne = useCallback(
    (account: BrowserAccountView) => {
      void run(
        `check:${account.id}`,
        () => window.pilot.browserAccounts.check(account.id),
        (result) => {
          const probe = (result as BrowserAuthCheckResponse).probe
          setChecked((prev) => ({ ...prev, [account.id]: probe }))
          return describeProbe(account.label, probe)
        },
      )
    },
    [run],
  )

  /** 一次把本机开着的号都检查一遍；没开窗口的不会被探，也不改写结论。 */
  const checkAll = useCallback(() => {
    void run(
      'check:all',
      () => window.pilot.browserAccounts.checkAll(),
      (result) => {
        const probes = (result as BrowserAuthCheckAllResponse).probes
        const fresh = (result as BrowserAuthCheckAllResponse).snapshot.accounts
        const labelOf = (id: string) => fresh.find((item) => item.id === id)?.label ?? id
        setChecked((prev) => {
          const next = { ...prev }
          for (const probe of probes) next[probe.accountId] = probe
          return next
        })
        if (probes.length === 0) {
          return t('现在没有打开着的账号窗口，先点「打开」，再检查登录态。')
        }
        const parts = [
          t('检查了 {v1} 个开着的窗口：', { v1: probes.length }),
          t('{v1} 个已登录', { v1: probes.filter((p) => p.state === 'signed-in').length }),
          t('{v1} 个需要重新登录', { v1: probes.filter((p) => p.state === 'signed-out').length }),
        ]
        const unsure = probes.filter((p) => p.state === 'unknown').length
        if (unsure > 0) parts.push(t('{v1} 个判断不出', { v1: unsure }))
        const named = probes
          .filter((p) => p.accountName)
          .map((p) => `${labelOf(p.accountId)} → ${p.accountName}`)
        return `${parts.join(' · ')}${named.length > 0 ? `（${named.join('、')}）` : ''}`
      },
    )
  }, [run])

  /**
   * 把卡片上输入的名字写成登记名。
   *
   * 昵称读不到的号（比如淘宝页面上没有稳定的昵称字段）靠这一步才能分清谁是谁；
   * 改的是 `label`，不是探测结果，下次再探测也不会把用户起的名字抹掉。
   */
  const saveRename = useCallback(
    (account: BrowserAccountView) => {
      const value = renaming?.id === account.id ? renaming.value.trim() : ''
      if (!value) {
        onError(t('新名字不能为空。'))
        return
      }
      setRenaming(null)
      void run(
        `rename:${account.id}`,
        () => window.pilot.browserAccounts.save({ id: account.id, platform: account.platform, label: value }),
        t('已改名为「{v1}」：以后不用打开窗口也认得出这个号。', { v1: value }),
      )
    },
    [onError, renaming, run],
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
      <div className="page panel-page unified-page">
        <div className="page-head">
          <div>
            <div className="page-eyebrow">
              <GlobeIcon width={13} height={13} />
              {t('多账号登录')}
            </div>
            <h1>{t('浏览器账号')}</h1>
          </div>
        </div>
        <div className="unified-empty all-todos-empty">
          <i className="spinner" />
          {t('正在读取账号库…')}
        </div>
      </div>
    )
  }

  return (
    <div className="page panel-page browser-accounts-page unified-page">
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
            <strong>{counts.signedIn}</strong>
            <span>{counts.signedOut > 0 ? t('个已登录 · {v1} 个掉登录', { v1: counts.signedOut }) : t('个已登录')}</span>
          </div>
          <div className="stat">
            <strong>{counts.platforms}</strong>
            <span>{t('个平台')}</span>
          </div>
        </div>
      </div>

      <div className="unified-toolbar">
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
            className="page-tab"
            onClick={checkAll}
            disabled={busy === 'check:all' || counts.running === 0}
            title={
              counts.running === 0
                ? t('现在没有开着的账号窗口：先点「打开」，再回来检查登录态。')
                : t('读一遍每个开着的窗口，回答「登的还是不是这个号」；结论会存下来，重启后仍在。')
            }
          >
            {busy === 'check:all' ? <i className="spinner tiny" /> : null}
            {t('检查已打开的号')}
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
        <div className="unified-empty all-todos-empty">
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
                  const lastProbe = checked[account.id]
                  return (
                    <article key={account.id} className="browser-account-card">
                      <div className="browser-account-card-head">
                        <div className="browser-account-title">
                          {/* 昵称优先：登记名常是目录名，光看它分不清同平台的两个号。 */}
                          <h3 title={accountTitle(account)}>{accountTitle(account)}</h3>
                          <span className="browser-account-id">{accountSubtitle(account)}</span>
                        </div>
                        <div className="browser-account-badges">
                          <span
                            className={`browser-account-state${account.running ? ' is-running' : ''}${
                              (account.running && !account.owned) || busyElsewhere ? ' is-warn' : ''
                            }`}
                            /* 会话 id 在徽标里是缩写，全文留在这里给对账用 */
                            title={stateHint(account, sessionId ?? '')}
                          >
                            {stateLabel(account, sessionId ?? '')}
                          </span>
                          <AccountAuthState account={account} />
                        </div>
                      </div>
                      <AccountWhoNote account={account} />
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
                        <span>
                          {account.authCheckedAt
                            ? t('登录态检查于 {v1}', { v1: formatRelative(account.authCheckedAt) })
                            : t('还没检查过登录态')}
                        </span>
                        {busyElsewhere && account.lease ? (
                          <span>
                            {t('窗口被会话 {v1} 从 {v2} 起占着', {
                              v1: account.lease.sessionId,
                              v2: account.lease.since.slice(0, 16).replace('T', ' '),
                            })}
                          </span>
                        ) : null}
                      </div>
                      {lastProbe ? <p className="browser-account-probe">{lastProbe.reason}</p> : null}
                      {account.notes ? <p className="browser-account-notes">{account.notes}</p> : null}
                      {renaming?.id === account.id ? (
                        <div className="browser-account-rename">
                          <input
                            className="text-input"
                            aria-label={t('账号名')}
                            value={renaming.value}
                            placeholder={t('起一个一眼能认出是谁的名字')}
                            onChange={(event) => setRenaming({ id: account.id, value: event.target.value })}
                            onKeyDown={(event) => {
                              if (event.key === 'Enter') saveRename(account)
                              if (event.key === 'Escape') setRenaming(null)
                            }}
                          />
                          <button
                            type="button"
                            className="button small primary"
                            onClick={() => saveRename(account)}
                            disabled={busy === `rename:${account.id}`}
                          >
                            {t('保存名字')}
                          </button>
                          <button
                            type="button"
                            className="button small ghost"
                            onClick={() => setRenaming(null)}
                          >
                            {t('取消')}
                          </button>
                        </div>
                      ) : null}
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
                        <button
                          type="button"
                          className="button small ghost"
                          onClick={() => checkOne(account)}
                          disabled={busy === `check:${account.id}` || !account.running}
                          title={
                            account.running
                              ? t('读一下这个窗口里的页面，确认登的还是不是「{v1}」', { v1: account.label })
                              : t('这个号现在没开窗口：先点「打开」，登录完再回来检查')
                          }
                        >
                          {busy === `check:${account.id}` ? <i className="spinner tiny" /> : null}
                          {t('检查登录态')}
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
                        {account.authAccountName && account.authAccountName !== account.label ? (
                          <button
                            type="button"
                            className="button small ghost"
                            onClick={() =>
                              void run(
                                `relabel:${account.id}`,
                                () =>
                                  window.pilot.browserAccounts.save({
                                    id: account.id,
                                    platform: account.platform,
                                    label: account.authAccountName,
                                  }),
                                t(
                                  '已把账号名改成「{v1}」：以后不用打开窗口也认得出这个号。',
                                  { v1: account.authAccountName },
                                ),
                              )
                            }
                            disabled={busy === `relabel:${account.id}`}
                            title={t(
                              '把登记的「{v1}」换成窗口里真真实实登着的「{v2}」，下次不看窗口也能认出它',
                              { v1: account.label, v2: account.authAccountName },
                            )}
                          >
                            {t('改名为「{v1}」', { v1: account.authAccountName })}
                          </button>
                        ) : (
                          // 昵称读不到（或还没探过）时给个自己起名的入口：名字是唯一能
                          // 把同平台几个号区分开的东西，没有它就真的不知道自己在用哪个。
                          <button
                            type="button"
                            className="button small ghost"
                            onClick={() => setRenaming({ id: account.id, value: account.label })}
                            disabled={renaming?.id === account.id}
                            title={t('给这个号起个你自己认得出的名字，下次不用开窗口也分得清')}
                          >
                            {t('改个名字')}
                          </button>
                        )}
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
