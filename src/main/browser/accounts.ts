/**
 * 账号注册表：把「每个平台的每个号」记成一条记录，各自独占一份浏览器 profile。
 *
 * 为什么单独一个 JSON 文件、而不是塞进主 store：这份数据描述的是本机的浏览器
 * 安装状态（目录、端口、已登录的号），和会话内容无关；独立文件能让它在 store
 * schema 迁移时不跟着一起冒险，也方便用户直接看。
 */
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  loginUrlOf,
  makeAccountId,
  nextAccountPort,
  normalizePlatform,
  platformFromProfileDir,
  platformLabelOf,
  type BrowserAccount,
  type BrowserAccountInput,
  type BrowserAuthState,
  type BrowserBindResult,
  type BrowserKind,
  type BrowserLeaseResult,
  type BrowserAccountLease,
  type BrowserProfileCandidate,
} from '../../shared/browser-accounts'

const STORE_FILE = 'browser-accounts.json'
const PROFILE_ROOT = 'browser-profiles'
const MAX_ACCOUNTS = 40

export interface BrowserAccountFile {
  version: 1
  accounts: BrowserAccount[]
}

const EMPTY: BrowserAccountFile = { version: 1, accounts: [] }

function text(raw: unknown, fallback = '', max = 200): string {
  if (typeof raw !== 'string') return fallback
  return raw.trim().slice(0, max) || fallback
}

function browserKind(raw: unknown): BrowserKind {
  return raw === 'chrome' ? 'chrome' : 'edge'
}

/** 读盘时的登录态：认不得的值一律回到 unknown，不把旧版本的脏值当结论。 */
function authState(raw: unknown): BrowserAuthState {
  return raw === 'signed-in' || raw === 'signed-out' ? raw : 'unknown'
}

function sessionIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const ids = raw.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
  return [...new Set(ids)].slice(0, 100)
}

