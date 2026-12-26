/**
 * 多账号浏览器登录态的共享模型。
 *
 * 一个「账号」等于一份独立的浏览器 profile 目录加一个固定的 DevTools 端口：
 * 登录态（Cookie / localStorage）落在自己那份目录里，两个账号之间没有任何
 * 共享文件，因此同平台多开不会互相顶号。这和「开两个标签页」有本质区别——
 * 后者共用同一份 profile，后登录的账号会把前一个覆盖掉。
 *
 * 这里只放纯逻辑：类型、平台预设、端口分配，以及「这次该用哪个账号」的判定。
 * 主进程负责落盘与启动，工具层负责把判定结果讲给模型听，两边共用这一份，
 * 避免「界面说 A、工具用 B」。
 */

/** Pilot 能直接拉起的两家 Chromium 系浏览器。 */
export type BrowserKind = 'edge' | 'chrome'

/**
 * 账号登录态的三种取值。
 *
 * `unknown` 不是失败，是「现在判断不了」：浏览器没开、页面还在加载、平台用了
 * Pilot 认不出的凭据名。它必须与 `signed-out` 分开，否则每次没开窗口都会把
 * 一个好好的账号标成掉登录，用户就不再相信这个标记。
 */
export type BrowserAuthState = 'unknown' | 'signed-in' | 'signed-out'

/** 一次登录态探测的结果：状态、依据，以及探测时页面停在哪。 */
export interface BrowserAuthProbe {
  accountId: string
  state: BrowserAuthState
  /** 一句话说出凭什么这么判，界面与工具输出直接用。 */
  reason: string
  /** 探测时那个页面的地址（读得到才有）。 */
  url?: string
  /**
   * 页面上读到的账号名（昵称）。
   *
   * 只用于回答「这个窗口里登的到底是谁」：探针按常见选择器取第一个像名字的文本，
   * 取不到就留空。它不影响登录态判定，识别失败也不该让状态变成未知。
   */
  accountName?: string
  checkedAt: string
}

/** 单个账号检查登录态的结果：新快照 + 这次的探测依据。 */
export interface BrowserAuthCheckResponse {
  snapshot: BrowserAccountsSnapshot
  probe: BrowserAuthProbe
}

/** 一次检查本机所有已打开账号的结果。 */
export interface BrowserAuthCheckAllResponse {
  snapshot: BrowserAccountsSnapshot
  probes: BrowserAuthProbe[]
  /** 因为「刚才查过、而且已经认得出昵称」被自动跳过、没有重探的号数。 */
  skipped?: number
}

/** `checkAll` 的选项。手动点按钮时不传，永远是「全部重探一遍」。 */
export interface BrowserAuthCheckAllOptions {
  /**
   * 结论多新以内的号可以让位给已有结果，单位毫秒。
   *
   * 只对「已经有昵称、且上次不是 unknown」的号生效：自动检查是为了补上用户
   * 读不懂的那部分（没查过、认不出是谁），而不是替人反复连 CDP。
   */
  maxAgeMs?: number
}

/** 把状态翻译成给人看的短标签。 */
export function authStateLabel(state: BrowserAuthState): string {
  if (state === 'signed-in') return '已登录'
  if (state === 'signed-out') return '未登录 / 登录态已失效'
  return '登录态未知'
}

export interface BrowserPlatformPreset {
  /** 稳定的英文 slug，账号记录里存的就是它。 */
  slug: string
  /** 界面与工具输出里给人看的名字。 */
  label: string
  /** 没登录时该打开的入口页。 */
  loginUrl: string
}

