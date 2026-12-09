import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { DocumentTabInfo } from '../src/shared/types'
import {
  activateTab,
  closeTab,
  documentTabKey,
  openTab,
  MAX_DOCUMENT_TABS,
  type DocumentTabsState,
} from '../src/main/document-tabs'
import { DocumentTabsBar } from '../src/renderer/src/components/DocumentTabsBar'

const ws = 'E:\\ws'

function tab(path: string, workspace = ws) {
  return { workspace, relativePath: path }
}

function state(...paths: string[]): DocumentTabsState {
  return paths.reduce<DocumentTabsState>(
    (acc, path) => openTab(acc, tab(path), { platform: 'win32' }),
    { tabs: [], active: 0 },
  )
}

describe('document tabs: opening', () => {
  it('appends a new file and makes it active', () => {
    const next = state('a.md', 'b.md')
    expect(next.tabs.map((entry) => entry.relativePath)).toEqual(['a.md', 'b.md'])
    expect(next.active).toBe(1)
  })

  it('switches to the existing tab instead of duplicating the file', () => {
    const next = openTab(state('a.md', 'b.md'), tab('a.md'), { platform: 'win32' })
    expect(next.tabs).toHaveLength(2)
    expect(next.active).toBe(0)
  })

  it('treats separators and case as the same file on Windows', () => {
    const first = openTab({ tabs: [], active: 0 }, tab('docs/A.md'), { platform: 'win32' })
    const second = openTab(first, tab('docs\\a.md'), { platform: 'win32' })
    expect(second.tabs).toHaveLength(1)
  })

  it('keeps the two spellings apart on Linux, where the paths differ', () => {
    expect(documentTabKey(tab('docs/A.md'), 'linux')).not.toBe(
      documentTabKey(tab('docs/a.md'), 'linux'),
    )
  })

  it('drops the oldest tab past the limit and keeps the newest active', () => {
    let current: DocumentTabsState = { tabs: [], active: 0 }
    for (let index = 0; index < MAX_DOCUMENT_TABS + 2; index += 1) {
      current = openTab(current, tab(`f${index}.md`), { platform: 'linux' })
    }
    expect(current.tabs).toHaveLength(MAX_DOCUMENT_TABS)
    expect(current.tabs[0]?.relativePath).toBe('f2.md')
    expect(current.active).toBe(MAX_DOCUMENT_TABS - 1)
  })
})

describe('document tabs: switching and closing', () => {
  it('ignores an out-of-range index', () => {
    const before = state('a.md', 'b.md')
    expect(activateTab(before, 5)).toBe(before)
    expect(activateTab(before, -1)).toBe(before)
    expect(activateTab(before, 1.5)).toBe(before)
  })

  it('falls back to the tab that took its place when the active one closes', () => {
    // 三个标签，当前是中间那个：关掉它之后应落在原来的第三个上。
    const before = activateTab(state('a.md', 'b.md', 'c.md'), 1)
    const after = closeTab(before, 1)
    expect(after.tabs.map((entry) => entry.relativePath)).toEqual(['a.md', 'c.md'])
    expect(after.active).toBe(1)
    expect(after.tabs[after.active]?.relativePath).toBe('c.md')
  })

  it('keeps the active tab pointing at the same file when a left neighbour closes', () => {
    const before = activateTab(state('a.md', 'b.md', 'c.md'), 2)
    const after = closeTab(before, 0)
    expect(after.tabs[after.active]?.relativePath).toBe('c.md')
    expect(after.active).toBe(1)
  })

  it('steps back to the last tab when the active one is the final one', () => {
    const after = closeTab(state('a.md', 'b.md'), 1)
    expect(after.tabs.map((entry) => entry.relativePath)).toEqual(['a.md'])
    expect(after.active).toBe(0)
  })

  it('reports an empty set when the last tab closes', () => {
    expect(closeTab(state('a.md'), 0)).toEqual({ tabs: [], active: 0 })
  })
})

describe('document tabs bar', () => {
  const tabs: DocumentTabInfo[] = [
    { workspace: ws, path: 'a.md', name: 'a.md', folder: '' },
    { workspace: ws, path: 'docs/b.md', name: 'b.md', folder: 'docs' },
  ]

  it('marks the current tab and offers a close button per tab', () => {
    const html = renderToStaticMarkup(
      <DocumentTabsBar tabs={tabs} active={1} onActivate={() => undefined} onClose={() => undefined} />,
    )
    expect(html).toContain('role="tablist"')
    expect(html).toContain('已打开的文件')
    expect(html.match(/role="tab"/g)).toHaveLength(2)
    expect(html.match(/doc-tab-close/g)).toHaveLength(2)
    // 当前标签是第二个，所以只有它带 doc-tab-active。
    expect(html.match(/doc-tab-active/g)).toHaveLength(1)
    expect(html.indexOf('doc-tab-active')).toBeGreaterThan(html.indexOf('a.md'))
  })

  it('shows the folder so two files of the same name stay apart', () => {
    const html = renderToStaticMarkup(
      <DocumentTabsBar tabs={tabs} active={0} onActivate={() => undefined} onClose={() => undefined} />,
    )
    expect(html).toContain('doc-tab-folder')
    expect(html).toContain('title="docs/b.md"')
  })

  it('draws nothing when there is no tab left', () => {
    expect(
      renderToStaticMarkup(
        <DocumentTabsBar tabs={[]} active={0} onActivate={() => undefined} onClose={() => undefined} />,
      ),
    ).toBe('')
  })
})
