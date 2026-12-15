import { readFileSync } from 'node:fs'
import path from 'node:path'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { setLocale } from '../src/renderer/src/i18n'
import { Markdown } from '../src/renderer/src/components/Markdown'

setLocale('zh-CN')

/**
 * 「输出里有 UML 图就闪」的回归防线。
 *
 * 成因不是 mermaid 慢，而是重绘次数：流式每来一个 chunk 就重解析整段 markdown，
 * 图块的源码跟着变，于是每个 chunk 都让画布清空 → 显示「正在绘制图表…」→ 画出
 * 中间的半张图 → 再清空。文字一直在流，这个循环就一直在跑，读者看到的就是图区
 * 不停闪烁，下面的正文也跟着上下跳。
 *
 * 修法与正文图片的 deferred 同一条取舍：流式期间不画，只留一块稳定占位；本轮
 * 结束、源码定下来后一次性出图。切换时若已有旧图就保留，不先清空。
 */

const DIAGRAM = '```mermaid\nflowchart TD\n  A[输入] --> B[输出]\n```\n'

const root = path.join(__dirname, '..')

function read(...parts: string[]): string {
  return readFileSync(path.join(root, ...parts), 'utf8')
}

const canvasSource = read('src', 'renderer', 'src', 'components', 'MermaidDiagram.tsx')
const markdownSource = read('src', 'renderer', 'src', 'components', 'Markdown.tsx')

describe('流式输出里的图不反复重画', () => {
  it('流式期间只留占位，不挂 svg', () => {
    const html = renderToStaticMarkup(<Markdown content={DIAGRAM} streaming />)
    expect(html).toContain('data-state="deferred"')
    // 关键：没有 svg 就没有「图 → 文字 → 图」这一来一回。
    expect(html).not.toContain('diagram-svg')
    expect(html).toContain('图表将在回复完成后绘制')
  })

  it('流式结束后才交给 mermaid 画', () => {
    const html = renderToStaticMarkup(<Markdown content={DIAGRAM} />)
    expect(html).not.toContain('data-state="deferred"')
    expect(html).toContain('正在绘制图表…')
  })

  it('流式期间的占位仍然是一个图块，不留空行也不退回源码', () => {
    const html = renderToStaticMarkup(<Markdown content={DIAGRAM} streaming />)
    expect(html).toContain('code-wrap-diagram')
    expect(html).toContain('显示源码')
    expect(html).not.toContain('<pre')
  })

  it('画布在 deferred 时提前返回，不发起重绘', () => {
    expect(canvasSource).toContain('if (deferred) return')
    expect(canvasSource).toContain('[code, theme, deferred]')
  })

  it('重绘时先留着旧图，不清空后再等新图', () => {
    // 原来的写法是 effect 一进来就 setStatus('loading')、setSvg('')，
    // 那正是「塌回占位高度再跳回来」的来源。
    expect(canvasSource).not.toContain("setSvg('')")
    expect(canvasSource).toMatch(/previous === 'ready' \? previous : 'loading'/)
  })

  it('画好的图按主题 + 源码缓存，正式消息重新挂载时首帧直接出图', () => {
    expect(canvasSource).toContain('rememberDiagram')
    expect(canvasSource).toContain('cachedDiagram')
    // 主题必须进缓存键，否则换主题会命中一张旧配色的图。
    expect(canvasSource).toContain('${theme}\\u0000${code}')
  })

  it('代码块把 streaming 一路传到画布', () => {
    expect(markdownSource).toContain('streaming={Boolean(streaming)}')
    expect(markdownSource).toContain('deferred={Boolean(streaming)}')
  })
})