/** 常见平台的预设；不在表里的平台仍然可以手填，只是没有默认入口页。 */
export const PLATFORM_PRESETS: BrowserPlatformPreset[] = [
  { slug: 'xiaohongshu', label: '小红书', loginUrl: 'https://creator.xiaohongshu.com/publish/publish' },
  { slug: 'douyin', label: '抖音', loginUrl: 'https://creator.douyin.com/' },
  { slug: 'weibo', label: '微博', loginUrl: 'https://weibo.com/' },
  { slug: 'bilibili', label: '哔哩哔哩', loginUrl: 'https://member.bilibili.com/' },
  { slug: 'zhihu', label: '知乎', loginUrl: 'https://www.zhihu.com/' },
  { slug: 'wechat', label: '微信公众号', loginUrl: 'https://mp.weixin.qq.com/' },
  { slug: 'kuaishou', label: '快手', loginUrl: 'https://cp.kuaishou.com/' },
  { slug: 'xianyu', label: '闲鱼', loginUrl: 'https://www.goofish.com/' },
  // 下面几个是实际在用的自媒体发文后台：zhua-zhua 那种工作区的
  // `tmp/browser-profiles/<平台>/` 就是按这些名字建的，不登记就只能显示「平台未知」。
  { slug: 'toutiao', label: '今日头条', loginUrl: 'https://mp.toutiao.com/' },
  { slug: 'baijiahao', label: '百家号', loginUrl: 'https://baijiahao.baidu.com/' },
  { slug: 'sohu', label: '搜狐号', loginUrl: 'https://mp.sohu.com/' },
  { slug: 'netease', label: '网易号', loginUrl: 'https://mp.163.com/' },
  { slug: 'baike', label: '百科', loginUrl: 'https://baike.sogou.com/' },
]

/**
 * 目录名里的平台线索。
 *
 * 只在「导入一个已经存在的 profile 目录」时给出一个默认值，填错了用户还能改；
 * 因此宁可不认（返回空串、让人选），也不要硬猜成某个平台——认错平台会把内容
 * 发到另一个网站上去。
 */
const PROFILE_NAME_HINTS: Array<[RegExp, string]> = [
  [/xhs|xiaohongshu|redbook|小红书/i, 'xiaohongshu'],
  [/douyin|抖音/i, 'douyin'],
  [/weibo|微博/i, 'weibo'],
  [/bilibili|bili|哔哩/i, 'bilibili'],
  [/zhihu|知乎/i, 'zhihu'],
  [/wechat|weixin|公众号/i, 'wechat'],
  [/kuaishou|快手/i, 'kuaishou'],
  [/xianyu|goofish|闲鱼/i, 'xianyu'],
  [/toutiao|头条/i, 'toutiao'],
  [/baijiahao|baijia|百家号/i, 'baijiahao'],
  [/sohu|搜狐/i, 'sohu'],
  [/netease|网易号/i, 'netease'],
  // 搜狗百科 / 百度百科这类编辑后台：目录名一般是 sogou-baike、so-baike。
  [/sogou-?baike|so-baike|baike|百科/i, 'baike'],
]

/** 从 profile 目录名猜平台 slug；猜不出返回空串。 */
export function platformFromProfileDir(profileDir: string): string {
  const name = profileDir.replace(/\\/g, '/').split('/').filter(Boolean).pop() ?? ''
  for (const [pattern, slug] of PROFILE_NAME_HINTS) if (pattern.test(name)) return slug
  return ''
}

/** 端口从这里往上找第一个空闲值，避开 9222（调试默认）与 9334（既有脚本占用）。 */
export const FIRST_ACCOUNT_PORT = 9335

/**
 * 账号租约：此刻是哪个会话在实际操作这个账号的浏览器窗口。
 *
 * 同一份 profile 只能有一个浏览器进程，所以同一账号在多个会话里被复用时，
 * 拿到的是**同一个窗口**。两个会话并发操作它就会互相把页面导航走、互相点错
 * 按钮，而这类事故在日志里长得像「模型自己跳页了」。租约把「谁在用」记下来：
 * 别人正占着时不抢，先问用户要不要接管。
 */
export interface BrowserAccountLease {
  /** 持有租约的会话 id。 */
  sessionId: string
  /** 拿到租约的时间（ISO）。 */
  since: string
}

/** 申请租约的结果：`ok=false` 时 `holder` 是当前占用者，用于告诉用户/模型。 */
export type BrowserLeaseResult =
  | { ok: true; lease: BrowserAccountLease; previous: BrowserAccountLease | null }
  | { ok: false; holder: BrowserAccountLease }

