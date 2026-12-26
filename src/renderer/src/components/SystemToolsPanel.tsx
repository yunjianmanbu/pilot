import { useCallback, useEffect, useMemo, useState } from 'react'
import type { ToolCatalogEntry, ToolRisk, WorkspaceSummary } from '../../../shared/types'
import { RefreshIcon, SearchIcon, WrenchIcon, XIcon } from '../icons'
import { getLocale, t } from '../i18n'

export type SourceFilter = 'all' | 'builtin' | 'control' | 'plugin'

// 插件单独排在最后：「全部」只列工具（内置/控制），插件工具不进这一屏。
const FILTERS: Array<{ key: SourceFilter; label: string }> = [
  { key: 'all', label: t('全部') },
  { key: 'builtin', label: t('内置') },
  { key: 'control', label: t('控制') },
  { key: 'plugin', label: t('插件') },
]

/**
 * 页签归属：「全部」只算工具，插件工具（source: plugin）只在「插件」页签出现。
 * 插件是用户装的扩展，和内置工具不是一类，混在同一屏里会被当成 Pilot 自带的工具。
 */
export function toolMatchesFilter(tool: ToolCatalogEntry, filter: SourceFilter): boolean {
  if (filter === 'all') return tool.source !== 'plugin'
  return tool.source === filter
}

function sourceLabel(tool: ToolCatalogEntry): string {
  if (tool.source === 'builtin') return t('内置')
  if (tool.source === 'control') return t('控制')
  // 两个插件都有 status 工具时，标签要能区分是谁的，否则两行看起来一样。
  if (tool.source === 'plugin') return tool.pluginName ? `${t('插件')} · ${tool.pluginName}` : t('插件')
  return t('工具')
}

function riskLabel(risk: ToolRisk): string {
  if (risk === 'write') return t('写文件')
  if (risk === 'exec') return t('运行命令')
  if (risk === 'control') return t('控制设备')
  return t('只读')
}

/** 中文界面用清单里的中文说明；英文界面与没有中文的条目回落到原文。 */
function descriptionOf(tool: ToolCatalogEntry): string {
  if (getLocale() === 'en') return tool.description
  return tool.descriptionZh || tool.description
}

/** 没启用的插件工具照样列出，但要说清为什么不能用。 */
function availability(tool: ToolCatalogEntry): { label: string; state: 'ok' | 'warn' } | null {
  if (tool.source !== 'plugin') return null
  if (tool.enabled === false) return { label: t('未启用'), state: 'warn' }
  return { label: t('可用'), state: 'ok' }
}

/**
 * 一张工具卡片。抽成独立组件是为了让测试能直接静态渲染一行——面板本身要先取清单
 * 才出内容，而「插件工具行」的文案与来源标签正是用户唯一能看见的证据。
 */
export function ToolCard({ tool }: { tool: ToolCatalogEntry }) {
  const state = availability(tool)
  return (
    <article className="tools-card">
      <div className="tools-card-head">
        <div>
          <h3>{tool.name}</h3>
          <div className="tools-meta">
            <span className={`tools-chip source-${tool.source}`}>{sourceLabel(tool)}</span>
            <span className="tools-chip">{riskLabel(tool.risk)}</span>
            <span className={`tools-chip${(tool.calls ?? 0) > 0 ? ' ok' : ''}`}>
              {t('调用 {v1} 次', { v1: tool.calls ?? 0 })}
            </span>
            {state ? <span className={`tools-chip ${state.state}`}>{state.label}</span> : null}
          </div>
        </div>
      </div>
      <p className="tools-description">{descriptionOf(tool)}</p>
    </article>
  )
}

/**
 * 左下角「工具」：这个工作区里一次运行可能拿到的全部工具，跨会话累计调用次数。
 *
 * 与「任务资源 → 可用工具」的区别是范围：那边只看当前会话用过的次数，
 * 这里回答「我这套工具到底有哪些、哪些真的在用、哪些装了没用过」。
 */
