import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import {
  createHoverPreview,
  indexAnchor,
  indexEntries,
  indexLabel,
  IndexPreview,
  INDEX_HIDE_DELAY,
  INDEX_HOVER_DELAY,
  INDEX_MAX_ITEMS,
  SessionIndex,
  sliceIndexWindow,
  visibleIndexEntries,
  type IndexEntry,
  type PreviewTimers,
} from '../src/renderer/src/components/chat/session-index'
import { setLocale } from '../src/renderer/src/i18n'
import { formatTime, type UIMessage } from '../src/renderer/src/ui'
import { readStylesSource } from './helpers/styles-source'

// 断言用的是中文源码文案；CI 的 navigator.language 是 en-US，先钉死语言。
setLocale('zh-CN')

function user(id: string, content: string, extra: Partial<{ control: boolean }> = {}): UIMessage {
  return { kind: 'user', id, content, createdAt: '2026-01-01T00:00:00.000Z', ...extra }
}

function assistant(id: string): UIMessage {
  return { kind: 'assistant', id, content: 'ok', createdAt: '2026-01-01T00:00:01.000Z' }
}

/** 只记下「什么时候排了什么」，不真的等；用 run() 把到点的回调执行掉。 */
function fakeTimers() {
  interface Job {
    handle: number
    at: number
    callback: () => void
  }
  const jobs: Job[] = []
  let now = 0
  let nextHandle = 1
  const timers: PreviewTimers = {
    schedule(callback, delay) {
      const handle = nextHandle++
      jobs.push({ handle, at: now + delay, callback })
      return handle
    },
    cancel(handle) {
      const index = jobs.findIndex((job) => job.handle === handle)
      if (index >= 0) jobs.splice(index, 1)
    },
  }
  return {
    timers,
    /** 前进 ms，按到点顺序执行回调。 */
    advance(ms: number) {
      now += ms
      for (;;) {
        const job = jobs.filter((entry) => entry.at <= now).sort((a, b) => a.at - b.at)[0]
        if (!job) return
        jobs.splice(jobs.indexOf(job), 1)
        job.callback()
      }
    },
    get pending() {
      return jobs.length
    },
  }
}

describe('indexLabel', () => {
  it('换行与连续空白折成一个空格', () => {
    expect(indexLabel('把  这段\n\n说明重写一遍')).toBe('把 这段 说明重写一遍')
  })

  it('超长截断并补省略号', () => {
    const label = indexLabel('一'.repeat(40), 10)
    expect(label).toBe(`${'一'.repeat(10)}…`)
  })

  it('空指令仍然占一行', () => {
    expect(indexLabel('   ')).toBe('（空指令）')
  })
})

describe('indexEntries', () => {
  it('只收用户指令，跳过助手与过程，并且序号连续', () => {
    const entries = indexEntries([
      user('u1', '第一条'),
      assistant('a1'),
      user('u2', '第二条'),
      user('u3', '继续', { control: true }),
    ])
    expect(entries.map((entry) => entry.id)).toEqual(['u1', 'u2'])
    expect(entries.map((entry) => entry.no)).toEqual([1, 2])
    expect(entries[1]?.label).toBe('第二条')
  })

  it('详情保留完整指令，摘要只是压缩后的单行', () => {
    const content = '第一行\n第二行'
    const [entry] = indexEntries([user('u1', content)])
    expect(entry?.detail).toBe(content)
    expect(entry?.label).toBe('第一行 第二行')
  })
})

describe('sliceIndexWindow', () => {
  it('不超过上限时全部显示', () => {
    expect(sliceIndexWindow(5, 3)).toEqual({ start: 0, end: 5 })
  })

  it('超出上限时以锚点为中心，两端边界都收得住', () => {
    const total = 40
    expect(sliceIndexWindow(total, 0)).toEqual({ start: 0, end: INDEX_MAX_ITEMS })
    expect(sliceIndexWindow(total, 20)).toEqual({ start: 15, end: 27 })
    expect(sliceIndexWindow(total, 39)).toEqual({
      start: total - INDEX_MAX_ITEMS,
      end: total,
    })
  })

  it('锚点越界也不会切出空窗口', () => {
    expect(sliceIndexWindow(40, -5)).toEqual({ start: 0, end: INDEX_MAX_ITEMS })
    expect(sliceIndexWindow(40, 999).end).toBe(40)
  })
})

describe('indexAnchor', () => {
  it('没有指令时锚在 0', () => {
    expect(indexAnchor([], 0, 800)).toBe(0)
  })

  it('取视口 35% 线上方最后一条', () => {
    // 视口高 1000，线在 scrollTop + 350。
    const offsets = [0, 400, 800, 1200]
    expect(indexAnchor(offsets, 0, 1000)).toBe(0) // 线在 350，只有第 0 条在上方
    expect(indexAnchor(offsets, 500, 1000)).toBe(2) // 线在 850，第 0、1、2 条在上方
    expect(indexAnchor(offsets, 2000, 1000)).toBe(3) // 全滚过去了，落在最后一条
  })
})

