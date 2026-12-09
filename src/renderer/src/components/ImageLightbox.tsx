import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import { ChevronIcon, XIcon } from '../icons'
import { t } from '../i18n'
import { useEscapeClose } from './useEscapeClose'

/**
 * 图片放大预览。
 *
 * 会话里发的图是缩略图（`.user-image` 最大 220×160），截图里的文字和图中的
 * 细节在那个尺寸下读不出来，所以点一下要看得到原图。这里用一层覆盖整窗的
 * 遮罩，而不是新开窗口：图片属于这条消息，关掉就回到原来的滚动位置。
 *
 * 交互与系统看图一致：点遮罩或 Esc 关闭，← → 在同一条消息的多张图之间切换，
 * 点图片本身放大到 1:1（再点回到适应窗口）。
 *
 * 为什么自己写而不是复用 `.modal-backdrop`：那个类被设置弹框用着，带
 * `padding: 26px` 与居中的卡片外观；看图需要的是黑底、无边距、图片按比例铺满。
 *
 * 为什么挂到 `document.body` 而不是就地渲染：待发缩略图在 `.composer-dock`
 * （`position: relative; z-index: 6`）里，那里是独立的层叠上下文，遮罩的
 * `z-index: 300` 只在这个上下文内比较，整层会被侧栏（15）与顶栏（10）盖住，
 * 图片右边被切掉一截。挂到 body 后 fixed 遮罩才真的盖满整窗。
 */
export function ImageLightbox({
  images,
  index = 0,
  alt,
  onClose,
}: {
  /** 可切换的图片列表，通常是同一条消息里的全部图片。 */
  images: string[]
  /** 打开时显示第几张。 */
  index?: number
  /** 无障碍名称：图片本身没有替代文本（用户发的截图）。 */
  alt?: string
  onClose: () => void
}) {
  const total = images.length
  const [at, setAt] = useState(() => Math.min(Math.max(index, 0), Math.max(total - 1, 0)))
  const [zoomed, setZoomed] = useState(false)
  const rootRef = useRef<HTMLDivElement | null>(null)

  useEscapeClose(onClose, total > 0)

  // 换图后回到「适应窗口」，否则上一张的放大状态会带到下一张上。
  useEffect(() => {
    setZoomed(false)
  }, [at])

  // 打开时把焦点交给遮罩本身：键盘 ← → 与 Tab 都从这层开始，不会穿透到
  // 后面的输入框里（输入框此时仍在文档里，只是被遮住了）。
  useEffect(() => {
    rootRef.current?.focus()
  }, [])

  const step = (delta: number) => {
    if (total < 2) return
    setAt((current) => (current + delta + total) % total)
  }

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowLeft') {
      event.preventDefault()
      step(-1)
    } else if (event.key === 'ArrowRight') {
      event.preventDefault()
      step(1)
    }
  }

  const src = images[at]
  if (!src) return null

  const layer = (
    <div
      className="image-lightbox"
      role="dialog"
      aria-modal="true"
      aria-label={alt || t('图片预览')}
      tabIndex={-1}
      ref={rootRef}
      onKeyDown={onKeyDown}
      onClick={onClose}
    >
      <button
        type="button"
        className="image-lightbox-close"
        aria-label={t('关闭预览')}
        onClick={onClose}
      >
        <XIcon width={16} height={16} />
      </button>
      {total > 1 ? (
        <>
          <button
            type="button"
            className="image-lightbox-nav prev"
            aria-label={t('上一张')}
            onClick={(event) => {
              event.stopPropagation()
              step(-1)
            }}
          >
            <ChevronIcon width={20} height={20} />
          </button>
          <button
            type="button"
            className="image-lightbox-nav next"
            aria-label={t('下一张')}
            onClick={(event) => {
              event.stopPropagation()
              step(1)
            }}
          >
            <ChevronIcon width={20} height={20} />
          </button>
          <span className="image-lightbox-count">{`${at + 1} / ${total}`}</span>
        </>
      ) : null}
      <img
        className={`image-lightbox-img${zoomed ? ' zoomed' : ''}`}
        src={src}
        alt={alt || t('用户发送的图片')}
        onClick={(event) => {
          event.stopPropagation()
          setZoomed((value) => !value)
        }}
      />
    </div>
  )

  // 静态渲染（测试里的 renderToStaticMarkup）没有 document，portals 也不被支持，
  // 这时直接返回节点本身，断言的 DOM 结构保持一致。
  return typeof document === 'undefined' ? layer : createPortal(layer, document.body)
}
