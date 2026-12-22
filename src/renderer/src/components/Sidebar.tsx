import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode, UIEvent } from 'react'
import type {
  MessageSearchHit,
  RemoteHostView,
  RemoteReversePeer,
  RemoteSessionSummary,
  SessionSummary,
  UpdateState,
  WorkspaceSummary,
} from '../../../shared/types'
import {
  BookmarkIcon,
  BookOpenIcon,
  BrainIcon,
  ChevronDownIcon,
  ClockIcon,
  DownloadIcon,
  FeedbackIcon,
  FilesIcon,
  StarIcon,
  FolderIcon,
  GlobeIcon,
  LayersIcon,
  LinkIcon,
  PlusIcon,
  PlugIcon,
  SearchIcon,
  TodoIcon,
  TrashIcon,
  UsersIcon,
  WrenchIcon,
} from '../icons'
import { formatRelative, type MainView } from '../ui'
import { RemoteHostsGroup } from './RemoteHostsGroup'
import { SessionRow } from './SessionRow'
import { SelectMenu } from './SelectMenu'
import { UpdatePanel } from './UpdatePanel'
import { t } from '../i18n'
import { Highlighted } from '../search-highlight'
import { workspaceKey } from '../session-merge'
import { nextFooterNavIndex, soleFooterActive } from '../footer-nav-grid'
import {
  buildSessionGroups,
  groupPathOf,
  keyboardSessionOrder,
  nextSessionId,
  nextSessionKind,
  projectName,
  SESSION_KIND_TABS,
  stamp,
  type SessionGroup,
  type SessionKindFilter,
} from '../sidebar-groups'

// PlanMarks 住在会话行里（本地与远程共用那一行），这里只保留旧的导出路径：
// `tests/sidebar-plan-marks.test.tsx` 从 Sidebar 取它。
export { PlanMarks } from './SessionRow'

const COLLAPSED_KEY = 'pilot.collapsed-projects.v1'
/** 左下角按钮网格的展开态；默认展开，只有用户明确收起过才写 closed。 */
export const FOOTER_NAV_OPEN_KEY = 'pilot.footer-nav-open.v1'
/** 「本地」基线的收起态：本地工作区与会话整块只留一行，好让远程执行机露出来。 */
export const LOCAL_SECTION_COLLAPSED_KEY = 'pilot.local-section-collapsed.v1'
/** 侧栏「消息命中」一次只多取这么多条：顶满时数字显示成「24+」而不是看着像全部。 */
const SEARCH_HIT_LIMIT = 24

interface SessionGroupView {
  key: string
  path: string
  name: string
  sessions: SessionSummary[]
  latest: number
}

interface SidebarProps {
  workspaces: WorkspaceSummary[]
  activeWorkspace: string | null
  sessions: SessionSummary[]
  activeSession: string | null
  view: MainView
  feedbackOpen: boolean
  version: string
  update: UpdateState
  updateOpen: boolean
  onPickWorkspace: () => void
  /** 右键某个工作区 → 「导出工作区…」。不给就不显示这一项。 */
  onPackExportWorkspace?: (workspacePath: string) => void
  onNewSession: (workspacePath?: string) => void
  onSelectSession: (session: SessionSummary) => void
  /** 顶部「N 个任务已完成」那条提示被点击：跳到那个待查看的会话。 */
  onOpenUnreadSession: (session: SessionSummary) => void
  onDeleteSession: (session: SessionSummary) => void
  onOpenSearchHit: (hit: MessageSearchHit) => void
  onView: (view: MainView) => void
  onOpenFeedback: () => void
  onOpenUpdate: () => void
  onCloseUpdate: () => void
  onCheckUpdate: () => void
  onDownloadUpdate: () => void
  onInstallUpdate: () => void
  /** 有任务在跑时点「空闲时重启」：排定等任务结束后自动安装。 */
  onInstallUpdateWhenIdle: () => void
  /** 取消已排定的空闲重启。 */
  onCancelIdleInstall: () => void
  onRevealWorkspace: (path: string) => void
  /** 把工作区从列表里移除：只清 Pilot 的本地数据，不删磁盘文件夹。 */
  onRemoveWorkspace: (path: string) => Promise<void>
  /** 默认工作区：「新建任务」的落点，只能换成另一个，不能移除。 */
  defaultWorkspacePath?: string | null
  /** 「改默认工作区…」：关掉菜单并跳到设置 → 工作区。 */
  onOpenWorkspaceSettings: () => void
  memoryCount: number
  /**
   * 专员工位会话的 id。侧栏只做一件事：让用户把「跟专员说话」和「干活的工作区
   * 会话」分开看。归属判定在主进程，这里只吃 id，不自己猜。
   */
  specialistSessionIds: string[]
  /** 专员功能是否开放：产品版暂时隐藏底栏的「专员」入口。 */
  specialistsEnabled?: boolean
  /** 所有会话里还没发送的待办总数，显示在左下角「待办」按钮上。 */
  todoCount: number
  /** 所有会话里启用中的定时任务总数，显示在左下角「定时」按钮上。 */
  scheduledCount: number
  /** 已配对的远程执行机（A 端视角），每台在列表里占一个工作区组。 */
  remoteHosts: RemoteHostView[]
  /** 已允许反控本机的设备（被控端视角），在远程段里单独列一段。 */
  remoteReversePeers?: RemoteReversePeer[]
  /** 每台远程机器上的会话；未连接或还没拉到就是空数组。 */
  remoteSessions: Record<string, RemoteSessionSummary[]>
  /** 当前正在看的远程会话，用来高亮组与行。 */
  activeRemote: { hostId: string; sessionId: string } | null
  /** 正在连接/断开/移除的那台机器，组头按钮据此置灰。 */
  remoteBusyId: string | null
  onPairRemote: () => void
  onConnectRemote: (hostId: string) => void
  onDisconnectRemote: (hostId: string) => void
  onRemoveRemote: (host: RemoteHostView) => void
  /** 反控开关：把右键菜单里的切换动作交回上层（App 负责调主进程并刷新列表）。 */
  onSetRemoteReverse?: (hostId: string, enabled: boolean) => void
  /** 打开「远程桌面」：经已建立的连接看对端屏幕并操作它。 */
  onOpenRemoteDesktop?: (host: RemoteHostView) => void
  onSelectRemoteSession: (hostId: string, session: RemoteSessionSummary) => void
  onDeleteRemoteSession: (hostId: string, session: RemoteSessionSummary) => void
}

