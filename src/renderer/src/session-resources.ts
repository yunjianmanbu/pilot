/**
 * Pure helpers behind the「任务资源」panel.
 *
 * Kept outside the component so the URL breakdown and the one-line excerpts can
 * be unit tested: the panel itself never fetches anything, it only shows what
 * the session already recorded.
 */

/** The kinds of resource one session can expose. */
export type ResourceTab =
  | 'files'
  | 'links'
  | 'tools'
  | 'knowledge'
  | 'memory'
  | 'artifacts'
  | 'accounts'
  | 'favorites'

export const RESOURCE_TABS: ResourceTab[] = [
  'files',
  'links',
  'tools',
  'knowledge',
  'memory',
  'artifacts',
  'accounts',
  // 收藏是唯一跨会话的一类：其余七类都只描述「当前会话」，所以它排在最后，
  // 切会话时这一格的数字也不会跟着变。
  'favorites',
]

/**
 * 收藏会话在列表里那一行要显示的项目名：只取路径末段。
 *
 * 收藏是跨工作区的，右侧必须带项目名，用户才知道这条会话属于哪个文件夹，
 * 不用去看完整路径。Windows 与 POSIX 两种分隔符都要拆。
 */
export function workspaceLabel(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] ?? path
}

/**
 * 搜索框对收藏列表的过滤：标题与项目名都算命中。
 *
 * 收藏是跨工作区的，用户经常只记得「那个体检项目的会话」，所以项目名一定要
 * 参与匹配；`needle` 由调用方统一转小写，这里不再重复处理。
 */
export function filterFavoriteSessions<T extends { title: string; workspacePath: string }>(
  list: T[],
  needle: string,
): T[] {
  if (!needle) return list
  return list.filter(
    (entry) =>
      entry.title.toLowerCase().includes(needle) ||
      workspaceLabel(entry.workspacePath).toLowerCase().includes(needle),
  )
}

/**
 * 本会话绑定的浏览器账号，按平台分组。
 *
 * 绑定粒度是「会话 × 平台 = 一个账号」，所以正常每组只有一条；分组而不是
 * 平铺一个列表，是因为要看见的正是「这个平台这次用哪个号」。旧数据里同平台
 * 多号的情况会留在一个组里，由 `sessionAmbiguities` 提示用户收敛。
 *
 * 泛型约束只要求账号模型的最小字段，这样调用方传完整的 `BrowserAccountView`
 * 或测试里的替身都能用，返回值仍保留原类型。
 */
export interface SessionAccountGroup<T> {
  platform: string
  platformLabel: string
  accounts: T[]
}

export function sessionAccountGroups<
  T extends { platform: string; platformLabel: string; sessions: string[] },
>(accounts: T[], sessionId: string | null | undefined): SessionAccountGroup<T>[] {
  if (!sessionId) return []
  const groups = new Map<string, SessionAccountGroup<T>>()
  for (const account of accounts) {
    if (!account.sessions.includes(sessionId)) continue
    const existing = groups.get(account.platform)
    if (existing) {
      existing.accounts.push(account)
      continue
    }
    groups.set(account.platform, {
      platform: account.platform,
      platformLabel: account.platformLabel,
      accounts: [account],
    })
  }
  return [...groups.values()].sort((a, b) =>
    a.platformLabel.localeCompare(b.platformLabel, 'zh-CN'),
  )
}

/**
 * 账号库里已登记、但没绑到本会话的账号。
 *
 * 「我明明登录过，会话账号里却没有」的第二个来源：登录态已收编进账号库，只是没绑
 * 到眼前这个会话。只按绑定关系过滤的话，它在抽屉里既不属已绑组、也不算「未登记
 * 目录」，于是彻底消失，用户只能到「账号」页碰运气。这里把它列出来当候选，
 * 由用户点一下绑上来。
 *
 * 已绑在别的会话的也算在内：那个绑定不影响本会话要不要用同一个号，只是要在副标题
 * 里说清它现在是别人的。
 */
export function unboundSessionAccounts<
  T extends { platform: string; platformLabel: string; sessions: string[] },
>(accounts: T[], sessionId: string | null | undefined): T[] {
  if (!sessionId) return []
  return accounts
    .filter((account) => !account.sessions.includes(sessionId))
    .sort((a, b) => {
      // 一个会话都没绑的排前面：点了不用担心抢走别人的号。
      const busyA = a.sessions.length > 0 ? 1 : 0
      const busyB = b.sessions.length > 0 ? 1 : 0
      if (busyA !== busyB) return busyA - busyB
      const platform = a.platformLabel.localeCompare(b.platformLabel, 'zh-CN')
      if (platform !== 0) return platform
      return a.platform.localeCompare(b.platform)
    })
}

/**
 * 账号此刻处于哪一步。做成枚举而不是直接给中文：会话页那条账号条和任务资源
 * 抽屉说的是同一件事，文字必须同源，否则同一个状态在两处会叫两个名字。
 *
 * 租约优先于其他状态：窗口在跑、也没被别人认领，但另一个会话正在里面操作。
 * `running && !owned` 单独一档——端口上那个窗口可能根本不是本账号的，把它
 * 当成「已打开」会让用户以为内容会发到自己这个号里。
 */
export type SessionAccountState =
  | 'busy-elsewhere'
  | 'waiting'
  | 'uninitialized'
  | 'open'
  | 'port-taken'

