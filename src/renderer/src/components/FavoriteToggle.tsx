import { useEffect, useState } from 'react'
import { t } from '../i18n'
import { StarIcon } from '../icons'

/**
 * 预览头部那颗星标：把当前文件加进收藏 / 从收藏里拿掉。
 *
 * 状态从主进程读（收藏是落盘数据，不是界面状态），所以每次挂载都重查一次；
 * 同一个文件在别的窗口被取消收藏后，这里下一次挂载就会显示成未收藏。
 */
export function FavoriteToggle({
  workspace,
  path,
  onNotice,
}: {
  workspace: string
  path: string
  onNotice?: (message: string) => void
}) {
  // undefined = 还没查到；null = 查到了，不在收藏里。
  const [favoriteId, setFavoriteId] = useState<string | null | undefined>(undefined)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let cancelled = false
    setFavoriteId(undefined)
    void window.pilot
      .favoriteFiles()
      .then((list) => {
        if (cancelled) return
        const hit = list.find((entry) => entry.workspace === workspace && entry.path === path)
        setFavoriteId(hit?.id ?? null)
      })
      .catch(() => {
        if (!cancelled) setFavoriteId(null)
      })
    return () => {
      cancelled = true
    }
  }, [workspace, path])

  const toggle = async () => {
    if (busy || favoriteId === undefined) return
    setBusy(true)
    try {
      if (favoriteId) {
        const next = await window.pilot.removeFavoriteFile(favoriteId)
        setFavoriteId(next.some((entry) => entry.workspace === workspace && entry.path === path)
          ? next.find((entry) => entry.workspace === workspace && entry.path === path)?.id ?? null
          : null)
        onNotice?.(t('已取消收藏'))
      } else {
        const next = await window.pilot.addFavoriteFile({ workspace, path })
        const hit = next.find((entry) => entry.workspace === workspace && entry.path === path)
        setFavoriteId(hit?.id ?? null)
        onNotice?.(t('已加入收藏'))
      }
    } catch (error) {
      onNotice?.(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const active = Boolean(favoriteId)
  return (
    <button
      type="button"
      className="icon-button"
      title={active ? t('取消收藏') : t('收藏这个文件')}
      aria-pressed={active}
      disabled={busy || favoriteId === undefined}
      onClick={() => {
        void toggle()
      }}
      style={active ? { color: '#f0b429' } : undefined}
    >
      <StarIcon width={14} height={14} />
    </button>
  )
}