export interface BrowserAccount {
  /** 稳定 id，由平台 slug + 随机后缀组成，profile 目录名与端口绑定都用它。 */
  id: string
  platform: string
  platformLabel: string
  /** 账号显示名，通常是登录后看到的昵称。 */
  label: string
  browser: BrowserKind
  /** 该账号独占的浏览器 profile 目录（绝对路径）。 */
  profileDir: string
  /** 该账号独占的 DevTools 端口。 */
  port: number
  loginUrl: string
  notes: string
  /**
   * 绑定过的会话 id。空数组表示「还没绑到具体会话」——同平台只有一个账号时
   * 仍然可以自动选它，有两个以上就必须让用户或模型明确指定。
   *
   * 绑定粒度是「会话 × 平台」：一个会话可以同时绑小红书号与抖音号，但同一平台
   * 在一个会话里只能留一个账号（`bind` / `choose` 都是替换语义，见 accounts.ts）。
   */
  sessions: string[]
  createdAt: string
  lastOpenedAt: string
  /**
   * 上一次探测到的登录态。`unknown` 表示没探测过、浏览器没开、或页面读不出信号。
   *
   * 它只用于回答「这个号还能不能直接用」：把「profile 目录存在」当成已登录会在
   * 登录过期、被平台踢下线时骗过用户和模型，结果是一路点到「请登录」的弹窗才
   * 发现。真正的判定在 auth-probe.ts，这里存的只是最近一次的结论与时间。
   */
  authState: BrowserAuthState
  authCheckedAt: string
  /**
   * 上一次探测时页面上读到的账号名（昵称）；识别不出时为空串。
   *
   * `label` 是登记时人给的名字，可能是目录名（导入来的账号尤其如此），光看它分不清
   * 同一个平台的两个号。这里存平台自己显示的名字，重启后仍能在卡片上看到。
   */
  authAccountName: string
  /**
   * 当前占用者（见 `BrowserAccountLease`）。`null` 表示没人持有。
   *
   * 会话消失时自动释放；不做超时回收——浏览器窗口在开着的这段时间里，用户
   * 可能随时回来接着操作，按时间抢走租约只会让两边都出错。
   */
  lease: BrowserAccountLease | null
}

export interface BrowserAccountView extends BrowserAccount {
  /** 该账号的端口此刻是否已经有浏览器连着 CDP。 */
  running: boolean
  /**
   * 端口上那个浏览器是不是**本账号**启动的。
   *
   * `running` 只说明「这个端口上有个 CDP 端点」，而任何带 `--remote-debugging-port`
   * 的 Chromium 都可能占着同一个号（比如用户手工起的窗口、别的工具）。这时把它
   * 当成「本账号已登录」会直接把内容发到另一个号的窗口里，所以两者必须分开：
   * `running && !owned` 表示端口被别人的窗口占着，界面要拦、工具要拒绝。
   */
  owned: boolean
  /** 该账号的 profile 目录是否还在磁盘上。 */
  profileExists: boolean
}
/**
 * 磁盘上已经存在、但还没登记进账号库的浏览器 profile 目录。
 *
 * 「登录过的号不在会话账号里」几乎总是这个原因：用户或早先的脚本用
 * `--user-data-dir=…` 手工起过 Chromium，登录态落在那个目录里，而账号库只认
 * 自己建过的记录。把目录本身当线索列出来，用户点一下就能收编，不必重新扫码。
 */
export interface BrowserProfileCandidate {
  /** 绝对路径；导入时原样写进 `BrowserAccount.profileDir`。 */
  profileDir: string
  /** 从目录名猜到的平台 slug；空串表示猜不出，导入表单让用户选。 */
  platform: string
  /** 猜出平台时给的人话名字；空串随 platform。 */
  platformLabel: string
  /** 这个目录从哪扫到的：工作区名或「应用数据目录」。 */
  source: string
  /** 最后一次写入时间（ISO），把最近用过的排在前面。 */
  modifiedAt: string
  /**
   * 这份目录里能看到的会话 cookie 数量（离线读 cookie 库的**名字**，不读值）。
   *
   * 大于 0 说明「这目录里确实登过号」，用来回答「我明明登录过怎么没有」；
   * 它不能回答「现在还有效吗」——那要打开窗口跑一次登录态探测。
   */
  sessionCookies: number
}

