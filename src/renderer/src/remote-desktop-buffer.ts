/**
 * 远程桌面的画面双缓冲。
 *
 * 每一帧是整屏换图：`<img src>` 一换，Chromium 要异步解码新位图，这段时间里
 * 那块区域先空着——露出来的是舞台上 `#000000` 的底色，肉眼就是整屏黑一下。
 * 所以新帧上屏分两步：先在离屏 Image 里解码完成，再把上一帧退到底层垫着；
 * 新帧绘制到位之前，看到的始终是一张完整画面，不会是黑底。
 */
import type { RemoteDesktopFrame } from '../../shared/types'

export interface RemoteDesktopBuffer {
  /** 正在显示的一帧。 */
  current: RemoteDesktopFrame | null
  /** 垫在 current 下面的上一帧，顶住换帧瞬间。 */
  previous: RemoteDesktopFrame | null
}

export const EMPTY_REMOTE_DESKTOP_BUFFER: RemoteDesktopBuffer = { current: null, previous: null }

/**
 * 新帧上屏：旧帧退到底层而不是立刻卸掉。
 * `unchanged`（没有 dataUrl）或与当前同一张图时不换层，只保留现有画面。
 */
export function pushRemoteDesktopFrame(
  buffer: RemoteDesktopBuffer,
  next: RemoteDesktopFrame | null | undefined,
): RemoteDesktopBuffer {
  if (!next || next.unchanged || !next.dataUrl) return buffer
  if (buffer.current && buffer.current.dataUrl === next.dataUrl) {
    return buffer.current === next ? buffer : { ...buffer, current: next }
  }
  return { current: next, previous: buffer.current }
}

/**
 * 在离屏 Image 里把新帧的 dataUrl 解码成位图，返回是否成功。
 * 失败（含空串）不算错——调用方照常上屏，不能因为预解码卡住画面。
 */
export function decodeRemoteDesktopDataUrl(
  dataUrl: string,
  decode?: (src: string) => Promise<void>,
): Promise<boolean> {
  if (!dataUrl) return Promise.resolve(false)
  let pending: Promise<void>
  try {
    pending = (decode ?? decodeWithImage)(dataUrl)
  } catch {
    return Promise.resolve(false)
  }
  return Promise.resolve(pending).then(
    () => true,
    () => false,
  )
}

function decodeWithImage(src: string): Promise<void> {
  const img = new Image()
  img.decoding = 'async'
  img.src = src
  if (typeof img.decode === 'function') return img.decode()
  return new Promise<void>((resolve, reject) => {
    img.onload = () => resolve()
    img.onerror = () => reject(new Error('image decode failed'))
  })
}
