/**
 * 远程桌面的分块（tiles）网格：把整屏切成若干矩形块，画面变化时只重传变化的块。
 *
 * 为什么：整屏 JPEG 每帧 160–230KB，中继往返 p50 约 260–450ms，帧率卡在 2–4fps。
 * 实际使用里大部分帧只有一小块在变（光标、输入框、滚动条），按块差分后单帧
 * 通常只剩几 KB 到几十 KB。网格推算与块比较放这里，被控端与渲染端共用同一份
 * 纯函数，两端不会算出不同的块边界。
 */
export const TILE_TARGET_PX = 256
export const MAX_TILE_COLS = 12
export const MAX_TILE_ROWS = 12

export interface TileGrid {
  cols: number
  rows: number
  /** 整帧像素宽高。 */
  width: number
  height: number
}

export interface TileRect {
  x: number
  y: number
  width: number
  height: number
}

/** 按目标块边长算网格；每块不超过约 TILE_TARGET_PX（网格数有上限，超宽屏不会碎成上百块）。 */
export function planTileGrid(width: number, height: number): TileGrid {
  const w = Math.max(1, Math.round(width))
  const h = Math.max(1, Math.round(height))
  const cols = Math.min(MAX_TILE_COLS, Math.max(1, Math.ceil(w / TILE_TARGET_PX)))
  const rows = Math.min(MAX_TILE_ROWS, Math.max(1, Math.ceil(h / TILE_TARGET_PX)))
  return { cols, rows, width: w, height: h }
}

export function tileCount(grid: TileGrid): number {
  return grid.cols * grid.rows
}

/** 第 index 块在整帧里的矩形（index 越界时夹到范围内）。 */
export function tileRect(grid: TileGrid, index: number): TileRect {
  const total = tileCount(grid)
  const safeIndex = Math.min(Math.max(0, Math.floor(index)), Math.max(0, total - 1))
  const col = safeIndex % grid.cols
  const row = Math.floor(safeIndex / grid.cols)
  const tileWidth = Math.ceil(grid.width / grid.cols)
  const tileHeight = Math.ceil(grid.height / grid.rows)
  const x = Math.min(grid.width - 1, col * tileWidth)
  const y = Math.min(grid.height - 1, row * tileHeight)
  return {
    x,
    y,
    width: Math.max(0, Math.min(tileWidth, grid.width - x)),
    height: Math.max(0, Math.min(tileHeight, grid.height - y)),
  }
}

/**
 * 比较两帧原始像素（每像素 pixelBytes 字节），返回发生变化的块索引（按网格顺序）。
 * 尺寸不一致返回 null，让调用方回退整帧。
 */
export function diffTileIndexes(
  previous: Uint8Array,
  next: Uint8Array,
  grid: TileGrid,
  pixelBytes = 4,
): number[] | null {
  const expected = grid.width * grid.height * pixelBytes
  if (previous.length !== expected || next.length !== expected) return null
  const stride = grid.width * pixelBytes
  const changed: number[] = []
  for (let index = 0; index < tileCount(grid); index += 1) {
    const rect = tileRect(grid, index)
    if (rect.width <= 0 || rect.height <= 0) continue
    let differs = false
    for (let y = rect.y; y < rect.y + rect.height && !differs; y += 1) {
      const start = y * stride + rect.x * pixelBytes
      const end = start + rect.width * pixelBytes
      for (let i = start; i < end; i += 1) {
        if (previous[i] !== next[i]) {
          differs = true
          break
        }
      }
    }
    if (differs) changed.push(index)
  }
  return changed
}