/**
 * 侧栏远程段的筛选。
 *
 * 远程执行机不属于任何一个本地工作区（对方可能开着好几个），所以按工作区筛选时
 * 隐藏，搜索只按机器名匹配；反控对端不同——那是被控端自己的状态（谁连着本机、
 * 被允许反向执行），停在哪个工作区都得看得见，所以不跟随 `activeProject` 隐藏。
 */
export function selectRemoteSidebarItems(
  hosts: RemoteHostView[],
  reversePeers: RemoteReversePeer[],
  { activeProject, query }: { activeProject: string; query: string },
): { hosts: RemoteHostView[]; reversePeers: RemoteReversePeer[] } {
  const needle = query.trim().toLowerCase()
  const hostsShown = activeProject
    ? []
    : needle
      ? hosts.filter((host) => host.deviceName.toLowerCase().includes(needle))
      : hosts
  const reversePeersShown = needle
    ? reversePeers.filter((peer) => peer.name.toLowerCase().includes(needle))
    : reversePeers
  return { hosts: hostsShown, reversePeers: reversePeersShown }
}

function pathKey(path: string): string {
  return workspaceKey(path)
}

function readCollapsed(): Set<string> {
  try {
    const raw: unknown = JSON.parse(window.localStorage.getItem(COLLAPSED_KEY) ?? '[]')
    if (!Array.isArray(raw)) return new Set()
    return new Set(raw.filter((value): value is string => typeof value === 'string'))
  } catch {
    return new Set()
  }
}

/** 只依赖 getItem/setItem，测试可以塞一个内存实现进来验证落盘与冷启动回显。 */
type StorageLike = Pick<Storage, 'getItem' | 'setItem'>

function defaultStorage(): StorageLike | null {
  try {
    return (globalThis as { localStorage?: StorageLike }).localStorage ?? null
  } catch {
    return null
  }
}

/**
 * 底部菜单是否展开。默认展开：没有写过、读不出来、存的值坏了都按展开处理，
 * 只有明确写过 'closed' 才收起——首次打开不该把入口藏起来。
 */
export function readFooterNavOpen(storage: StorageLike | null = defaultStorage()): boolean {
  try {
    return storage?.getItem(FOOTER_NAV_OPEN_KEY) !== 'closed'
  } catch {
    return true
  }
}

export function persistFooterNavOpen(
  open: boolean,
  storage: StorageLike | null = defaultStorage(),
): void {
  try {
    storage?.setItem(FOOTER_NAV_OPEN_KEY, open ? 'open' : 'closed')
  } catch {
    // 落盘失败不影响本次会话里的展开/收起。
  }
}

function persistCollapsed(value: Set<string>): void {
  try {
    window.localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...value]))
  } catch {
    // Persistence is best-effort; the current session still collapses.
  }
}

/**
 * 「本地」基线是否收起。默认展开：没写过、读不出来、存的值坏了都按展开处理，
 * 只有明确写过 'collapsed' 才收起——首次打开不该把本地工作区藏起来。
 */
export function readLocalSectionCollapsed(
  storage: StorageLike | null = defaultStorage(),
): boolean {
  try {
    return storage?.getItem(LOCAL_SECTION_COLLAPSED_KEY) === 'collapsed'
  } catch {
    return false
  }
}

export function persistLocalSectionCollapsed(
  collapsed: boolean,
  storage: StorageLike | null = defaultStorage(),
): void {
  try {
    storage?.setItem(LOCAL_SECTION_COLLAPSED_KEY, collapsed ? 'collapsed' : 'open')
  } catch {
    // 落盘失败不影响本次会话里的展开/收起。
  }
}

/** 底部快捷入口的一格：图标与回调由调用方给，组件只管折叠与高亮。 */
export interface FooterNavItem {
  key: string
  label: string
  title: string
  active?: boolean
  badge?: number
  icon: ReactNode
  onClick: () => void
}


/**
 * 会话列表顶部的「本地」基线：本地工作区与会话都排在这一行下面，远程执行机排
 * 在列表另一头。本地工作区一多，远程机器就被顶到最底部、得一路滚下去才看得见；
 * 点这一行把本地整块收起，只剩这一行计数，远程机器就回到第一屏。
 *
 * 计数放在这一行而不是藏进 tooltip：收起后它是「本地还剩多少」的唯一线索。
 */
export function LocalSectionHead({
  collapsed,
  workspaces,
  sessions,
  disabled,
  onToggle,
}: {
  collapsed: boolean
  workspaces: number
  sessions: number
  disabled: boolean
  onToggle: () => void
}) {
  const label = collapsed ? t('展开本地工作区与会话') : t('收起本地工作区与会话')
  return (
    <div className={`local-section-head${collapsed ? ' collapsed' : ''}`}>
      <button
        type="button"
        className="local-section-toggle"
        aria-expanded={collapsed ? 'false' : 'true'}
        aria-label={label}
        title={label}
        disabled={disabled}
        onClick={onToggle}
      >
        <ChevronDownIcon width={12} height={12} className="session-group-chevron" />
        <span className="local-section-name">{t('本地')}</span>
        <span className="local-section-count">
          {t('{v1} 工作区 · {v2} 会话', { v1: workspaces, v2: sessions })}
        </span>
      </button>
    </div>
  )
}

/**
 * 底部菜单（整个按钮网格）的收起/展开把手。默认展开，收起后底栏只剩版本行，
 * 那颗箭头留在版本行最左，点一下再把网格铺回来。
 */