export interface BrowserAccountsSnapshot {
  accounts: BrowserAccountView[]
  /** 本机探测到的浏览器可执行文件；为空表示需要用户手动指定。 */
  browsers: Array<{ kind: BrowserKind; label: string; path: string }>
  /** 新建账号时 profile 目录的默认父目录。 */
  profileRoot: string
  /**
   * 扫到的、还没登记进账号库的 profile 目录（见 `BrowserProfileCandidate`）。
   *
   * 只用于「提示 + 一键导入」，不会自动登记：自动收编会把 zhua-zhua 那类外部
   * 脚本自己的目录也拉进账号库，两个工具抢同一份登录态才是真麻烦。
   */
  importable: BrowserProfileCandidate[]
}

/** 打开账号浏览器的结果；`running` 表示复用已有进程，没有新起。 */
export interface BrowserLaunchOutcome {
  state: 'running' | 'started'
  port: number
  pid?: number
  executable: string
  profileDir: string
  /** 复用的是用户确认归属的旧窗口（原本没有启动标记，这次补上）。 */
  adopted?: boolean
  /** 这次打开/复用有没有把窗口切到前台（最小化会先还原）。 */
  focused?: boolean
  /** 复用时按调用方这次给的 url 重新导航到的地址。 */
  navigatedUrl?: string
}

export interface BrowserOpenResult {
  account: BrowserAccount
  outcome: BrowserLaunchOutcome
  /** 打开时顺带绑定了会话，被顶掉的同平台账号（正常为空）。 */
  replaced?: BrowserAccount[]
}

/**
 * 绑定结果：`replaced` 是被这次绑定顶掉的同平台账号。
 *
 * 「一个会话 × 一个平台只绑一个账号」是靠替换维持的，所以调用方必须拿得到
 * 被换掉的那个：它要能对用户说出「小号顶掉了大号」，而不是悄悄换掉。
 */
export interface BrowserBindResult {
  account: BrowserAccount
  replaced: BrowserAccount[]
}

/**
 * 绑定通道的返回：整份快照（界面直接拿去刷新）加上「这次绑了谁、顶掉了谁」。
 *
 * 快照字段平铺在后面而不是包一层，是为了让所有只关心刷新状态的调用方
 * 继续把返回值当 `BrowserAccountsSnapshot` 用。
 */
export interface BrowserBindResponse extends BrowserAccountsSnapshot {
  account: BrowserAccountView | null
  replaced: BrowserAccountView[]
}

export interface BrowserCloseResult {
  closed: boolean
  hint?: string
}

/** 认领端口上已有窗口的结果；`adopted=false` 表示端口上没有进程可认领。 */
export interface BrowserAdoptResult {
  adopted: boolean
  snapshot: BrowserAccountsSnapshot
  hint?: string
}

/** 新建 / 更新账号时界面与工具传进来的原始字段，全部按 unknown 校验。 */
export interface BrowserAccountInput {
  id?: unknown
  platform?: unknown
  label?: unknown
  browser?: unknown
  profileDir?: unknown
  port?: unknown
  loginUrl?: unknown
  notes?: unknown
}

/**
 * 「这次该用哪个账号」的判定结果。
 *
 * `choose` 是用户要求的那条提醒：同一个会话里同平台有两个以上账号时，Pilot
 * 不替用户猜，让模型把候选摆出来问一句；只有唯一候选才自动选中。
 */
export type AccountChoice =
  | { status: 'ok'; account: BrowserAccount; auto: boolean }
  | { status: 'none'; platform: string }
  | {
      status: 'choose'
      platform: string
      candidates: BrowserAccount[]
      /**
       * `session-multiple`：本会话同平台留了两个号（旧数据）；
       * `unbound-multiple`：本会话没绑，全球有多个可选；
       * `unbound-single`：本会话没绑，全球只有一个——但用户开了「必须显式绑定」，
       * 所以不再默默用它。它是唯一会让「平台只有一个号」也要问一次的取值。
       */
      reason: 'session-multiple' | 'unbound-multiple' | 'unbound-single'
    }
  | { status: 'unknown-account'; requested: string }
  | { status: 'platform-mismatch'; requested: string; account: BrowserAccount }

