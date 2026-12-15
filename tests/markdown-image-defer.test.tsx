import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it } from 'vitest'
import { setLocale } from '../src/renderer/src/i18n'
import { Markdown } from '../src/renderer/src/components/Markdown'
import {
  cachedFrame,
  clearFrameCache,
  frameBox,
  frameRatio,
  PLACEHOLDER_MAX_WIDTH,
  PLACEHOLDER_RATIO,
  rememberFrame,
  usableFrame,
} from '../src/renderer/src/media-frame'

setLocale('zh-CN')

beforeEach(() => clearFrameCache())

/**
 * 「回答里有图就抖」的回归断言。
 *
 * 抖动的机理不是重量级组件，而是同一段正文被反复重排：流式每一帧重新解析
 * markdown，`<img>` 的字节又陆续到齐，高度就在 0 与实际之间来回，下面的文字和
 * 跟随滚动被反复顶动。修法是「图片最后渲染」——流式期间只画固定比例的占位，
 * 本轮结束后才让图带着已知尺寸一次性进 DOM。这里锁的就是这两件事。
 */
describe('正文图片延迟渲染', () => {
  const content = '结果是这张图：\n\n![走势图](pilot-media://local/Y2hhcnQucG5n)\n\n可以看到峰值。'

  it('流式期间只画占位，不发起图片请求', () => {
    const html = renderToStaticMarkup(<Markdown content={content} streaming />)
    expect(html).toContain('md-image-frame')
    expect(html).toContain('data-state="deferred"')
    // 关键：没有 <img> 就没有「高度从 0 长到实际」这一下。
    expect(html).not.toContain('<img')
    // 正文在图片前后都照常渲染，占位不吞字。
    expect(html).toContain('可以看到峰值。')
  })

  it('流式结束后也先占位，等尺寸到手才换成图片', () => {
    const html = renderToStaticMarkup(<Markdown content={content} />)
    expect(html).toContain('data-state="loading"')
    expect(html).not.toContain('<img')
  })

  it('占位记着原始地址，导出时才能还原成图片', () => {
    const html = renderToStaticMarkup(<Markdown content={content} />)
    expect(html).toContain('data-md-src="pilot-media://local/Y2hhcnQucG5n"')
    expect(html).toContain('data-md-alt="走势图"')
    expect(html).toContain('md-image-frame zoomable')
  })

  it('没有地址的引用（被 urlTransform 清空的 javascript:）什么都不画', () => {
    const html = renderToStaticMarkup(<Markdown content={'![x](javascript:alert(1))'} />)
    expect(html).not.toContain('md-image-frame')
    expect(html).not.toContain('javascript:')
  })
})

describe('占位尺寸', () => {
  it('尺寸未知时用占位比例', () => {
    expect(frameRatio(null)).toBe(PLACEHOLDER_RATIO)
  })

  it('已知尺寸按真实比例算，并取整避免每帧样式漂移', () => {
    expect(frameRatio(usableFrame(800, 600))).toBe('800 / 600')
    expect(frameRatio(usableFrame(1023.6, 768.2))).toBe('1024 / 768')
  })

  it('浏览器报的 0 尺寸不算数：那会让高度回到未知，白抖一次', () => {
    expect(usableFrame(0, 0)).toBeNull()
    expect(usableFrame(800, 0)).toBeNull()
    expect(usableFrame(Number.NaN, 10)).toBeNull()
  })
})

/**
 * 占位与真图必须占同一块地方，否则「换成图片」这一步会把正文顶一次。
 */
describe('占位与真图共用几何', () => {
  it('尺寸未知：按占位比例，宽度上限与样式里的兜底值一致', () => {
    expect(frameBox(null)).toEqual({
      width: `min(100%, ${PLACEHOLDER_MAX_WIDTH}px)`,
      aspectRatio: PLACEHOLDER_RATIO,
    })
  })

  it('尺寸已知：宽度就用图片自身宽度，比例就是真实比例', () => {
    expect(frameBox(usableFrame(192, 192))).toEqual({
      width: 'min(100%, 192px)',
      aspectRatio: '192 / 192',
    })
  })

  it('比容器宽的图：占位也被压到 100%，算出来的高度与 max-width 下的真图相同', () => {
    const box = frameBox(usableFrame(1600, 900))
    expect(box.width).toBe('min(100%, 1600px)')
    expect(box.aspectRatio).toBe('1600 / 900')
  })
})

/**
 * 尺寸缓存：回答结束后正式消息会带着同一张图重新挂载，命中缓存的第一帧就该
 * 是最终几何——否则读者会看到「出现过的图又长了一次」。
 */
describe('图片尺寸缓存', () => {
  const src = 'pilot-media://local/Y2hhcnQucG5n'

  it('量过的尺寸能直接取回，取回的是取整后的值', () => {
    expect(rememberFrame(src, 1023.6, 768.2)).toEqual({ width: 1024, height: 768 })
    expect(cachedFrame(src)).toEqual({ width: 1024, height: 768 })
  })

  it('0 尺寸不写进缓存，还会清掉旧值（图坏了就别再拿它撑高度）', () => {
    rememberFrame(src, 800, 600)
    expect(rememberFrame(src, 0, 0)).toBeNull()
    expect(cachedFrame(src)).toBeNull()
  })

  it('超出上限先淘汰最早的，避免长会话里无限增长', () => {
    for (let i = 0; i < 201; i += 1) rememberFrame(`pilot-media://local/img-${i}`, 10, 10)
    expect(cachedFrame('pilot-media://local/img-0')).toBeNull()
    expect(cachedFrame('pilot-media://local/img-200')).toEqual({ width: 10, height: 10 })
  })
})

/**
 * 组件层：缓存命中时，无论流式与否都不该再次经过「未知高度」那一帧。
 */
describe('缓存命中后的渲染', () => {
  const content = '结果是这张图：\n\n![走势图](pilot-media://local/Y2hhcnQucG5n)\n\n可以看到峰值。'
  const src = 'pilot-media://local/Y2hhcnQucG5n'

  it('非流式：第一帧就是图片，带着最终宽高与比例', () => {
    rememberFrame(src, 192, 192)
    const html = renderToStaticMarkup(<Markdown content={content} />)
    expect(html).not.toContain('md-image-frame')
    expect(html).toContain('width="192"')
    expect(html).toContain('height="192"')
    expect(html).toContain('aspect-ratio:192 / 192')
  })

  it('流式：仍是占位，但已经被撑成图片的最终几何', () => {
    rememberFrame(src, 192, 192)
    const html = renderToStaticMarkup(<Markdown content={content} streaming />)
    expect(html).toContain('data-state="deferred"')
    expect(html).not.toContain('<img')
    expect(html).toContain('min(100%, 192px)')
    expect(html).toContain('aspect-ratio:192 / 192')
  })
})