describe('createHoverPreview', () => {
  it('悬停后要等 INDEX_HOVER_DELAY 才显示详情', () => {
    const clock = fakeTimers()
    const shown: string[] = []
    const preview = createHoverPreview((id) => shown.push(id), () => {}, clock.timers)

    preview.hover('u1')
    clock.advance(INDEX_HOVER_DELAY - 1)
    expect(shown).toEqual([])

    clock.advance(1)
    expect(shown).toEqual(['u1'])
    expect(preview.visible).toBe('u1')
  })

  it('延时内换了一条指令，弹的是最后指着的那条', () => {
    const clock = fakeTimers()
    const shown: string[] = []
    const preview = createHoverPreview((id) => shown.push(id), () => {}, clock.timers)

    preview.hover('u1')
    clock.advance(100)
    preview.hover('u2')
    clock.advance(INDEX_HOVER_DELAY)
    expect(shown).toEqual(['u2'])
  })

  it('已经显示着详情时换条目立即生效，不再等一次延时', () => {
    const clock = fakeTimers()
    const shown: string[] = []
    const preview = createHoverPreview((id) => shown.push(id), () => {}, clock.timers)

    preview.hover('u1')
    clock.advance(INDEX_HOVER_DELAY)
    preview.hover('u2')
    expect(shown).toEqual(['u1', 'u2'])
    expect(preview.visible).toBe('u2')
  })

  it('指针移出后要等 INDEX_HIDE_DELAY 才收起，期间再移回来不收起', () => {
    const clock = fakeTimers()
    let hidden = 0
    const preview = createHoverPreview(() => {}, () => (hidden += 1), clock.timers)

    preview.hover('u1')
    clock.advance(INDEX_HOVER_DELAY)
    preview.leave()
    clock.advance(INDEX_HIDE_DELAY - 1)
    expect(hidden).toBe(0)

    preview.hover('u1')
    clock.advance(1)
    expect(hidden).toBe(0)
    expect(preview.visible).toBe('u1')

    preview.leave()
    clock.advance(INDEX_HIDE_DELAY)
    expect(hidden).toBe(1)
    expect(preview.visible).toBe(null)
  })

  it('reset 会同时取消待显示与待收起', () => {
    const clock = fakeTimers()
    let hidden = 0
    const shown: string[] = []
    const preview = createHoverPreview((id) => shown.push(id), () => (hidden += 1), clock.timers)

    preview.hover('u1')
    preview.reset()
    clock.advance(INDEX_HOVER_DELAY * 2)
    expect(shown).toEqual([])
    expect(hidden).toBe(0)
    expect(clock.pending).toBe(0)
  })
})

describe('SessionIndex 渲染', () => {
  const noScroll = { current: null }

  it('没有用户指令时不渲染整条竖轴', () => {
    const html = renderToStaticMarkup(
      <SessionIndex messages={[assistant('a1')]} scrollRef={noScroll} onJump={() => {}} />,
    )
    expect(html).toBe('')
  })

  it('每条指令一个可点击刻度，并带指令序号之外的摘要', () => {
    const html = renderToStaticMarkup(
      <SessionIndex
        messages={[user('u1', '先看一下构建日志'), assistant('a1'), user('u2', '再改一下样式')]}
        scrollRef={noScroll}
        onJump={() => {}}
      />,
    )
    expect(html.match(/data-index-id=/g)).toHaveLength(2)
    expect(html).toContain('data-index-id="u1"')
    expect(html).toContain('data-index-id="u2"')
    expect(html).toContain('先看一下构建日志')
    // 条目必须是 button，键盘 focus 也能弹详情。
    expect(html).toContain('<button')
    expect(html).toContain('aria-label="会话索引"')
  })

  it('一屏装不下时只列上限条数，并提示后面还有多少条', () => {
    const messages = Array.from({ length: INDEX_MAX_ITEMS + 5 }, (_, index) =>
      user(`u${index}`, `指令 ${index}`),
    )
    const html = renderToStaticMarkup(
      <SessionIndex messages={messages} scrollRef={noScroll} onJump={() => {}} />,
    )
    expect(html.match(/data-index-id=/g)).toHaveLength(INDEX_MAX_ITEMS)
    expect(html).toContain('更晚 5 条')
    expect(html).not.toContain('更早')
  })

  it('未展开时详情气泡不存在', () => {
    const html = renderToStaticMarkup(
      <SessionIndex messages={[user('u1', '写个测试')]} scrollRef={noScroll} onJump={() => {}} />,
    )
    expect(html).not.toContain('session-index-preview')
  })

  it('悬停详情里带这条指令的时间，读数与正文消息脚注一致', () => {
    const entry: IndexEntry = {
      id: 'u1',
      no: 2,
      label: '改一下样式',
      detail: '改一下样式\n顺便看下间距',
      createdAt: '2026-01-01T08:09:00.000Z',
    }
    const html = renderToStaticMarkup(<IndexPreview entry={entry} />)
    const time = formatTime(entry.createdAt)
    expect(time).not.toBe('')
    expect(html).toContain('第 2 条指令')
    expect(html).toContain(`>${time}<`)
    expect(html).toContain('session-index-preview-time')
    // 详情正文保留换行原文，不被摘要截断。
    expect(html).toContain('顺便看下间距')
  })
})

