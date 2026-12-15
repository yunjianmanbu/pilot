/**
 * 正文图片「占多大」的规则。
 *
 * 为什么单独一个纯模块：图片是正文里唯一「先不知道多大、字节到齐才知道」的
 * 元素。它在流式输出中途从 0 高长到实际高度，下面的文字、跟随滚动就会被反复
 * 顶动——这正是「回答里有图就抖」的成因。把尺寸规则提出来，就能单测，不必起
 * 窗口去量像素。
 */

/**
 * 尺寸未定时占位框的宽高比：16:10。
 *
 * 选它是因为回答里出现的图绝大多数是截图、示意图、终端截屏，落在 16:10 附近；
 * 比例接近，占位换成真图时的高度差就小。它只在「图还没到」的几百毫秒里起作用，
 * 不参与任何真实排版计算。
 */
export const PLACEHOLDER_RATIO = '16 / 10'

export interface ImageFrame {
  width: number
  height: number
}

/**
 * 浏览器报出来的尺寸能不能用。
 *
 * `naturalWidth` 在字节还没解码、或者 URL 打不开时是 0。拿它去算
 * `aspect-ratio` 会得到 `0 / 0`，浏览器按无效值丢弃，图片又退回「高度未知」，
 * 白抖一次。所以这里只认正数，并且先四舍五入——`aspect-ratio` 上带小数没有
 * 好处，反而让相邻两次渲染的样式字符串不同。
 */
export function usableFrame(width: number, height: number): ImageFrame | null {
  if (!Number.isFinite(width) || !Number.isFinite(height)) return null
  if (width <= 0 || height <= 0) return null
  return { width: Math.round(width), height: Math.round(height) }
}

/**
 * `aspect-ratio` 的值：已知尺寸用真实比例，未知时退回占位比例。
 *
 * 图片插入 DOM 时就带着它，浏览器不必等字节到齐才知道这段占多高——高度在插入
 * 的那一刻就是最终值，不会再回流一次。
 */
export function frameRatio(frame: ImageFrame | null): string {
  const usable = frame ? usableFrame(frame.width, frame.height) : null
  return usable ? `${usable.width} / ${usable.height}` : PLACEHOLDER_RATIO
}

/**
 * 尺寸未知时占位框的最大宽度（px），与 `03-markdown-composer.css` 里的
 * `.md-image-frame` 保持一致。它只决定「还不知道多大」的那一段时间里占位有多宽。
 */
export const PLACEHOLDER_MAX_WIDTH = 360

/**
 * 图片的排版几何：占位框和真图都用这一份。
 *
 * 只有两者宽高完全一致，占位换成图时才「不推正文」——高度早在占位那一帧就是
 * 最终值了。宽度写成 `min(100%, Npx)`：真图被 `.markdown img { max-width:100% }`
 * 压到容器宽时，占位也压到同一宽度，算出来的高度自然相同。
 */
export interface FrameBox {
  width: string
  aspectRatio: string
}

export function frameBox(frame: ImageFrame | null): FrameBox {
  const usable = frame ? usableFrame(frame.width, frame.height) : null
  const maxWidth = usable ? usable.width : PLACEHOLDER_MAX_WIDTH
  return {
    width: `min(100%, ${maxWidth}px)`,
    aspectRatio: usable ? `${usable.width} / ${usable.height}` : PLACEHOLDER_RATIO,
  }
}

/**
 * 已经量过的图片尺寸，按地址缓存。
 *
 * 为什么需要缓存：回答结束后正式消息会带着同一张图重新挂载一次（流式区卸掉、
 * 消息列表接上）。没有缓存时这次挂载又从「16:10 占位」开始，等图片字节到齐
 * 才长到真实高度——用户看到的就是「明明已经出现过，又抖了一下」。命中缓存时
 * 第一帧就是最终几何，一次位移都没有。
 *
 * 上限 200 条、先进先出：一篇长回答最多几十张图，超出说明在翻很久以前的历史，
 * 那时重新量一次也不贵。缓存键是解析后的绝对 URL，同图不同写法不会互相覆盖。
 */
const MAX_CACHED_FRAMES = 200
const frameCache = new Map<string, ImageFrame>()

export function cachedFrame(src: string): ImageFrame | null {
  const hit = frameCache.get(src)
  if (!hit) return null
  // 命中后挪到队尾，让常用的图留下。
  frameCache.delete(src)
  frameCache.set(src, hit)
  return hit
}

/** 记下一次量到的尺寸；尺寸不可用（0 / NaN）时清掉旧记录，避免留着错的。 */
export function rememberFrame(src: string, width: number, height: number): ImageFrame | null {
  const usable = usableFrame(width, height)
  if (!usable) {
    frameCache.delete(src)
    return null
  }
  frameCache.delete(src)
  frameCache.set(src, usable)
  while (frameCache.size > MAX_CACHED_FRAMES) {
    const oldest = frameCache.keys().next()
    if (oldest.done) break
    frameCache.delete(oldest.value)
  }
  return usable
}

/** 清空缓存。只有测试需要：尺寸缓存是进程级的，用例之间不能互相污染。 */
export function clearFrameCache(): void {
  frameCache.clear()
}