export function SystemToolsPanel({
  workspace,
  onError,
}: {
  workspace: WorkspaceSummary | null
  onError: (message: string) => void
}) {
  const [tools, setTools] = useState<ToolCatalogEntry[] | null>(null)
  const [filter, setFilter] = useState<SourceFilter>('all')
  const [query, setQuery] = useState('')
  const [loading, setLoading] = useState(false)

  const load = useCallback(() => {
    if (!workspace) {
      setTools([])
      return
    }
    setLoading(true)
    window.pilot
      .toolsCatalogForWorkspace(workspace.path)
      .then((list) => setTools(list))
      .catch((reason: unknown) => {
        onError(reason instanceof Error ? reason.message : String(reason))
        setTools([])
      })
      .finally(() => setLoading(false))
  }, [workspace, onError])

  useEffect(() => {
    load()
  }, [load])

  // 工具被登记、删除或批准状态变化后自动重新取一次，省掉手点刷新。
  useEffect(() => {
    if (!workspace) return undefined
    return window.pilot.onEvent((event) => {
      if (event.type === 'tools.changed' && event.workspacePath === workspace.path) load()
    })
  }, [workspace, load])

  const sorted = useMemo(() => {
    const list = [...(tools ?? [])]
    // 用得多的排前面：清单本身是「哪些工具在干活」的答案，按名字排会把它藏起来。
    list.sort((a, b) => (b.calls ?? 0) - (a.calls ?? 0) || a.name.localeCompare(b.name))
    return list
  }, [tools])

  const counts = useMemo(() => {
    const list = tools ?? []
    const count = (items: ToolCatalogEntry[]) => ({
      total: items.length,
      available: items.filter((tool) => tool.enabled !== false).length,
      used: items.filter((tool) => (tool.calls ?? 0) > 0).length,
      calls: items.reduce((sum, tool) => sum + (tool.calls ?? 0), 0),
    })
    // 插件工具单独计数：页面上的「个工具」只算工具，插件在「插件」页签里按插件工具计数。
    return {
      ...count(list.filter((tool) => tool.source !== 'plugin')),
      plugins: count(list.filter((tool) => tool.source === 'plugin')),
    }
  }, [tools])

  // 当前页签统计的是哪一类：插件页签看插件工具，其余页签看工具。
  const shown = filter === 'plugin' ? counts.plugins : counts

  const needle = query.trim().toLowerCase()
  const visible = useMemo(() => {
    const bySource = sorted.filter((tool) => toolMatchesFilter(tool, filter))
    if (!needle) return bySource
    // 搜索只过滤展示，不改清单与累计调用次数。
    return bySource.filter((tool) =>
      `${tool.name} ${tool.description ?? ''} ${tool.descriptionZh ?? ''} ${sourceLabel(tool)}`
        .toLowerCase()
        .includes(needle),
    )
  }, [sorted, filter, needle])

  if (!workspace) {
    return (
      <div className="page panel-page tools-page unified-page">
        <div className="page-head">
          <div>
            <div className="page-eyebrow">
              <WrenchIcon width={13} height={13} />
              {t('系统工具')}
            </div>
            <h1>{t('系统工具')}</h1>
            <p>{t('工具按工作区装载，因此先选一个工作区才能看到这套工具。')}</p>
          </div>
        </div>
        <div className="unified-empty empty-panel">
          <WrenchIcon width={30} height={30} />
          <strong>{t('还没有选择工作区')}</strong>
          <span>{t('选择一个工作区后，这里会列出内置、控制与插件工具。')}</span>
        </div>
      </div>
    )
  }

  return (
    <div className="page panel-page tools-page unified-page">
      <div className="page-head">
        <div>
          <div className="page-eyebrow">
            <WrenchIcon width={13} height={13} />
            {t('系统工具')}
          </div>
          <h1>{t('系统工具')}</h1>
          <p>
            {t('这里是 {v1} 里一次运行可能拿到的全部工具，调用次数是这个工作区所有会话的累计。', {
              v1: workspace.name,
            })}
          </p>
        </div>
        <div className="stat-strip">
          <div className="stat">
            <strong>{shown.total}</strong>
            <span>{filter === 'plugin' ? t('个插件工具') : t('个工具')}</span>
          </div>
          <div className="stat">
            <strong>{shown.available}</strong>
            <span>{t('个可用')}</span>
          </div>
          <div className="stat">
            <strong>{shown.used}</strong>
            <span>{t('个用过')}</span>
          </div>
        </div>
      </div>

      <div className="unified-toolbar">
        <div className="unified-search">
          <SearchIcon width={14} height={14} />
          <input
            type="search"
            value={query}
            placeholder={t('按名称或说明搜索工具')}
            aria-label={t('搜索工具')}
            onChange={(event) => setQuery(event.target.value)}
          />
          {query ? (
            <button
              type="button"
              className="knowledge-clear"
              aria-label={t('清空搜索')}
              onClick={() => setQuery('')}
            >
              <XIcon width={12} height={12} />
            </button>
          ) : null}
        </div>
        <div className="page-tabs" role="tablist" aria-label={t('工具来源')}>
          {FILTERS.map((entry) => (
            <button
              key={entry.key}
              type="button"
              role="tab"
              aria-selected={filter === entry.key}
              className={`page-tab${filter === entry.key ? ' is-active' : ''}`}
              onClick={() => setFilter(entry.key)}
            >
              {entry.label}
              {entry.key === 'plugin' && counts.plugins.total > 0 ? (
                <span className="page-tab-badge">{counts.plugins.total}</span>
              ) : null}
            </button>
          ))}
          <button
            type="button"
            className="page-tabs-refresh"
            title={t('重新读取工具清单')}
            aria-label={t('刷新')}
            onClick={load}
            disabled={loading}
          >
            {loading ? <i className="spinner tiny" /> : <RefreshIcon width={14} height={14} />}
          </button>
        </div>
      </div>

      {tools === null ? (
        <div className="unified-empty all-todos-empty">
          <i className="spinner" />
          {t('正在读取工具清单…')}
        </div>
      ) : visible.length === 0 ? (
        <div className="unified-empty all-todos-empty">
          <WrenchIcon width={26} height={26} />
          <strong>{filter === 'plugin' ? t('这一栏没有插件工具') : t('这一栏没有工具')}</strong>
          <span>
            {filter === 'plugin'
              ? t('启用插件后，它在清单里声明的工具会出现在这里。')
              : t('换个来源看看，或者让 Pilot 写一个自写工具。')}
          </span>
          {query ? (
            <button type="button" className="button" onClick={() => setQuery('')}>
              {t('清空搜索')}
            </button>
          ) : null}
          {filter !== 'all' ? (
            <button type="button" className="button" onClick={() => setFilter('all')}>
              {t('查看全部工具')}
            </button>
          ) : null}
        </div>
      ) : (
        <div className="tools-list tools-grid">
          {visible.map((tool) => (
            <ToolCard key={`${tool.source}:${tool.name}`} tool={tool} />
          ))}
        </div>
      )}

      <div className="tools-note">
        {t('累计调用 {v1} 次；这里的次数只统计已经执行过的调用，失败与拒绝的同样计入。', {
          v1: shown.calls,
        })}
      </div>

      {filter !== 'plugin' && counts.plugins.total > 0 ? (
        <div className="tools-note">
          <span>
            {t('插件工具不和工具混列：{v1} 个插件工具在「插件」页签。', {
              v1: counts.plugins.total,
            })}
          </span>{' '}
          <button type="button" className="link-btn" onClick={() => setFilter('plugin')}>
            {t('查看插件工具')}
          </button>
        </div>
      ) : null}
    </div>
  )
}
