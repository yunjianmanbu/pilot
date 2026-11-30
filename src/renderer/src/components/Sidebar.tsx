import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode, UIEvent } from 'react'
import type {
  MessageSearchHit,
  Plan,
  RemoteHostView,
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
  FeedbackIcon,
  FilesIcon,
  FolderIcon,
  GlobeIcon,
  LayersIcon,
  LinkIcon,
  ListCheckIcon,
  PauseIcon,
  PlusIcon,
  PlugIcon,
  ProfileIcon,
  SearchIcon,
  SettingsIcon,
  TodoIcon,
  TrashIcon,
  WrenchIcon,
} from '../icons'
import { formatElapsedSince, formatRelative, type MainView } from '../ui'
import { RemoteHostsGroup } from './RemoteHostsGroup'
import { SelectMenu } from './SelectMenu'
import { UpdatePanel } from './UpdatePanel'
import { t } from '../i18n'
import { Highlighted, excerptAround } from '../search-highlight'

const COLLAPSED_KEY = 'pilot.collapsed-projects.v1'
const SORT_KEY = 'pilot.session-sort.v1'
/** 左下角按钮网格的展开态；默认展开，只有用户明确收起过才写 closed。 */
export const FOOTER_NAV_OPEN_KEY = 'pilot.footer-nav-open.v1'

type SortMode = 'updated' | 'created'

interface SessionGroup {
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
  onNewSession: (workspacePath?: string) => void
  onSelectSession: (session: SessionSummary) => void
  onDeleteSession: (session: SessionSummary) => void
  onOpenSearchHit: (hit: MessageSearchHit) => void
  onView: (view: MainView) => void
  onOpenFeedback: () => void
  onOpenUpdate: () => void
  onCloseUpdate: () => void
  onCheckUpdate: () => void
  onDownloadUpdate: () => void
  onInstallUpdate: () => void
  onRevealWorkspace: (path: string) => void
  memoryCount: number
  /** 所有会话里还没发送的待办总数，显示在左下角「待办」按钮上。 */
  todoCount: number
  /** 所有会话里启用中的定时任务总数，显示在左下角「定时」按钮上。 */
  scheduledCount: number
  /** 已配对的远程执行机（A 端视角），每台在列表里占一个工作区组。 */
  remoteHosts: RemoteHostView[]
  /** 每台远程机器上的会话；未连接或还没拉到就是空数组。 */
  remoteSessions: Record<string, SessionSummary[]>
  /** 当前正在看的远程会话，用来高亮组与行。 */
  activeRemote: { hostId: string; sessionId: string } | null
  /** 正在连接/断开/移除的那台机器，组头按钮据此置灰。 */
  remoteBusyId: string | null
  onPairRemote: () => void
  onConnectRemote: (hostId: string) => void
  onDisconnectRemote: (hostId: string) => void
  onRemoveRemote: (host: RemoteHostView) => void
  onSelectRemoteSession: (hostId: string, session: SessionSummary) => void
}

function pathKey(path: string): string {
  return path.trim().replace(/[\\/]+/g, '/').replace(/\/+$/, '').toLowerCase()
}

function projectName(path: string): string {
  const parts = path.trim().replace(/[\\/]+$/, '').split(/[\\/]/)
  return parts[parts.length - 1] || path
}

/**
 * 会话行里只有标题和工作区路径参与过滤，而路径平时不显示。
 *
 * 按路径搜到一条会话时，这一行会一个字都不高亮，看着像搜错了；命中路径时把
 * 摘要补在时间前面。标题已命中就不再重复（分组头也会自己高亮工作区名）。
 */
function sessionPathHit(title: string, workspacePath: string, needle: string): string | null {
  if (!needle) return null
  if (title.toLowerCase().includes(needle)) return null
  if (!workspacePath.toLowerCase().includes(needle)) return null
  return excerptAround(workspacePath, needle, 44)
}

