import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { setLocale } from '../src/renderer/src/i18n'
import { ImageLightbox } from '../src/renderer/src/components/ImageLightbox'
import { UserMessageRow } from '../src/renderer/src/components/chat/message-rows'
import { Markdown } from '../src/renderer/src/components/Markdown'

/**
 * 会话里的图片是缩略图，点开要看原图。灯箱有三条不能回退的行为：
 *
 * 1. 只有一张图时不给左右按钮，也不显示「1 / 1」这种噪音；
 * 2. 多张图时给出切换按钮与位置计数，用户才知道还有别的图；
 * 3. 传进来的 index 越界也必须是合法的一张，不能渲染成空白遮罩。
 *
 * Escape 与点击遮罩的关闭走 `useEscapeClose` 与 onClick，需要真实 DOM 事件，
 * 这里不装 jsdom（整个套件都不装），改由界面实测覆盖。
 */

setLocale('zh-CN')

const photo = (name: string): string => `data:image/png;base64,${name}`

function render(images: string[], index?: number): string {
  return renderToStaticMarkup(
    <ImageLightbox images={images} index={index} onClose={() => {}} />,
  )
}

describe('ImageLightbox', () => {
  it('单张图不显示切换按钮和位置计数', () => {
    const html = render([photo('one')])
    expect(html).not.toContain('image-lightbox-nav')
    expect(html).not.toContain('image-lightbox-count')
    expect(html).toContain('data:image/png;base64,one')
  })

  it('多张图给出左右切换按钮与「1 / 3」', () => {
    const html = render([photo('a'), photo('b'), photo('c')])
    expect(html).toContain('image-lightbox-nav prev')
    expect(html).toContain('image-lightbox-nav next')
    expect(html).toContain('1 / 3')
    expect(html).toContain('上一张')
    expect(html).toContain('下一张')
  })

  it('打开时显示传进来的那张图', () => {
    const html = render([photo('a'), photo('b'), photo('c')], 1)
    expect(html).toContain('data:image/png;base64,b')
    expect(html).toContain('2 / 3')
  })

  it('index 越界时收敛到最后一张而不是渲染空白', () => {
    const html = render([photo('a'), photo('b')], 9)
    expect(html).toContain('data:image/png;base64,b')
    expect(html).toContain('2 / 2')
  })

  it('空列表不渲染遮罩', () => {
    expect(render([])).toBe('')
  })

  it('遮罩是可关闭的对话式弹层，并带中文无障碍名称', () => {
    const html = render([photo('a')])
    expect(html).toContain('role="dialog"')
    expect(html).toContain('aria-modal="true"')
    expect(html).toContain('图片预览')
    expect(html).toContain('关闭预览')
    expect(html).toContain('image-lightbox-img')
  })
})

/**
 * 会话里真正要能点的是消息上的缩略图：`UserMessageRow` 每张图包一层按钮，
 * 点它才把 `zoomAt` 设成那一张的下标。这里断言这一层存在，否则灯箱本身再
 * 完整也打不开。
 */
describe('消息里的图片缩略图', () => {
  const row = (images: string[]): string =>
    renderToStaticMarkup(
      <UserMessageRow
        message={{
          kind: 'user',
          id: 'm-1',
          content: '看这两张图',
          createdAt: '2026-12-08T02:00:00.000Z',
          images,
        }}
        busy={false}
        onEdit={async () => {}}
        onDelete={async () => {}}
      />,
    )

  it('每张图都是一个「点击放大」按钮', () => {
    const html = row([photo('a'), photo('b')])
    expect(html.match(/user-image-button/g)?.length).toBe(2)
    expect(html).toContain('点击放大')
    expect(html).toContain('放大查看图片')
  })

  it('没有图片的消息不出现放大按钮', () => {
    expect(row([])).not.toContain('user-image-button')
  })
})

/**
 * Markdown 正文里的图（回答里贴的截图）也要能点开。只有「会话正文」这份
 * 不带 baseDir 的渲染才给 `zoomable`；文件预览里的图有自己的缩放条，不该
 * 再叠一层灯箱。
 */
describe('Markdown 正文图片', () => {
  const body = renderToStaticMarkup(
    <Markdown content={'看这里：\n\n![走势图](https://example.com/chart.png)'} />,
  )

  it('正文图片带 zoomable，说明能点开', () => {
    // 图片先占位、尺寸到手才插 `<img>`（见 Markdown.tsx 的 MediaImage），所以
    // 静态首帧看到的是占位；引用地址记在 data-md-src 上，导出靠它还原图片。
    expect(body).toContain('md-image-frame zoomable')
    expect(body).toContain('data-md-src="https://example.com/chart.png"')
  })

  /**
   * 助手在回复里引用工作区的图，会被转成 `pilot-media://`。react-markdown
   * 默认把这个协议清成空串，图就既不显示也点不开；`urlTransform` 只放行它。
   * 同时确认 `javascript:` 仍然被拦下——这是这次改动不能打穿的底线。
   */
  it('pilot-media 引用能拿到 src，javascript: 仍被拦', () => {
    const media = renderToStaticMarkup(
      <Markdown content={'![](pilot-media://local/Y2hhcnQucG5n)'} />,
    )
    expect(media).toContain('data-md-src="pilot-media://local/Y2hhcnQucG5n"')
    expect(media).toContain('md-image-frame zoomable')

    const evil = renderToStaticMarkup(<Markdown content={'![x](javascript:alert(1))'} />)
    expect(evil).not.toContain('javascript:')
  })
})