/**
 * 一个会话里同平台绑了多个账号的情形。
 *
 * 界面（会话页提醒条、账号页）与工具层都用这一个函数判定「要不要让用户点名」：
 * 两处各自写一遍过滤条件，迟早会出现「界面说只有一个、模型却要求选择」的偏差。
 *
 * 现在 `bind` 与 `choose` 都是替换语义，正常操作不会再产生这种状态，它只用于
 * 兜住旧版本写进 `browser-accounts.json` 的遗留数据：那种数据读进来时是歧义，
 * 用户点一下就收敛到单账号，而不是被模型瞎猜一个。
 */
export interface SessionAmbiguity<T extends BrowserAccount = BrowserAccount> {
  platform: string
  platformLabel: string
  accounts: T[]
}

/**
 * 泛型保留调用方传进来的实际类型：账号页传的是 `BrowserAccountView`，
 * 页面要拿 `running` / `owned` 画状态；工具与测试传基础 `BrowserAccount` 也成立。
 */
export function sessionAmbiguities<T extends BrowserAccount>(
  accounts: T[],
  sessionId: string | undefined,
): SessionAmbiguity<T>[] {
  if (!sessionId) return []
  const grouped = new Map<string, T[]>()
  for (const account of accounts) {
    if (!account.sessions.includes(sessionId)) continue
    const list = grouped.get(account.platform) ?? []
    list.push(account)
    grouped.set(account.platform, list)
  }
  return [...grouped.entries()]
    .filter(([, list]) => list.length > 1)
    .map(([platform, list]) => ({
      platform,
      platformLabel: platformLabelOf(platform),
      accounts: list,
    }))
    .sort(
      (a, b) =>
        b.accounts.length - a.accounts.length || a.platformLabel.localeCompare(b.platformLabel, 'zh-CN'),
    )
}

/** 把租约写成人能读的一句话；没人持有时给空串。 */
export function describeLease(lease: BrowserAccountLease | null | undefined): string {
  if (!lease) return ''
  const since = lease.since.slice(0, 16).replace('T', ' ')
  return since ? `会话 ${lease.sessionId} 从 ${since} 起占着` : `会话 ${lease.sessionId} 占着`
}

/** 把用户可能写的中文名、大小写、空格都归一成平台 slug。 */
export function normalizePlatform(raw: unknown): string {
  const text = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  if (!text) return ''
  const preset = PLATFORM_PRESETS.find(
    (item) => item.slug === text || item.label.toLowerCase() === text,
  )
  if (preset) return preset.slug
  return text.replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40)
}

export function platformLabelOf(slug: string, fallback?: string): string {
  const preset = PLATFORM_PRESETS.find((item) => item.slug === slug)
  const given = typeof fallback === 'string' ? fallback.trim() : ''
  if (given) return given
  return preset?.label ?? slug
}

export function loginUrlOf(slug: string, fallback?: string): string {
  const given = typeof fallback === 'string' ? fallback.trim() : ''
  if (given) return given
  return PLATFORM_PRESETS.find((item) => item.slug === slug)?.loginUrl ?? ''
}

/** 已有账号占用的端口（含正在跑的），返回下一个可用端口建议值。 */
export function nextAccountPort(taken: Iterable<number>): number {
  const used = new Set(taken)
  let port = FIRST_ACCOUNT_PORT
  while (used.has(port) && port < 65535) port += 1
  return port
}

/**
 * 账号 id：平台 + 4 位随机，读起来能看出平台又足够短。
 *
 * 4 位 base36 只有 65536 种，同一平台建到第二个号时约有千分之几的机会撞上已有 id，
 * 而 id 就是 profile 目录名——撞上等于把别人已经登录好的账号覆盖掉。所以调用方
 * 把已有 id 传进来，撞了就重抽；连续撞说明随机源没在随机，退回更长的后缀。
 */
export function makeAccountId(
  platform: string,
  random: () => number = Math.random,
  taken: Iterable<string> = [],
): string {
  const slug = normalizePlatform(platform) || 'account'
  const used = new Set(taken)
  const draw = (width: number): string =>
    Math.floor(random() * 0x10000)
      .toString(36)
      .padStart(width, '0')
      .slice(-width)
  for (let attempt = 0; attempt < 64; attempt += 1) {
    const candidate = `${slug}-${draw(4)}`
    if (!used.has(candidate)) return candidate
  }
  for (let attempt = 0; attempt < 64; attempt += 1) {
    const candidate = `${slug}-${draw(8)}${Date.now().toString(36).slice(-4)}`
    if (!used.has(candidate)) return candidate
  }
  throw new Error(`无法为 ${slug} 生成不重复的账号 id：已有 ${used.size} 个账号`)
}