function stamp(iso: string): number {
  const value = new Date(iso).getTime()
  return Number.isNaN(value) ? 0 : value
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

function readSort(): SortMode {
  return window.localStorage.getItem(SORT_KEY) === 'created' ? 'created' : 'updated'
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
 * Plan progress inside a session row: step numbers only, no item text, with the
 * digit's colour carrying the state (green done, amber running, grey untouched).
 * The full plan stays in the chat panel; this row only answers "is this task's
 * plan moving?" without repeating it.
 */
const PLAN_MARKS_LIMIT = 5
/** 超过上限时实际画几个点：当前步为中心最多 3 个，窄侧栏也放得下。 */
const PLAN_MARKS_WINDOW = 3
export function PlanMarks({ plan, running }: { plan: Plan; running: boolean }) {
  const total = plan.items.length
  if (total === 0) return null
  const done = plan.items.filter((item) => item.status === 'done').length
  const label = t("计划 {v1}/{v2} 完成", { v1: done, v2: total })
  // 执行完就不再报步骤序号（移动端也是这样）：只留完成数；
  // 还在跑时才把每一步画成彩色圆点，当前步呼吸。
  const activeIndex = plan.items.findIndex((item) => item.status === 'in_progress')
  // 步骤多的计划不再从头铺一排点位：窄侧栏放不下，整排会被 overflow 裁掉，
  // 而用户最想看的「现在跑到第几步」往往正好落在被裁的那侧。超过上限时
  // 改成以当前步为中心的滑动窗口（最多 3 个点），两侧用 +N 折叠，
  // 当前步永远在窗口里，不会被裁掉。
  if (running && total > PLAN_MARKS_LIMIT) {
    const current = activeIndex >= 0 ? activeIndex : Math.min(done, total - 1)
    const start = Math.min(
      Math.max(current - Math.floor(PLAN_MARKS_WINDOW / 2), 0),
      Math.max(total - PLAN_MARKS_WINDOW, 0)
    )
    const windowItems = plan.items.slice(start, start + PLAN_MARKS_WINDOW)
    return (
      <span className="session-plan" role="img" aria-label={label} title={label}>
        {start > 0 ? <i className="session-plan-more">+{start}</i> : null}
        {windowItems.map((item, offset) => {
          const index = start + offset
          const state =
            item.status === 'done'
              ? 'done'
              : item.status === 'in_progress' || index === current
                ? 'active'
                : 'pending'
          return (
            <i
              key={item.id}
              className={`session-plan-dot is-${state}${index === current ? ' is-current' : ''}`}
            >
              {index + 1}
            </i>
          )
        })}
        {start + windowItems.length < total ? (
          <i className="session-plan-more">+{total - start - windowItems.length}</i>
        ) : null}
        <b className="session-plan-count">
          {done}/{total}
        </b>
      </span>
    )
  }
  return (
    <span className="session-plan" role="img" aria-label={label} title={label}>
      {running
        ? plan.items.map((item, index) => {
            const state =
              item.status === 'done'
                ? 'done'
                : item.status === 'in_progress'
                  ? 'active'
                  : 'pending'
            return (
              <i key={item.id} className={`session-plan-dot is-${state}`}>
                {index + 1}
              </i>
            )
          })
        : null}
      <b className="session-plan-count">
        {done}/{total}
      </b>
    </span>
  )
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
 */
export function FooterNav({ items }: { items: FooterNavItem[] }) {
  return (
    <>
      {items.map((item) => (
        <button
          key={item.key}
          type="button"
          className={`footer-nav-item${item.active ? ' is-active' : ''}`}
          title={item.title}
          onClick={item.onClick}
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
  onRevealWorkspace,
  memoryCount,
  todoCount,
  scheduledCount,
  remoteHosts,
  remoteSessions,
  activeRemote,
  remoteBusyId,
  onPairRemote,
  onConnectRemote,
  onDisconnectRemote,
  onRemoveRemote,
  onSelectRemoteSession,
}: SidebarProps) {
  const [query, setQuery] = useState('')
  const [project, setProject] = useState('')
  const [sort, setSort] = useState<SortMode>(readSort)
  const [collapsed, setCollapsed] = useState<Set<string>>(readCollapsed)
  const [runningOnly, setRunningOnly] = useState(false)
  const [hits, setHits] = useState<MessageSearchHit[]>([])
  const [searching, setSearching] = useState(false)
  /** 整块底部菜单的展开态：收起后只剩版本行，把高度还给会话列表。 */
  const [footerNavOpen, setFooterNavOpen] = useState(readFooterNavOpen)
  /** 工作区栏的右键菜单：只给「在文件夹中打开」一项，所以就地存坐标与路径。 */
  const [workspaceMenu, setWorkspaceMenu] = useState<{
    x: number
    y: number
    path: string
  } | null>(null)
  const searchSeq = useRef(0)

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
        .searchMessages(needle, 24)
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
      const key = pathKey(session.workspacePath)
      const existing = map.get(key)
      if (existing) {
        existing.count += 1
        continue
      }
      map.set(key, {
        path: session.workspacePath,
        name: workspaceByKey.get(key)?.name ?? projectName(session.workspacePath),
        count: 1,
      })
    }
    for (const workspace of workspaces) {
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
  const forceExpanded = Boolean(query.trim() || activeProject)
  // 渲染期要用同一个归一化后的查询词：过滤在 groups 的 useMemo 里做，行内高亮
  // 和「这一行为什么被留下」的判断要跟它一致。
  const searchNeedle = query.trim().toLowerCase()

  const groups = useMemo(() => {
    const needle = query.trim().toLowerCase()
    const projectKey = activeProject ? pathKey(activeProject) : ''
    const filtered = sessions.filter((session) => {
      if (projectKey && pathKey(session.workspacePath) !== projectKey) return false
      if (runningOnly && !session.running) return false
      if (!needle) return true
      const workspace = workspaceByKey.get(pathKey(session.workspacePath))
      return [session.title, workspace?.name, workspace?.path, session.workspacePath]
        .filter(Boolean)
        .join('\n')
        .toLowerCase()
        .includes(needle)
    })
    const sorted = [...filtered].sort((a, b) =>
      sort === 'created'
        ? stamp(b.createdAt) - stamp(a.createdAt)
        : stamp(b.updatedAt) - stamp(a.updatedAt),
    )
    const map = new Map<string, SessionGroup>()
    for (const session of sorted) {
      const key = pathKey(session.workspacePath)
      let group = map.get(key)
      if (!group) {
        group = {
          key,
          path: session.workspacePath,
          name: workspaceByKey.get(key)?.name ?? projectName(session.workspacePath),
          sessions: [],
          latest: 0,
        }
        map.set(key, group)
      }
      group.sessions.push(session)
      group.latest = Math.max(
        group.latest,
        stamp(sort === 'created' ? session.createdAt : session.updatedAt),
      )
    }
    return [...map.values()].sort(
      (a, b) => b.latest - a.latest || a.name.localeCompare(b.name, 'zh-CN'),
    )
  }, [activeProject, query, runningOnly, sessions, sort, workspaceByKey])

  /**
   * 远程机器不属于某一个本地工作区（对方可能开着好几个），所以按工作区筛选时
   * 整组隐藏；搜索时只按机器名匹配，不拿它去比对本地会话标题。
   */
  const remoteHostsShown = useMemo(() => {
    if (activeProject) return []
    const needle = query.trim().toLowerCase()
    if (!needle) return remoteHosts
    return remoteHosts.filter((host) => host.deviceName.toLowerCase().includes(needle))
  }, [activeProject, query, remoteHosts])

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

  const changeSort = (value: SortMode) => {
    setSort(value)
    try {
      window.localStorage.setItem(SORT_KEY, value)
    } catch {
      // Keep the in-memory sort even when storage is unavailable.
    }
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
      key: 'memory',
      label: t("记忆"),
      title: t("项目记忆"),
      active: view === 'memory',
      badge: memoryCount,
      icon: <BookmarkIcon width={16} height={16} />,
      onClick: () => onView('memory'),
    },
    {
      key: 'user-profile',
      label: t("画像"),
      title: t("用户画像：跟着人走的长期偏好，换工作区也保留"),
      active: view === 'user-profile',
      icon: <ProfileIcon width={16} height={16} />,
      onClick: () => onView('user-profile'),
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
      title: t("技能：这个工作区里可复用的多步流程，点开可看全文或指定这次用哪一条"),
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
      key: 'models',
      label: t("模型"),
      title: t("模型：会话、复盘与评估引用的全部端点"),
      active: view === 'models',
      icon: <BrainIcon width={16} height={16} />,
      onClick: () => onView('models'),
    },
    {
      key: 'preferences',
      label: t("偏好"),
      title: t("偏好：外观与界面语言"),
      active: view === 'preferences',
      icon: <SettingsIcon width={16} height={16} />,
      onClick: () => onView('preferences'),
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
            onClick={() => onNewSession(activeProject || undefined)}
          >
            <PlusIcon width={15} height={15} />
            {t("新建任务")}</button>
          <button
            type="button"
            className="sidebar-icon-btn"
            title={t("打开本地工作区")}
            aria-label={t("打开本地工作区")}
            onClick={onPickWorkspace}
          >
            <FolderIcon width={16} height={16} />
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
          <SelectMenu
            className="filter-menu filter-menu-sort"
            value={sort}
            onChange={(value) => changeSort(value === 'created' ? 'created' : 'updated')}
            ariaLabel={t("会话排序")}
            title={t("会话排序")}
            align="end"
            options={[
              { value: 'updated', label: t("最近活动") },
              { value: 'created', label: t("创建时间") },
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
      </div>

      <div className="session-list" ref={listRef} onScroll={trackScroll}>
        {query.trim().length >= 2 && (hits.length > 0 || searching) ? (
          <div className="search-hits">
            <div className="search-hits-head">
              <span>{t("消息命中")}</span>
              {searching ? <i className="spinner tiny" /> : <span>{hits.length}</span>}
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
        {sessions.length === 0 ? (
          remoteHosts.length === 0 ? (
            <div className="session-empty">
              {workspaces.length === 0
                ? t("还没有工作区。点击上方的文件夹按钮打开一个本地项目。")
                : t("还没有会话。点击「新建任务」开始。")}
            </div>
          ) : null
        ) : groups.length === 0 ? (
          <div className="session-empty">{t("没有匹配的会话。")}</div>
        ) : (
          groups.map((group) => {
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
                    // 工作区栏上的右键：只想看它在磁盘哪里，所以只给一项，
                    // 不弹系统菜单，也不再用底部的「打开目录」（已删）。
                    event.preventDefault()
                    setWorkspaceMenu({ x: event.clientX, y: event.clientY, path: group.path })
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
                    <span className="session-group-count">{group.sessions.length}</span>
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
                  {group.sessions.map((session) => {
                    const pathHit = sessionPathHit(
                      session.title,
                      session.workspacePath,
                      searchNeedle,
                    )
                    return (
                    <div
                      key={session.id}
                      className={`session-item${
                        session.id === activeSession && view === 'chat' ? ' is-active' : ''
                      }`}
                    >
                      <button
                        type="button"
                        className="session-main"
                        title={`${session.title}\n${session.workspacePath}`}
                        onClick={() => {
                          onSelectSession(session)
                          onView('chat')
                        }}
                      >
                        <span className="session-title">
                          <span className="session-title-text">
                            {session.title ? (
                              <Highlighted text={session.title} query={query} />
                            ) : (
                              t("未命名会话")
                            )}
                          </span>
                          {session.kind === 'review' ? (
                            <span className="session-badge review" title={t("只读复盘评估")}>
                              {t("复盘")}</span>
                          ) : null}
                          {session.running ? <i className="run-dot" title={t("正在执行")} /> : null}
                          {session.paused ? (
                            <span className="session-badge paused" title={t("任务已暂停，可继续")}>
                              <PauseIcon width={9} height={9} />
                              {t("暂停")}</span>
                          ) : null}
                        </span>
                        {session.running && session.runInstruction ? (
                          <span className="session-instruction" title={session.runInstruction}>
                            {session.runInstruction}
                          </span>
                        ) : null}
                        <span className="session-meta">
                          {pathHit ? (
                            <>
                              <span className="session-path-hit" title={session.workspacePath}>
                                <Highlighted text={pathHit} query={query} />
                              </span>
                              <span className="session-sep">·</span>
                            </>
                          ) : null}
                          <span className="session-time">
                            {session.running && session.runStartedAt
                              ? t("已运行 {v1}", { v1: formatElapsedSince(session.runStartedAt) })
                              : formatRelative(session.updatedAt)}
                          </span>
                          {session.plan && session.plan.items.length > 0 ? (
                            <>
                              <span className="session-sep">·</span>
                              <PlanMarks plan={session.plan} running={session.running} />
                            </>
                          ) : null}
                          {session.todoCount > 0 || session.queueCount > 0 ? (
                            <span className="session-meta-tail">
                              {session.todoCount > 0 ? (
                                <span className="session-todo">
                                  <ListCheckIcon width={10} height={10} />
                                  {session.todoCount}
                                </span>
                              ) : null}
                              {session.queueCount > 0 ? (
                                <span className="session-queue">
                                  {t("排队")}{session.queueCount}
                                </span>
                              ) : null}
                            </span>
                          ) : null}
                        </span>
                      </button>
                      <button
                        type="button"
                        className="session-delete"
                        title={t("删除会话")}
                        aria-label={t("删除会话「{v1}」", { v1: session.title })}
                        onClick={() => onDeleteSession(session)}
                      >
                        <TrashIcon width={13} height={13} />
                      </button>
                    </div>
                    )
                  })}
                </div>
              </div>
            )
          })
        )}

        {/* 远程执行机紧跟在本地工作区分组后面：它也是一组「会话」，
            只是执行位置在另一台电脑上，所以不另开一个面板。 */}
        {remoteHostsShown.length > 0 ? (
          <RemoteHostsGroup
            hosts={remoteHostsShown}
            sessions={remoteSessions}
            active={activeRemote}
            busyId={remoteBusyId}
            forceExpand={forceExpanded}
            query={query}
            onPair={onPairRemote}
            onConnect={onConnectRemote}
            onDisconnect={onDisconnectRemote}
            onRemove={onRemoveRemote}
            onSelectSession={onSelectRemoteSession}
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
            <FooterNav items={footerNav} />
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
          />
        ) : null}
      </div>

      {workspaceMenu ? (
        <div
          className="sidebar-context-menu"
          role="menu"
          style={{ left: workspaceMenu.x, top: workspaceMenu.y }}
          onPointerDown={(event) => event.stopPropagation()}
        >
          {/* 先告诉用户这是哪个目录的磁盘位置，再给动作：右击工作区时
              常想知道它在哪，不必先点开文件夹才看到路径。 */}
          <div className="sidebar-context-path" title={workspaceMenu.path}>
            {workspaceMenu.path}
          </div>
          <button
            type="button"
            role="menuitem"
            className="sidebar-context-item"
            onClick={() => {
              onRevealWorkspace(workspaceMenu.path)
              setWorkspaceMenu(null)
            }}
          >
            <FolderIcon width={13} height={13} />
            {t("在文件夹中打开")}
          </button>
        </div>
      ) : null}
    </aside>
  )
}
