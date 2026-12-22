/**
 * 远程桌面抓屏的纯函数：抓取尺寸计划、预算内编码降级、帧指纹。
 *
 * 为什么单独放一个不依赖 Electron 的文件：这几步决定清晰度（物理像素 vs 逻辑像素）、
 * 单帧会不会撞上中继 1MB 上限、以及「画面没变就不重传」，都是数值逻辑，放在这里
 * 可以被单测钉住，不必启动 Electron。
 */
import { createHash } from 'node:crypto'

export const MIN_CAPTURE_WIDTH = 320
export const MAX_CAPTURE_WIDTH = 2560
export const MIN_QUALITY = 20
export const MAX_QUALITY = 90
export const DEFAULT_MAX_WIDTH = 1280
export const DEFAULT_QUALITY = 55
/** 预算降级时质量的下限：再低就糊得看不清字了。 */
export const MIN_BUDGET_QUALITY = 25
export const QUALITY_STEP = 10
export const SIZE_STEP = 0.8

export interface CapturePlanInput {
  /** 逻辑宽（DIP）。 */
  displayWidth: number
  displayHeight: number
  /** 设备像素比；2x 屏上逻辑 1920 宽的屏幕实际有 3840 个物理像素。 */
  scaleFactor?: number
  maxWidth?: number
  quality?: number
}

export interface CapturePlan {
  /** 屏幕物理像素尺寸（例如 1920×1080@2x → 3840×2160）。 */
  pixelWidth: number
  pixelHeight: number
  /** 首次抓取的目标尺寸（物理像素，受 maxWidth 限制、不放大）。 */
  targetWidth: number
  targetHeight: number
  quality: number
}

export interface EncodeStep {
  width: number
  height: number
  quality: number
}

function clampInt(value: number, fallback: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.round(value)))
}

/**
 * 把逻辑屏幕尺寸换算成抓取目标。
 *
 * 之前直接拿逻辑尺寸当抓取尺寸，2x 高分屏上只抓到一半像素，字边缘发糊；
 * 这里按物理像素算，再用 maxWidth 限制上限。
 */
export function planCapture(input: CapturePlanInput): CapturePlan {
  const scale =
    Number.isFinite(input.scaleFactor) && (input.scaleFactor ?? 0) > 0 ? (input.scaleFactor as number) : 1
  const pixelWidth = Math.max(1, Math.round(input.displayWidth * scale))
  const pixelHeight = Math.max(1, Math.round(input.displayHeight * scale))
  const maxWidth = clampInt(
    input.maxWidth ?? DEFAULT_MAX_WIDTH,
    DEFAULT_MAX_WIDTH,
    MIN_CAPTURE_WIDTH,
    MAX_CAPTURE_WIDTH,
  )
  const quality = clampInt(input.quality ?? DEFAULT_QUALITY, DEFAULT_QUALITY, MIN_QUALITY, MAX_QUALITY)
  const ratio = Math.min(1, maxWidth / pixelWidth)
  return {
    pixelWidth,
    pixelHeight,
    targetWidth: Math.max(1, Math.round(pixelWidth * ratio)),
    targetHeight: Math.max(1, Math.round(pixelHeight * ratio)),
    quality,
  }
}

/**
 * 一帧超出字符预算时的下一步：先把 JPEG 质量往下调，到底了再缩尺寸并回补一些质量。
 * 返回 null 表示已经到下限，不再降。
 */
export function nextEncodeStep(current: EncodeStep, startQuality: number): EncodeStep | null {
  if (current.quality > MIN_BUDGET_QUALITY) {
    return { ...current, quality: Math.max(MIN_BUDGET_QUALITY, current.quality - QUALITY_STEP) }
  }
  const width = Math.round(current.width * SIZE_STEP)
  if (width < MIN_CAPTURE_WIDTH || width >= current.width) return null
  const height = Math.max(1, Math.round((current.height * width) / current.width))
  const quality = Math.min(MAX_QUALITY, Math.max(MIN_BUDGET_QUALITY, startQuality - QUALITY_STEP))
  return { width, height, quality }
}

/** 抓取内容指纹：同一份像素 + 同一组编码参数 → 同一个 id。 */
export function frameFingerprint(pixels: Uint8Array, params: string): string {
  const hash = createHash('sha1')
  hash.update(pixels)
  hash.update(params)
  return hash.digest('hex').slice(0, 24)
}

// 拉帧节拍（nextPollDelay）与自适应质量（nextPollQuality）放在
// shared/remote-desktop-poll.ts：渲染进程也要用，不能从 main 侧导入（那里带着
// node:crypto）。这里原样转出，单测与 main 侧用法不变。
export {
  FAST_ROUNDTRIP_MS,
  HEAVY_FRAME_CHARS,
  IDLE_POLL_MAX_MS,
  IDLE_POLL_STEP,
  MAX_SLOW_SCORE,
  QUALITY_BY_SLOW_SCORE,
  SLOW_ROUNDTRIP_MS,
  nextPollDelay,
  nextPollQuality,
  type PollDelayInput,
  type PollQuality,
  type PollQualityInput,
} from '../../shared/remote-desktop-poll'
