import { useCallback, useEffect, useState } from 'react'
import type { FavoriteFile, FilePreview, WorkspaceSummary } from '../../../shared/types'
import { t } from '../i18n'
import { CopyIcon, PopoutIcon, RefreshIcon, SearchIcon, StarIcon, XIcon } from '../icons'
import { FilePreviewBody } from './FilePreviewBody'

/**
 * 收藏页：左边是收藏过的文件，右边直接预览。
 *
 * 收藏条目存的是「工作区根 + 相对路径」，所以这里既不需要先切工作区、也不受
 * 当前打开的工作区限制：一个收藏在哪个工作区里都能打开。文件被删除或改名后
 * 预览会抛错，这里只在预览区报一句，条目本身保留——用户自己决定要不要取消。
 */
export function FavoritesPanel({
  workspaces,
  refreshKey = 0,
  onError,
  onNotice,
}: {
  /** 只用于把工作区绝对路径显示成名字；收藏本身不依赖它。 */
  workspaces: WorkspaceSummary[]
  /** 在别处（预览头部）新增或取消收藏后 +1，这里据此重拉。 */
  refreshKey?: number
  onError?: (message: string) => void
  onNotice?: (message: string) => void
}) {
  const [items, setItems] = useState<FavoriteFile[] | null>(null)
  const [activeId, setActiveId] = useState<string | null>(null)
  const [preview, setPreview] = useState<FilePreview | null>(null)
  const [previewError, setPreviewError] = useState('')
  const [loading, setLoading] = useState(false)
  /** 只过滤收藏列表，不改收藏数据本身。 */
  const [query, setQuery] = useState('')

  const load = useCallback(async () => {
    try {
      const list = await window.pilot.favoriteFiles()
      setItems(list)
      setActiveId((current) => {
        if (current && list.some((entry) => entry.id === current)) return current
        return list[0]?.id ?? null
      })
    } catch (error) {
      onError?.(error instanceof Error ? error.message : String(error))
      setItems([])
    }
  }, [onError])

  useEffect(() => {
    void load()
  }, [load, refreshKey])

  const active = items?.find((entry) => entry.id === activeId) ?? null

  // 选中条目变了才去取预览：切来切去不该把已经在看的那个文件重读一遍。
  useEffect(() => {
    if (!active) {
      setPreview(null)
      setPreviewError('')
      return
    }
    let cancelled = false
    setLoading(true)
    setPreviewError('')
    void window.pilot
      .previewFile(active.workspace, active.path)
      .then((next) => {
        if (!cancelled) setPreview(next)
      })
      .catch((error: unknown) => {
        if (cancelled) return
        setPreview(null)
        setPreviewError(error instanceof Error ? error.message : String(error))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [active])

  const remove = useCallback(
    async (entry: FavoriteFile) => {
      try {
        const next = await window.pilot.removeFavoriteFile(entry.id)
        setItems(next)
        setActiveId((current) => (current === entry.id ? next[0]?.id ?? null : current))
        onNotice?.(t('已取消收藏'))
      } catch (error) {
        onError?.(error instanceof Error ? error.message : String(error))
      }
    },
    [onError, onNotice],
  )

  const workspaceName = (path: string): string =>
    workspaces.find((entry) => entry.path === path)?.name || path

  const needle = query.trim().toLowerCase()
  const filtered = (items ?? []).filter((entry) => {
    if (!needle) return true
    return (
      entry.name.toLowerCase().includes(needle) ||
      entry.path.toLowerCase().includes(needle) ||
      workspaceName(entry.workspace).toLowerCase().includes(needle)
    )
  })

  return (
    <div className="page favorites-page unified-page">
      <div className="page-head favorites-head">
        <div>
          <div className="page-eyebrow">
            <StarIcon width={13} height={13} />
            {t('收藏')}
          </div>
          <h1>{t('收藏的文件')}</h1>
          <p>
            {items === null
              ? t('加载中…')
              : items.length === 0
                ? t('还没有收藏的文件。')
                : needle
                  ? t('匹配 {v1} / 共 {v2} 个文件', { v1: filtered.length, v2: items.length })
                  : t('{v1} 个文件 · 在文件预览右上角点星标即加入', { v1: items.length })}
          </p>
        </div>
        <div className="unified-head-actions">
          <button
            type="button"
            className="icon-text-button"
            title={t('刷新')}
            aria-label={t('刷新')}
            disabled={items === null}
            onClick={() => void load()}
          >
            <RefreshIcon width={13} height={13} />
            {t('刷新')}
          </button>
        </div>
      </div>

      <div className="unified-toolbar favorites-toolbar">
        <div className="unified-search">
          <SearchIcon width={14} height={14} />
          <input
            type="search"
            value={query}
            placeholder={t('搜索收藏的文件名或路径')}
            aria-label={t('搜索收藏')}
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
        {query ? (
          <div className="unified-toolbar-end">
            <button type="button" className="button ghost small" onClick={() => setQuery('')}>
              {t('清除筛选')}
            </button>
          </div>
        ) : null}
      </div>

      <div className="favorites-body">
        <aside className="favorites-list" aria-label={t('收藏列表')}>
          {items === null ? (
            <p className="favorites-list-hint">{t('加载中…')}</p>
          ) : items.length === 0 ? (
            <div className="unified-empty compact all-todos-empty">
              <StarIcon width={18} height={18} />
              <strong>{t('还没有收藏')}</strong>
              <span>{t('在文件预览右上角点星标，就能把它收进这里，之后随时打开。')}</span>
            </div>
          ) : filtered.length === 0 ? (
            <div className="unified-empty compact all-todos-empty">
              <SearchIcon width={18} height={18} />
              <strong>{t('没有匹配的收藏')}</strong>
              <span>{t('换一个关键词，或清空搜索查看全部收藏。')}</span>
              <button type="button" className="button small" onClick={() => setQuery('')}>
                {t('清空搜索')}
              </button>
            </div>
          ) : (
            filtered.map((entry) => {
              const isActive = entry.id === activeId
              return (
                <div
                  key={entry.id}
                  role="button"
                  tabIndex={0}
                  className={`favorites-item${isActive ? ' is-active' : ''}`}
                  onClick={() => setActiveId(entry.id)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') setActiveId(entry.id)
                  }}
                >
                  <StarIcon width={14} height={14} />
                  <div className="favorites-item-text">
                    <div className="favorites-item-name" title={entry.path}>
                      {entry.name}
                    </div>
                    <div
                      className="favorites-item-path"
                      title={`${entry.workspace}/${entry.path}`}
                    >
                      {workspaceName(entry.workspace)} · {entry.path}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="icon-button"
                    title={t('在独立窗口打开，不影响正在执行的任务')}
                    aria-label={t('新窗口')}
                    onClick={(event) => {
                      // 收藏可能在别的工作区：`openDocument` 收到的是条目自己的根，
                      // 主进程会先用 `previewRootFor` 判这个根是否被放行。
                      event.stopPropagation()
                      void window.pilot
                        .openDocument(entry.workspace, entry.path)
                        .catch((error: unknown) =>
                          onError?.(error instanceof Error ? error.message : String(error)),
                        )
                    }}
                  >
                    <PopoutIcon width={13} height={13} />
                  </button>
                  <button
                    type="button"
                    className="icon-button"
                    title={t('取消收藏')}
                    onClick={(event) => {
                      event.stopPropagation()
                      void remove(entry)
                    }}
                  >
                    <XIcon width={13} height={13} />
                  </button>
                </div>
              )
            })
          )}
        </aside>

        <div className="favorites-preview">
          {active ? (
            <>
              <div className="favorites-preview-head">
                <span className="favorites-preview-ws">{workspaceName(active.workspace)}</span>
                <span className="favorites-preview-sep">/</span>
                <span className="favorites-preview-path" title={active.path}>
                  {active.path}
                </span>
                <button
                  type="button"
                  className="icon-button"
                  title={t('复制相对路径')}
                  onClick={() => {
                    void navigator.clipboard?.writeText(active.path)
                    onNotice?.(t('已复制路径'))
                  }}
                >
                  <CopyIcon width={14} height={14} />
                </button>
                <button
                  type="button"
                  className="icon-text-button"
                  onClick={() => {
                    void window.pilot
                      .revealFile(active.workspace, active.path)
                      .catch(() => undefined)
                  }}
                >
                  {t('在文件夹中显示')}
                </button>
              </div>
              <div className="favorites-preview-body">
                {previewError ? (
                  <p className="favorites-preview-error">
                    {t('打不开这个文件：{v1}', { v1: previewError })}
                  </p>
                ) : loading ? (
                  <p className="favorites-preview-hint">{t('加载中…')}</p>
                ) : preview ? (
                  <FilePreviewBody
                    preview={preview}
                    onNotice={onNotice}
                    workspacePath={active.workspace}
                    onOpenWindow={() => {
                      void window.pilot
                        .openDocument(active.workspace, active.path)
                        .catch((error: unknown) =>
                          onError?.(error instanceof Error ? error.message : String(error)),
                        )
                    }}
                  />
                ) : null}
              </div>
            </>
          ) : (
            <div className="favorites-preview-empty">
              <StarIcon width={20} height={20} />
              <span>{t('选一个收藏的文件查看内容')}</span>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
