import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { setLocale } from '../src/renderer/src/i18n'
import {
  LOCAL_SECTION_COLLAPSED_KEY,
  LocalSectionHead,
  persistLocalSectionCollapsed,
  readLocalSectionCollapsed,
} from '../src/renderer/src/components/Sidebar'

// 断言用的是中文源码文案；CI 的 navigator.language 是 en-US，先钉死语言。
setLocale('zh-CN')

function head(collapsed: boolean, workspaces = 3, sessions = 12, disabled = false): string {
  return renderToStaticMarkup(
    <LocalSectionHead
      collapsed={collapsed}
      workspaces={workspaces}
      sessions={sessions}
      disabled={disabled}
      onToggle={() => undefined}
    />,
  )
}

/** 只实现 getItem/setItem 的内存存储，与 read/persist 的最小依赖一致。 */
function memoryStorage(seed: Record<string, string> = {}) {
  const map = new Map<string, string>(Object.entries(seed))
  return {
    map,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value)
    },
  }
}

describe('sidebar local section: 本地基线可整块收起', () => {
  it('展开态给出收起动作，并把工作区与会话数写在行上', () => {
    const html = head(false)
    expect(html).toContain('local-section-toggle')
    expect(html).toContain('aria-expanded="true"')
    expect(html).toContain('title="收起本地工作区与会话"')
    // 计数必须在行上：收起后它是「本地还剩多少」的唯一线索。
    expect(html).toContain('3 工作区 · 12 会话')
    expect(html).toContain('本地')
    // 展开态不带 collapsed，箭头朝下。
    expect(html).toContain('class="local-section-head"')
  })

  it('收起态换成展开动作，并标记 collapsed 让箭头转向', () => {
    const html = head(true)
    expect(html).toContain('aria-expanded="false"')
    expect(html).toContain('title="展开本地工作区与会话"')
    expect(html).toContain('local-section-head collapsed')
  })

  it('搜索或按工作区筛选时按钮禁用，交给外层强制展开', () => {
    const html = head(true, 3, 12, true)
    expect(html).toContain('disabled')
    // 禁用也要保留当前状态与计数，不是空壳。
    expect(html).toContain('aria-expanded="false"')
    expect(html).toContain('3 工作区 · 12 会话')
  })
})

describe('sidebar local section: 收起态真落盘、冷启动回显', () => {
  it('没写过时默认展开', () => {
    expect(readLocalSectionCollapsed(memoryStorage())).toBe(false)
  })

  it('只认明确写过的 collapsed，其它值一律按展开', () => {
    expect(readLocalSectionCollapsed(memoryStorage({ [LOCAL_SECTION_COLLAPSED_KEY]: 'collapsed' }))).toBe(
      true,
    )
    expect(readLocalSectionCollapsed(memoryStorage({ [LOCAL_SECTION_COLLAPSED_KEY]: 'open' }))).toBe(false)
    expect(readLocalSectionCollapsed(memoryStorage({ [LOCAL_SECTION_COLLAPSED_KEY]: '' }))).toBe(false)
    expect(
      readLocalSectionCollapsed(memoryStorage({ [LOCAL_SECTION_COLLAPSED_KEY]: '{"collapsed":true}' })),
    ).toBe(false)
  })

  it('写一次读到磁盘字符串，再用同一个存储重读（等价冷启动）', () => {
    const storage = memoryStorage()
    persistLocalSectionCollapsed(true, storage)
    expect(storage.map.get(LOCAL_SECTION_COLLAPSED_KEY)).toBe('collapsed')
    expect(readLocalSectionCollapsed(storage)).toBe(true)

    persistLocalSectionCollapsed(false, storage)
    expect(storage.map.get(LOCAL_SECTION_COLLAPSED_KEY)).toBe('open')
    expect(readLocalSectionCollapsed(storage)).toBe(false)
  })

  it('存储不可用时退回展开且不抛错', () => {
    const denied = {
      getItem: () => {
        throw new Error('denied')
      },
      setItem: () => {
        throw new Error('denied')
      },
    }
    expect(readLocalSectionCollapsed(denied)).toBe(false)
    expect(() => persistLocalSectionCollapsed(true, denied)).not.toThrow()
  })
})