/**
 * 判定本次该用哪个账号。
 *
 * 优先级刻意排成这样：
 * 1. 调用方点名了账号 → 就用它（平台不符时明确报错，不静默换号）；
 * 2. 本会话绑定的同平台账号恰好一个 → 自动用它；
 * 3. 本会话同平台绑了多个 → 让人选（只可能是旧数据遗留，见 `sessionAmbiguities`）；
 * 4. 本会话没绑，但全平台只有一个 → 自动用它（省掉每次都要点名的麻烦）；
 * 5. 本会话没绑且平台有多个 → 让人选。
 *
 * `requireExplicitBind` 只收紧第 4 条：开着「必须显式绑定」时，没绑就一律问一句，
 * 哪怕全球只有一个号。发内容是不可撤销的动作，宁可多点一下也不希望「碰巧用了某个号」。
 */
export function resolveAccount(
  accounts: BrowserAccount[],
  request: {
    platform?: unknown
    accountId?: unknown
    sessionId?: string
    requireExplicitBind?: boolean
  },
): AccountChoice {
  const explicit = typeof request.accountId === 'string' ? request.accountId.trim() : ''
  if (explicit) {
    const account = accounts.find((item) => item.id === explicit)
    if (!account) return { status: 'unknown-account', requested: explicit }
    const asked = normalizePlatform(request.platform)
    if (asked && asked !== account.platform) {
      return { status: 'platform-mismatch', requested: asked, account }
    }
    return { status: 'ok', account, auto: false }
  }

  const platform = normalizePlatform(request.platform)
  if (!platform) return { status: 'none', platform: '' }
  const samePlatform = accounts.filter((item) => item.platform === platform)
  if (samePlatform.length === 0) return { status: 'none', platform }

  const sessionId = request.sessionId ?? ''
  const bound = sessionId
    ? samePlatform.filter((item) => item.sessions.includes(sessionId))
    : []

  const onlyBound = bound.length === 1 ? bound[0] : undefined
  if (onlyBound) return { status: 'ok', account: onlyBound, auto: true }
  if (bound.length > 1) {
    return { status: 'choose', platform, candidates: bound, reason: 'session-multiple' }
  }
  const only = samePlatform.length === 1 ? samePlatform[0] : undefined
  if (only) {
    if (request.requireExplicitBind === true) {
      return { status: 'choose', platform, candidates: samePlatform, reason: 'unbound-single' }
    }
    return { status: 'ok', account: only, auto: true }
  }
  return {
    status: 'choose',
    platform,
    candidates: samePlatform,
    reason: 'unbound-multiple',
  }
}

/** 把 `choose` 结果写成人能读的一句话，界面与工具输出共用。 */
export function describeChoice(choice: AccountChoice): string {
  switch (choice.status) {
    case 'ok':
      return choice.auto
        ? `自动使用 ${choice.account.label}（${choice.account.platformLabel}）`
        : `使用 ${choice.account.label}（${choice.account.platformLabel}）`
    case 'none':
      return choice.platform
        ? `还没有登记「${platformLabelOf(choice.platform)}」账号`
        : '没有指定平台，也没有可用的账号'
    case 'choose': {
      const names = choice.candidates.map((item) => `${item.label}（${item.id}）`).join('、')
      if (choice.reason === 'unbound-single') {
        return `本会话还没绑定${platformLabelOf(choice.platform)}账号（现有：${names}）。设置里开了「必须先选定账号」，请先确认这次用哪一个。`
      }
      return choice.reason === 'session-multiple'
        ? `本会话绑定${choice.candidates.length} 个${platformLabelOf(choice.platform)}账号：${names}。请先确认这次用哪一个。`
        : `${platformLabelOf(choice.platform)}有 ${choice.candidates.length} 个账号：${names}。请先确认这次用哪一个。`
    }
    case 'unknown-account':
      return `没有这个账号：${choice.requested}`
    case 'platform-mismatch':
      return `${choice.account.label} 属于${choice.account.platformLabel}，不是${platformLabelOf(choice.requested)}`
  }
}
