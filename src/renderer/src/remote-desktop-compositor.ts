/**
 * 远程桌面画面的离屏合成器：把被控端发来的分块增量（tiles）叠到上一帧上，
 * 得到一张完整的当前画面。
 *
 * 为什么不用 <img> + dataUrl：被控端改成只回变化的块后，每帧不再是一张完整
 * JPEG；控制端要自己维护一张「当前整屏」的画布，把每次变化的块按坐标画上去。
 * 画布只有一张、drawImage 是同步的，绘制过程中浏览器不会把中间状态画出来，
 * 所以原来为防换帧闪黑加的双层 <img> 也不再需要。
 *
 * 不直接依赖 DOM 的具体类型：画布与解码都由调用方注入，单测里用假实现即可。
 */
import type { RemoteDesktopTiles } from '../../shared/types'
import { planTileGrid } from '../../shared/remote-desktop-tiles'

export interface DrawContext {
  drawImage(image: unknown, x: number, y: number, width: number, height: number): void
}

export interface CanvasLike {
  width: number
  height: number
  getContext(kind: '2d'): DrawContext | null
}

export interface CompositorDeps {
  /** 创建一块指定像素尺寸的画布。 */
  createCanvas(width: number, height: number): CanvasLike
  /** 把 dataUrl 解码成可 drawImage 的图像源；失败时 reject。 */
  decode(dataUrl: string): Promise<unknown>
}

export class RemoteDesktopCompositor {
  private readonly deps: CompositorDeps
  private canvas: CanvasLike | null = null
  private context: DrawContext | null = null
  private width = 0
  private height = 0
  private cols = 0
  private rows = 0

  constructor(deps: CompositorDeps) {
    this.deps = deps
  }

  /** 当前合成出的整屏画布；还没有第一帧时为 null。 */
  get output(): CanvasLike | null {
    return this.canvas
  }

  get size(): { width: number; height: number } {
    return { width: this.width, height: this.height }
  }

  /** 整帧：重建合成画布并画入。尺寸变了也走这里。 */
  async applyFull(width: number, height: number, dataUrl: string): Promise<boolean> {
    if (width <= 0 || height <= 0 || !dataUrl) return false
    const image = await decodeOrNull(this.deps, dataUrl)
    if (!image) return false
    if (!this.canvas || this.width !== width || this.height !== height) {
      const canvas = this.deps.createCanvas(width, height)
      this.canvas = canvas
      this.context = canvas.getContext('2d')
      this.width = width
      this.height = height
    }
    if (!this.context) return false
    const grid = planTileGrid(width, height)
    this.cols = grid.cols
    this.rows = grid.rows
    this.context.drawImage(image, 0, 0, width, height)
    return true
  }

  /**
   * 分块增量：必须已有同尺寸、同网格的基础帧，且所有块都解码成功才一起画上去；
   * 否则一帧只画一半会让画面永久错位，返回 false 由调用方让下一次请求改成整帧。
   */
  async applyTiles(tiles: RemoteDesktopTiles): Promise<boolean> {
    if (!this.canvas || !this.context) return false
    if (tiles.width !== this.width || tiles.height !== this.height) return false
    if (tiles.cols !== this.cols || tiles.rows !== this.rows) return false
    if (tiles.items.length === 0) return false
    const images = await Promise.all(tiles.items.map((item) => decodeOrNull(this.deps, item.dataUrl)))
    if (images.some((image) => !image)) return false
    // 解码期间画布可能已被另一帧重置（例如整帧切了尺寸）：检查一下再画。
    if (!this.context) return false
    for (let i = 0; i < tiles.items.length; i += 1) {
      const item = tiles.items[i]
      if (!item) continue
      this.context.drawImage(images[i], item.x, item.y, item.width, item.height)
    }
    return true
  }
}

async function decodeOrNull(deps: CompositorDeps, dataUrl: string): Promise<unknown> {
  if (!dataUrl) return null
  try {
    return await deps.decode(dataUrl)
  } catch {
    return null
  }
}
