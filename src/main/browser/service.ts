/**
 * 账号库 + 启动器的组合层：界面快照、打开/关闭、按会话选号。
 *
 * 单独一层是为了让「渲染进程的按钮」和「agent 的工具调用」走同一条判定路径：
 * 两边拿到的 `running` 状态、`resolveAccount` 结果、错误文案都必须一致，否则会
 * 出现「界面说已登录、模型却去连了另一个端口」这种最难查的偏差。
 */
import {
  resolveAccount,
  type AccountChoice,
  type BrowserAccount,
  type BrowserAccountsSnapshot,
  type BrowserAccountView,
  type BrowserAuthProbe,
  type BrowserBindResponse,
  type BrowserLeaseResult,
} from '../../shared/browser-accounts'
import { basename, join } from 'node:path'
import { BrowserAccountStore, discoverProfileDirs, type ProfileScanRoot } from './accounts'
import { probeAccountAuth } from './auth-probe'
import {
  closeAccount,
  detectBrowsers,
  isCdpAlive,
  launchAccount,
  portOwnedByAccount,
  writeAccountMarker,
  type LaunchOptions,
  type LaunchOutcome,
} from './launcher'

/** 最近打开过的排前面；从没用过的按创建时间倒序。 */
function sortAccounts(views: BrowserAccountView[]): BrowserAccountView[] {
  return [...views].sort((a, b) => {
    const at = a.lastOpenedAt || a.createdAt
    const bt = b.lastOpenedAt || b.createdAt
    if (at === bt) return a.label.localeCompare(b.label, 'zh-CN')
    return at < bt ? 1 : -1
  })
}

/**
 * 按 userData 目录缓存服务实例。
 *
 * 必须共用同一个实例：账号库的写入是「随机后缀临时文件 + rename」，两个实例
 * 并发写同一目标在 Windows 上会互相覆盖。IPC、agent 工具与面板预览都走这里。
 */
const instances = new Map<string, BrowserAccountService>()

export function browserAccountService(userDataDir: string): BrowserAccountService {
  const key = userDataDir || '.'
  const existing = instances.get(key)
  if (existing) return existing
  const created = new BrowserAccountService(key)
  instances.set(key, created)
  return created
}

/** 仅测试用：清掉缓存，避免用例之间共享上一次的账号库。 */
export function resetBrowserAccountService(): void {
  instances.clear()
}

export class BrowserAccountService {
  readonly store: BrowserAccountStore
  /** 已打开的工作区根目录；用来扫「工作区 tmp 下已有的登录态目录」。 */
  private workspacePaths: string[] = []

  constructor(userDataDir: string) {
    this.store = new BrowserAccountStore(userDataDir)
  }

  /**
   * 告诉服务当前有哪些工作区。
   *
   * 不直接依赖 Store：工具层、IPC 层都能调，而且这个值随工作区增删而变，所以
   * 每次「构建工具宿主 / 初始化 IPC」时刷新一次，不缓存成快照。
   */
  setWorkspacePaths(paths: string[]): void {
    this.workspacePaths = paths.filter((item) => typeof item === 'string' && item.trim() !== '')
  }

  private scanRoots(): ProfileScanRoot[] {
    return [
      { dir: this.store.profileRoot, source: '应用数据目录' },
      ...this.workspacePaths.map((path) => ({
        dir: join(path, 'tmp'),
        source: basename(path) || path,
      })),
    ]
  }

  async snapshot(): Promise<BrowserAccountsSnapshot> {
    const accounts = await this.store.list()
    const views = await Promise.all(
      accounts.map(async (account): Promise<BrowserAccountView> => {
        const running = await isCdpAlive(account.port)
        return {
          ...account,
          running,
          // 端口活着但启动标记不是本账号 → 端口被别人的窗口占着，不能当成「已登录」。
          owned: running ? await portOwnedByAccount(account) : true,
          profileExists: await this.store.profileExists(account),
        }
      }),
    )
    return {
      accounts: sortAccounts(views),
      browsers: detectBrowsers().map((item) => ({ kind: item.kind, label: item.label, path: item.path })),
      profileRoot: this.store.profileRoot,
      importable: await discoverProfileDirs(
        this.scanRoots(),
        accounts.map((account) => account.profileDir),
      ),
    }
  }

  /** 按平台（并参照会话绑定）决定用哪个账号；结果可能要求用户选择。 */
  async resolve(request: {
    platform?: unknown
    accountId?: unknown
    sessionId?: string
    /** 用户开了「必须先选定账号」时传 true，见 resolveAccount 第 4 条。 */
    requireExplicitBind?: boolean
  }): Promise<AccountChoice> {
    return resolveAccount(await this.store.list(), request)
  }

  /** 打开某条账号的浏览器；已开则直接复用，不改端口。 */
  async open(account: BrowserAccount, options: LaunchOptions = {}): Promise<LaunchOutcome> {
    await this.store.ensureProfileDir(account)
    const outcome = await launchAccount(account, options)
    await this.store.touch(account.id)
    return outcome
  }

