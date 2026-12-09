import { readFileSync } from 'node:fs'
import path from 'node:path'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { svgNaturalWidth } from '../src/renderer/src/diagram'
import { DiagramZoomPanel } from '../src/renderer/src/components/MermaidDiagram'
import { setLocale } from '../src/renderer/src/i18n'
import { readStylesSource } from './helpers/styles-source'

/**
 * 图表「太小」这件事的回归防线。
 *
 * 成因不是字号，而是宽度：mermaid 在 svg 上写 `width="100%"` 的同时又写了一条
 * 内联 `max-width: <固有宽度>px`，而外层 `.diagram-svg` 是 flex 子项，默认按内容
 * 收缩。两层叠加后，1080px 宽的栏里一张图只渲染成 300px 宽（实测），字随之被
 * 缩到看不清。SVG 是矢量，铺满栏宽不会模糊，所以修法是把两层都打通，其中内联
 * 那条只有 !important 能盖住——少了它规则存在但不生效，界面上看不出任何报错。
 */

setLocale('zh-CN')

const css = readStylesSource()
const root = path.join(__dirname, '..')

function read(...parts: string[]): string {
  return readFileSync(path.join(root, ...parts), 'utf8')
}

/** 取某条选择器的声明体；顶层的第一个同名规则就够了。 */
function ruleBody(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`).exec(css)
  return match?.[1] ?? ''
}

describe('图表尺寸', () => {
  it('外层画布铺满可用宽度，不再按内容收缩', () => {
    const body = ruleBody('.diagram-svg')
    expect(body).toMatch(/(^|[\s;{])width:\s*100%/)
    expect(body).toContain('max-width: 100%')
  })

  it('svg 取 min(栏宽, 固有宽度)：密图缩到栏宽，小图不放大', () => {
    const body = ruleBody('.diagram-svg svg')
    expect(body).toContain('min(100%, var(--diagram-natural-width')
    expect(body).toMatch(/max-width:\s*100%\s*!important/)
    // 高度必须跟着宽度等比走，否则宽图会被拉扁。
    expect(body).toMatch(/height:\s*auto/)
  })

  it('放大层取 max(栏宽, 固有宽度)：装不下就保持 1:1 横向滚动', () => {
    const zoom = ruleBody('.diagram-zoom-panel svg')
    expect(zoom).toContain('max(100%, var(--diagram-natural-width')
    expect(zoom).toMatch(/max-width:\s*none\s*!important/)
    expect(ruleBody('.diagram-zoom-panel')).toMatch(/overflow:\s*auto/)
  })

  it('固有宽度从 viewBox 里读，读不到时回退给纯 CSS', () => {
    expect(svgNaturalWidth('<svg viewBox="4 4 1128 88" width="100%"></svg>')).toBe(1128)
    expect(svgNaturalWidth("<svg viewBox='0,0,640.5,200'></svg>")).toBe(641)
    expect(svgNaturalWidth('<svg width="100%"></svg>')).toBeNull()
    expect(svgNaturalWidth('<svg viewBox="0 0 0 88"></svg>')).toBeNull()
    expect(svgNaturalWidth('<svg viewBox="0 0 a b"></svg>')).toBeNull()
  })
})

describe('点击放大', () => {
  const source = read('src', 'renderer', 'src', 'components', 'MermaidDiagram.tsx')

  it('画布本身是可聚焦的按钮，键盘也能打开', () => {
    expect(source).toContain('role="button"')
    expect(source).toContain('tabIndex={0}')
    expect(source).toContain("event.key === 'Enter'")
    expect(source).toContain('放大查看图表')
  })

  it('预览层挂到 body 上，Esc 与点空白处都能关，且不进导出', () => {
    expect(source).toContain('createPortal')
    expect(source).toContain("event.key === 'Escape'")
    expect(source).toContain('diagram-zoom-backdrop')
    expect(source).toContain('data-export-skip')
    expect(source).toContain('点击空白处或按 Esc 关闭')
  })

  it('预览面板是可访问的对话框，并原样承载同一段 svg', () => {
    const html = renderToStaticMarkup(
      <DiagramZoomPanel svg={'<svg viewBox="0 0 10 10"><rect /></svg>'} />,
    )
    expect(html).toContain('role="dialog"')
    expect(html).toContain('aria-modal="true"')
    expect(html).toContain('class="diagram-zoom-panel"')
    expect(html).toContain('<svg viewBox="0 0 10 10">')
  })

  it('会话里的画布把固有宽度交给 CSS，未读到时不写死尺寸', () => {
    const source = read('src', 'renderer', 'src', 'components', 'MermaidDiagram.tsx')
    expect(source).toContain('--diagram-natural-width')
    expect(source).toContain('svgNaturalWidth')
  })
})
