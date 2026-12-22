/**
 * 批次 5：左下角入口页 A（待办 / 会话记录 / 链接 / 文档 / 收藏 / 记忆）。
 *
 * 静态渲染真实组件（不挂载浏览器 API，useEffect 不执行），断言统一骨架确实
 * 落到了用户看得见的地方：页头 + 工具栏 + 统一搜索框 + 空态里的下一步操作。
 * 同时做源码级断言，守住「搜索框不得 autoFocus」和「新增文案都有英文」。
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { AllTodosPanel } from '../src/renderer/src/components/AllTodosPanel'
import { FavoritesPanel } from '../src/renderer/src/components/FavoritesPanel'
import { GlobalLibraryPanel } from '../src/renderer/src/components/GlobalLibraryPanel'
import { KnowledgePanel } from '../src/renderer/src/components/KnowledgePanel'
import { MemoryPanel } from '../src/renderer/src/components/MemoryPanel'
import { setLocale, t } from '../src/renderer/src/i18n'
import type { WorkspaceDetail, WorkspaceSummary } from '../src/shared/types'

setLocale('zh')

const here = __dirname
const root = path.join(here, '..')
const read = (...parts: string[]) => readFileSync(path.join(root, ...parts), 'utf8')

const components = {
  todos: read('src', 'renderer', 'src', 'components', 'AllTodosPanel.tsx'),
  knowledge: read('src', 'renderer', 'src', 'components', 'KnowledgePanel.tsx'),
  library: read('src', 'renderer', 'src', 'components', 'GlobalLibraryPanel.tsx'),
  favorites: read('src', 'renderer', 'src', 'components', 'FavoritesPanel.tsx'),
  memory: read('src', 'renderer', 'src', 'components', 'MemoryPanel.tsx'),
}
const localeEn = read('src', 'renderer', 'src', 'locale-en.ts')

const workspace = {
  id: 'ws-1',
  name: '演示工作区',
  path: 'E:/demo/ws',
  createdAt: 0,
} as unknown as WorkspaceSummary

describe('左下角入口页 A：统一骨架', () => {
  it('五个组件根节点都带 unified-page', () => {
    for (const [name, source] of Object.entries(components)) {
      expect(source, `${name} 根节点缺 unified-page`).toMatch(/className="[^"]*\bunified-page\b[^"]*"/)
    }
  })

  it('搜索框一律不设 autoFocus（会从底栏按钮抢焦点）', () => {
    for (const [name, source] of Object.entries(components)) {
      expect(source, `${name} 里还有 autoFocus`).not.toContain('autoFocus')
    }
  })

  it('待办页：工具栏里同时有搜索、页签与刷新', () => {
    const html = renderToStaticMarkup(
      <AllTodosPanel revision={0} onOpenSession={() => {}} onError={() => {}} onNotice={() => {}} />,
    )
    expect(html).toContain('unified-toolbar')
    expect(html).toContain('aria-label="搜索待办"')
    expect(html).toContain('待发送')
    expect(html).toContain('含已发送')
    // 空查询时不显示清除按钮，避免无筛选状态也出现「清除」
    expect(html).not.toContain('aria-label="清空搜索"')
  })

  it('收藏页：页头有刷新，工具栏有搜索，加载中仍有骨架', () => {
    const html = renderToStaticMarkup(
      <FavoritesPanel workspaces={[workspace]} onError={() => {}} onNotice={() => {}} />,
    )
    expect(html).toContain('favorites-toolbar')
    expect(html).toContain('aria-label="搜索收藏"')
    expect(html).toContain('aria-label="刷新"')
  })

  it('记忆页：空态给出「写一条记忆」这个下一步', () => {
    const html = renderToStaticMarkup(
      <MemoryPanel workspace={null} detail={null} onAdd={async () => {}} onDelete={async () => {}} />,
    )
    expect(html).toContain('unified-page')
    expect(html).toContain('unified-empty')
    expect(html).toContain('写一条记忆')
  })

  it('记忆页：有条目时筛选行里有搜索框', () => {
    const detail = {
      memory: [],
      globalMemory: [
        { id: 'm1', content: '提交前跑 typecheck', createdAt: 0, source: 'user', injected: 1 },
      ],
      runs: [],
    } as unknown as WorkspaceDetail
    const html = renderToStaticMarkup(
      <MemoryPanel
        workspace={workspace}
        detail={detail}
        onAdd={async () => {}}
        onDelete={async () => {}}
      />,
    )
    expect(html).toContain('memory-search')
    expect(html).toContain('aria-label="搜索记忆"')
    expect(html).toContain('提交前跑 typecheck')
  })

  it('会话记录与链接/文档页：搜索框同时带 unified-search', () => {
    const knowledge = renderToStaticMarkup(
      <KnowledgePanel
        workspaces={[workspace]}
        sessions={[]}
        activeWorkspace={null}
        activeSessionId={null}
        scope="global"
        lockedScope="global"
        onScopeChange={() => {}}
        onSessionChange={() => {}}
        onOpenHit={() => {}}
        onOpenMessage={() => {}}
        onOpenSession={() => {}}
        onError={() => {}}
      />,
    )
    expect(knowledge).toContain('unified-page')
    expect(knowledge).toContain('unified-search')
    expect(knowledge).toContain('knowledge-search')

    for (const mode of ['links', 'documents'] as const) {
      const html = renderToStaticMarkup(
        <GlobalLibraryPanel
          mode={mode}
          workspaces={[workspace]}
          onOpenSession={() => {}}
          onError={() => {}}
        />,
      )
      expect(html, `${mode} 缺 unified-page`).toContain('unified-page')
      expect(html, `${mode} 缺 unified-search`).toContain('unified-search')
    }
  })
})

describe('左下角入口页 A：新增文案都有英文', () => {
  const keys = [
    '搜索待办内容',
    '搜索待办',
    '没有匹配的待办',
    '换一个关键词，或清空搜索查看全部待办。',
    '清除筛选',
    '匹配 {v1} / 共 {v2} 个文件',
    '搜索收藏的文件名或路径',
    '搜索收藏',
    '还没有收藏',
    '没有匹配的收藏',
    '搜索记忆内容',
    '搜索记忆',
    '写一条记忆',
    '换一个关键词，或清除筛选查看全部记忆。',
  ] as const

  it('locale-en.ts 里每条都有翻译，且 t() 能取到英文', () => {
    setLocale('en')
    for (const key of keys) {
      expect(localeEn.includes(JSON.stringify(key)), `locale-en.ts 缺「${key}」`).toBe(true)
      expect(t(key), `英文里「${key}」没生效`).not.toBe(key)
    }
    setLocale('zh')
  })
})
