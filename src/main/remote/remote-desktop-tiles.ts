/**
 * 校验并整理对端返回的远程桌面分块增量（纯函数，便于单测）。
 *
 * 为什么单独放：对端是另一台机器上的插件，发回来的 `tiles` 是外部输入。
 * 任何一块缺失、越界或不是图片，都整份丢弃并回退成「对端没有返回画面」，
 * 不让渲染层拿到半截数据去合。
 */
import type { RemoteDesktopTile, RemoteDesktopTiles } from '../../shared/types'

/** 网格上限 12×12；这里再多拦一层，防对端发超大数组。 */
export const MAX_REMOTE_DESKTOP_TILES = 144
export const MAX_TILE_GRID_SIDE = 12

function positive(raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return null
  const rounded = Math.round(raw)
  return rounded > 0 ? rounded : null
}

export function parseRemoteDesktopTiles(value: unknown): RemoteDesktopTiles | undefined {
  if (!value || typeof value !== 'object') return undefined
  const record = value as Record<string, unknown>
  const cols = positive(record['cols'])
  const rows = positive(record['rows'])
  const width = positive(record['width'])
  const height = positive(record['height'])
  if (!cols || !rows || !width || !height) return undefined
  if (cols > MAX_TILE_GRID_SIDE || rows > MAX_TILE_GRID_SIDE) return undefined
  const rawItems = Array.isArray(record['items']) ? record['items'] : []
  if (rawItems.length === 0 || rawItems.length > MAX_REMOTE_DESKTOP_TILES) return undefined
  const items: RemoteDesktopTile[] = []
  for (const raw of rawItems) {
    if (!raw || typeof raw !== 'object') return undefined
    const item = raw as Record<string, unknown>
    const x = Math.round(Number(item['x']))
    const y = Math.round(Number(item['y']))
    const index = Math.round(Number(item['index']))
    const tileWidth = positive(item['width'])
    const tileHeight = positive(item['height'])
    const dataUrl = typeof item['dataUrl'] === 'string' ? item['dataUrl'] : ''
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(index)) return undefined
    if (!tileWidth || !tileHeight) return undefined
    if (x < 0 || y < 0 || x + tileWidth > width || y + tileHeight > height) return undefined
    if (!dataUrl.startsWith('data:image/')) return undefined
    items.push({ index, x, y, width: tileWidth, height: tileHeight, dataUrl })
  }
  return { cols, rows, width, height, items }
}
