/**
 * 远程桌面拉帧节拍（控制端与单测共用，纯函数、不依赖 Electron）。
 *
 * 为什么：对端「画面没变只回 unchanged」省掉了图像字节，但请求仍按固定
 * 30–110ms 往返；静止时把空轮询逐轮放大到 350ms 一次，连接与对端 CPU 都空出来；
 * 重帧（大图或慢往返）时放慢一点让上一帧先渲染完，避免越拉越堵。点击、滚轮、
 * 按键另有 40ms 补帧，不受这里的慢节拍影响。
 */

/** 画面静止时每轮把间隔放大到上一轮的 1.6 倍。 */
export const IDLE_POLL_STEP = 1.6
/** 静止轮询的间隔上限（毫秒）。 */
export const IDLE_POLL_MAX_MS = 350
/** 大帧阈值（data URL 字符数，约 315KB JPEG）。 */
export const HEAVY_FRAME_CHARS = 420_000
/** 重帧时每轮放大 1.25 倍，最多到基础间隔的 1.35 倍。 */
export const HEAVY_POLL_STEP = 1.25
export const HEAVY_POLL_FACTOR = 1.35

/** 一次拉帧返回后的间隔计算输入。 */
export interface PollDelayInput {
  /** 档位设定的基础间隔（有画面变化时的目标帧间隔）。 */
  baseMs: number
  /** 这一轮对端是否回了「画面没变」。 */
  unchanged: boolean
  /** 这一轮取帧耗时（毫秒，含往返）。 */
  elapsedMs: number
  /** 这一轮图像 data URL 的字符数；unchanged 时为 0。 */
  frameChars: number
  /** 当前正在使用的间隔。 */
  currentMs: number
}

/** 下一轮拉帧前要等的毫秒数。 */
export function nextPollDelay(input: PollDelayInput): number {
  const base = Math.max(1, Math.round(Number.isFinite(input.baseMs) ? input.baseMs : 1))
  const current = Math.max(base, Math.round(Number.isFinite(input.currentMs) ? input.currentMs : base))
  if (input.unchanged) {
    return Math.max(base, Math.min(IDLE_POLL_MAX_MS, Math.round(current * IDLE_POLL_STEP)))
  }
  const slowRoundTrip = Number.isFinite(input.elapsedMs) && input.elapsedMs > base * 1.5
  const heavy = input.frameChars > HEAVY_FRAME_CHARS || slowRoundTrip
  if (!heavy) return base
  const ceiling = Math.max(base, Math.round(base * HEAVY_POLL_FACTOR))
  return Math.min(ceiling, Math.max(base, Math.round(current * HEAVY_POLL_STEP)))
}