export function accountState(
  account: {
    lease?: { sessionId: string } | null
    running: boolean
    owned: boolean
    profileExists: boolean
  },
  sessionId = '',
): SessionAccountState {
  if (account.lease && account.lease.sessionId !== sessionId) return 'busy-elsewhere'
  if (!account.running) return account.profileExists ? 'waiting' : 'uninitialized'
  return account.owned ? 'open' : 'port-taken'
}

/** 状态到界面文案的原文；两种界面都走 `t(ACCOUNT_STATE_TEXT[state])`。 */
export const ACCOUNT_STATE_TEXT: Record<SessionAccountState, string> = {
  'busy-elsewhere': '别的会话正在用',
  waiting: '待打开',
  uninitialized: '未初始化',
  open: '已打开',
  'port-taken': '端口被别的窗口占着',
}

export interface LinkParts {
  scheme: string
  host: string
  path: string
  query: string
  hash: string
}

/**
 * Split a URL into the parts worth showing in a preview pane. A link the
 * transcript mangled still renders (everything lands in `path`) instead of
 * throwing: the panel is a viewer, not a validator.
 */
export function describeLink(url: string): LinkParts {
  try {
    const parsed = new URL(url)
    return {
      scheme: parsed.protocol.replace(/:$/, ''),
      host: parsed.host.replace(/^www\./, ''),
      path: parsed.pathname === '/' ? '' : parsed.pathname,
      query: parsed.search.replace(/^\?/, ''),
      hash: parsed.hash.replace(/^#/, ''),
    }
  } catch {
    return { scheme: '', host: '', path: url, query: '', hash: '' }
  }
}

/** Decoded `key=value` pairs; a bare `key` keeps an empty value. */
export function queryPairs(query: string): Array<{ key: string; value: string }> {
  const trimmed = query.replace(/^\?/, '')
  if (!trimmed) return []
  return trimmed.split('&').flatMap((part) => {
    if (!part) return []
    const at = part.indexOf('=')
    const rawKey = at < 0 ? part : part.slice(0, at)
    const rawValue = at < 0 ? '' : part.slice(at + 1)
    return [{ key: decodePart(rawKey), value: decodePart(rawValue) }]
  })
}

function decodePart(value: string): string {
  try {
    return decodeURIComponent(value.replace(/\+/g, ' '))
  } catch {
    return value
  }
}

/**
 * One readable line for a list row: newlines and repeated spaces collapse,
 * markdown noise stays because it usually carries the meaning.
 */
export function excerpt(text: string, limit = 160): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  if (flat.length <= limit) return flat
  return `${flat.slice(0, limit)}…`
}

/** Where the drawer remembers「展开到整个界面」between openings. */
export const RESOURCES_EXPANDED_KEY = 'pilot.resources.expanded'

/** The little bit of `localStorage` this module needs; kept narrow so tests
 * can hand in a fake instead of a browser. */
export interface ResourcePrefsStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

function defaultStorage(): ResourcePrefsStorage | null {
  try {
    return (globalThis as { localStorage?: ResourcePrefsStorage }).localStorage ?? null
  } catch {
    // 禁用了本地存储的沙箱会直接抛在属性访问上。
    return null
  }
}

/**
 * Was the drawer left expanded last time? A missing or unreadable store means
 *「没记住」, and the panel then falls back to its 920px default.
 */
export function readResourcesExpanded(
  store: ResourcePrefsStorage | null = defaultStorage(),
): boolean {
  try {
    return store?.getItem(RESOURCES_EXPANDED_KEY) === '1'
  } catch {
    return false
  }
}

/**
 * Persist the width the user picked. A refused write (private mode, quota) only
 * loses the memory, never the toggle that just happened.
 */
export function writeResourcesExpanded(
  value: boolean,
  store: ResourcePrefsStorage | null = defaultStorage(),
): void {
  try {
    store?.setItem(RESOURCES_EXPANDED_KEY, value ? '1' : '0')
  } catch {
    /* 记不住就算了，面板本身已经切过去了 */
  }
}

/**
 * 任务资源抽屉右上角「打开文件夹」要交给系统文件管理器的目标。
 *
 * 三种情形：选中文件（文件预览开着）→ 定位这个文件，等于进入它所在文件夹；
 * 在「文件」分类下进到了子目录 → 打开这个子目录；其余情形（根目录、其他分类）
 * → 打开工作区本身。用 mode 而不是直接拼路径：文件要的是「打开所在文件夹并选中」，
 * 目录要的是「进入目录」，两种系统调用不同。
 */
export interface SystemFolderTarget {
  mode: 'reveal' | 'open'
  /** 工作区相对路径；`.` 表示工作区根目录。 */
  path: string
}

export function systemFolderTarget(input: {
  tab: ResourceTab
  cwd: string
  filePath?: string | null
  artifactPath?: string | null
}): SystemFolderTarget {
  const selectedFile =
    input.tab === 'artifacts'
      ? (input.artifactPath ?? null)
      : input.tab === 'files'
        ? (input.filePath ?? null)
        : null
  if (selectedFile) return { mode: 'reveal', path: selectedFile }
  if (input.tab === 'files' && input.cwd && input.cwd !== '.') {
    return { mode: 'open', path: input.cwd }
  }
  return { mode: 'open', path: '.' }
}

/**
 * 「会话记忆」选条目的规则住在 shared/memory.ts：手机端的任务资源页要用
 * 同一套规则，而渲染进程的这份模块带着 UI 依赖，手机端拿不到。
 */
export { sessionMemories, type SessionMemoryRow } from '../../shared/memory'

