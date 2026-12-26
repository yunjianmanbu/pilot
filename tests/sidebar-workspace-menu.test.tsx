import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { setLocale } from '../src/renderer/src/i18n'
import { WorkspaceContextMenu } from '../src/renderer/src/components/Sidebar'

// 断言用的是中文源码文案；CI 的 navigator.language 是 en-US，先钉死语言。
setLocale('zh-CN')

function menu(
  path = 'E:\\code\\demo',
  isDefault = false,
  onExport?: () => void,
  onAsk?: () => void,
): string {
  return renderToStaticMarkup(
    <WorkspaceContextMenu
      path={path}
      x={10}
      y={20}
      isDefault={isDefault}
      onEditDefault={() => undefined}
      onReveal={() => undefined}
      onRemove={() => undefined}
      onExport={onExport}
      onAsk={onAsk}
    />,
  )
}

describe('工作区右键菜单', () => {
  it('同时给出「在文件夹中打开」与「移除工作区」', () => {
    const html = menu()
    expect(html).toContain('在文件夹中打开')
    expect(html).toContain('移除工作区')
  })

  it('移除项带 is-danger 类，和打开文件夹不是同一种分量', () => {
    const html = menu()
    // 只有移除那一项加了这个类（样式表里 .sidebar-context-item.is-danger 变红）。
    expect(html.match(/is-danger/g) ?? []).toHaveLength(1)
    expect(html).toContain('只清掉 Pilot 里的会话、记忆与运行记录，不删磁盘文件夹')
  })

  it('菜单顶上显示的是被右击的工作区路径', () => {
    const html = menu('E:\\code\\demo')
    expect(html).toContain('sidebar-context-path')
    expect(html).toContain('E:\\code\\demo')
  })

  it('默认工作区没有「移除工作区」，只能去改默认', () => {
    const html = menu('E:\\code\\demo', true)
    expect(html).toContain('在文件夹中打开')
    expect(html).not.toContain('移除工作区')
    expect(html).not.toContain('is-danger')
    expect(html).toContain('改默认工作区…')
    expect(html).toContain('默认工作区不能移除，只能改到别的工作区')
  })

  it('给了问答回调才有「问答」，默认工作区也能用', () => {
    expect(menu('E:\\code\\demo', false)).not.toContain('>问答<')
    const html = menu('E:\\code\\demo', true, undefined, () => undefined)
    expect(html).toContain('>问答<')
    expect(html).toContain('打开观察者，基于整个工作区问答')
    expect(html).not.toContain('is-danger')
  })

  it('给了导出回调才有「导出工作区…」，默认工作区也能导出', () => {
    expect(menu('E:\\code\\demo', false)).not.toContain('导出工作区…')
    const html = menu('E:\\code\\demo', true, () => undefined)
    expect(html).toContain('导出工作区…')
    // 导出不会删东西：菜单里一条 is-danger 也没有（默认工作区本就不给移除）。
    expect(html).not.toContain('is-danger')
  })
})
