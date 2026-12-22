import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { dirOfRelative } from '../inline-path'
import { SESSION_LINK_LIMIT } from '../../../shared/session-links'
import { FavoriteToggle } from './FavoriteToggle'
import type { BrowserAccountView } from '../../../shared/browser-accounts'
import type {
  DynamicToolInfo,
  FileNode,
  FilePreview,
  KnowledgePair,
  MemoryEntry,
  Session,
  SessionArtifact,
  SessionLink,
  SessionSummary,
  ToolCatalogEntry,
  ToolRisk,
  WorkspaceSummary,
} from '../../../shared/types'
import {
  describeLink,
  excerpt,
  filterFavoriteSessions,
  queryPairs,
  readResourcesExpanded,
  RESOURCE_TABS,
  sessionMemories,
  systemFolderTarget,
  workspaceLabel,
  writeResourcesExpanded,
  type ResourceTab,
} from '../session-resources'
import {
  clearAccountsSnapshot,
  clearSessionResources,
  invalidateSessionResources,
  readSessionResources,
  writeSessionResources,
} from '../session-resources-cache'
import {
  invalidateResourceLoads,
  loadSessionResource,
  nextKnowledgeLimit,
  RESOURCE_PAIR_MAX,
} from '../session-resources-load'
import { Highlighted, excerptAround } from '../search-highlight'
import {
  ArrowUpRightIcon,
  BookmarkIcon,
  ChevronDownIcon,
  ChevronIcon,
  CollapseIcon,
  CopyIcon,
  ExpandIcon,
  FileIcon,
  FilesIcon,
  FolderIcon,
  HistoryIcon,
  LinkIcon,
  PopoutIcon,
  RefreshIcon,
  SearchIcon,
  StarIcon,
  TrashIcon,
  UsersIcon,
  WrenchIcon,
  XIcon,
} from '../icons'
import { copyText } from '../clipboard'
import { memoryCategoryOf } from '../../../shared/memory'
import { MEMORY_CATEGORY_LABELS } from './MemoryPanel'
import { FilePreviewBody } from './FilePreviewBody'
import { Markdown } from './Markdown'
import { formatNumber, formatRelative } from '../ui'
import { t, getLocale } from '../i18n'
import { useEscapeClose } from './useEscapeClose'
import {
  SessionAccountsList,
  SessionAccountsPreview,
  useSessionAccounts,
} from './SessionAccountsResource'