describe('visibleIndexEntries', () => {
  const many = Array.from({ length: INDEX_MAX_ITEMS + 8 }, (_, index) => ({
    id: `u${index}`,
    no: index + 1,
    label: `指令 ${index}`,
    detail: `指令 ${index}`,
    createdAt: '2026-01-01T00:00:00.000Z',
  }))

  it('收起时按锚点取窗口，并给出两端还剩多少条', () => {
    const folded = visibleIndexEntries(many, 10, false)
    expect(folded.items).toHaveLength(INDEX_MAX_ITEMS)
    expect(folded.start).toBeGreaterThan(0)
    expect(folded.end).toBeLessThan(many.length)
  })

  it('展开时给出全部指令，让框内滚动代替窗口切片', () => {
    const opened = visibleIndexEntries(many, 20, true)
    expect(opened.items).toHaveLength(many.length)
    expect(opened.start).toBe(0)
    expect(opened.end).toBe(many.length)
  })
})

/**
 * 展开态的长会话列表要靠两条一起成立：层级压过展开的待办面板，以及高度到上限
 * 后框内滚动。只靠 12 条的窗口切片时，用户想看第 40 条只能先滚正文。
 */
describe('展开列表的层级与框内滚动', () => {
  const css = readStylesSource()

  /** 只取顶层同名规则：`@media` 里缩进的那份不会被命中。 */
  const rule = (selector: string): string => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const match = css.match(new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`, 'm'))
    if (!match) throw new Error(`规则没有找到：${selector}`)
    return match[1] ?? ''
  }
  const zIndexOf = (selector: string): number => {
    const match = rule(selector).match(/(?:^|;)\s*z-index\s*:\s*(-?\d+(?:\.\d+)?)/m)
    if (!match) throw new Error(`${selector} 没有声明 z-index`)
    return Number(match[1])
  }

  it('竖轴高于输入区上方那块待办/定时面板，不会被展开的待办挡住', () => {
    expect(zIndexOf('.session-index')).toBeGreaterThan(zIndexOf('.composer-dock'))
  })

  it('竖轴仍低于顶栏，不会盖住顶栏里的模型与执行模式下拉', () => {
    expect(zIndexOf('.session-index')).toBeLessThan(zIndexOf('.topbar'))
  })

  it('展开的列表给出高度上限并允许框内滚动', () => {
    const rail = rule('.session-index.is-expanded .session-index-rail')
    expect(rail).toMatch(/max-height:/)
    expect(rail).toMatch(/overflow-y:\s*auto/)
    // 可滚动容器里的居中会把顶部内容裁掉，必须从顶部开始堆。
    expect(rail).toMatch(/justify-content:\s*flex-start/)
  })

  it('展开后的摘要字号与行距都比刻度态大一档', () => {
    const folded = Number(/font-size:\s*calc\((\d+)px/.exec(rule('.session-index-item'))?.[1] ?? 0)
    // 展开态是组合选择器（展开与预详情两条并列），取它后面第一份声明。
    const openedBlock = css.slice(css.indexOf('.session-index.is-expanded .session-index-item'))
    const opened = Number(/font-size:\s*calc\((\d+)px/.exec(openedBlock)?.[1] ?? 0)
    expect(folded).toBeGreaterThan(0)
    expect(opened).toBeGreaterThan(folded)
  })
})

/**
 * 竖轴贴在会话滚动区右缘，而那里有一条 10px 宽的自定义滚动条：`right` 只要小于
 * 滚动条宽度，刻度条就会压在拖动条上（鼠标去拖滚动条时会误触展开/跳转）。
 */
describe('竖轴与右侧滚动条的间距', () => {
  const css = readStylesSource()
  const scrollbar = Number(/::-webkit-scrollbar\s*\{[^}]*width:\s*(\d+)px/.exec(css)?.[1] ?? 0)
  const rightOf = (source: string): number =>
    Number(/\.session-index\s*\{[^}]*right:\s*(\d+)px/.exec(source)?.[1] ?? -1)

  it('默认宽度下让开滚动条本身，再留一道可见间隙', () => {
    expect(scrollbar).toBeGreaterThan(0)
    expect(rightOf(css)).toBeGreaterThanOrEqual(scrollbar + 6)
  })

  it('窄窗口也不会贴回滚动条', () => {
    const narrow = /@media \(max-width: 1180px\)\s*\{[^@]*?\.session-index\s*\{([^}]*)\}/.exec(css)?.[1]
    const right = Number(/right:\s*(\d+)px/.exec(narrow ?? '')?.[1] ?? -1)
    expect(right).toBeGreaterThanOrEqual(scrollbar + 3)
  })
})
