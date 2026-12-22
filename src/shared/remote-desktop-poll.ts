/**
 * 远程桌面拉帧节拍与自适应质量（控制端与单测共用，纯函数、不依赖 Electron）。
 *
 * 为什么：对端「画面没变只回 unchanged」省掉了图像字节，但请求仍要一次往返；
 * 静止时把空轮询逐轮放大到 350ms 一次，连接与对端 CPU 都空出来。有变化的帧里，
 * 档位给的 intervalMs 是「目标帧周期」而不是「往返之后再等的时长」——往返本身
 * 已经超过周期时立刻发下一帧，否则每轮白等一截、帧率被无谓压低。
 *
 * 自适应质量：真机实测（mac-mini 经中继）一次整帧往返 1600 宽 q75 约 370ms、
 * q88 约 480ms，编码与传输都随质量涨；若每帧都按档位上限编码，滚动时只能跑到
 * 2–3 fps。连着几轮慢帧就把质量逐级往下压（最多降到上限的 60%），画面一静止
 * 或变快再逐级恢复，停下来的那一帧仍是档位原画质。
 */

/** 画面静止时每轮把间隔放大到上一轮的 1.6 倍。 */
export const IDLE_POLL_STEP = 1.6
/** 静止轮询的间隔上限（毫秒）。 */
export const IDLE_POLL_MAX_MS = 350
/** 大帧阈值（data URL 字符数，约 315KB JPEG）。 */
export const HEAVY_FRAME_CHARS = 420_000
/** 一轮往返慢到这个毫秒数就算「忙帧」，该降质量。 */
export const SLOW_ROUNDTRIP_MS = 260
/** 一轮往返快到这个毫秒数以内且不是大帧，算「轻快帧」，可以降一档慢度。 */
export const FAST_ROUNDTRIP_MS = 180
/** 慢度分数上限：0 = 档位原画质，3 = 自适应最低质量。 */
export const MAX_SLOW_SCORE = 3
/** 各慢度对应的质量系数（乘到档位质量上）。 */
export const QUALITY_BY_SLOW_SCORE = [1, 0.85, 0.72, 0.6] as const

/** 一次拉帧返回后的间隔计算输入。 */
export interface PollDelayInput {
  /** 档位设定的基础间隔；有画面变化时它是最小帧周期。 */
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
  // 有变化的帧：base 是目标周期，不是「往返之后再等」。往返已经超过周期就立刻发。
  const elapsed = Number.isFinite(input.elapsedMs) && input.elapsedMs > 0 ? input.elapsedMs : 0
  return Math.max(0, base - Math.round(elapsed))
}

/** 一次拉帧返回后的自适应质量输入。 */
export interface PollQualityInput {
  /** 档位设定的质量上限（也是静止后要恢复到的质量）。 */
  preset: number
  /** 这一轮对端是否回了「画面没变」。 */
  unchanged: boolean
  /** 这一轮取帧耗时（毫秒，含往返）。 */
  elapsedMs: number
  /** 这一轮图像 data URL 的字符数；unchanged 时为 0。 */
  frameChars: number
  /** 上一轮结束时的慢度分数。 */
  slowScore: number
}

/** 下一轮请求要用的质量与新的慢度分数。 */
export interface PollQuality {
  quality: number
  slowScore: number
}

/** 下一轮拉帧的 quality 参数：慢帧逐级降、静止或快帧逐级恢复，带滞回不来回抖。 */
export function nextPollQuality(input: PollQualityInput): PollQuality {
  const preset = Math.max(20, Math.min(90, Math.round(Number.isFinite(input.preset) ? input.preset : 55)))
  const prev = Math.max(
    0,
    Math.min(MAX_SLOW_SCORE, Math.round(Number.isFinite(input.slowScore) ? input.slowScore : 0)),
  )
  let score = prev
  if (input.unchanged) {
    // 画面静下来逐轮恢复画质：停下来的那一帧回到档位原画质，看清楚文字。
    score = Math.max(0, prev - 1)
  } else {
    const elapsed = Number.isFinite(input.elapsedMs) ? input.elapsedMs : 0
    const slow = elapsed >= SLOW_ROUNDTRIP_MS || input.frameChars > HEAVY_FRAME_CHARS
    const fast = elapsed <= FAST_ROUNDTRIP_MS && input.frameChars <= HEAVY_FRAME_CHARS
    if (slow) score = Math.min(MAX_SLOW_SCORE, prev + 1)
    else if (fast) score = Math.max(0, prev - 1)
  }
  const ratio = QUALITY_BY_SLOW_SCORE[score] ?? 1
  return { quality: Math.max(20, Math.round(preset * ratio)), slowScore: score }
}