  /**
   * 用户确认「端口上那个浏览器就是本账号」后补上启动标记。
   *
   * 这是唯一一条把无标记窗口认领给账号的入口，必须由人点：自动认领等于
   * 自动猜号，而猜错会把内容发到另一个人的账上。
   */
  async adopt(accountId: string): Promise<boolean> {
    const account = await this.store.get(accountId)
    if (!account) throw new Error(`没有这个账号：${accountId}`)
    if (!(await isCdpAlive(account.port))) return false
    await writeAccountMarker(account)
    await this.store.touch(account.id)
    return true
  }

  async close(account: BrowserAccount): Promise<boolean> {
    return closeAccount(account.port)
  }

  /** 按 id 打开（已开则复用），并可选绑定到会话。 */
  async openById(
    accountId: string,
    options: LaunchOptions & { bindSessionId?: string } = {},
  ): Promise<{ account: BrowserAccount; outcome: LaunchOutcome; replaced: BrowserAccount[] }> {
    const bound = await this.store.bindFirst(options.bindSessionId, accountId)
    if (!bound) throw new Error(`没有这个账号：${accountId}`)
    return { ...bound, outcome: await this.open(bound.account, options) }
  }

  /** 「本会话这个平台就用它」：选一个，自动解绑同平台的其他号，然后刷新快照。 */
  async choose(sessionId: string, accountId: string): Promise<BrowserBindResponse> {
    const bound = await this.store.bind(sessionId, accountId)
    if (!bound) throw new Error(`没有这个账号：${accountId}`)
    const snapshot = await this.snapshot()
    const pick = (id: string) => snapshot.accounts.find((item) => item.id === id) ?? null
    return {
      ...snapshot,
      account: pick(bound.account.id),
      replaced: bound.replaced.map((item) => pick(item.id)).filter((item) => item !== null),
    }
  }

  /** 按 id 关掉该账号自己的浏览器；端口上没有进程时返回 false。 */
  async closeById(accountId: string): Promise<boolean> {
    const account = await this.store.get(accountId)
    if (!account) throw new Error(`没有这个账号：${accountId}`)
    return this.close(account)
  }

  /** 探测登录态并记到账号上。
   *
   * 结果不缓存成「决定」：调用方每次拿到的都是一次新的探测。把结论写回账号库只为
   * 让界面与下一次快照能显示「上次看到的是什么」，不代替本次判定。
   */
  async checkAuth(accountId: string): Promise<{ account: BrowserAccount; probe: BrowserAuthProbe }> {
    const account = await this.store.get(accountId)
    if (!account) throw new Error(`没有这个账号：${accountId}`)
    const probe = await probeAccountAuth(account)
    await this.store.markAuth(accountId, probe.state)
    return { account, probe }
  }

  /**
   * 本会话来接管这个账号的窗口（租约）。
   *
   * 放在 service 而不是让调用方直接用 store：界面与工具层都不需要知道
   * 「账号不存在」和「被别人占着」是两回事——前者抛错，后者返回结构化结果。
   */
  async acquireLease(
    accountId: string,
    sessionId: string,
    options: { takeOver?: boolean } = {},
  ): Promise<BrowserLeaseResult> {
    const result = await this.store.acquireLease(accountId, sessionId, options)
    if (!result) throw new Error(`没有这个账号：${accountId}`)
    return result
  }

  /** 本会话说「我用完了」，把窗口让出去（绑定关系不动）。 */
  async releaseLease(accountId: string, sessionId?: string): Promise<boolean> {
    return this.store.releaseLease(accountId, sessionId)
  }

  /**
   * 打开前顺手把账号绑到当前会话，这样下次同平台就能直接自动选中。
   *
   * 同时拿租约：界面上的「打开」和工具里的 open 是同一件事，两边都必须
   * 遵守「一个账号同时只给一个会话操作」。被别人占着时默认不抢，把占用者
   * 换成一句能读进去的错误，而不是默默接管把对方的操作打断。
   */
  async bindAndOpen(
    sessionId: string,
    accountId: string,
    options: LaunchOptions & { takeOver?: boolean } = {},
  ): Promise<{ account: BrowserAccount; outcome: LaunchOutcome; replaced: BrowserAccount[] }> {
    const lease = await this.acquireLease(accountId, sessionId, {
      takeOver: options.takeOver === true,
    })
    if (!lease.ok) {
      throw new Error(
        `「${lease.holder.sessionId}」正在用这个账号的窗口（从 ${lease.holder.since.slice(0, 16).replace('T', ' ')} 起）。` +
          '同一个账号只有一个浏览器窗口，两边同时操作会互相打断；等它做完，或确认「接管」后再试。',
      )
    }
    // 一次打开就是「本会话这个平台定成它」：同平台的旧号被顶掉，绑定关系
    // 每个平台只留一条，调用方拿 replaced 告诉用户换了谁。
    const { takeOver: _takeOver, ...launch } = options
    const bound = await this.store.bind(sessionId, accountId)
    if (!bound) throw new Error(`没有这个账号：${accountId}`)
    return { ...bound, outcome: await this.open(bound.account, launch) }
  }
}
