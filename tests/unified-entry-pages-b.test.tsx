/**
 * 批次 6：左下角入口页 B（工具 / 技能 / 账号 / 专员 / 远程 / 定时）。
 *
 * 与批次 5 同一套断言思路：静态渲染真实组件（不挂载浏览器 API，useEffect 不执行），
 * 断言统一骨架（unified-page / unified-toolbar / unified-search / unified-empty）确实
 * 落到了用户看得见的地方；再做源码级断言，守住「搜索框不得 autoFocus」与「新增文案都有英文」。
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { AllScheduledPanel } from '../src/renderer/src/components/AllScheduledPanel'
import { BrowserAccountsPanel } from '../src/renderer/src/components/BrowserAccountsPanel'
import { RemotePilotsPanel } from '../src/renderer/src/components/RemotePilotsPanel'
import { SkillsPanel } from '../src/renderer/src/components/SkillsPanel'
import { SpecialistsPanel } from '../src/renderer/src/components/SpecialistsPanel'
import { SystemToolsPanel } from '../src/renderer/src/components/SystemToolsPanel'
import { setLocale, t } from '../src/renderer/src/i18n'
import type { WorkspaceSummary } from '../src/shared/types'

setLocale('zh')

const here = __dirname
const root = path.join(here, '..')
const read = (...parts: string[]) => readFileSync(path.join(root, ...parts), 'utf8')

const components = {
  tools: read('src', 'renderer', 'src', 'components', 'SystemToolsPanel.tsx'),
  skills: read('src', 'renderer', 'src', 'components', 'SkillsPanel.tsx'),
  accounts: read('src', 'renderer', 'src', 'components', 'BrowserAccountsPanel.tsx'),
  specialists: read('src', 'renderer', 'src', 'components', 'SpecialistsPanel.tsx'),
  remote: read('src', 'renderer', 'src', 'components', 'RemotePilotsPanel.tsx'),
  scheduled: read('src', 'renderer', 'src', 'components', 'AllScheduledPanel.tsx'),
}
const localeEn = read('src', 'renderer', 'src', 'locale-en.ts')

const workspace = {
  id: 'ws-1',
  name: '演示工作区',
  path: 'E:/demo/ws',
  createdAt: 0,
} as unknown as WorkspaceSummary

describe('左下角入口页 B：统一骨架', () => {
  it('六个组件根节点都带 unified-page', () => {
    for (const [name, source] of Object.entries(components)) {
      expect(source, `${name} 根节点缺 unified-page`).toMatch(/className="[^"]*\bunified-page\b[^"]*"/)
    }
  })

  it('搜索框一律不设 autoFocus（会从底栏按钮抢焦点）', () => {
    for (const [name, source] of Object.entries(components)) {
      const code = source
        .split('\n')
        .filter((line) => !/^\s*(\*|\/\/|\/\*)/.test(line))
        .join('\n')
      expect(code, `${name} 里还有 autoFocus`).not.toContain('autoFocus')
    }
  })

  it('工具页：工具栏里同时有搜索框、来源页签与刷新，加载中也有骨架', () => {
    const html = renderToStaticMarkup(
      <SystemToolsPanel workspace={workspace} onError={() => {}} />,
    )
    expect(html).toContain('unified-page')
    expect(html).toContain('unified-toolbar')
    expect(html).toContain('unified-search')
    expect(html).toContain('aria-label="搜索工具"')
    expect(html).toContain('unified-empty')
    // 空查询时不显示清除按钮，避免无筛选状态也出现「清除」
    expect(html).not.toContain('aria-label="清空搜索"')
  })

  it('工具页：没有工作区时给出统一空态', () => {
    const html = renderToStaticMarkup(<SystemToolsPanel workspace={null} onError={() => {}} />)
    expect(html).toContain('unified-page')
    expect(html).toContain('unified-empty')
    expect(html).toContain('还没有选择工作区')
  })

  it('技能页：已安装页签下有统一搜索框与页签', () => {
    const html = renderToStaticMarkup(
      <SkillsPanel workspace={workspace} onUse={() => {}} onCreate={() => {}} onError={() => {}} />,
    )
    expect(html).toContain('unified-page')
    expect(html).toContain('unified-toolbar')
    expect(html).toContain('unified-search')
    expect(html).toContain('aria-label="搜索技能"')
    expect(html).toContain('unified-empty')
  })

  it('技能页：没有工作区时给出统一空态', () => {
    const html = renderToStaticMarkup(
      <SkillsPanel workspace={null} onUse={() => {}} onCreate={() => {}} onError={() => {}} />,
    )
    expect(html).toContain('unified-page')
    expect(html).toContain('unified-empty')
    expect(html).toContain('还没有选择工作区')
  })

  it('账号页：读取中也是统一空态，根节点带 unified-page', () => {
    const html = renderToStaticMarkup(
      <BrowserAccountsPanel onError={() => {}} onNotice={() => {}} />,
    )
    expect(html).toContain('unified-page')
    expect(html).toContain('unified-empty')
    expect(html).toContain('正在读取账号库')
  })

  it('专员页：页头右侧操作带 unified-head-actions，左栏有统一搜索框', () => {
    const html = renderToStaticMarkup(
      <SpecialistsPanel workspaces={[workspace]} sessions={[]} onOpenDesk={() => {}} />,
    )
    expect(html).toContain('unified-page')
    expect(html).toContain('unified-head-actions')
    expect(html).toContain('unified-search')
    expect(html).toContain('aria-label="搜索专员"')
  })

  it('远程页：空态是 unified-empty，根节点带 unified-page', () => {
    const html = renderToStaticMarkup(
      <RemotePilotsPanel
        hosts={[]}
        reversePeers={[]}
        phones={[]}
        sessions={{}}
        busyId={null}
        onPair={() => {}}
        onRefresh={() => {}}
        onConnect={() => {}}
        onDisconnect={() => {}}
        onRemove={() => {}}
        onSetReverse={() => {}}
        onOpenSshTerminal={() => {}}
        onOpenDesktop={() => {}}
        onRename={async () => true}
        sshNotice={null}
        onSelectSession={() => {}}
      />,
    )
    expect(html).toContain('unified-page')
    expect(html).toContain('unified-empty')
  })

  it('定时页：页签包在 unified-toolbar 里，加载中也是统一空态', () => {
    const html = renderToStaticMarkup(
      <AllScheduledPanel revision={0} onOpenSession={() => {}} onError={() => {}} />,
    )
    expect(html).toContain('unified-page')
    expect(html).toContain('unified-toolbar')
    expect(html).toContain('aria-label="定时任务筛选"')
    expect(html).toContain('unified-empty')
  })
})

describe('左下角入口页 B：新增文案都有英文', () => {
  const keys = [
    '按名称或说明搜索工具',
    '搜索工具',
    '查看全部工具',
    '按名称、说明或使用场景搜索技能',
    '搜索技能',
    '没有匹配的技能',
    '换个关键词，或清空搜索查看全部技能。',
    '按名称或职责搜索专员',
    '搜索专员',
    '还没有专员',
    '没有匹配的专员',
    '换个关键词，或清空搜索查看全部专员。',
    '查看全部定时任务',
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
