import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { hidesSessionTopbar, type MainView } from '../src/renderer/src/ui'

/**
 * 左下角入口打开的每一页（待办 / 定时 / 记忆 / 工具 / 插件 / 模型 / 偏好，以及
 * 知识 / 链接 / 办公文档）要独占右侧区域：
 * 会话顶栏里那排控件（工作区、会话标题、会话模型、执行模式、会话操作）说的都是
 * 当前这一轮会话，对这些页面没有意义，顶栏一在，页面就被顶下去 55px、列表少显示
 * 一整行。
 *
 * 这两条断言守的是「整条顶栏不渲染」，而不是「用 CSS 藏起来」——藏起来仍占位，
 * 且 DOM 里还留着会话级的按钮。
 */

const ALL_VIEWS: MainView[] = [
  'chat',
  'todos',
  'scheduled',
  'memory',
  'tools',
  'models',
  'plugins',
  'knowledge',
  'links',
  'documents',
]

describe('hidesSessionTopbar', () => {
  it('只有会话页保留顶栏，其余入口页全部隐藏', () => {
    expect(ALL_VIEWS.filter((view) => !hidesSessionTopbar(view))).toEqual(['chat'])
  })

  it('左下角入口的每一页都在隐藏名单里', () => {
    // 逐页列出来，而不是只断言「除 chat 之外」，以免以后新增视图默默继承顶栏。
    for (const view of [
      'todos',
      'scheduled',
      'memory',
      'tools',
      'models',
      'plugins',
      'knowledge',
      'links',
      'documents',
    ] as MainView[]) {
      expect(hidesSessionTopbar(view), view).toBe(true)
    }
  })
})

describe('App 顶栏接法', () => {
  const source = readFileSync(
    fileURLToPath(new URL('../src/renderer/src/App.tsx', import.meta.url)),
    'utf8',
  )

  it('顶栏挂在 chromeHidden 条件分支里，隐藏时整段不出 DOM', () => {
    expect(source).toContain('const fullBleed = hidesSessionTopbar(view)')
    // 远程会话视图不再让位：它沿用本机那条 `.topbar`，只把内容换成「哪台机器 +
    // 哪条会话」，否则同一条会话在本机与远程之间正文会整块下移一截。
    expect(source).toMatch(/const chromeHidden = fullBleed;?/)
    expect(source).not.toMatch(/chromeHidden = fullBleed \|\| remoteViewOpen/)
    // 条件为真给 null，否则才渲染 <header className="topbar">
    expect(source).toMatch(/\{chromeHidden \? null : \(\s*<header className="topbar">/)
  })

  it('main-area 里没有第二处顶栏：header 只出现在那个分支内', () => {
    const headers = source.match(/<header className="topbar">/g) ?? []
    expect(headers).toHaveLength(1)
  })
})
