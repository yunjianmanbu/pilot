import { describe, expect, it } from 'vitest'
import { diffTileIndexes, planTileGrid, tileCount, tileRect } from '../src/shared/remote-desktop-tiles'
import { RemoteDesktopCompositor, type CanvasLike } from '../src/renderer/src/remote-desktop-compositor'
import type { RemoteDesktopTiles } from '../src/shared/types'

function fakeCanvas(): { canvas: CanvasLike; draws: Array<{ x: number; y: number; w: number; h: number; image: unknown }> } {
  const draws: Array<{ x: number; y: number; w: number; h: number; image: unknown }> = []
  const context = {
    drawImage: (image: unknown, x: number, y: number, w: number, h: number) => {
      draws.push({ image, x, y, w, h })
    },
  }
  return {
    canvas: { width: 0, height: 0, getContext: () => context },
    draws,
  }
}

function deps() {
  const created: Array<{ canvas: CanvasLike; draws: Array<{ x: number; y: number; w: number; h: number; image: unknown }> }> = []
  return {
    created,
    createCanvas: () => {
      const item = fakeCanvas()
      created.push(item)
      return item.canvas
    },
    decode: async (url: string): Promise<unknown> => {
      if (url.includes('bad')) throw new Error('decode failed')
      return `img:${url}`
    },
  }
}

describe('remote-desktop-tiles: 网格与差分', () => {
  it('1600×900 切成 7 列 4 行，块拼起来正好铺满整帧', () => {
    const grid = planTileGrid(1600, 900)
    expect(grid.cols).toBe(7)
    expect(grid.rows).toBe(4)
    expect(tileCount(grid)).toBe(28)
    const seen = new Set<number>()
    let covered = 0
    for (let index = 0; index < tileCount(grid); index += 1) {
      const rect = tileRect(grid, index)
      expect(rect.x).toBeGreaterThanOrEqual(0)
      expect(rect.y).toBeGreaterThanOrEqual(0)
      expect(rect.x + rect.width).toBeLessThanOrEqual(1600)
      expect(rect.y + rect.height).toBeLessThanOrEqual(900)
      seen.add(rect.x * 100000 + rect.y)
      covered += rect.width * rect.height
    }
    expect(seen.size).toBe(28)
    expect(covered).toBe(1600 * 900)
  })

  it('网格有上限，超宽屏不会碎成上百块', () => {
    const grid = planTileGrid(8000, 4000)
    expect(grid.cols).toBeLessThanOrEqual(12)
    expect(grid.rows).toBeLessThanOrEqual(12)
  })

  it('只报发生变化的块；尺寸不一致返回 null', () => {
    const grid = planTileGrid(64, 64) // 1 列 1 行
    const a = new Uint8Array(64 * 64 * 4)
    const b = new Uint8Array(64 * 64 * 4)
    expect(diffTileIndexes(a, b, grid)).toEqual([])
    b[(40 * 64 + 40) * 4] = 9
    expect(diffTileIndexes(a, b, grid)).toEqual([0])
    expect(diffTileIndexes(a, b.subarray(0, 10), grid)).toBeNull()
  })

  it('多块时只列出被改动的块索引', () => {
    const grid = planTileGrid(512, 512) // 2 列 2 行
    expect(tileCount(grid)).toBe(4)
    const a = new Uint8Array(512 * 512 * 4)
    const b = new Uint8Array(512 * 512 * 4)
    // 右下块（索引 3）里的一个像素变了
    b[((400 * 512 + 400) * 4) + 2] = 7
    expect(diffTileIndexes(a, b, grid)).toEqual([3])
  })
})