export function FooterNavFold({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  const label = open ? t("收起底部菜单") : t("展开底部菜单")
  return (
    <button
      type="button"
      className="footer-nav-fold"
      aria-expanded={open ? 'true' : 'false'}
      aria-controls="sidebar-footer-nav"
      aria-label={label}
      title={label}
      onClick={onToggle}
    >
      <ChevronDownIcon width={12} height={12} />
    </button>
  )
}

/**
 * 底部入口网格：所有入口一次性铺开，不再有「更多 / 收起」这一层。
 * 收起整块底栏由版本行最左那颗把手（FooterNavFold）负责，所以这里不需要
 * 第二种展开态：一个入口只藏一层，用户不用先点「更多」再找页面。
 *
 * 键盘：整组只用一颗 Tab 站（roving tabindex），进出底栏不会一格一格地穿过去；
 * 进来之后用上下左右在 4 列网格里移动并直接选中，Home / End 直达首尾。
 * 方向键落到哪一格，那一格就和被鼠标点中一样立刻打开（切页面；落在「反馈」
 * 则打开反馈弹框）。以前方向键只挪焦点框、要回车才打开，结果焦点框和实心选中
 * 会同时亮在两格上——用户报的「只框选、两个都选中」就是这么来的。
 * 落点算在 footer-nav-grid.ts 里，可以单测。
 */
export function FooterNav({ items }: { items: FooterNavItem[] }) {
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([])
  // 这次 cursor 变化是否来自底栏内的方向键：只有这种移动才在提交后把焦点拉回
  // 底栏，界面上点击/外部 setView 都不是这里设的，不该被抢焦点。
  const keyboardMoveRef = useRef(false)
  const activeIndex = items.findIndex((item) => item.active)
  const [cursor, setCursor] = useState(() => (activeIndex >= 0 ? activeIndex : 0))

  // 切了页面（点了别的入口，或外部命令改了 view）就让选中跟过去：
  // 下次 Tab 进底栏落在「我现在在哪」，而不是上次手停过的那一格。
  useEffect(() => {
    if (activeIndex >= 0) setCursor(activeIndex)
  }, [activeIndex])

  // 入口数量会在运行中变化（按权限隐藏、插件装好），越界的旧下标要钳回来，
  // 否则没有任何一格是 tabIndex=0，整组从 Tab 序列里消失。
  const gridCursor = items.length === 0 ? -1 : Math.min(cursor, items.length - 1)

  // 落点那一页可能带 autoFocus 搜索框（文档 / 链接 / 会话三页都有）：新页面挂载时
  // 会把焦点从底栏抢走，此后方向键挂在搜索框上、底栏再也接不到键（「方向键又无
  // 效了」就是这么来的）。被动 effect 在整轮提交（含 autoFocus）之后再执行，所以
  // 在这里把焦点还给落点那一格——不能用 requestAnimationFrame：窗口被遮挡时帧
  // 回调会被浏览器停掉，焦点就永远夺不回来。
  useEffect(() => {
    if (!keyboardMoveRef.current) return
    keyboardMoveRef.current = false
    const el = buttonRefs.current[gridCursor]
    if (el?.isConnected && document.activeElement !== el) el.focus()
  }, [gridCursor])

  const moveTo = (event: ReactKeyboardEvent<HTMLButtonElement>, from: number) => {
    const next = nextFooterNavIndex(from, items.length, event.key)
    if (next === null) return
    event.preventDefault()
    setCursor(next)
    // ref 里可能还是已卸载的旧节点（入口数量变化、热更重建 DOM 都会造成）。
    // 对脱离文档的节点调 focus() 会静默失败、焦点留在原格——"按了键但没动"
    // 就是这么来的。ref 不可用时就按位置从当前 DOM 里现找一颗。
    const cached = buttonRefs.current[next]
    const target =
      cached && cached.isConnected
        ? cached
        : (event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>(
            '.footer-nav-item',
          )[next] ?? null)
    target?.focus()
    // 移动即选中：落点那一格直接触发的和点击同一个回调，底栏实心高亮跟着走，
    // 不会出现「焦点框停在旧格、实心亮在新格」的两头局面。已在边上（落点等于
    // 当前格）时不动，免得原地重开一次页面。
    if (next !== from) {
      keyboardMoveRef.current = true
      items[next]?.onClick?.()
    }
  }

  return (
    <>
      {items.map((item, index) => (
        <button
          key={item.key}
          ref={(node) => {
            buttonRefs.current[index] = node
          }}
          type="button"
          className={`footer-nav-item${item.active ? ' is-active' : ''}`}
          title={item.title}
          tabIndex={index === gridCursor ? 0 : -1}
          onClick={item.onClick}
          onFocus={() => setCursor(index)}
          onKeyDown={(event) => moveTo(event, index)}
        >
          {item.icon}
          <span className="footer-nav-label">
            {item.label}
            {(item.badge ?? 0) > 0 ? <span className="footer-badge">{item.badge}</span> : null}
          </span>
        </button>
      ))}
    </>
  )
}

export function Sidebar({
  workspaces,
  activeWorkspace,
  sessions,
  activeSession,
  view,
  feedbackOpen,
  version,
  update,
  updateOpen,
  onPickWorkspace,
  onPackExportWorkspace,
  onNewSession,
  onSelectSession,
  onDeleteSession,
  onOpenSearchHit,
  onView,
  onOpenFeedback,
  onOpenUpdate,
  onCloseUpdate,
  onCheckUpdate,
  onDownloadUpdate,
  onInstallUpdate,
  onInstallUpdateWhenIdle,
  onCancelIdleInstall,
  onRevealWorkspace,
  onRemoveWorkspace,
  defaultWorkspacePath = null,
  onOpenWorkspaceSettings,
  memoryCount,
  todoCount,
  scheduledCount,
  remoteHosts,
  remoteReversePeers = [],
  remoteSessions,
  activeRemote,
  remoteBusyId,
  onPairRemote,
  onConnectRemote,
  onDisconnectRemote,
  onRemoveRemote,
  onSetRemoteReverse,
  onOpenRemoteDesktop,
  onSelectRemoteSession,
  onDeleteRemoteSession,
  onOpenUnreadSession,
  specialistSessionIds,
  specialistsEnabled = true,
}: SidebarProps) {
  const [query, setQuery] = useState('')
  const [project, setProject] = useState('')
  const [collapsed, setCollapsed] = useState<Set<string>>(readCollapsed)
  const [localCollapsed, setLocalCollapsed] = useState(readLocalSectionCollapsed)
  const [runningOnly, setRunningOnly] = useState(false)
  const [kind, setKind] = useState<SessionKindFilter>('all')
  const specialistIds = useMemo(() => new Set(specialistSessionIds), [specialistSessionIds])
  // 一个专员都没有时不显示这排按钮：三个选项里有两个永远筛出空列表。
  const kindNow: SessionKindFilter = specialistIds.size > 0 ? kind : 'all'
  const [hits, setHits] = useState<MessageSearchHit[]>([])
  const [searching, setSearching] = useState(false)
  /** 整块底部菜单的展开态：收起后只剩版本行，把高度还给会话列表。 */
  const [footerNavOpen, setFooterNavOpen] = useState(readFooterNavOpen)
  /** 工作区栏的右键菜单：「在文件夹中打开」与「移除工作区」，就地存坐标、路径与名字。 */
  const [workspaceMenu, setWorkspaceMenu] = useState<{
    x: number
    y: number
    path: string
    name: string
  } | null>(null)
  const searchSeq = useRef(0)

  /**
   * 本机里「跑完了但没看过」的会话。与手机端顶部那条 unread-summary 同一套语义：
   * 用户不一定会盯侧栏，所以条数得单独说一句。
   */
  const unreadSessions = useMemo(
    () => sessions.filter((session) => session.unreadAt),
    [sessions],
  )
  const unreadSummaryText = useMemo(() => {
    if (unreadSessions.length === 0) return ''
    const failed = unreadSessions.filter((session) => session.unreadFailed).length
    const done = unreadSessions.length - failed
    if (failed === 0) return t('{v1} 个任务已完成，点开查看', { v1: done })
    if (done === 0) return t('{v1} 个任务执行失败，点开查看', { v1: failed })
    return t('{v1} 个任务已完成、{v2} 个失败，点开查看', { v1: done, v2: failed })
  }, [unreadSessions])

  /** 右键菜单随时可能开在另一栏上，点任何地方或按 Esc 都要能关掉。 */
  useEffect(() => {
    if (!workspaceMenu) return
    const close = () => setWorkspaceMenu(null)
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close()
    }
    document.addEventListener('pointerdown', close)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', close)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [workspaceMenu])

  useEffect(() => {
    const needle = query.trim()
    if (needle.length < 2) {
      searchSeq.current += 1
      setHits([])
      setSearching(false)
      return
    }
    const seq = ++searchSeq.current
    setSearching(true)
    const timer = window.setTimeout(() => {
      void window.pilot
        .searchMessages(needle, SEARCH_HIT_LIMIT)
        .then((result) => {
          if (searchSeq.current !== seq) return
          setHits(result)
          setSearching(false)
        })
        .catch(() => {
          if (searchSeq.current !== seq) return
          setHits([])
          setSearching(false)
        })
    }, 220)
    return () => window.clearTimeout(timer)
  }, [query])

  const listRef = useRef<HTMLDivElement>(null)
  /** 用户自己滚到的位置：程序恢复和浏览器夹紧都不许覆盖它。 */
  const listScroll = useRef(0)
  /** 列表行刚被换过的时间点：紧接的那几下 scroll 是浏览器夹紧，不是用户滚的。 */
  const layoutChangedAt = useRef(0)
  /** 正在把位置写回去：这期间的 scroll 事件不算用户操作。 */
  const restoring = useRef(false)
  const trackScroll = (event: UIEvent<HTMLDivElement>) => {
    if (restoring.current) return
    // 切工作区会给列表换一批行，内容高度瞬时变短时浏览器会把 scrollTop
    // 夹小并补发 scroll 事件；那不是用户意思，不能拿它覆盖记忆位置。
    if (performance.now() - layoutChangedAt.current < 250) return
    listScroll.current = event.currentTarget.scrollTop
  }
  const activeKey = activeWorkspace ? pathKey(activeWorkspace) : ''
  const running = sessions.filter((session) => session.running).length
  const workspaceByKey = useMemo(
    () => new Map(workspaces.map((workspace) => [pathKey(workspace.path), workspace])),
    [workspaces],
  )

  const projectOptions = useMemo(() => {
    const map = new Map<string, { path: string; name: string; count: number }>()
    for (const session of sessions) {
      const key = pathKey(groupPathOf(session))
      const existing = map.get(key)
      if (existing) {
        existing.count += 1
        continue
      }
      map.set(key, {
        path: groupPathOf(session),
        name: workspaceByKey.get(key)?.name ?? projectName(groupPathOf(session)),
        count: 1,
      })
    }
    for (const workspace of workspaces) {
      // 任务目录不是用户可以挑的项目，不进筛选下拉。
      if (workspace.parentPath) continue
      if (!map.has(pathKey(workspace.path))) {
        map.set(pathKey(workspace.path), {
          path: workspace.path,
          name: workspace.name,
          count: 0,
        })
      }
    }
    return [...map.values()].sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
  }, [sessions, workspaceByKey, workspaces])

  const activeProject = projectOptions.some((option) => pathKey(option.path) === pathKey(project))
    ? project
    : ''
  // 按类别筛选也要展开：收起来的时候筛「专员」会得到一片空白，看起来像没生效。
  const forceExpanded = Boolean(query.trim() || activeProject || kindNow !== 'all')
  // 渲染期要用同一个归一化后的查询词：过滤在 groups 的 useMemo 里做，行内高亮
  // 和「这一行为什么被留下」的判断要跟它一致。
  const searchNeedle = query.trim().toLowerCase()

  const groups = useMemo(
    () =>
      buildSessionGroups({
        sessions,
        workspaces,
        project: activeProject,
        query,
        runningOnly,
        kind: kindNow,
        specialistSessionIds: specialistIds,
      }),
    [activeProject, kindNow, query, runningOnly, sessions, specialistIds, workspaceByKey, workspaces],
  )

  /**
   * 远程段的两份列表：筛选规则统一由 `selectRemoteSidebarItems` 决定（见导出说明）。
   */
  const { hosts: remoteHostsShown, reversePeers: reversePeersShown } = useMemo(
    () => selectRemoteSidebarItems(remoteHosts, remoteReversePeers, { activeProject, query }),
    [activeProject, query, remoteHosts, remoteReversePeers],
  )

  // 切换工作区会给会话列表换一批行，内容高度瞬时变化时浏览器会把 scrollTop
  // 夹到新高度内（看起来就是「列表跳回顶部」）。记住用户看的位置，重绘后补回去。
  useLayoutEffect(() => {
    const node = listRef.current
    if (!node) return
    // 这一帧的 scroll 事件可能是浏览器夹紧 scrollTop 引发的，记下时间点让
    // trackScroll 忽略它，免得把「跳回顶部」写进记忆位置。
    layoutChangedAt.current = performance.now()
    const target = listScroll.current
    if (target <= 0) return
    if (Math.abs(node.scrollTop - target) < 1) return
    restoring.current = true
    node.scrollTop = target
    // 内容这时可能还没长回来（换工作区那一帧），下一帧再补一次。
    const frame = window.requestAnimationFrame(() => {
      if (Math.abs(node.scrollTop - target) >= 1) node.scrollTop = target
      restoring.current = false
    })
    return () => {
      window.cancelAnimationFrame(frame)
      restoring.current = false
    }
  }, [groups])

  const toggleGroup = (key: string) => {
    setCollapsed((previous) => {
      const next = new Set(previous)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      persistCollapsed(next)
      return next
    })
  }

  const toggleLocalSection = () => {
    setLocalCollapsed((previous) => {
      persistLocalSectionCollapsed(!previous)
      return !previous
    })
  }

  // 搜索或按工作区筛选时必须让本地可见，否则搜到了却看不见结果。
  const localCollapsedNow = localCollapsed && !forceExpanded

  /**
   * 上下键移动用的顺序：与屏幕上的行从上到下一致，折叠组不算。
   * 和渲染走同一个 `groups`/`collapsed`/`forceExpanded`，两处不会各算一套。
   */
  const navOrder = useMemo(
    () =>
      localCollapsedNow ? [] : keyboardSessionOrder(groups, collapsed, forceExpanded),
    [collapsed, forceExpanded, groups, localCollapsedNow],
  )

  /**
   * 键盘切换后要把焦点交给新行：选择会话会重排一次列表，必须等这一帧画完再找节点，
   * 否则拿到的还是旧行。`seq` 让同一个 id 连着来两次也能重新执行。
   */
  const [navFocus, setNavFocus] = useState<{ id: string; seq: number } | null>(null)
  const navSeq = useRef(0)

  useLayoutEffect(() => {
    if (!navFocus) return
    const list = listRef.current
    if (!list) return
    // 只找本地行：远程行不传 data-session-id，不会被这里抢走焦点。
    const button = [...list.querySelectorAll<HTMLButtonElement>('.session-main[data-session-id]')].find(
      (node) => node.dataset.sessionId === navFocus.id,
    )
    if (!button) return
    button.focus({ preventScroll: true })
    button.scrollIntoView({ block: 'nearest' })
  }, [navFocus])

  /**
   * 会话行上的上下键：切换选中的会话（并进入聊天视图）。
   *
   * 只在焦点落在某一行会话上时接管——焦点在搜索框或聊天输入框里时，上下键
   * 各有各的用处（输入框还要翻指令历史），不能被侧栏抢走。
   */
  const onSessionListKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented) return
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    const row = (event.target as HTMLElement | null)?.closest<HTMLElement>(
      '.session-main[data-session-id]',
    )
    if (!row) return
    const nextId = nextSessionId(navOrder, row.dataset.sessionId ?? activeSession, event.key)
    if (!nextId) {
      // 已经在头/尾：吃掉按键，免得浏览器顺手把列表滚过去一屏。
      if (event.key === 'ArrowUp' || event.key === 'ArrowDown') event.preventDefault()
      return
    }
    const next = sessions.find((session) => session.id === nextId)
    if (!next) return
    event.preventDefault()
    setNavFocus({ id: nextId, seq: ++navSeq.current })
    onSelectSession(next)
    onView('chat')
  }

  const toggleFooterNav = () => {
    setFooterNavOpen((previous) => {
      persistFooterNavOpen(!previous)
      return !previous
    })
  }

  const footerNav: FooterNavItem[] = [
    {
      key: 'todos',
      label: t("待办"),
      title: t("全部待办：所有会话汇总"),
      active: view === 'todos',
      badge: todoCount,
      icon: <TodoIcon width={16} height={16} />,
      onClick: () => onView('todos'),
    },
    {
      key: 'knowledge',
      label: t("会话"),
      title: t("全局会话：所有会话的提问与回复，可按项目、会话筛选"),
      active: view === 'knowledge',
      icon: <BookOpenIcon width={16} height={16} />,
      onClick: () => onView('knowledge'),
    },
    {
      key: 'links',
      label: t("链接"),
      title: t("全局链接：所有会话里出现过的网址"),
      active: view === 'links',
      icon: <LinkIcon width={16} height={16} />,
      onClick: () => onView('links'),
    },
    {
      key: 'documents',
      label: t("文档"),
      title: t("全局文档：所有会话产出的办公文档与 Markdown 报告，不含代码与脚本"),
      active: view === 'documents',
      icon: <FilesIcon width={16} height={16} />,
      onClick: () => onView('documents'),
    },
    {
      key: 'favorites',
      label: t("收藏"),
      title: t("收藏的文件：在文件预览里点星标即可收藏，随时回来快速查看"),
      active: view === 'favorites',
      icon: <StarIcon width={16} height={16} />,
      onClick: () => onView('favorites'),
    },
    {
      key: 'memory',
      label: t("记忆"),
      title: t("项目记忆"),
      active: view === 'memory',
      badge: memoryCount,
      icon: <BookmarkIcon width={16} height={16} />,
      onClick: () => onView('memory'),
    },
    {
      key: 'tools',
      label: t("工具"),
      title: t("系统工具：这个工作区能用的全部工具"),
      active: view === 'tools',
      icon: <WrenchIcon width={16} height={16} />,
      onClick: () => onView('tools'),
    },
    {
      key: 'skills',
      label: t("技能"),
      title: t("技能：这里列出全局与这个工作区可复用的多步流程，点开可看全文或指定这次用哪一条"),
      active: view === 'skills',
      icon: <LayersIcon width={16} height={16} />,
      onClick: () => onView('skills'),
    },
    {
      key: 'accounts',
      label: t("账号"),
      title: t("浏览器账号：同一个平台可以同时登几个号，各自一份 profile"),
      active: view === 'accounts',
      icon: <GlobeIcon width={16} height={16} />,
      onClick: () => onView('accounts'),
    },
    ...(specialistsEnabled
      ? [
          {
            key: 'specialists',
            label: t("专员"),
            title: t("专员：每个专员一份职责记录和一条独立的工作台会话"),
            active: view === 'specialists',
            icon: <UsersIcon width={16} height={16} />,
            onClick: () => onView('specialists'),
          },
        ]
      : []),
    {
      key: 'remote',
      label: t("远程"),
      title: t("远程 Pilot：接入、连接、反控开关与远程会话入口"),
      active: view === 'remote',
      icon: <PlugIcon width={16} height={16} />,
      onClick: () => onView('remote'),
    },
    {
      key: 'scheduled',
      label: t("定时"),
      title: t("全部定时任务：所有会话汇总"),
      active: view === 'scheduled',
      badge: scheduledCount,
      icon: <ClockIcon width={16} height={16} />,
      onClick: () => onView('scheduled'),
    },
    {
      key: 'plugins',
      label: t("插件"),
      title: t("插件市场与插件助手"),
      active: view === 'plugins',
      icon: <PlugIcon width={16} height={16} />,
      onClick: () => onView('plugins'),
    },
    {
      key: 'apps',
      label: t("应用"),
      title: t("应用：独立于客户端的一套业务，页面定义在 app.json 里，由手机端渲染"),
      active: view === 'apps',
      icon: <LayersIcon width={16} height={16} />,
      onClick: () => onView('apps'),
    },
    {
      key: 'models',
      label: t("模型"),
      title: t("模型：会话、复盘与评估引用的全部端点"),
      active: view === 'models',
      icon: <BrainIcon width={16} height={16} />,
      onClick: () => onView('models'),
    },
    {
      key: 'feedback',
      label: t("反馈"),
      title: t("问题反馈"),
      active: feedbackOpen,
      icon: <FeedbackIcon width={16} height={16} />,
      onClick: onOpenFeedback,
    },
  ]

  return (
    <aside className="sidebar">
      <div className="sidebar-top">
        {/* 品牌不在这里重复：标题栏已经有 Logo、PILOT 字样与工作区路径。 */}
        <div className="sidebar-actions">
          <button
            type="button"
            className="sidebar-primary"
            // 一个工作区也没有时，「新建任务」无处可建：同一个按钮改成
            // 「选择文件夹开始」，点了直接弹选目录，不用先想「工作区」是什么。
            // 有工作区时不传目标：顶部按钮是全局动作，落到默认工作区；
            // 「在这个工作区里新建」是下面每个分组的 ＋。
            onClick={() => (workspaces.length === 0 ? onPickWorkspace() : onNewSession())}
          >
            {workspaces.length === 0 ? (
              <FolderIcon width={15} height={15} />
            ) : (
              <PlusIcon width={15} height={15} />
            )}
            {workspaces.length === 0 ? t("选择文件夹开始") : t("新建任务")}</button>
          <button
            type="button"
            // 从前只有 36×36 的文件夹图标：尺寸太小、含义靠猜，而「文件放哪」
            // 就是普通用户最先要弄明白的事，所以带文字并加宽。
            className="sidebar-secondary"
            title={t("打开别的本地文件夹作为工作区")}
            aria-label={t("打开本地工作区")}
            onClick={onPickWorkspace}
          >
            <FolderIcon width={15} height={15} />
            <span>{t("打开文件夹")}</span>
          </button>
        </div>

        <label className="search-wrap">
          <SearchIcon width={15} height={15} className="search-icon" />
          <input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t("搜索会话、工作区或消息")}
            aria-label={t("搜索会话、工作区或消息")}
          />
        </label>

        <div className="filter-row">
          <SelectMenu
            className="filter-menu"
            value={activeProject}
            onChange={setProject}
            ariaLabel={t("按工作区筛选")}
            title={t("按工作区筛选")}
            options={[
              { value: '', label: t("全部工作区") },
              ...projectOptions.map((option) => ({
                value: option.path,
                label: `${option.name}${option.count > 0 ? ` (${option.count})` : ''}`,
              })),
            ]}
          />
          <button
            type="button"
            className={`filter-running${runningOnly ? ' is-active' : ''}`}
            onClick={() => setRunningOnly((value) => !value)}
            title={runningOnly ? t("显示全部会话") : t("只看执行中的会话")}
            aria-pressed={runningOnly}
          >
            <i className={`filter-running-dot${running > 0 ? ' live' : ''}`} />
            {running > 0 ? running : t("执行中")}
          </button>
        </div>

        {/*
         * 类别筛选单独占一行：上面那一行已经放了工作区下拉与「执行中」，
         * 侧栏 300px 再塞按钮会把工作区名挤成省略号。只在真的有专员会话时
         * 出现——没有专员时这一行全是废按钮。
         * 三档是互斥视图，所以按 tab 组织（选中项底下有指示条），不再是按钮组。
         */}
        {specialistIds.size > 0 ? (
          <div
            className="filter-kinds"
            role="tablist"
            aria-label={t("按类别筛选")}
            /* 既然按 tab 语义声明了，就得支持左右方向键：ARIA 的 tablist 约定
               方向键在当前这组 tab 之间移动并同时选中，Tab 键则是整组进出一次
               （roving tabindex 在下面的按钮上）。 */
            onKeyDown={(event) => {
              const next = nextSessionKind(kindNow, event.key)
              if (!next) return
              event.preventDefault()
              setKind(next)
              event.currentTarget
                .querySelectorAll<HTMLButtonElement>('[role="tab"]')
                [SESSION_KIND_TABS.indexOf(next)]?.focus()
            }}
          >
            {(
              [
                ['all', t("全部")],
                ['specialist', t("专员")],
                ['normal', t("标准")],
              ] as const
            ).map(([value, label]) => (
              <button
                key={value}
                type="button"
                role="tab"
                className={`filter-kind${kindNow === value ? ' is-active' : ''}`}
                onClick={() => setKind(value)}
                aria-selected={kindNow === value}
                tabIndex={kindNow === value ? 0 : -1}
                title={t("只看{name}会话", { name: label })}
              >
                {label}
              </button>
            ))}
          </div>
        ) : null}
      </div>

      <div className="session-list" ref={listRef} onScroll={trackScroll} onKeyDown={onSessionListKeyDown}>
        {query.trim().length >= 2 && (hits.length > 0 || searching) ? (
          <div className="search-hits">
            <div className="search-hits-head">
              <span>{t("消息命中")}</span>
              {searching ? (
                <i className="spinner tiny" />
              ) : (
                <span title={hits.length >= SEARCH_HIT_LIMIT ? t("只列出最近 {v1} 条，更多请在会话检索里查看", { v1: SEARCH_HIT_LIMIT }) : undefined}>
                  {hits.length >= SEARCH_HIT_LIMIT ? `${SEARCH_HIT_LIMIT}+` : hits.length}
                </span>
              )}
            </div>
            {hits.map((hit) => (
              <button
                type="button"
                className="search-hit"
                key={`${hit.sessionId}:${hit.messageId}`}
                title={`${hit.sessionTitle}\n${hit.workspacePath}`}
                onClick={() => onOpenSearchHit(hit)}
              >
                <span className="search-hit-title">
                  {hit.role === 'user' ? t("我") : 'Pilot'} ·{' '}
                  <Highlighted text={hit.sessionTitle} query={query} />
                </span>
                <span className="search-hit-snippet">
                  <Highlighted text={hit.snippet} query={query} />
                </span>
              </button>
            ))}
          </div>
        ) : null}
        {/* 手机端那条 unread-summary 的桌面版：跑完的会话不一定在首屏，所以顶上
            先给一句话，点一下就跳到最早那个待查看的会话。 */}
        {unreadSessions.length > 0 ? (
          <button
            type="button"
            className="unread-summary"
            title={t('跳到最早那个待查看的会话')}
            onClick={() => {
              const oldest = [...unreadSessions].sort((a, b) =>
                String(a.unreadAt).localeCompare(String(b.unreadAt)),
              )[0]
              if (oldest) onOpenUnreadSession(oldest)
            }}
          >
            <i className="unread-summary-dot" />
            <span className="unread-summary-text">{unreadSummaryText}</span>
          </button>
        ) : null}
        {/*
         * 判断用 groups 而不是 sessions：一个工作区就算还没有会话，也应该占一行
         * （它刚被添加、或会话被删光了）。按 sessions 判断会让整块直接退化成
         * 一句「还没有会话」，用户看到的就是「我加了 29 个工作区，列表里啥都没有」。
         */}
        {groups.length === 0 &&
        remoteHostsShown.length === 0 &&
        reversePeersShown.length === 0 ? (
          <div className="session-empty">
            {workspaces.length === 0
              ? t("还没有工作区。点击上方的文件夹按钮打开一个本地项目。")
              : runningOnly
                ? t("没有执行中的会话。")
                : query.trim()
                  ? t("没有匹配的会话。")
                  : t("还没有会话。点击「新建任务」开始。")}
          </div>
        ) : (
          <>
            <LocalSectionHead
              collapsed={localCollapsedNow}
              workspaces={groups.length}
              sessions={sessions.length}
              disabled={forceExpanded}
              onToggle={toggleLocalSection}
            />
            {localCollapsedNow
              ? null
              : groups.map((group) => {
            const isCollapsed = !forceExpanded && collapsed.has(group.key)
            const isCurrent = activeKey === group.key
            return (
              <div
                key={group.key}
                className={`session-group${isCollapsed ? ' collapsed' : ''}${isCurrent ? ' is-current' : ''}`}
              >
                <div
                  className="session-group-header"
                  onContextMenu={(event) => {
                    // 工作区栏上的右键：看它在磁盘哪里，或者把它从列表里移掉。
                    // 不弹系统菜单，也不再用底部的「打开目录」（已删）。
                    event.preventDefault()
                    setWorkspaceMenu({
                      x: event.clientX,
                      y: event.clientY,
                      path: group.path,
                      name: group.name,
                    })
                  }}
                >
                  <button
                    type="button"
                    className="session-group-head"
                    disabled={forceExpanded}
                    aria-expanded={!isCollapsed}
                    title={group.path}
                    onClick={() => toggleGroup(group.key)}
                  >
                    <ChevronDownIcon width={12} height={12} className="session-group-chevron" />
                    <span className="session-group-name">
                      <Highlighted text={group.name} query={query} />
                    </span>
                    {isCurrent ? <i className="session-group-active" title={t("当前工作区")} /> : null}
                    <span className="session-group-count">{group.sessions.length || ''}</span>
                  </button>
                  <button
                    type="button"
                    className="session-group-add"
                    title={t("在「{v1}」新建任务", { v1: group.name })}
                    aria-label={t("在「{v1}」新建任务", { v1: group.name })}
                    onClick={() => onNewSession(group.path)}
                  >
                    ＋
                  </button>
                </div>
                <div className="session-group-items">
                  {group.sessions.map((session) => (
                    <SessionRow
                      key={session.id}
                      session={session}
                      active={session.id === activeSession && view === 'chat'}
                      query={query}
                      dataSessionId={session.id}
                      onSelect={() => {
                        onSelectSession(session)
                        onView('chat')
                      }}
                      onDelete={() => onDeleteSession(session)}
                    />
                  ))}
                </div>
              </div>
            )
              })}
          </>
        )}

        {/* 远程执行机紧跟在本地工作区分组后面：它也是一组「会话」，
            只是执行位置在另一台电脑上，所以不另开一个面板。 */}
        {remoteHostsShown.length > 0 || reversePeersShown.length > 0 ? (
          <RemoteHostsGroup
            hosts={remoteHostsShown}
            reversePeers={reversePeersShown}
            sessions={remoteSessions}
            active={activeRemote}
            busyId={remoteBusyId}
            /* 远程机器不属于任何一个本地工作区，所以「只执行中 / 专员」这类筛选
               对它没有意义：远程段的会话不参与本地筛选。此时不该像本地组那样
               强制展开——那样会把段头和设备行的开关全部 disabled，用户点了没
               反应，也就收不起来。只在搜索时强制展开，让命中行可见。 */
            forceExpand={Boolean(query.trim())}
            query={query}
            onPair={onPairRemote}
            onConnect={onConnectRemote}
            onDisconnect={onDisconnectRemote}
            onRemove={onRemoveRemote}
            onSetReverse={onSetRemoteReverse}
            onOpenDesktop={onOpenRemoteDesktop}
            onSelectSession={onSelectRemoteSession}
            onDeleteSession={onDeleteRemoteSession}
          />
        ) : remoteHosts.length === 0 && !query.trim() && !activeProject ? (
          /* 一台都没配对时只留一行入口：这个功能不在设置里，得在列表里看得到。 */
          <div className="remote-add-row">
            <button type="button" className="remote-add" onClick={onPairRemote}>
              <PlugIcon width={13} height={13} />
              {t("接入远程电脑")}
            </button>
          </div>
        ) : null}
      </div>

      <div className="sidebar-footer">
        {footerNavOpen ? (
          <nav id="sidebar-footer-nav" className="footer-nav" aria-label={t("Pilot 资源")}>
            {/* 反馈弹框打开时把选中独占给「反馈」：view 还停在上一个页面上，
                不互斥的话底栏会同时亮两格（点击反馈后两个都选中）。 */}
            <FooterNav items={soleFooterActive(footerNav, feedbackOpen ? 'feedback' : null)} />
          </nav>
        ) : null}

        <div className="footer-links">
          <FooterNavFold open={footerNavOpen} onToggle={toggleFooterNav} />
          <span className="footer-version" title={`Pilot ${version ? `v${version}` : ''}`.trim()}>
            {version ? `v${version}` : t("版本未知")}
          </span>
          <button
            type="button"
            className={`link-btn update-trigger${updateOpen ? ' is-active' : ''}`}
            onClick={onOpenUpdate}
            aria-expanded={updateOpen}
            title={t("检查更新")}
          >
            {t("检查更新")}{update.status === 'available' || update.status === 'ready' ? (
              <i className="footer-update-dot" />
            ) : null}
          </button>
        </div>

        {updateOpen ? (
          <UpdatePanel
            update={update}
            running={running}
            onClose={onCloseUpdate}
            onCheckUpdate={onCheckUpdate}
            onDownloadUpdate={onDownloadUpdate}
            onInstallUpdate={onInstallUpdate}
            onInstallUpdateWhenIdle={onInstallUpdateWhenIdle}
            onCancelIdleInstall={onCancelIdleInstall}
          />
        ) : null}
      </div>

      {workspaceMenu ? (
        <WorkspaceContextMenu
          path={workspaceMenu.path}
          x={workspaceMenu.x}
          y={workspaceMenu.y}
          isDefault={
            Boolean(defaultWorkspacePath) &&
            workspaceKey(workspaceMenu.path) === workspaceKey(defaultWorkspacePath!)
          }
          onEditDefault={() => {
            setWorkspaceMenu(null)
            onOpenWorkspaceSettings()
          }}
          onReveal={() => {
            onRevealWorkspace(workspaceMenu.path)
            setWorkspaceMenu(null)
          }}
          onRemove={() => {
            // 先关菜单再执行：移除会弹确认框，菜单留在原地会盖住它。
            const target = workspaceMenu.path
            setWorkspaceMenu(null)
            void onRemoveWorkspace(target)
          }}
          onExport={
            onPackExportWorkspace
              ? () => {
                  const target = workspaceMenu.path
                  setWorkspaceMenu(null)
                  onPackExportWorkspace(target)
                }
              : undefined
          }
        />
      ) : null}
    </aside>
  )
}