/** 比目录是否同一份：Windows 大小写不敏感，反斜杠与斜杠也不该算两个目录。 */
export function normalizeProfileDir(dir: string): string {
  return dir.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

/** 读盘时的租约：只认带 sessionId 的对象，其余一律当作没人占用。 */
function leaseOf(raw: unknown): BrowserAccountLease | null {
  if (!raw || typeof raw !== 'object') return null
  const bag = raw as Record<string, unknown>
  const sessionId = text(bag.sessionId, '', 80)
  if (!sessionId) return null
  return { sessionId, since: text(bag.since, '', 40) || new Date().toISOString() }
}

/** 读盘时逐字段校验：坏一条不影响其余，缺字段补默认值。 */
export function sanitizeAccount(raw: unknown, profileRoot: string): BrowserAccount | null {
  if (!raw || typeof raw !== 'object') return null
  const bag = raw as Record<string, unknown>
  const platform = normalizePlatform(bag.platform)
  if (!platform) return null
  const id = text(bag.id, '', 60) || makeAccountId(platform)
  const port = Number(bag.port)
  const label = text(bag.label, '', 80) || platformLabelOf(platform)
  return {
    id,
    platform,
    platformLabel: platformLabelOf(platform, text(bag.platformLabel)),
    label,
    browser: browserKind(bag.browser),
    profileDir: text(bag.profileDir, '', 500) || join(profileRoot, id),
    port: Number.isInteger(port) && port > 0 && port < 65536 ? port : 0,
    loginUrl: loginUrlOf(platform, text(bag.loginUrl, '', 500)),
    notes: text(bag.notes, '', 500),
    sessions: sessionIds(bag.sessions),
    createdAt: text(bag.createdAt, new Date().toISOString(), 40),
    lastOpenedAt: text(bag.lastOpenedAt, '', 40),
    authState: authState(bag.authState),
    authCheckedAt: text(bag.authCheckedAt, '', 40),
    authAccountName: text(bag.authAccountName, '', 40),
    lease: leaseOf(bag.lease),
  }
}

/**
 * 账号注册表。
 *
 * 写盘串行：并发写会抢同一个临时文件，Windows 上表现为 rename ENOENT（旧的
 * `saveNow` 踩过这个坑）。更要紧的是「读 — 改 — 写」整段要一起持有队列：只串行
 * 最后的写，并发 `upsert` 会各自读到同一份旧表，后写的把先写的抹掉（实测三个
 * 并发只剩一个）。所以对外只暴露 `mutate` 这一个修改入口。
 */
export class BrowserAccountStore {
  private queue: Promise<unknown> = Promise.resolve()

  constructor(private readonly userDataDir: string) {}

  get filePath(): string {
    return join(this.userDataDir, STORE_FILE)
  }

  get profileRoot(): string {
    return join(this.userDataDir, PROFILE_ROOT)
  }

  private async read(): Promise<BrowserAccountFile> {
    try {
      const raw = await readFile(this.filePath, 'utf8')
      const parsed = JSON.parse(raw) as Partial<BrowserAccountFile>
      const accounts = Array.isArray(parsed.accounts)
        ? parsed.accounts
            .map((item) => sanitizeAccount(item, this.profileRoot))
            .filter((item): item is BrowserAccount => item !== null)
        : []
      return { version: 1, accounts }
    } catch {
      // 首次启动、文件被删、或内容损坏：都按空表处理，不让账号库挡住界面。
      return { ...EMPTY, accounts: [] }
    }
  }

  /** 真正落盘：临时文件 + rename。调用方必须已经在 `mutate` 的队列里。 */
  private async writeNow(file: BrowserAccountFile): Promise<void> {
    await mkdir(this.userDataDir, { recursive: true })
    const path = this.filePath
    const tmp = `${path}.${randomUUID()}.tmp`
    await writeFile(tmp, `${JSON.stringify(file, null, 2)}\n`, 'utf8')
    await rename(tmp, path)
  }

  /**
   * 一次「排队 → 读 → 改 → 写」。
   *
   * `fn` 抛错时既不写盘，也不把错误留在队列里（后续修改照常排队），所以
   * 「平台为空」这类校验失败不会留下半截状态。
   */
  private mutate<T>(fn: (file: BrowserAccountFile) => Promise<T> | T): Promise<T> {
    const task = async (): Promise<T> => {
      const file = await this.read()
      const result = await fn(file)
      await this.writeNow(file)
      return result
    }
    const next = this.queue.then(task, task)
    this.queue = next.catch(() => undefined)
    return next
  }

  async list(): Promise<BrowserAccount[]> {
    const file = await this.read()
    return file.accounts
  }

  async get(id: string): Promise<BrowserAccount | null> {
    const accounts = await this.list()
    return accounts.find((item) => item.id === id) ?? null
  }

  /**
   * 新建或更新一条账号。
   *
   * 端口留空时自动挑一个未被占用的；profile 目录留空时落在 userData 下的
   * `browser-profiles/<id>`——登录态跟着应用走，不会因为清理工作区 tmp 而丢。
   */
  async upsert(input: BrowserAccountInput): Promise<BrowserAccount> {
    const requestedId = text(input.id, '', 60)
    const platform0 = normalizePlatform(input.platform)

    const account = await this.mutate((file) => {
      const existing = requestedId
        ? file.accounts.find((item) => item.id === requestedId) ?? null
        : null

      const platform = platform0 || existing?.platform || ''
      if (!platform) throw new Error('平台不能为空：写平台名（如 小红书）或 slug（如 xiaohongshu）')

      const id =
        existing?.id ?? makeAccountId(platform, Math.random, file.accounts.map((item) => item.id))
      const taken = file.accounts.filter((item) => item.id !== id).map((item) => item.port)
      const askedPort = Number(input.port)
      const port =
        Number.isInteger(askedPort) && askedPort > 0 && askedPort < 65536 && !taken.includes(askedPort)
          ? askedPort
          : existing && existing.port > 0 && !taken.includes(existing.port)
            ? existing.port
            : nextAccountPort(taken)

      const next: BrowserAccount = {
        id,
        platform,
        platformLabel: platformLabelOf(
          platform,
          existing && existing.platform === platform ? existing.platformLabel : '',
        ),
        label: text(input.label, existing?.label ?? platformLabelOf(platform), 80),
        browser:
          input.browser === undefined ? existing?.browser ?? 'edge' : browserKind(input.browser),
        profileDir: text(input.profileDir, existing?.profileDir ?? join(this.profileRoot, id), 500),
        port,
        loginUrl: loginUrlOf(platform, text(input.loginUrl, existing?.loginUrl ?? '', 500)),
        notes: input.notes === undefined ? existing?.notes ?? '' : text(input.notes, '', 500),
        sessions: existing?.sessions ?? [],
        createdAt: existing?.createdAt ?? new Date().toISOString(),
        lastOpenedAt: existing?.lastOpenedAt ?? '',
        authState: existing?.authState ?? 'unknown',
        authCheckedAt: existing?.authCheckedAt ?? '',
        // 改名、改端口不能顺手丢掉上次认出来的昵称。
        authAccountName: existing?.authAccountName ?? '',
        // 改名字、改端口不能把「谁在用」顺手抹掉。
        lease: existing?.lease ?? null,
      }

      if (existing) file.accounts = file.accounts.map((item) => (item.id === id ? next : item))
      else file.accounts = [...file.accounts, next]
      // 两个账号指向同一份 profile = 抢同一份登录态：后登录的会把先登录的顶掉，
      // 而库里仍显示两个号，最后是把内容发到别的号上。只拦写入，不改调用方的路径。
      const duplicate = file.accounts.find(
        (item) =>
          item.id !== id && normalizeProfileDir(item.profileDir) === normalizeProfileDir(next.profileDir),
      )
      if (duplicate) {
        throw new Error(
          `这个 profile 目录已经被账号「${duplicate.label}」（${duplicate.id}）占用：` +
            '两个账号共用一份登录态会互相顶号，换一个目录，或直接改那条账号。',
        )
      }
      if (file.accounts.length > MAX_ACCOUNTS) {
        throw new Error(`账号数量已达上限 ${MAX_ACCOUNTS} 个`)
      }
      return next
    })
    return account
  }

  /** 删账号；顺带删掉那份 profile（登录态），否则磁盘上会留下无主目录。 */
  async remove(id: string, options: { deleteProfile?: boolean } = {}): Promise<void> {
    const target = await this.mutate((file) => {
      const found = file.accounts.find((item) => item.id === id) ?? null
      if (!found) return null
      file.accounts = file.accounts.filter((item) => item.id !== id)
      return found
    })
    if (!target) return
    if (options.deleteProfile !== false && target.profileDir) {
      const inside = target.profileDir.startsWith(this.profileRoot)
      // 只删自己管的目录：用户手填的路径（比如已经登录好的旧 profile）不替人删。
      if (inside) await rm(target.profileDir, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  /**
   * 把账号绑到某个会话：**同一会话同一平台只留一个账号**。
   *
   * 绑第二个小红书号会把第一个从本会话解绑，并把被顶掉的账号回给调用方，
   * 让界面能说「已换成它」而不是静默改变现状。不同平台互不影响，一次可以
   * 同时绑小红书号与抖音号。一次 mutate 内完成，不会出现「旧的解了、新的
   * 还没绑上」的中间态。
   */
  async bind(sessionId: string, accountId: string): Promise<BrowserBindResult | null> {
    return this.mutate((file) => {
      const target = file.accounts.find((item) => item.id === accountId)
      if (!target) return null
      const replaced: BrowserAccount[] = []
      for (const account of file.accounts) {
        if (account.id === target.id) {
          if (!account.sessions.includes(sessionId)) account.sessions.push(sessionId)
          continue
        }
        // 只动同平台：不同平台可以同时绑在同一个会话上，它们不冲突。
        if (account.platform !== target.platform) continue
        if (!account.sessions.includes(sessionId)) continue
        account.sessions = account.sessions.filter((id) => id !== sessionId)
        replaced.push(account)
      }
      return { account: target, replaced }
    })
  }

  async unbind(sessionId: string, accountId: string): Promise<BrowserAccount | null> {
    return this.mutate((file) => {
      const account = file.accounts.find((item) => item.id === accountId)
      if (!account) return null
      account.sessions = account.sessions.filter((item) => item !== sessionId)
      return account
    })
  }

  /**
   * 会话没了就把它从所有账号上摘掉。
   *
   * 绑定是**会话资源**：删会话、删工作区、丢掉副本之后，账号库里不该留着指
   * 向不存在会话的 id，否则账号页会显示「绑定 2 个会话」这种幽灵绑定，用户
   * 也就分不清到底是哪个会话在用这个号。一批会话只写一次盘。
   *
   * 租约同样属于会话资源：持有者被删掉后必须释放，不然下一个会话会一直被
   * 一个不存在的会话拦住，只能靠接管绕过。
   */
  async releaseSessions(sessionIds: Iterable<string>): Promise<number> {
    const drop = new Set(Array.from(sessionIds).filter((id) => typeof id === 'string' && id))
    if (drop.size === 0) return 0
    return this.mutate((file) => {
      let touched = 0
      for (const account of file.accounts) {
        let changed = false
        const next = account.sessions.filter((id) => !drop.has(id))
        if (next.length !== account.sessions.length) {
          account.sessions = next
          changed = true
        }
        if (account.lease && drop.has(account.lease.sessionId)) {
          account.lease = null
          changed = true
        }
        if (changed) touched += 1
      }
      return touched
    })
  }

  /**
   * 启动时对一次账：只保留现存会话的绑定。
   *
   * 运行时的新变动由 `store.onSessionsDropped` 负责，这个方法负责修历史：早先
   * 版本删会话时没清账号库，于是账号页上出现「绑定 2 个会话」但用户找不到
   * 是哪两个。不在 live 里的 id 就地摘掉，只写一次盘（没变动就不写）。
   */
  async reconcileSessions(liveSessionIds: Iterable<string>): Promise<number> {
    const keep = new Set(Array.from(liveSessionIds).filter((id) => typeof id === 'string' && id))
    return this.mutate((file) => {
      let touched = 0
      for (const account of file.accounts) {
        let changed = false
        const next = account.sessions.filter((id) => keep.has(id))
        if (next.length !== account.sessions.length) {
          account.sessions = next
          changed = true
        }
        if (account.lease && !keep.has(account.lease.sessionId)) {
          account.lease = null
          changed = true
        }
        if (changed) touched += 1
      }
      return touched
    })
  }

  /**
   * 申请「本会话来操作这个账号的窗口」。
   *
   * 同一会话重复申请是幂等的（刷新时间没意义，保留首次 since）；被别人占着
   * 时默认拒绝并把占用者交回去，只有 `takeOver` 才真的抢过来。默认不抢是
   * 故意的：另一个会话可能正在填表单，抢过去等于把它的操作截断。
   */
  async acquireLease(
    accountId: string,
    sessionId: string,
    options: { takeOver?: boolean } = {},
  ): Promise<BrowserLeaseResult | null> {
    return this.mutate((file) => {
      const account = file.accounts.find((item) => item.id === accountId)
      if (!account) return null
      const holder = account.lease
      if (holder && holder.sessionId !== sessionId && options.takeOver !== true) {
        return { ok: false, holder }
      }
      const previous = holder && holder.sessionId !== sessionId ? holder : null
      if (!holder || holder.sessionId !== sessionId) {
        account.lease = { sessionId, since: new Date().toISOString() }
      }
      return { ok: true, lease: account.lease as BrowserAccountLease, previous }
    })
  }

  /** 主动放开租约：会话说「我用完了」，不影响绑定关系。 */
  async releaseLease(accountId: string, sessionId?: string): Promise<boolean> {
    return this.mutate((file) => {
      const account = file.accounts.find((item) => item.id === accountId)
      if (!account || !account.lease) return false
      // 给了 sessionId 就只释放自己那份，避免会话 A 顺手把 B 的租约清掉。
      if (sessionId && account.lease.sessionId !== sessionId) return false
      account.lease = null
      return true
    })
  }

  /**
   * 副本继承原会话的平台账号：fork 的语义是「接着这个上下文继续干」，账号也
   * 算上下文的一部分。只复制绑定关系，账号本身、端口与 profile 都不动，两个
   * 会话共用同一个号的登录态。
   */
  async inheritSessions(fromSessionId: string, toSessionId: string): Promise<string[]> {
    if (!fromSessionId || !toSessionId) return []
    return this.mutate((file) => {
      const inherited: string[] = []
      for (const account of file.accounts) {
        if (!account.sessions.includes(fromSessionId)) continue
        if (!account.sessions.includes(toSessionId)) account.sessions.push(toSessionId)
        inherited.push(account.label)
      }
      return inherited
    })
  }

  /**
   * 本会话在某个平台到底用哪个号。
   *
   * 语义与 `bind` 完全一致（替换同平台的旧号）；单独留这个名字是因为界面与
   * 工具层的“点一个候选就定下来”读起来更自然，也让调用点不必理解返回值包装。
   */
  async choose(sessionId: string, accountId: string): Promise<BrowserAccount | null> {
    const result = await this.bind(sessionId, accountId)
    return result?.account ?? null
  }

  /**
   * 把账号绑到会话；没给会话就直接返回账号，用于「只打开、不绑定」的调用方。
   *
   * 单独一个方法是因为 `bind()` 需要非空 sessionId 才有意义，而工具层的
   * `bind: false` 与 IPC 的无会话打开都要走同一条路径，不能各自 if 一遍。
   */
  async bindFirst(
    sessionId: string | undefined,
    accountId: string,
  ): Promise<BrowserBindResult | null> {
    if (!sessionId) {
      const account = await this.get(accountId)
      return account ? { account, replaced: [] } : null
    }
    return this.bind(sessionId, accountId)
  }

  /** 记录一次打开时间，界面上用来把最近用过的账号排在前面。 */
  async touch(id: string): Promise<void> {
    await this.mutate((file) => {
      const account = file.accounts.find((item) => item.id === id)
      if (account) account.lastOpenedAt = new Date().toISOString()
    })
  }

  /**
   * 记下一次登录态探测的结论。
   *
   * 只写状态、时间与昵称，不写 reason：reason 里可能带当时的页面地址，而地址里常带
   * 一次性票据；界面要显示原因时当场探测一次，别让票据在磁盘上躺很久。
   *
   * `accountName` 传 undefined 时保留上一次识别到的名字：某些页面读不到昵称不该把
   * 已经认出来的名字抹掉。
   */
  async markAuth(id: string, state: BrowserAuthState, accountName?: string): Promise<void> {
    await this.mutate((file) => {
      const account = file.accounts.find((item) => item.id === id)
      if (!account) return
      account.authState = state
      account.authCheckedAt = new Date().toISOString()
      if (typeof accountName === 'string' && accountName.trim()) {
        account.authAccountName = accountName.trim().slice(0, 40)
      }
    })
  }

  /** profile 目录是否真的在磁盘上（用户可能手工删过）。 */
  async profileExists(account: BrowserAccount): Promise<boolean> {
    if (!account.profileDir) return false
    try {
      return (await stat(account.profileDir)).isDirectory()
    } catch {
      return false
    }
  }

  /** 建好 profile 目录（浏览器首次启动也会建，这里先建是为了报错更早）。 */
  async ensureProfileDir(account: BrowserAccount): Promise<void> {
    if (!account.profileDir) throw new Error('这个账号还没有 profile 目录')
    if (existsSync(account.profileDir)) return
    await mkdir(account.profileDir, { recursive: true })
  }
}

/** 一条扫描根：`dir` 下的一层子目录会被当成候选 profile 检查。 */
export interface ProfileScanRoot {
  dir: string
  /** 报告给用户看的来源名（工作区名或「应用数据目录」）。 */
  source: string
}

/**
 * Chromium 写过这个目录的证据。
 *
 * 只看结构不看名字：叫 `xhs-profile` 的空目录不算，而没有名字线索的真正 profile
 * 也算不出来。注意它只证明「这目录被 Chromium 用过」，不证明「现在还登录着」——
 * 登录态该由 auth-probe 在打开后真实探测，两件事不能混。
 */
const PROFILE_MARKERS = [
  ['Default', 'Network', 'Cookies'],
  ['Default', 'Cookies'],
  ['Default', 'Preferences'],
  ['Local State'],
]

function looksLikeProfile(dir: string): boolean {
  return PROFILE_MARKERS.some((segments) => existsSync(join(dir, ...segments)))
}

/**
 * 会话凭据的 cookie 名：只有一个平台会用这个名字，且它只在登录后才存在。
 *
 * 这是「离线看目录」而不是「真探测」：Chromium 把 cookie 的**值**加密了，但
 * host_key 与 name 是明文，所以能回答「这目录里有没有登录过」而不能回答
 * 「现在还有效吗」——后者只能在窗口里跑 auth-probe。只用来给候选行加一句证据，
 * 任何情况下都不读、不打印 cookie 的值。
 */
const SESSION_COOKIE_NAMES = [
  'web_session',
  'z_c0',
  'sessionid',
  'BDUSS',
  'JSESSIONID',
  'SESSDATA',
  'SUB',
  'sso_session',
  'access_token',
]

/** 数一下这目录里的 cookie 库里有多少个会话 cookie；读不到返回 0。 */
async function countSessionCookies(dir: string): Promise<number> {
  for (const relative of [
    ['Default', 'Network', 'Cookies'],
    ['Default', 'Cookies'],
  ]) {
    const file = join(dir, ...relative)
    const buffer = await readFile(file).catch(() => null)
    if (!buffer) continue
    // SQLite 页里域名与 cookie 名是明文；不用开库解析，只看名字出现与否就够。
    const text = buffer.toString('latin1')
    return SESSION_COOKIE_NAMES.filter((name) => text.includes(name)).length
  }
  return 0
}

/**
 * 扫出一批「磁盘上已经有登录态、但没登记进账号库」的 profile 目录。
 *
 * 为什么不自动登记：这些目录可能是别的工具（如 zhua-zhua 的脚本）正在用的，
 * 自动收编就会变成两个工具抢同一份登录态。这里只把线索摆出来，由用户点一下收编。
 *
 * 能推平台名的候选排前面：工作区 tmp 下往往还堆着以前 UI 测试留下的
 * `edge-profile` 之类目录，它们确实有登录态但说不出是哪个平台，
 * 混在真账号中间只会把真正要的那几条洗下去。
 */
export async function discoverProfileDirs(
  roots: ProfileScanRoot[],
  registeredDirs: string[] = [],
  limit = 20,
): Promise<BrowserProfileCandidate[]> {
  const registered = new Set(registeredDirs.map(normalizeProfileDir))
  const seen = new Set<string>()
  const found: BrowserProfileCandidate[] = []

  const add = async (dir: string, name: string, source: string): Promise<void> => {
    const key = normalizeProfileDir(dir)
    if (registered.has(key) || seen.has(key)) return
    if (!looksLikeProfile(dir)) return
    seen.add(key)
    const info = await stat(dir).catch(() => null)
    const platform = platformFromProfileDir(name)
    found.push({
      profileDir: dir,
      platform,
      platformLabel: platform ? platformLabelOf(platform) : '',
      source,
      modifiedAt: info?.mtime.toISOString() ?? '',
      // 「登录过但会话账号里看不到」经常被质疑成「登录态丢了吧」，
      // 这里给出磁盘上的凭据数，让用户在导入前就能确认这个目录里有号。
      sessionCookies: await countSessionCookies(dir),
    })
  }

  for (const root of roots) {
    if (!root.dir) continue
    const entries = await readdir(root.dir, { withFileTypes: true }).catch(() => null)
    if (!entries) continue
    // 扫描根本身就是「profile 容器」时（如应用数据的 browser-profiles/、
    // zhua-zhua 那种 tmp/browser-profiles/），里面的每个子目录都是候选，
    // 不能再要求子目录名里带 profile——Pilot 自己生成的目录名是平台 id。
    const containerIsProfileRoot = /profile/i.test(basename(root.dir))
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const dir = join(root.dir, entry.name)
      if (containerIsProfileRoot || /profile/i.test(entry.name)) {
        await add(dir, entry.name, root.source)
      }
      if (seen.has(normalizeProfileDir(dir))) continue
      // 目录自己不是 profile、但名字像「一批 profile 的容器」（zhua-zhua 的
      // tmp/browser-profiles/ 就是这种）：再往里看一层，否则里面的知乎、
      // 百家号登录态永远扫不到。子目录名此时不再要求带 profile。
      if (!/profile/i.test(entry.name)) continue
      const inner = await readdir(dir, { withFileTypes: true }).catch(() => null)
      for (const child of inner ?? []) {
        if (!child.isDirectory()) continue
        await add(join(dir, child.name), child.name, root.source)
      }
    }
  }

  found.sort((a, b) => {
    // 有登录凭据的排最前：用户要的就是「已经登过的号」。
    const liveA = a.sessionCookies > 0 ? 0 : 1
    const liveB = b.sessionCookies > 0 ? 0 : 1
    if (liveA !== liveB) return liveA - liveB
    if (!a.platform !== !b.platform) return a.platform ? -1 : 1
    return b.modifiedAt.localeCompare(a.modifiedAt)
  })
  return found.slice(0, limit)
}