describe('RemoteDesktopCompositor: 整帧与分块合成', () => {
  it('没有基础帧时不能应用增量', async () => {
    const compositor = new RemoteDesktopCompositor(deps())
    const tiles: RemoteDesktopTiles = {
      cols: 1,
      rows: 1,
      width: 64,
      height: 64,
      items: [{ index: 0, x: 0, y: 0, width: 64, height: 64, dataUrl: 'data:image/jpeg;base64,A' }],
    }
    expect(await compositor.applyTiles(tiles)).toBe(false)
    expect(compositor.output).toBeNull()
  })

  it('整帧后画布尺寸正确，增量按坐标叠上去且不重建画布', async () => {
    const d = deps()
    const compositor = new RemoteDesktopCompositor(d)
    expect(await compositor.applyFull(512, 512, 'data:image/jpeg;base64,FULL')).toBe(true)
    expect(d.created).toHaveLength(1)
    expect(d.created[0]?.draws).toEqual([
      { x: 0, y: 0, w: 512, h: 512, image: 'img:data:image/jpeg;base64,FULL' },
    ])
    const tiles: RemoteDesktopTiles = {
      cols: 2,
      rows: 2,
      width: 512,
      height: 512,
      items: [
        { index: 1, x: 256, y: 0, width: 256, height: 256, dataUrl: 'data:image/jpeg;base64,T1' },
        { index: 3, x: 256, y: 256, width: 256, height: 256, dataUrl: 'data:image/jpeg;base64,T3' },
      ],
    }
    expect(await compositor.applyTiles(tiles)).toBe(true)
    expect(d.created).toHaveLength(1)
    expect(d.created[0]?.draws.slice(1)).toEqual([
      { x: 256, y: 0, w: 256, h: 256, image: 'img:data:image/jpeg;base64,T1' },
      { x: 256, y: 256, w: 256, h: 256, image: 'img:data:image/jpeg;base64,T3' },
    ])
  })

  it('有一块解码失败就整份不画，不会只画半帧', async () => {
    const d = deps()
    const compositor = new RemoteDesktopCompositor(d)
    await compositor.applyFull(512, 512, 'data:image/jpeg;base64,FULL')
    const before = d.created[0]?.draws.length ?? 0
    const tiles: RemoteDesktopTiles = {
      cols: 2,
      rows: 2,
      width: 512,
      height: 512,
      items: [
        { index: 0, x: 0, y: 0, width: 256, height: 256, dataUrl: 'data:image/jpeg;base64,OK' },
        { index: 1, x: 256, y: 0, width: 256, height: 256, dataUrl: 'data:image/jpeg;base64,bad' },
      ],
    }
    expect(await compositor.applyTiles(tiles)).toBe(false)
    expect(d.created[0]?.draws.length).toBe(before)
  })

  it('尺寸或网格对不上的增量被拒绝', async () => {
    const d = deps()
    const compositor = new RemoteDesktopCompositor(d)
    await compositor.applyFull(512, 512, 'data:image/jpeg;base64,FULL')
    const wrongSize: RemoteDesktopTiles = {
      cols: 2,
      rows: 2,
      width: 640,
      height: 640,
      items: [{ index: 0, x: 0, y: 0, width: 320, height: 320, dataUrl: 'data:image/jpeg;base64,A' }],
    }
    expect(await compositor.applyTiles(wrongSize)).toBe(false)
    const wrongGrid: RemoteDesktopTiles = {
      cols: 1,
      rows: 1,
      width: 512,
      height: 512,
      items: [{ index: 0, x: 0, y: 0, width: 512, height: 512, dataUrl: 'data:image/jpeg;base64,A' }],
    }
    expect(await compositor.applyTiles(wrongGrid)).toBe(false)
  })

  it('整帧尺寸变化时重建画布', async () => {
    const d = deps()
    const compositor = new RemoteDesktopCompositor(d)
    await compositor.applyFull(512, 512, 'data:image/jpeg;base64,A')
    await compositor.applyFull(800, 450, 'data:image/jpeg;base64,B')
    expect(d.created).toHaveLength(2)
    expect(compositor.size).toEqual({ width: 800, height: 450 })
  })
})