/**
 * 工作区分组的右键菜单。
 *
 * 单独拿出来是为了能静态断言：侧栏本体要几十个 props 才能渲染，
 * 交互又藏在 useState 里，抽出来以后「有哪些项、哪个是不可逆的」才测得到。
 */
export function WorkspaceContextMenu({
  path,
  x,
  y,
  isDefault = false,
  onEditDefault,
  onReveal,
  onRemove,
  onExport,
}: {
  path: string
  x: number
  y: number
  /** 默认工作区：不给「移除」，只给「改默认工作区…」。 */
  isDefault?: boolean
  onEditDefault?: () => void
  onReveal: () => void
  onRemove: () => void
  /** 打开导出对话框（范围勾选 + 预估大小），不必先把这个工作区切过去。 */
  onExport?: () => void
}) {
  return (
    <div
      className="sidebar-context-menu"
      role="menu"
      style={{ left: x, top: y }}
      onPointerDown={(event) => event.stopPropagation()}
    >
      {/* 先告诉用户这是哪个目录的磁盘位置，再给动作：右击工作区时
          常想知道它在哪，不必先点开文件夹才看到路径。 */}
      <div className="sidebar-context-path" title={path}>
        {path}
      </div>
      <button
        type="button"
        role="menuitem"
        className="sidebar-context-item"
        onClick={onReveal}
      >
        <FolderIcon width={13} height={13} />
        {t("在文件夹中打开")}
      </button>
      {onExport ? (
        <button
          type="button"
          role="menuitem"
          className="sidebar-context-item"
          title={t("导出这个工作区（可勾选范围，含密钥）")}
          onClick={onExport}
        >
          <DownloadIcon width={13} height={13} />
          {t("导出工作区…")}
        </button>
      ) : null}
      {isDefault ? (
        // 默认工作区不给移除项：它是「新建任务」的落点，移掉之后下次开工
        // 就落回 Pilot 自己的目录。要换地方，只能改成别的工作区。
        <>
          <div className="sidebar-context-note">
            {t("默认工作区不能移除，只能改到别的工作区")}
          </div>
          <button
            type="button"
            role="menuitem"
            className="sidebar-context-item"
            onClick={() => onEditDefault?.()}
          >
            <FolderIcon width={13} height={13} />
            {t("改默认工作区…")}
          </button>
        </>
      ) : (
        <button
          type="button"
          role="menuitem"
          className="sidebar-context-item is-danger"
          title={t("只清掉 Pilot 里的会话、记忆与运行记录，不删磁盘文件夹")}
          onClick={onRemove}
        >
          <TrashIcon width={13} height={13} />
          {t("移除工作区")}
        </button>
      )}
    </div>
  )
}
