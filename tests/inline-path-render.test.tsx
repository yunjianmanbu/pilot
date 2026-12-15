import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { Markdown } from '../src/renderer/src/components/Markdown'
import { setLocale } from '../src/renderer/src/i18n'

/**
 * 回复里的本机路径要能点。
 *
 * 这条链路有三段，缺一段界面上就只是普通灰底代码：Markdown 认出这是路径 →
 * 渲染成带 `inline-path` 的按钮 → 点击把原文交给上层（App 换算成工作区相对
 * 路径再打开任务资源）。这里守的是前两段；第三段由 tests/inline-path.test.ts
 * 的路径换算覆盖。
 */

setLocale('zh-CN')

const noop = () => undefined

function render(content: string, onOpenPath?: (raw: string) => void): string {
  return renderToStaticMarkup(<Markdown content={content} onOpenPath={onOpenPath} />)
}

describe('回复里的行内路径', () => {
  it('行内代码命中本机路径时渲染成按钮，标题指向任务资源', () => {
    const html = render('见 `pilot/pilot/src/main/store.ts:2668` 那段', noop)
    expect(html).toContain('class="inline-path"')
    // 按钮上只留「上一级目录/文件名」，完整路径挂在 title 里备查。
    expect(html).toContain('main/store.ts:2668')
    expect(html).toContain('title="在任务资源里打开 pilot/pilot/src/main/store.ts"')
  })

  it('普通行内代码仍然是代码，不当成入口', () => {
    const html = render('先跑 `npm test`，再跑 `pnpm build`', noop)
    expect(html).not.toContain('inline-path')
    expect(html).toContain('<code>npm test</code>')
  })

  it('文档预览不传 onOpenPath，路径保持原样', () => {
    const html = render('见 `pilot/pilot/src/main/store.ts:2668` 那段')
    expect(html).not.toContain('inline-path')
    expect(html).toContain('<code>pilot/pilot/src/main/store.ts:2668</code>')
  })

  it('围栏代码块里的路径不变成按钮', () => {
    const html = render(['```', 'pilot/pilot/src/main/store.ts:2668', '```'].join('\n'), noop)
    expect(html).not.toContain('inline-path')
    expect(html).toContain('pilot/pilot/src/main/store.ts:2668')
  })
})