function formatBytes(size?: number): string {
  if (size === undefined) return ''
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(size < 10_240 ? 1 : 0)} KB`
  return `${(size / (1024 * 1024)).toFixed(1)} MB`
}

/**
 * 分类标签一律两个字：抽屉宽 min(920px, 100vw - 56px)，八类各自带图标和数量，
 * 五个字的「新增/修改文件」加七个计数器就顶到容器外、最后一个标签被截断。
 * 完整说法留在 title 与 aria-label 里，鼠标悬停仍能读到「会话记录」这种全名。
 */
function tabLabel(tab: ResourceTab): string {
  if (tab === 'links') return t('链接')
  if (tab === 'tools') return t('工具')
  if (tab === 'knowledge') return t('记录')
  if (tab === 'memory') return t('记忆')
  if (tab === 'artifacts') return t('改动')
  if (tab === 'accounts') return t('账号')
  if (tab === 'favorites') return t('收藏')
  return t('文件')
}

/** 短标签的完整说法，只用于 title 与读屏，不出现在标签行里。 */
function tabTitle(tab: ResourceTab): string {
  if (tab === 'links') return t('相关链接')
  if (tab === 'tools') return t('可用工具')
  if (tab === 'knowledge') return t('会话记录')
  if (tab === 'memory') return t('会话记忆')
  if (tab === 'artifacts') return t('新增/修改文件')
  if (tab === 'accounts') return t('会话账号')
  if (tab === 'favorites') return t('会话收藏')
  return t('工作区文件')
}

function tabIcon(tab: ResourceTab, size = 13): ReactNode {
  if (tab === 'links') return <LinkIcon width={size} height={size} />
  if (tab === 'tools') return <WrenchIcon width={size} height={size} />
  if (tab === 'knowledge') return <HistoryIcon width={size} height={size} />
  if (tab === 'memory') return <BookmarkIcon width={size} height={size} />
  if (tab === 'artifacts') return <FileIcon width={size} height={size} />
  if (tab === 'accounts') return <UsersIcon width={size} height={size} />
  if (tab === 'favorites') return <StarIcon width={size} height={size} />
  return <FilesIcon width={size} height={size} />
}

export function toolSourceLabel(tool: ToolCatalogEntry): string {
  if (tool.source === 'builtin') return t('内置')
  if (tool.source === 'control') return t('控制')
  if (tool.source === 'mcp') return tool.server ? `MCP · ${tool.server}` : 'MCP'
  if (tool.source === 'plugin') return tool.pluginName ? `${t('插件')} · ${tool.pluginName}` : t('插件')
  return t('自写')
}

/**
 * 工具说明：中文界面用清单里的中文说明，英文界面与没有中文的条目用原文。
 * 自写工具只有 Agent 写的一句说明，照样显示，不留空。
 */
function toolDescription(tool: ToolCatalogEntry): string {
  if (getLocale() === 'en') return tool.description
  return tool.descriptionZh || tool.description
}

/**
 * 风险档位在数据里是 read/write/exec/control；界面统一说人话，原始值留在
 * title 里，排查问题时仍能与运行记录中的 risk 对上。
 */
function toolRiskLabel(risk: ToolRisk): string {
  if (risk === 'write') return t('写文件')
  if (risk === 'exec') return t('运行命令')
  if (risk === 'control') return t('控制设备')
  return t('只读')
}

/**
 * A file preview with its header: the workspace tab and the artifacts tab show
 * the same thing, so back, copy path, reveal and open-in-window live here once.
 */
export function FilePreviewPane({
  preview,
  workspace,
  onBack,
  onNotice,
  extraMeta,
  onOpenChanges,
}: {
  preview: FilePreview
  workspace: WorkspaceSummary | null
  onBack: () => void
  onNotice: (message: string) => void
  /** Extra facts shown in the meta row, e.g. which tool wrote this file. */
  extraMeta?: ReactNode
  /** Artifacts only: jump to the diff view for the same file. */
  onOpenChanges?: () => void
}) {
  return (
    <div className="file-preview">
      <div className="preview-head">
        <button type="button" className="icon-text-button" onClick={onBack}>
          <ChevronIcon width={14} height={14} className="rotate-180" />
          {t('返回')}
        </button>
        <span className="preview-name" title={preview.path}>
          {preview.path}
        </span>
        <button
          type="button"
          className="icon-button"
          title={t('复制相对路径')}
          onClick={() => {
            void copyText(preview.path)
            onNotice?.(t('已复制路径'))
          }}
        >
          <CopyIcon width={14} height={14} />
        </button>
        {workspace ? (
          <FavoriteToggle workspace={workspace.path} path={preview.path} onNotice={onNotice} />
        ) : null}
      </div>
      <div className="preview-meta">
        <span>{preview.language}</span>
        <span>{formatBytes(preview.size)}</span>
        {preview.truncated ? <span className="preview-truncated">{t('已截断')}</span> : null}
        {extraMeta}
        {onOpenChanges ? (
          <button
            type="button"
            className="icon-text-button"
            onClick={onOpenChanges}
            title={t('变更审阅：比较并撤销本次会话修改的文件')}
          >
            {t('看差异')}
          </button>
        ) : null}
        {workspace ? (
          <>
            <button
              type="button"
              className="icon-text-button"
              onClick={() => {
                // 服务器模式没有本地文件管理器，浏览器里会被拒绝；这里只是不让它变成未处理的拒绝。
                void window.pilot.revealFile(workspace.path, preview.path).catch(() => undefined)
              }}
            >
              {t('在文件夹中显示')}
            </button>
            {/* 放进独立窗口的入口只在预览工具栏里留一个（「新窗口」）：两处都调
                `openDocument`，同一功能放两个按钮只会让用户在两个名字之间猜。 */}
          </>
        ) : null}
      </div>
      <FilePreviewBody
        preview={preview}
        onNotice={onNotice}
        {...(workspace ? { workspacePath: workspace.path } : {})}
        {...(workspace
          ? {
              onOpenWindow: () => {
                void window.pilot.openDocument(workspace.path, preview.path)
              },
              onOpenExternal: () => {
                // 服务器模式打开的是服务器那台机器的应用；失败就当没这个按钮。
                void window.pilot.openFile(workspace.path, preview.path).catch(() => undefined)
              },
            }
          : {})}
      />
    </div>
  )
}

/**
 * One drawer for everything a session produced or referenced: the workspace
 * tree, the links its transcript mentions, the tools a run could use, the
 * session knowledge pairs and the files the agent wrote. Every list previews on
 * the right, so the sidebar, the top bar and the session menu no longer need a
 * separate drawer each.
 */
export function SessionResourcesPanel({
  workspace,
  session,
  tab,
  onTabChange,
  artifactSeed,
  fileSeed,
  onOpenMessage,
  onOpenChanges,
  memory = [],
  onAddMemory,
  onDeleteMemory,
  onOpenMemoryPanel,
  onOpenAccounts,
  onOpenSession,
  onFavoriteChange,
  onClose,
  onError,
  onNotice,
}: {
  workspace: WorkspaceSummary | null
  session: Session | null
  tab: ResourceTab
  onTabChange: (tab: ResourceTab) => void
  /**
   * 正文里点中的本机路径（工作区相对）。`key` 让同一路径再点一次也重新落位。
   */
  fileSeed?: { path: string; key: number } | null
  /** A file named by an answer's change bar; `key` makes repeats distinct. */
  artifactSeed?: { path: string; key: number } | null
  /** Jump back to the message a link or a knowledge pair came from. */
  onOpenMessage?: (sessionId: string, messageId: string) => void
  /** Artifacts tab: open the diff view for the files this session changed. */
  onOpenChanges?: () => void
  /** Workspace project memory; the memory tab narrows it down to this session. */
  memory?: MemoryEntry[]
  onAddMemory?: (content: string) => Promise<void>
  onDeleteMemory?: (memoryId: string) => Promise<void>
  /** Open the full workspace memory page from the empty state. */
  onOpenMemoryPanel?: () => void
  /** Jump to the accounts page ("登录一次，后面都在对话里用”). */
  onOpenAccounts?: () => void
  /** 收藏 tab：打开另一条会话（可能是别的项目里的会话）。 */
  onOpenSession?: (sessionId: string, workspacePath: string) => void
  /** 收藏状态变了，让外壳同步侧栏与当前会话对象。 */
  onFavoriteChange?: (sessionId: string, favorite: boolean) => void
  onClose: () => void
  onError: (message: string) => void
  onNotice: (message: string) => void
}) {
  const [cwd, setCwd] = useState('.')
  const [nodes, setNodes] = useState<FileNode[]>([])
  const [filesLoading, setFilesLoading] = useState(false)
  const [filePreview, setFilePreview] = useState<FilePreview | null>(null)

  const [links, setLinks] = useState<SessionLink[] | null>(null)
  const [activeUrl, setActiveUrl] = useState<string | null>(null)

  const [tools, setTools] = useState<ToolCatalogEntry[] | null>(null)
  const [activeTool, setActiveTool] = useState<string | null>(null)
  // Dynamic tools carry the approval and run statistics the catalog omits;
  // enable/disable, promote and delete act on these records.
  const [dynamicTools, setDynamicTools] = useState<DynamicToolInfo[] | null>(null)
  const [toolBusy, setToolBusy] = useState('')

  const [pairs, setPairs] = useState<KnowledgePair[] | null>(null)
  const [pairTotal, setPairTotal] = useState(0)
  const [activePairKey, setActivePairKey] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  // 「记录」默认只取最近 RESOURCE_PAIR_LIMIT 轮；更早的轮次点「再加载 N 轮」继续取。
  const [pairLoadingMore, setPairLoadingMore] = useState(false)
  // 搜索要在全量轮次上匹配（早期轮次不在默认加载的最近 60 轮里），
  // 因此交给主进程搜；null = 正在搜。
  const [searchPairs, setSearchPairs] = useState<KnowledgePair[] | null>(null)
  const [searchTotal, setSearchTotal] = useState(0)
  const searchSeq = useRef(0)
  // 切会话 / 刷新时递增，把在飞的「再加载」结果作废。
  const pairEpoch = useRef(0)

  const [artifacts, setArtifacts] = useState<SessionArtifact[] | null>(null)
  const [artifactPreview, setArtifactPreview] = useState<FilePreview | null>(null)

  // 收藏是唯一跨会话的一类资源：列表来自主进程汇总（全部工作区），
  // 因此不复用按会话缓存的 `loadSessionResource`。
  const [favoriteSessions, setFavoriteSessions] = useState<SessionSummary[] | null>(null)
  const [activeFavoriteId, setActiveFavoriteId] = useState<string | null>(null)
  const [favoriteBusy, setFavoriteBusy] = useState(false)
  const [activeMemoryId, setActiveMemoryId] = useState<string | null>(null)
  const [memoryBusy, setMemoryBusy] = useState<string | null>(null)

  const [previewLoading, setPreviewLoading] = useState(false)
  const [refreshKey, setRefreshKey] = useState(0)
  // 工具清单单独一版计数器：`tools.changed` 只该重拉工具两类，
  // 不该把已经算好的链接、会话记录、产出文件一起丢掉。
  const [toolsTick, setToolsTick] = useState(0)
  // 账号页只记「选中哪一个”，不存账号本身：账号库才是唯一真相，
  // 否则账号页解了绑定，这里还会展示一个已经不属于本会话的号。
  const [activeAccountId, setActiveAccountId] = useState<string | null>(null)
  // 抽屉默认宽 920px；展开后铺满整个界面宽度，代码和表格才有足够宽度。
  // 选择记在 localStorage：关掉抽屉再打开时保持用户上次选的那档宽度。
  const [expanded, setExpanded] = useState(() => readResourcesExpanded())
  const applyExpanded = useCallback((next: boolean) => {
    setExpanded(next)
    writeResourcesExpanded(next)
  }, [])
  const toggleExpanded = useCallback(() => applyExpanded(!expanded), [applyExpanded, expanded])
  const filesSeq = useRef(0)

  const sessionId = session?.id ?? null
  const workspacePath = workspace?.path ?? null
  // 快照按会话版本失效：抽屉关掉再打开只要这个值没变，就不重算。
  const sessionUpdatedAt = session?.updatedAt ?? ''
  // 但跑着的会话每存一条消息就会刷新 `updatedAt`：拿它直接驱动重拉，等于每条消息
  // 都把链接、会话记录、产出文件全量解析一遍。运行中只拉一次（打开那一刻），
  // 这一轮结束（`running` 变 false）再按最终版本重拉。
  const sessionRunning = session?.running ?? false
  const resourceVersion = sessionRunning ? '' : sessionUpdatedAt

  const refresh = useCallback(() => {
    setFilePreview(null)
    setArtifactPreview(null)
    setLinks(null)
    setTools(null)
    setDynamicTools(null)
    setPairs(null)
    setArtifacts(null)
    // 刷新前发出的「再加载」请求回来时不能把旧轮次写回来。
    pairEpoch.current += 1
    // 缓存也要一起作废，否则重拉前会被旧快照顶回去；在飞的请求同样作废，
    // 否则它回来时写回的还是刷新前那份。
    clearSessionResources(sessionId)
    clearAccountsSnapshot()
    invalidateResourceLoads()
    setRefreshKey((value) => value + 1)
  }, [sessionId])
  // 切会话时在绘制前就把数字换成新会话的那一份：命中缓存就直接显示（来回切换不重算），
  // 没命中才留空等下面的 effect 拉。`updatedAt` 变化不动这里——那时旧数字还能用，
  // 清一下再填会看得见的闪，交给后台重拉覆盖。
  const lastSessionId = useRef<string | null>(null)
  useLayoutEffect(() => {
    if (lastSessionId.current === sessionId) return
    lastSessionId.current = sessionId
    pairEpoch.current += 1
    const cached = readSessionResources(sessionId, resourceVersion)
    setLinks(cached?.links ?? null)
    setTools(cached?.tools ?? null)
    setDynamicTools(cached?.dynamicTools ?? null)
    setPairs(cached?.knowledge?.pairs ?? null)
    setPairTotal(cached?.knowledge?.total ?? 0)
    setArtifacts(cached?.artifacts ?? null)
    setFilePreview(null)
    setArtifactPreview(null)
  }, [sessionId, resourceVersion])

  // 展开态下 Esc 先收回 920px 抽屉，再按一次才关闭面板：全屏宽度时
  // 一下 Esc 就把整个面板关掉太容易丢上下文。收回同样计入偏好。
  useEscapeClose(expanded ? () => applyExpanded(false) : onClose)

  // Workspace files load only while that tab is open, one directory at a time.
  useEffect(() => {
    if (tab !== 'files' || !workspacePath) return
    const seq = ++filesSeq.current
    setFilesLoading(true)
    window.pilot
      .listFiles(workspacePath, cwd)
      .then((entries) => {
        if (seq !== filesSeq.current) return
        setNodes(
          [...entries].sort((left, right) => {
            if (left.type !== right.type) return left.type === 'dir' ? -1 : 1
            return left.name.localeCompare(right.name, 'zh-CN')
          }),
        )
      })
      .catch((reason: unknown) => {
        if (seq !== filesSeq.current) return
        onError(reason instanceof Error ? reason.message : String(reason))
      })
      .finally(() => {
        if (seq === filesSeq.current) setFilesLoading(false)
      })
  }, [tab, workspacePath, cwd, refreshKey, onError])

  useEffect(() => {
    setCwd('.')
    setFilePreview(null)
    setNodes([])
  }, [workspacePath])

  // 五类资源在**抽屉打开时**就并行要，而不是等切到对应 tab：分类上的数量要
  // 在打开那一刻就有。载入走 `loadSessionResource`：命中跨打开缓存就同步返回
  // （关掉再打开、来回切会话都不发请求），未命中才发一次 IPC 并写回缓存。
  // App 那边还会在会话切好之后预取一遍，所以第一次打开通常也已经是现成数字。
  useEffect(() => {
    if (!sessionId) return
    let cancelled = false
    loadSessionResource('links', { sessionId, resourceVersion, workspacePath })
      .then((list) => {
        if (!cancelled) setLinks(list)
      })
      .catch((reason: unknown) => {
        if (!cancelled) onError(reason instanceof Error ? reason.message : String(reason))
      })
    return () => {
      cancelled = true
    }
  }, [sessionId, resourceVersion, workspacePath, refreshKey, onError])

  useEffect(() => {
    if (!sessionId) return
    let cancelled = false
    loadSessionResource('tools', { sessionId, resourceVersion, workspacePath })
      .then((list) => {
        if (!cancelled) setTools(list)
      })
      .catch((reason: unknown) => {
        if (!cancelled) onError(reason instanceof Error ? reason.message : String(reason))
      })
    return () => {
      cancelled = true
    }
  }, [sessionId, resourceVersion, workspacePath, refreshKey, toolsTick, onError])

  // The catalog says what a run may call; the dynamic list is what the user can
  // still enable, promote or delete, so the tools tab loads both.
  useEffect(() => {
    if (!workspacePath) return
    let cancelled = false
    loadSessionResource('dynamicTools', { sessionId: sessionId ?? '', resourceVersion, workspacePath })
      .then((list) => {
        if (!cancelled) setDynamicTools(list)
      })
      .catch(() => {
        // 动态工具清单读不到不影响其余分类，工具 tab 显示空列表即可。
        if (!cancelled) setDynamicTools([])
      })
    return () => {
      cancelled = true
    }
  }, [workspacePath, sessionId, resourceVersion, refreshKey, toolsTick])

  useEffect(() => {
    if (!workspacePath) return undefined
    return window.pilot.onEvent((event) => {
      if (event.type !== 'tools.changed' || event.workspacePath !== workspacePath) return
      setDynamicTools(null)
      setTools(null)
      // 只作废工具那两类，别把已经算好的链接与会话记录一起丢掉。
      invalidateSessionResources(sessionId, ['tools', 'dynamicTools'])
      // 在飞的请求也可能是变更前的清单，一并丢掉。
      invalidateResourceLoads()
      // 清单空了必须重拉，否则工具 tab 会一直停在空列表上。
      setToolsTick((value) => value + 1)
    })
  }, [workspacePath, sessionId])

  useEffect(() => {
    if (!sessionId) return
    let cancelled = false
    loadSessionResource('knowledge', { sessionId, resourceVersion, workspacePath })
      .then((result) => {
        if (cancelled) return
        setPairs(result.pairs)
        setPairTotal(result.total)
      })
      .catch((reason: unknown) => {
        if (!cancelled) onError(reason instanceof Error ? reason.message : String(reason))
      })
    return () => {
      cancelled = true
    }
  }, [sessionId, resourceVersion, workspacePath, refreshKey, onError])

  // 「记录」的搜索在主进程里对全量轮次匹配：列表默认只加载最近 60 轮，
  // 在渲染层本地过滤会永远搜不到更早的轮次。输入防抖 200ms，旧响应按序号丢弃。
  useEffect(() => {
    const term = query.trim()
    if (!sessionId || !term || tab !== 'knowledge') {
      setSearchPairs(null)
      setSearchTotal(0)
      return
    }
    const seq = ++searchSeq.current
    setSearchPairs(null)
    const timer = window.setTimeout(() => {
      window.pilot
        .knowledgePairs(sessionId, term, RESOURCE_PAIR_MAX)
        .then((result) => {
          if (seq !== searchSeq.current) return
          setSearchPairs(result.pairs)
          setSearchTotal(result.total)
        })
        .catch((reason: unknown) => {
          if (seq !== searchSeq.current) return
          setSearchPairs([])
          setSearchTotal(0)
          onError(reason instanceof Error ? reason.message : String(reason))
        })
    }, 200)
    return () => window.clearTimeout(timer)
  }, [query, sessionId, tab, resourceVersion, refreshKey, onError])

  useEffect(() => {
    if (!sessionId) return
    let cancelled = false
    loadSessionResource('artifacts', { sessionId, resourceVersion, workspacePath })
      .then((list) => {
        if (!cancelled) setArtifacts(list)
      })
      .catch((reason: unknown) => {
        if (!cancelled) onError(reason instanceof Error ? reason.message : String(reason))
      })
    return () => {
      cancelled = true
    }
  }, [sessionId, resourceVersion, workspacePath, refreshKey, onError])

  // 收藏列表跨工作区，量级只有几条，不缓存也不分页：打开抽屉、点刷新、
  // 本面板里改过收藏之后各拉一次就够。读取失败不拦其余 tab。
  useEffect(() => {
    let cancelled = false
    window.pilot
      .favoriteSessions()
      .then((list) => {
        if (!cancelled) setFavoriteSessions(list)
      })
      .catch((reason: unknown) => {
        if (!cancelled) {
          setFavoriteSessions([])
          onError(reason instanceof Error ? reason.message : String(reason))
        }
      })
    return () => {
      cancelled = true
    }
  }, [refreshKey, onError])

  // A change bar row names one file: preview it straight away on the artifacts tab.
  const seedKey = artifactSeed?.key
  const seedPath = artifactSeed?.path
  useEffect(() => {
    if (!seedPath || !workspacePath || !sessionId) return
    let cancelled = false
    setPreviewLoading(true)
    window.pilot
      .previewFile(workspacePath, seedPath)
      .then((file) => {
        if (!cancelled) setArtifactPreview(file)
      })
      .catch((reason: unknown) => {
        if (!cancelled) onError(reason instanceof Error ? reason.message : String(reason))
      })
      .finally(() => {
        if (!cancelled) setPreviewLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [seedKey, seedPath, workspacePath, sessionId, onError])

  /*
   * 回复里的本机路径：点一下落到它所在的目录，文件存在就顺手预览。
   * 目录本身没有可预览的内容，`previewFile` 会失败——那不是错误，只是还没选到
   * 文件，所以这里吞掉异常，左侧文件列表已经停在目标目录了。
   */
  const pathSeedKey = fileSeed?.key
  const pathSeed = fileSeed?.path
  useEffect(() => {
    if (!pathSeed || !workspacePath) return
    let cancelled = false
    setCwd(dirOfRelative(pathSeed))
    setFilePreview(null)
    window.pilot
      .previewFile(workspacePath, pathSeed)
      .then((file) => {
        if (!cancelled) setFilePreview(file)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [pathSeedKey, pathSeed, workspacePath])

  const openWorkspaceFile = async (node: FileNode): Promise<void> => {
    if (!workspacePath) return
    setPreviewLoading(true)
    try {
      setFilePreview(await window.pilot.previewFile(workspacePath, node.path))
    } catch (reason) {
      onError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setPreviewLoading(false)
    }
  }

  const openArtifact = async (artifact: SessionArtifact): Promise<void> => {
    if (!workspacePath) return
    setPreviewLoading(true)
    try {
      setArtifactPreview(await window.pilot.previewFile(workspacePath, artifact.path))
    } catch (reason) {
      onError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setPreviewLoading(false)
    }
  }

  /** Reload both tool views after an enable/promote/delete action. */
  const reloadTools = async (): Promise<void> => {
    const [catalog, dynamic] = await Promise.all([
      sessionId ? window.pilot.toolsCatalog(sessionId) : Promise.resolve([]),
      workspacePath ? window.pilot.listTools(workspacePath) : Promise.resolve([]),
    ])
    setTools(catalog)
    setDynamicTools(dynamic)
  }

  const toolAction = async (key: string, run: () => Promise<unknown>): Promise<void> => {
    if (toolBusy) return
    setToolBusy(key)
    try {
      await run()
      await reloadTools()
    } catch (reason) {
      onError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setToolBusy('')
    }
  }

  const parts = cwd === '.' ? [] : cwd.split('/')
  const crumbs = parts.map((part, index) => ({
    name: part,
    path: parts.slice(0, index + 1).join('/'),
  }))

  const activeLink = useMemo(() => {
    if (!links || links.length === 0) return null
    return links.find((link) => link.url === activeUrl) ?? links[0] ?? null
  }, [activeUrl, links])

  const activeToolEntry = useMemo(() => {
    if (!tools || tools.length === 0) return null
    return tools.find((tool) => tool.name === activeTool) ?? tools[0] ?? null
  }, [activeTool, tools])

  /** The editable record behind the selected catalog entry, if it has one. */
  const activeDynamicTool = useMemo(() => {
    if (!activeToolEntry || activeToolEntry.source !== 'dynamic' || !dynamicTools) return null
    return dynamicTools.find((tool) => tool.name === activeToolEntry.name) ?? null
  }, [activeToolEntry, dynamicTools])

  const needle = query.trim().toLowerCase()
  const visiblePairs = useMemo(() => {
    if (!pairs) return null
    if (!needle) return pairs
    // 搜索不在本地过滤：`pairs` 只是最近 60 轮，早期轮次由主进程对全量匹配后返回。
    return searchPairs
  }, [needle, pairs, searchPairs])

  const activePair = useMemo(() => {
    if (!visiblePairs || visiblePairs.length === 0) return null
    return visiblePairs.find((pair) => pair.key === activePairKey) ?? visiblePairs[0] ?? null
  }, [activePairKey, visiblePairs])

  /**
   * 「再加载 N 轮」：向主进程要更早的轮次（limit 逐次加 60，封顶 500）。
   * 结果写回缓存，关掉抽屉再打开时保留已经展开的轮次。
   */
  const loadEarlierPairs = async (): Promise<void> => {
    if (!sessionId || pairLoadingMore || !pairs) return
    const step = nextKnowledgeLimit(pairs.length, pairTotal)
    if (step.nextLimit === null) return
    const epoch = pairEpoch.current
    const targetId = sessionId
    const targetVersion = resourceVersion
    setPairLoadingMore(true)
    try {
      const result = await window.pilot.knowledgePairs(targetId, '', step.nextLimit)
      // 请求回来前切了会话或刷新过：这一份不属于当前列表。
      if (epoch !== pairEpoch.current) return
      setPairs(result.pairs)
      setPairTotal(result.total)
      writeSessionResources(targetId, targetVersion, {
        knowledge: { pairs: result.pairs, total: result.total },
      })
    } catch (reason) {
      if (epoch !== pairEpoch.current) return
      onError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      if (epoch === pairEpoch.current) setPairLoadingMore(false)
    }
  }

  /**
   * 收藏哪些会话由主进程的会话记录决定（`favorite: true`），本面板只负责
   * 写入后重拉一次列表，不在渲染层另存一份更容易过时的副本。
   */
  const toggleFavorite = async (targetId: string, next: boolean): Promise<void> => {
    if (favoriteBusy) return
    setFavoriteBusy(true)
    try {
      await window.pilot.updateSession(targetId, { favorite: next })
      setFavoriteSessions(await window.pilot.favoriteSessions())
      onFavoriteChange?.(targetId, next)
      onNotice(next ? t('已加入会话收藏') : t('已取消会话收藏'))
    } catch (reason) {
      onError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setFavoriteBusy(false)
    }
  }

  const visibleFavorites = useMemo(() => {
    if (!favoriteSessions) return null
    return filterFavoriteSessions(favoriteSessions, needle)
  }, [favoriteSessions, needle])

  const activeFavorite = useMemo(() => {
    if (!visibleFavorites || visibleFavorites.length === 0) return null
    return (
      visibleFavorites.find((entry) => entry.id === activeFavoriteId) ??
      visibleFavorites[0] ??
      null
    )
  }, [activeFavoriteId, visibleFavorites])

  // The workspace store keeps the only copy of every entry; this session only
  // records which ids its prompt carried. Written-but-unread entries are added
  // so a remember call shows up immediately, before the next run re-injects it.
  const memoryRows = useMemo(() => sessionMemories(memory, session), [memory, session])
  const visibleMemoryRows = useMemo(() => {
    if (!needle) return memoryRows
    return memoryRows.filter((row) => row.entry.content.toLowerCase().includes(needle))
  }, [memoryRows, needle])
  const activeMemoryRow = useMemo(() => {
    if (visibleMemoryRows.length === 0) return null
    return (
      visibleMemoryRows.find((row) => row.entry.id === activeMemoryId) ?? visibleMemoryRows[0] ?? null
    )
  }, [activeMemoryId, visibleMemoryRows])

  // 账号快照也属于「分类上的数字」，因此抽屉一打开就要，不再等切到那个 tab。
  // 它逐号探端口，是这里唯一贵的一类：成本由 useSessionAccounts 的 30 秒快照
  // 窗口摊掉，同一窗口内反复开关抽屉不会重探。
  const accountsEnabled = Boolean(sessionId)
  const accountsController = useSessionAccounts(sessionId, accountsEnabled, onError, onNotice)
  const activeAccount = useMemo<BrowserAccountView | null>(() => {
    const flat = accountsController.groups.flatMap((group) => group.accounts)
    const first = flat[0]
    if (!first) return null
    return flat.find((account) => account.id === activeAccountId) ?? first
  }, [accountsController.groups, activeAccountId])

  const counts: Record<ResourceTab, number | string | null> = {
    files: null,
    links: links?.length ?? null,
    tools: tools?.length ?? null,
    knowledge: pairs ? pairTotal : null,
    memory: session ? memoryRows.length : null,
    artifacts: artifacts?.length ?? null,
    // 收藏是跨会话的：没读回来之前给省略号占位，真正的 0 是「一条都没收藏」。
    favorites: favoriteSessions ? favoriteSessions.length : '…',
    // 账号要逐号探端口，比其余几类慢；加载中先给省略号占位，
    // 不让「会话账号」看起来又成「点了才有」。真正的 0 是「这个会话没绑号」。
    accounts: sessionId
      ? accountsController.loading
        ? '…'
        : accountsController.groups.reduce((sum, group) => sum + group.accounts.length, 0)
      : null,
  }

  const jumpToMessage = (messageId: string): void => {
    if (!sessionId || !onOpenMessage) return
    onOpenMessage(sessionId, messageId)
    onClose()
  }

  const emptyState = (icon: ReactNode, title: string, hint: string): ReactNode => (
    <div className="empty-panel compact resources-empty">
      {icon}
      <strong>{title}</strong>
      <span>{hint}</span>
    </div>
  )

  const loadingRow = (label: string): ReactNode => (
    <div className="drawer-loading">
      <i className="spinner" />
      {label}
    </div>
  )

  const renderFilesList = (): ReactNode => {
    if (!workspace) {
      return emptyState(
        <FolderIcon width={26} height={26} />,
        t('没有打开的工作区'),
        t('先从侧边栏选择一个本地文件夹。'),
      )
    }
    if (filesLoading && nodes.length === 0) return loadingRow(t('加载中…'))
    if (nodes.length === 0) {
      return emptyState(
        <FolderIcon width={26} height={26} />,
        t('这个文件夹是空的'),
        t('也可能是内容都被忽略规则隐藏了。'),
      )
    }
    return (
      <div className="file-list">
        {cwd !== '.' ? (
          <button
            type="button"
            className="file-row"
            onClick={() => {
              setFilePreview(null)
              setCwd(parts.slice(0, -1).join('/') || '.')
            }}
          >
            <span className="file-icon folder">
              <ChevronDownIcon width={14} height={14} className="rotate-90" />
            </span>
            <span className="file-name">..</span>
          </button>
        ) : null}
        {nodes.map((node) => (
          <button
            type="button"
            className={`file-row${node.type === 'dir' ? ' is-dir' : ''}`}
            key={node.path}
            onClick={() => {
              if (node.type === 'dir') {
                setFilePreview(null)
                setCwd(node.path)
              } else {
                void openWorkspaceFile(node)
              }
            }}
            title={node.path}
          >
            <span className={`file-icon ${node.type}`}>
              {node.type === 'dir' ? (
                <FolderIcon width={15} height={15} />
              ) : (
                <FileIcon width={15} height={15} />
              )}
            </span>
            <span className="file-name">{node.name}</span>
            {node.size !== undefined ? (
              <span className="file-size">{formatBytes(node.size)}</span>
            ) : null}
            {node.type === 'dir' ? (
              <ChevronIcon width={13} height={13} className="file-chevron" />
            ) : null}
          </button>
        ))}
      </div>
    )
  }

  const renderLinksList = (): ReactNode => {
    if (!session) {
      return emptyState(
        <LinkIcon width={26} height={26} />,
        t('还没有选中的会话'),
        t('选择会话后，这里会列出对话里出现过的链接。'),
      )
    }
    if (!links) return loadingRow(t('正在收集链接…'))
    if (links.length === 0) {
      return emptyState(
        <LinkIcon width={26} height={26} />,
        t('这个会话还没有链接'),
        t('对话里出现 http(s) 链接后，会自动汇总到这里。'),
      )
    }
    return (
      <>
        {links.length >= SESSION_LINK_LIMIT ? (
          <div className="resources-list-note">
            <span>
              {t('链接较多，只列出最近 {v1} 条，更早的请到对话记录里查看。', {
                v1: formatNumber(SESSION_LINK_LIMIT),
              })}
            </span>
          </div>
        ) : null}
        <div className="file-list">
        {links.map((link) => (
          <button
            type="button"
            className={`resource-row${link.url === activeLink?.url ? ' is-active' : ''}`}
            key={link.url}
            onClick={() => setActiveUrl(link.url)}
            title={link.url}
          >
            <span className="file-icon link">
              <LinkIcon width={15} height={15} />
            </span>
            <span className="resource-row-main">
              <span className="resource-row-title">{link.host || link.url}</span>
              <span className="resource-row-sub">{link.context || link.url}</span>
            </span>
            {link.count > 1 ? <span className="resource-row-badge">×{link.count}</span> : null}
          </button>
        ))}
        </div>
      </>
    )
  }

  const renderToolsList = (): ReactNode => {
    if (!session) {
      return emptyState(
        <WrenchIcon width={26} height={26} />,
        t('还没有选中的会话'),
        t('选择会话后，这里会列出这次运行可用的工具。'),
      )
    }
    if (!tools) return loadingRow(t('载入工具…'))
    if (tools.length === 0) {
      return emptyState(
        <WrenchIcon width={26} height={26} />,
        t('这个会话还没有可用工具'),
        t('内置、MCP 与自写工具一旦对这次运行开放，就会出现在这里。'),
      )
    }
    return (
      <div className="file-list">
        {tools.map((tool) => (
          <button
            type="button"
            className={`resource-row tool-row${tool.name === activeToolEntry?.name ? ' is-active' : ''}`}
            key={`${tool.source}:${tool.name}`}
            onClick={() => setActiveTool(tool.name)}
            title={`${tool.name}\n${toolDescription(tool)}`}
          >
            <span className="file-icon tool">
              <WrenchIcon width={15} height={15} />
            </span>
            <span className="resource-row-main">
              <span className="tool-row-head">
                <span className="resource-row-title">{tool.name}</span>
                <span className="resource-row-badge" title={toolSourceLabel(tool)}>
                  {`${toolSourceLabel(tool)} · ${tool.calls ?? 0}`}
                </span>
                <span className={`resource-chip risk-${tool.risk}`} title={`risk: ${tool.risk}`}>
                  {toolRiskLabel(tool.risk)}
                </span>
              </span>
              <span className="resource-row-desc">
                {toolDescription(tool) || t('这个工具没有写说明。')}
              </span>
            </span>
          </button>
        ))}
      </div>
    )
  }

  const renderKnowledgeList = (): ReactNode => {
    if (!session) {
      return emptyState(
        <HistoryIcon width={26} height={26} />,
        t('还没有选中的会话'),
        t('选择会话后，这里会按轮次整理提问与回复。'),
      )
    }
    if (!visiblePairs) {
      return loadingRow(needle ? t('正在搜索轮次…') : t('正在整理轮次…'))
    }
    if (visiblePairs.length === 0) {
      return emptyState(
        <SearchIcon width={26} height={26} />,
        needle ? t('没有匹配的轮次') : t('这个会话还没有问答'),
        needle
          ? t('换一个关键词，或清空搜索查看全部轮次。')
          : t('完成一轮问答后，这里会列出「我的指令 → Pilot 回复」。'),
      )
    }
    return (
      <>
        {needle ? (
          <div className="resources-list-note">
            <span>
              {t('在全量 {v1} 轮中命中 {v2} 轮', {
                v1: formatNumber(pairTotal),
                v2: formatNumber(searchTotal),
              })}
              {searchTotal > visiblePairs.length
                ? t('（显示最近 {v1} 轮）', { v1: formatNumber(visiblePairs.length) })
                : ''}
            </span>
          </div>
        ) : (
          <KnowledgeListNote
            loaded={visiblePairs.length}
            total={pairTotal}
            loadingMore={pairLoadingMore}
            onLoadEarlier={() => void loadEarlierPairs()}
          />
        )}
        <div className="file-list">
        {visiblePairs.map((pair) => {
          const preview = pairRowPreview(pair, needle)
          return (
          <button
            type="button"
            className={`resource-row${pair.key === activePair?.key ? ' is-active' : ''}`}
            key={pair.key}
            onClick={() => setActivePairKey(pair.key)}
            title={excerpt(pair.instruction, 400)}
          >
            <span className="file-icon knowledge">
              <HistoryIcon width={15} height={15} />
            </span>
            <span className="resource-row-main">
              <span className="resource-row-title">{t('第 {v1} 轮', { v1: pair.index })}</span>
              <span className="resource-row-sub">
                {preview.role ? `${preview.role} · ` : null}
                <Highlighted text={preview.text} query={query} />
              </span>
            </span>
          </button>
          )
        })}
        </div>
      </>
    )
  }

  const renderMemoryList = (): ReactNode => {
    if (!session) {
      return emptyState(
        <BookmarkIcon width={26} height={26} />,
        t('还没有选中的会话'),
        t('选择会话后，这里会列出这轮任务用到的项目记忆。'),
      )
    }
    if (visibleMemoryRows.length === 0) {
      return emptyState(
        <BookmarkIcon width={26} height={26} />,
        needle ? t('没有匹配的记忆') : t('这个会话还没有记忆'),
        needle
          ? t('换一个关键词，或清空搜索查看全部条目。')
          : t('运行会把工作区里相关的记忆写进提示词，Pilot 也可以用 remember 记录新事实。'),
      )
    }
    return (
      <div className="file-list">
        {visibleMemoryRows.map((row) => (
          <button
            type="button"
            className={`resource-row${row.entry.id === activeMemoryRow?.entry.id ? ' is-active' : ''}`}
            key={row.entry.id}
            onClick={() => setActiveMemoryId(row.entry.id)}
            title={excerpt(row.entry.content, 400)}
          >
            <span className="file-icon memory">
              <BookmarkIcon width={15} height={15} />
            </span>
            <span className="resource-row-main">
              <span className="resource-row-title">
                <Highlighted text={excerptAround(row.entry.content, query, 48)} query={query} />
              </span>
              <span className="resource-row-sub">
                {MEMORY_CATEGORY_LABELS[memoryCategoryOf(row.entry)]}
                {row.written ? ` · ${t('本会话写入')}` : ''}
              </span>
            </span>
          </button>
        ))}
      </div>
    )
  }

  const renderArtifactsList = (): ReactNode => {
    if (!session) {
      return emptyState(
        <FileIcon width={26} height={26} />,
        t('还没有选中的会话'),
        t('选择一个会话后，这里会列出 Pilot 写入或修改过的文件。'),
      )
    }
    if (!artifacts) return loadingRow(t('加载中…'))
    if (artifacts.length === 0) {
      return emptyState(
        <FileIcon width={26} height={26} />,
        t('这个会话还没有产出文件'),
        t('Pilot 成功写入或修改的文件会自动收集到这里。'),
      )
    }
    return (
      <div className="file-list">
        {artifacts.map((artifact) => (
          <button
            type="button"
            className={`resource-row${artifactPreview?.path === artifact.path ? ' is-active' : ''}`}
            key={artifact.path}
            onClick={() => void openArtifact(artifact)}
            title={artifact.path}
          >
            <span className="file-icon file">
              <FileIcon width={15} height={15} />
            </span>
            <span className="resource-row-main">
              <span className="resource-row-title">{artifact.name}</span>
              <span className="resource-row-sub">{artifact.path}</span>
            </span>
            <span className={`artifact-action ${artifact.action}`}>
              {artifact.action === 'write' ? t('新建') : t('修改')}
            </span>
          </button>
        ))}
      </div>
    )
  }

  /** 收藏列表：跨工作区，标题 + 项目名，点一条在右侧预览。 */
  const renderFavoritesList = (): ReactNode => {
    if (!visibleFavorites) return loadingRow(t('加载中…'))
    if (visibleFavorites.length === 0) {
      return emptyState(
        <StarIcon width={26} height={26} />,
        needle ? t('没有匹配的收藏会话') : t('还没有收藏的会话'),
        needle
          ? t('换一个关键词，或清空搜索查看全部收藏。')
          : t('在会话上点星标，就会收进这里，关掉这个项目也能回来。'),
      )
    }
    return (
      <div className="file-list">
        {visibleFavorites.map((entry) => (
          <button
            type="button"
            className={`resource-row${entry.id === activeFavorite?.id ? ' is-active' : ''}`}
            key={entry.id}
            onClick={() => setActiveFavoriteId(entry.id)}
            title={entry.title}
          >
            <span className="file-icon favorite">
              <StarIcon width={15} height={15} />
            </span>
            <span className="resource-row-main">
              <span className="resource-row-title">
                <Highlighted text={entry.title} query={query} />
              </span>
              <span className="resource-row-sub">
                {workspaceLabel(entry.workspacePath)} · {formatRelative(entry.updatedAt)}
                {entry.running ? ` · ${t('运行中')}` : ''}
              </span>
            </span>
          </button>
        ))}
      </div>
    )
  }

  const renderFavoritesPreview = (): ReactNode => {
    if (!activeFavorite) {
      return <div className="resource-hint">{t('从左侧选择一条收藏会话。')}</div>
    }
    const entry = activeFavorite
    const isCurrent = entry.id === sessionId
    return (
      <div className="resource-detail favorite-preview">
        <div className="resource-detail-head">
          <span className="resource-detail-title">{entry.title}</span>
          <span className="resource-detail-actions">
            <button
              type="button"
              className="button ghost small"
              disabled={favoriteBusy}
              onClick={() => void toggleFavorite(entry.id, false)}
            >
              <StarIcon width={13} height={13} />
              {t('取消收藏')}
            </button>
            <button
              type="button"
              className="button small"
              disabled={isCurrent}
              onClick={() => onOpenSession?.(entry.id, entry.workspacePath)}
            >
              <HistoryIcon width={13} height={13} />
              {isCurrent ? t('当前会话') : t('打开会话')}
            </button>
          </span>
        </div>
        <div className="resource-meta">
          <span>{t('项目')}：{workspaceLabel(entry.workspacePath)}</span>
          <span>{t('消息')}：{entry.messageCount}</span>
          <span>{t('更新于')} {formatRelative(entry.updatedAt)}</span>
        </div>
        <div className="resource-path">{entry.workspacePath}</div>
      </div>
    )
  }

  const renderLinksPreview = (): ReactNode => {
    if (!activeLink) return <div className="resource-hint">{t('从左侧选择一条链接。')}</div>
    const partsOfUrl = describeLink(activeLink.url)
    const params = queryPairs(partsOfUrl.query)
    return (
      <div className="resource-detail">
        <div className="resource-detail-head">
          <span className="resource-detail-title">{activeLink.host || activeLink.url}</span>
          <span className="resource-detail-actions">
            <button
              type="button"
              className="button ghost small"
              onClick={() => {
                void copyText(activeLink.url)
                onNotice(t('链接已复制'))
              }}
            >
              <CopyIcon width={13} height={13} />
              {t('复制')}
            </button>
            <button
              type="button"
              className="button small"
              onClick={() => {
                // 默认走内置浏览器：不离开当前窗口就能看原文。
                void window.pilot.openLink(activeLink.url, false)
              }}
            >
              <PopoutIcon width={13} height={13} />
              {t('在内置浏览器打开')}
            </button>
            <button
              type="button"
              className="button ghost small"
              onClick={() => {
                void window.pilot.openLink(activeLink.url, true)
              }}
              title={t('交给系统默认浏览器')}
            >
              <ArrowUpRightIcon width={13} height={13} />
              {t('系统浏览器')}
            </button>
          </span>
        </div>
        <code className="resource-url">{activeLink.url}</code>
        <div className="resource-facts">
          <span>{t('出现 {v1} 次', { v1: activeLink.count })}</span>
          <span>{activeLink.role === 'user' ? t('来自我的提问') : t('来自 Pilot 的回复')}</span>
          <span>{formatRelative(activeLink.createdAt)}</span>
        </div>
        <dl className="resource-kv">
          {partsOfUrl.scheme ? (
            <>
              <dt>{t('协议')}</dt>
              <dd>{partsOfUrl.scheme}</dd>
            </>
          ) : null}
          {partsOfUrl.host ? (
            <>
              <dt>{t('域名')}</dt>
              <dd>{partsOfUrl.host}</dd>
            </>
          ) : null}
          {partsOfUrl.path ? (
            <>
              <dt>{t('路径')}</dt>
              <dd className="mono">{partsOfUrl.path}</dd>
            </>
          ) : null}
          {partsOfUrl.hash ? (
            <>
              <dt>{t('锚点')}</dt>
              <dd className="mono">{partsOfUrl.hash}</dd>
            </>
          ) : null}
        </dl>
        {params.length > 0 ? (
          <div className="resource-section">
            <div className="resource-section-head">{t('查询参数')}</div>
            <dl className="resource-kv">
              {params.map((param, index) => (
                <span className="resource-kv-pair" key={`${param.key}-${index}`}>
                  <dt>{param.key}</dt>
                  <dd className="mono">{param.value || t('（空）')}</dd>
                </span>
              ))}
            </dl>
          </div>
        ) : null}
        <div className="resource-section">
          <div className="resource-section-head">{t('提到它的消息')}</div>
          <p className="resource-context">{activeLink.context || t('（这句里只有链接本身）')}</p>
          {onOpenMessage ? (
            <button
              type="button"
              className="icon-text-button"
              onClick={() => jumpToMessage(activeLink.messageId)}
            >
              <ChevronIcon width={13} height={13} className="rotate-180" />
              {t('跳到原始消息')}
            </button>
          ) : null}
        </div>
        <div className="resource-note">
          {t('链接只从会话正文里收集，不抓取内容：这里看到的是提过哪些链接。')}
        </div>
      </div>
    )
  }

  const renderToolsPreview = (): ReactNode => {
    if (!activeToolEntry) return <div className="resource-hint">{t('从左侧选择一个工具。')}</div>
    const tool = activeToolEntry
    const schema = tool.inputSchema ? JSON.stringify(tool.inputSchema, null, 2) : ''
    return (
      <div className="resource-detail">
        <div className="resource-detail-head">
          <span className="resource-detail-title">{tool.name}</span>
          <span className="resource-detail-actions">
            <span className="resource-chip">{toolSourceLabel(tool)}</span>
            <span className={`resource-chip risk-${tool.risk}`} title={`risk: ${tool.risk}`}>
              {toolRiskLabel(tool.risk)}
            </span>
            <span className={`resource-chip ${tool.enabled === false ? 'warn' : 'ok'}`}>
              {tool.enabled === false ? t('未开放') : t('已开放')}
            </span>
          </span>
        </div>
        <p className="resource-context">{toolDescription(tool) || t('这个工具没有写说明。')}</p>
        {tool.targets && tool.targets.length > 0 ? (
          <div className="resource-section">
            <div className="resource-section-head">{t('可访问目标')}</div>
            <div className="resource-targets">
              {tool.targets.map((target) => (
                <code key={target}>{target}</code>
              ))}
            </div>
          </div>
        ) : null}
        {schema ? (
          <div className="resource-section">
            <div className="resource-section-head">{t('输入结构')}</div>
            <pre className="resource-code">{schema}</pre>
          </div>
        ) : null}
        {tool.version !== undefined ? (
          <div className="resource-facts">
            <span>{t('版本 {v1}', { v1: tool.version })}</span>
          </div>
        ) : null}
        <div className="resource-facts">
          <span>{t('当前会话调用 {v1} 次', { v1: tool.calls ?? 0 })}</span>
        </div>
        {activeDynamicTool ? (
          <div className="resource-section">
            <div className="resource-section-head">{t('工具')}</div>
            <div className="resource-facts">
              <span>
                {t('成功 {v1} · 失败 {v2}', {
                  v1: activeDynamicTool.successCount,
                  v2: activeDynamicTool.failureCount,
                })}
              </span>
              <span>
                {activeDynamicTool.lastRunAt
                  ? t('上次运行 {v1}', { v1: formatRelative(activeDynamicTool.lastRunAt) })
                  : t('尚未运行')}
              </span>
            </div>
            <div className="resource-actions">
              {activeDynamicTool.source === 'workspace' && activeDynamicTool.approved ? (
                <button
                  type="button"
                  className="button small"
                  disabled={Boolean(toolBusy)}
                  onClick={() => {
                    if (
                      !window.confirm(
                        t("把「{v1}」复制到全局工具目录？之后每个工作区都能使用它。", {
                          v1: activeDynamicTool.name,
                        }),
                      )
                    ) {
                      return
                    }
                    void toolAction(activeDynamicTool.name, () =>
                      window.pilot.promoteTool(workspacePath ?? '', activeDynamicTool.name),
                    )
                  }}
                >
                  {t('提升为全局')}
                </button>
              ) : null}
              <button
                type="button"
                className="button small"
                disabled={Boolean(toolBusy)}
                onClick={() =>
                  void toolAction(activeDynamicTool.name, () =>
                    window.pilot.setToolEnabled(
                      workspacePath ?? '',
                      activeDynamicTool.source,
                      activeDynamicTool.name,
                      !activeDynamicTool.enabled,
                    ),
                  )
                }
              >
                {activeDynamicTool.enabled ? t('停用') : t('启用')}
              </button>
              <button
                type="button"
                className="button danger small"
                disabled={Boolean(toolBusy)}
                onClick={() => {
                  if (
                    !window.confirm(
                      t("删除工具「{v1}」及其代码？这个操作不可撤销。", {
                        v1: activeDynamicTool.name,
                      }),
                    )
                  ) {
                    return
                  }
                  void toolAction(activeDynamicTool.name, () =>
                    window.pilot.removeTool(
                      workspacePath ?? '',
                      activeDynamicTool.source,
                      activeDynamicTool.name,
                    ),
                  )
                }}
              >
                {t('删除')}
              </button>
            </div>
            {!activeDynamicTool.approved ? (
              <div className="resource-note">
                {t("代码在登记后发生了变化或自测未通过。Pilot 不能运行它，需重新调用 register_tool 登记。")}
              </div>
            ) : null}
            {activeDynamicTool.lastError ? (
              <div className="resource-note">{activeDynamicTool.lastError}</div>
            ) : null}
          </div>
        ) : null}
        <div className="resource-note">
          {t('清单与运行时一致：这里看到的就是这次运行真实可用的工具集合。')}
        </div>
      </div>
    )
  }

  const renderKnowledgePreview = (): ReactNode => {
    if (!activePair) return <div className="resource-hint">{t('从左侧选择一轮问答。')}</div>
    return (
      <div className="resource-detail knowledge-preview">
        <div className="resource-detail-head">
          <span className="resource-detail-title">
            {t('第 {v1} 轮 · {v2} 条回复', { v1: activePair.index, v2: activePair.replyCount })}
          </span>
          <span className="resource-detail-actions">
            <span className="resource-chip">{formatRelative(activePair.instructionAt)}</span>
            {onOpenMessage ? (
              <button
                type="button"
                className="icon-text-button"
                onClick={() => jumpToMessage(activePair.replyId)}
              >
                <ChevronIcon width={13} height={13} className="rotate-180" />
                {t('跳到这条回复')}
              </button>
            ) : null}
          </span>
        </div>
        <div className="resource-section">
          <div className="resource-section-head">{t('我的指令')}</div>
          <div className="preview-doc">
            <Markdown content={activePair.instruction} />
          </div>
          {activePair.instructionTruncated ? (
            <div className="resource-note">{t('这条指令在会话记录里是截断后的版本。')}</div>
          ) : null}
        </div>
        <div className="resource-section">
          <div className="resource-section-head">Pilot</div>
          <div className="preview-doc">
            <Markdown content={activePair.reply || t('（这一轮没有文字回复）')} />
          </div>
          {activePair.replyTruncated ? (
            <div className="resource-note">{t('这条回复在会话记录里是截断后的版本。')}</div>
          ) : null}
        </div>
      </div>
    )
  }

  const renderMemoryPreview = (): ReactNode => {
    if (!activeMemoryRow) {
      return (
        <div className="resource-hint">
          {needle
            ? t('没有匹配的记忆，清空搜索可查看这个会话的全部记忆。')
            : t('从左侧选择一条记忆查看内容。')}
        </div>
      )
    }
    const entry = activeMemoryRow.entry
    return (
      <div className="resource-detail memory-preview">
        <div className="resource-detail-head">
          <span className="resource-detail-title">
            {MEMORY_CATEGORY_LABELS[memoryCategoryOf(entry)]}
          </span>
          <span className="resource-detail-actions">
            {activeMemoryRow.written ? (
              <span className="resource-chip">{t('本会话写入')}</span>
            ) : null}
            {activeMemoryRow.injected ? (
              <span className="resource-chip">{t('本轮提示词已注入')}</span>
            ) : null}
            <span className="resource-chip">{formatRelative(entry.createdAt)}</span>
            {onDeleteMemory ? (
              <button
                type="button"
                className="icon-button danger"
                title={t('删除这条记忆')}
                aria-label={t('删除这条记忆')}
                disabled={memoryBusy === entry.id}
                onClick={() => {
                  if (!window.confirm(t('删除这条记忆？Pilot 之后不会再使用它。'))) return
                  setMemoryBusy(entry.id)
                  void onDeleteMemory(entry.id)
                    .catch(() => {
                      // The app surfaces the error as a toast.
                    })
                    .finally(() => setMemoryBusy(null))
                }}
              >
                {memoryBusy === entry.id ? (
                  <i className="spinner small" />
                ) : (
                  <TrashIcon width={13} height={13} />
                )}
              </button>
            ) : null}
          </span>
        </div>
        <div className="preview-doc memory-preview-body">
          <Markdown content={entry.content} />
        </div>
        <div className="resource-note">
          {t('提示词注入 {v1} 次 · 复现 {v2} 次', {
            v1: entry.injected ?? 0,
            v2: entry.reinforced ?? 0,
          })}
          {entry.source === 'user'
            ? ` · ${t('你写入的长期偏好')}`
            : entry.source === 'reflection'
              ? ` · ${t('运行复盘产生')}`
              : ` · ${t('Pilot 运行时记录')}`}
        </div>
        {onOpenMemoryPanel ? (
          <div className="resource-actions">
            <button type="button" className="button small" onClick={onOpenMemoryPanel}>
              <BookmarkIcon width={14} height={14} />
              {t('打开项目记忆')}
            </button>
          </div>
        ) : null}
      </div>
    )
  }

  const renderPreview = (): ReactNode => {
    if (tab === 'accounts') {
      return (
        <SessionAccountsPreview
          sessionId={sessionId}
          controller={accountsController}
          account={activeAccount}
          onOpenAccounts={() => onOpenAccounts?.()}
        />
      )
    }
    if (tab === 'links') return renderLinksPreview()
    // 收藏预览必须先于 `previewLoading`：那一步只看文件预览的载入态。
    if (tab === 'favorites') return renderFavoritesPreview()
    if (tab === 'tools') return renderToolsPreview()
    if (tab === 'knowledge') return renderKnowledgePreview()
    if (tab === 'memory') return renderMemoryPreview()
    if (previewLoading) return loadingRow(t('打开文件…'))
    if (tab === 'artifacts') {
      if (!artifactPreview) {
        return <div className="resource-hint">{t('从左侧选择一个文件查看内容。')}</div>
      }
      const seed = artifacts?.find((entry) => entry.path === artifactPreview.path)
      return (
        <FilePreviewPane
          preview={artifactPreview}
          workspace={workspace}
          onBack={() => setArtifactPreview(null)}
          onNotice={onNotice}
          {...(seed
            ? {
                extraMeta: (
                  <span className={`artifact-action ${seed.action}`}>
                    {seed.action === 'write' ? t('新建') : t('修改')}
                    {seed.tool ? ` · ${seed.tool}` : ''}
                  </span>
                ),
              }
            : {})}
          {...(onOpenChanges ? { onOpenChanges } : {})}
        />
      )
    }
    if (!filePreview) {
      return <div className="resource-hint">{t('从左侧选择一个文件查看内容。')}</div>
    }
    return (
      <FilePreviewPane
        preview={filePreview}
        workspace={workspace}
        onBack={() => setFilePreview(null)}
        onNotice={onNotice}
      />
    )
  }

  const footNote =
    tab === 'files'
      ? t('只读预览 · 修改请通过对话完成')
      : tab === 'links'
        ? t('链接来自本次会话正文 · 只汇总不抓取')
        : tab === 'tools'
          ? t('清单与运行时一致 · 只读展示')
          : tab === 'knowledge'
            ? t('按轮次整理的会话记录 · 只读预览')
            : tab === 'memory'
              ? t('项目记忆按工作区共享 · 这里只列出本会话用到的条目')
              : tab === 'accounts'
                ? t('每个会话在每个平台只用一个账号 · 登录态存在各自的目录里')
                : t('只汇总本次会话成功写入的文件 · 只读预览')

  return (
    <div className="resources-panel-shell">
      <div className="drawer-backdrop" onMouseDown={onClose} />
      <aside
        className={`files-drawer resources-drawer${expanded ? ' is-expanded' : ''}`}
        aria-label={t('任务资源')}
      >
        <div className="drawer-head">
          <div>
            <div className="drawer-eyebrow">
              <FilesIcon width={13} height={13} />
              {t('任务资源')}
            </div>
            <h2>{session?.title || workspace?.name || t('未选择会话')}</h2>
          </div>
          <div className="drawer-head-actions">
            {/* 收藏当前会话的入口：tab 里的列表只能看/取消，要把一条会话收进去
                总得有个地方点。星标在这里，与侧栏读的是同一份收藏态。 */}
            {session ? (
              <button
                type="button"
                className={`icon-button${session.favorite === true ? ' is-selected' : ''}`}
                title={
                  session.favorite === true ? t('取消收藏这个会话') : t('收藏这个会话')
                }
                aria-label={
                  session.favorite === true ? t('取消收藏这个会话') : t('收藏这个会话')
                }
                aria-pressed={session.favorite === true}
                disabled={favoriteBusy}
                onClick={() => void toggleFavorite(session.id, session.favorite !== true)}
              >
                <StarIcon width={15} height={15} />
              </button>
            ) : null}
            {/* 两态图标：未展开是向外的箭头（铺满整个界面），已展开是向内的
                箭头（收回侧边）。同一个位置，图标方向随状态翻转，用户不用
                猜「这个方框图标到底能不能再点一下」。 */}
            <button
              type="button"
              className={`icon-button${expanded ? ' is-selected' : ''}`}
              title={expanded ? t('收拢到侧边') : t('展开到整个界面')}
              aria-label={expanded ? t('收拢到侧边') : t('展开到整个界面')}
              aria-pressed={expanded}
              onClick={toggleExpanded}
            >
              {expanded ? (
                <CollapseIcon width={15} height={15} />
              ) : (
                <ExpandIcon width={15} height={15} />
              )}
            </button>
            {/* 打开系统文件夹：选中文件就定位到它，进了子目录就开那个目录，
                什么都没选就开工作区本身。走已有的 file-reveal / file-open 两个
                通道，路径在主进程里仍按工作区越狱规则校验。 */}
            {workspace ? (
              <button
                type="button"
                className="icon-button"
                title={t('打开文件夹')}
                aria-label={t('打开文件夹')}
                onClick={() => {
                  if (!workspacePath) return
                  const target = systemFolderTarget({
                    tab,
                    cwd,
                    filePath: filePreview?.path ?? null,
                    artifactPath: artifactPreview?.path ?? null,
                  })
                  const pending =
                    target.mode === 'reveal'
                      ? window.pilot.revealFile(workspacePath, target.path)
                      : window.pilot.openFile(workspacePath, target.path)
                  void pending.catch((reason: unknown) =>
                    onError(reason instanceof Error ? reason.message : String(reason)),
                  )
                }}
              >
                <FolderIcon width={15} height={15} />
              </button>
            ) : null}
            <button type="button" className="icon-button" title={t('刷新')} onClick={refresh}>
              <RefreshIcon width={15} height={15} />
            </button>
            <button type="button" className="modal-close" onClick={onClose} aria-label={t('关闭')}>
              <XIcon width={17} height={17} />
            </button>
          </div>
        </div>
        <div className="resources-tabs" role="tablist" aria-label={t('任务资源分类')}>
          {RESOURCE_TABS.map((entry) => {
            const count = counts[entry]
            return (
              <button
                type="button"
                role="tab"
                key={entry}
                aria-selected={entry === tab}
                aria-label={tabTitle(entry)}
                title={tabTitle(entry)}
                className={`resources-tab${entry === tab ? ' is-active' : ''}`}
                onClick={() => onTabChange(entry)}
              >
                {tabIcon(entry)}
                <span>{tabLabel(entry)}</span>
                {count !== null ? <span className="resources-tab-count">{count}</span> : null}
              </button>
            )
          })}
        </div>

        <div className="drawer-body resources-body">
          <div className="resources-list">
            {tab === 'files' ? (
              <div className="file-breadcrumb">
                <button
                  type="button"
                  className={`crumb${cwd === '.' ? ' is-current' : ''}`}
                  onClick={() => {
                    setFilePreview(null)
                    setCwd('.')
                  }}
                >
                  <FolderIcon width={13} height={13} />
                  {workspace?.name || t('工作区')}
                </button>
                {crumbs.map((crumb, index) => (
                  <button
                    type="button"
                    className={`crumb${index === crumbs.length - 1 ? ' is-current' : ''}`}
                    key={crumb.path}
                    onClick={() => {
                      setFilePreview(null)
                      setCwd(crumb.path)
                    }}
                  >
                    <ChevronIcon width={12} height={12} className="rotate-90" />
                    {crumb.name}
                  </button>
                ))}
              </div>
            ) : null}

            {tab === 'knowledge' || tab === 'memory' ? (
              <label className="resources-search">
                <SearchIcon width={13} height={13} />
                <input
                  type="search"
                  value={query}
                  placeholder={
                    tab === 'memory' ? t('搜索本会话的记忆') : t('搜索这个会话的问答')
                  }
                  onChange={(event) => setQuery(event.target.value)}
                />
              </label>
            ) : null}

            {tab === 'files'
              ? renderFilesList()
              : tab === 'accounts'
                ? (
                    <SessionAccountsList
                      sessionId={sessionId}
                      controller={accountsController}
                      activeId={activeAccount?.id ?? null}
                      onSelect={(account) => setActiveAccountId(account.id)}
                    />
                  )
                : tab === 'links'
                  ? renderLinksList()
                  : tab === 'tools'
                    ? renderToolsList()
                    : tab === 'knowledge'
                      ? renderKnowledgeList()
                      : tab === 'memory'
                        ? renderMemoryList()
                        : tab === 'favorites'
                          ? renderFavoritesList()
                          : renderArtifactsList()}
          </div>
          <div className="resources-preview">{renderPreview()}</div>
        </div>

        <div className="drawer-foot">
          <span>{footNote}</span>
        </div>
      </aside>
    </div>
  )
}

/**
 * 「记录」列表顶部的提示行：默认只加载最近 60 轮，更早的轮次需要用户主动展开。
 *
 * 以前这里什么都不说，216 轮的会话就看得到 157–216，用户会以为记录丢了。
 */
export function KnowledgeListNote({
  loaded,
  total,
  loadingMore,
  onLoadEarlier,
}: {
  loaded: number
  total: number
  loadingMore: boolean
  onLoadEarlier: () => void
}) {
  const step = nextKnowledgeLimit(loaded, total)
  if (step.hidden === 0) return null
  return (
    <div className="resources-list-note">
      <span>
        {t('已显示最近 {v1} 轮，还有更早的 {v2} 轮未加载', {
          v1: formatNumber(loaded),
          v2: formatNumber(step.hidden),
        })}
      </span>
      {step.nextLimit === null ? (
        <span className="resources-list-note-hint">
          {t('已到单次上限 {v1} 轮，更早的轮次请在对话记录里查看。', {
            v1: formatNumber(RESOURCE_PAIR_MAX),
          })}
        </span>
      ) : (
        <button
          type="button"
          className="resources-list-more"
          disabled={loadingMore}
          onClick={onLoadEarlier}
        >
          {loadingMore
            ? t('正在加载更早的轮次…')
            : t('再加载 {v1} 轮', { v1: formatNumber(Math.min(step.nextLimit - loaded, step.hidden)) })}
        </button>
      )}
    </div>
  )
}

/**
 * 一轮问答在列表行里只放得下一行摘要。
 *
 * 默认显示提问；提问没命中、命中的在回复里时改显示回复并标注「回复」。否则这一行
 * 会因回复里的词被搜索留下，却一个字都不高亮，看起来像匹配错了。
 */
function pairRowPreview(
  pair: { instruction: string; reply: string },
  needle: string,
): { role: string; text: string } {
  if (needle && !pair.instruction.toLowerCase().includes(needle)) {
    if (pair.reply.toLowerCase().includes(needle)) {
      return { role: t('回复'), text: excerptAround(pair.reply, needle, 88) }
    }
  }
  return { role: '', text: excerptAround(pair.instruction, needle, 90) }
}
