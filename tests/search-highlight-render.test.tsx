import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { Highlighted } from '../src/renderer/src/search-highlight'

/**
 * 单测只证明「切对了段」，这里证明「画出来是 `<mark>`、样式类挂得上」。
 * 侧栏、命令面板、日志、资源抽屉都靠这一个组件，所以渲染层只需钉这一处。
 */
describe('Highlighted', () => {
  it('把命中段包成 mark，其余保持原文', () => {
    const html = renderToStaticMarkup(<Highlighted text="部署脚本失败" query="失败" />)
    expect(html).toContain('<mark class="search-mark">失败</mark>')
    expect(html).toContain('部署脚本')
  })

  it('空查询输出纯文本，不产生空 mark', () => {
    const html = renderToStaticMarkup(<Highlighted text="部署脚本失败" query="" />)
    expect(html).not.toContain('<mark')
    expect(html).toBe('部署脚本失败')
  })

  it('分词模式下多个词各自成 mark', () => {
    const html = renderToStaticMarkup(
      <Highlighted text="打开设置 Settings" query="设置 settings" tokens />,
    )
    expect(html.match(/<mark/g)).toHaveLength(2)
  })

  it('可以换样式类，命中样式不写死在组件里', () => {
    const html = renderToStaticMarkup(
      <Highlighted text="abc" query="b" className="custom-mark" />,
    )
    expect(html).toContain('<mark class="custom-mark">b</mark>')
  })
})
