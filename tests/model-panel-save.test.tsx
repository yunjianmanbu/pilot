import './locale-zh.mjs'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { ModelPanel, resourceSaveInputs } from '../src/renderer/src/components/ModelPanel'
import type { ModelResource, SettingsView } from '../src/shared/types'

const SOURCE = readFileSync(
  join(__dirname, '../src/renderer/src/components/ModelPanel.tsx'),
  'utf8',
)

/**
 * 模型页的保存粒度：每张配置卡片自己保存，页顶那个统一保存按钮已经去掉。
 *
 * 为什么钉这一条：主进程的 applyModelResources 是「整体替换」语义，页顶一键
 * 保存会把所有卡片（包括用户还没改完的另一张）一起落盘。现在的语义是
 * 「按这张卡片提交，其余按已落盘值占位」，所以渲染结果和提交载荷都要被锁住。
 */
function resource(id: string, patch: Partial<ModelResource> = {}): ModelResource {
  return {
    id,
    label: id,
    baseUrl: 'https://api.example.com/v1',
    model: 'gpt-test',
    tag: '',
    enabled: true,
    hasKey: true,
    keyHint: 'sk-…abcd',
    ...patch,
  }
}

const settings = {
  baseUrl: 'https://api.example.com/v1',
  model: 'gpt-test',
  modelResources: [resource('r1'), resource('r2', { label: '备用', enabled: false })],
  sessionModelId: 'r1',
  reviewModelId: '',
  observerModelId: '',
  evaluationModelIds: ['r1', 'r2'],
} as unknown as SettingsView

function render(): string {
  return renderToStaticMarkup(
    <ModelPanel
      settings={settings}
      onSaved={() => {}}
      onNotice={() => {}}
      onError={() => {}}
    />,
  )
}

describe('模型页按卡片保存', () => {
  const html = render()

  it('每张卡片默认收成一行摘要，保存按钮只在展开后才出现', () => {
    // 默认折叠：每张卡片只有摘要行与「编辑」入口，没有输入框，也没有保存按钮。
    expect(html.match(/data-expanded="false"/g) ?? []).toHaveLength(
      settings.modelResources.length,
    )
    expect(html.match(/>编辑</g) ?? []).toHaveLength(settings.modelResources.length)
    expect(html).not.toContain('保存这张卡片')
    expect(html).not.toContain('data-key-input')
    // 展开后的编辑表单里仍是一张卡片一个保存按钮（仓库没有 jsdom，用源码守卫）。
    expect(SOURCE).toContain('{t("保存这张卡片")}')
    expect(SOURCE).toContain('className="button primary small"')
  })

  it('折叠态摘要行带刷新余额按钮，编辑与新增才展开', () => {
    // 每张卡片行内一个刷新余额按钮（可访问名固定，便于读屏与测试定位）。
    expect(html.match(/aria-label="刷新余额"/g) ?? []).toHaveLength(
      settings.modelResources.length,
    )
    // 默认全部收起，用户点「编辑」才展开。
    expect(SOURCE).toContain('const [expandedIds, setExpandedIds] = useState<string[]>([])')
    // 新增的卡片直接展开并聚焦。
    expect(SOURCE).toMatch(/const addResource = \(\) => \{[\s\S]*?expandResource\(draft\.id\)/)
    // 保存后收起回摘要行。
    expect(SOURCE).toMatch(
      /setExpandedIds\(\(list\) => list\.filter\(\(id\) => id !== draft\.id\)\)/,
    )
    // 摘要行的刷新按钮走同一个 checkResourceBalance，不受列表 TTL 缓存限制。
    expect(SOURCE).toMatch(
      /aria-label=\{balanceTesting \? t\("查询中…"\) : t\("刷新余额"\)\}/,
    )
  })

  it('进入模型页就自动刷新开启了自动刷新的卡片余额，下方余额卡片也走强制刷新', () => {
    // 挂载时每张卡片按自己的开关决定要不要查余额。
    expect(SOURCE).toMatch(
      /useEffect\(\(\) => \{[\s\S]{0,300}?for \(const resource of resources\) \{[\s\S]{0,200}?if \(resource\.autoRefreshBalance === false\) continue\s*if \(!resource\.hasKey \|\| !resource\.baseUrl\.trim\(\)\) continue\s*void checkResourceBalance\(resource\)/,
    )
    // 下方的「余额与费用」卡片同样在进入页面时强制刷新（绕过 TTL 缓存）。
    const billing = readFileSync(
      join(__dirname, '../src/renderer/src/components/BillingPanel.tsx'),
      'utf8',
    )
    expect(billing).toContain('void load(true)')
    expect(billing).not.toContain('void load(false)')
  })

  it('页顶不再有统一保存按钮', () => {
    // 统一按钮的文案恰好是「保存」，卡片与分组按钮都带后缀，所以按整词统计。
    const bare = html.match(/>保存</g) ?? []
    expect(bare).toHaveLength(0)
    expect(html).not.toContain('page-head-actions')
  })

  it('会话/复盘/观察者与评估各自有保存入口', () => {
    expect(html).toContain('保存会话、复盘与观察者')
    expect(html).toContain('保存评估模型')
  })

  it('观察者模型可选，默认跟随会话模型，并随角色选择一起提交', () => {
    expect(html).toContain('观察者模型')
    expect(html).toContain('观察者面板回答问题使用；跟随会话模型时不需要单独配置。')
    expect(SOURCE).toContain("const [observerModelId, setObserverModelId] = useState(settings.observerModelId ?? '')")
    // 默认项的空值就是「跟随会话模型」。
    expect(SOURCE).toContain("{ value: '', label: t(\"跟随会话模型\") }")
    // observerModelId 与会话/复盘一起进入保存载荷。
    expect(SOURCE).toMatch(/sessionModelId,\s*reviewModelId,\s*observerModelId,/)
  })
})

describe('API Key 小眼睛', () => {
  const html = render()
  /** 展开后的编辑表单从这里开始；密钥输入与明文切换只能出现在它后面。 */
  const formAt = SOURCE.indexOf('<div className="field-grid three">')

  it('折叠态不渲染密钥输入框', () => {
    expect(html).not.toContain('data-key-input')
    expect(html).not.toContain('key-reveal')
    expect(html).not.toContain('type="password"')
  })

  it('展开的表单里密钥默认仍是密文，定位钩子不依赖 type', () => {
    /* 默认必须是 password：明文只能由用户点开，不能因为写错初始值就常驻可见。 */
    expect(formAt).toBeGreaterThan(-1)
    expect(SOURCE.indexOf('data-key-input=""')).toBeGreaterThan(formAt)
    expect(SOURCE.indexOf('key-reveal')).toBeGreaterThan(formAt)
    expect(SOURCE).toContain("type={revealedKeys.includes(resource.id) ? 'text' : 'password'}")
    expect(SOURCE).toContain('const [revealedKeys, setRevealedKeys] = useState<string[]>([])')
  })

  it('每个密钥输入框配一个明文切换按钮，初始为未按下', () => {
    expect(SOURCE).toContain('aria-label={t("密钥明文可见性")}')
    expect(SOURCE).toContain('aria-pressed={revealedKeys.includes(resource.id)}')
  })

  it('没有草稿值时按钮禁用（已存密钥不回显，点开也没有内容）', () => {
    expect(SOURCE).toMatch(
      /className=\{`icon-button key-reveal[^`]*`\}[\s\S]{0,500}?disabled=\{!resource\.apiKey\}/,
    )
  })
})

describe('resourceSaveInputs', () => {
  const persisted = [resource('r1'), resource('r2', { label: '备用' })]
  const drafts = persisted.map((item) => ({
    ...item,
    apiKey: '',
    clearKey: false,
  }))

  it('只提交被保存的那张的草稿，其余按已落盘值占位', () => {
    const edited = drafts.map((draft) =>
      draft.id === 'r2' ? { ...draft, label: '改过的名字' } : draft,
    )
    const inputs = resourceSaveInputs(edited, new Set(['r2']), persisted)
    expect(inputs.map((entry) => entry.id)).toEqual(['r1', 'r2'])
    // r1 没有被提交：它保留盘上的 label，而不是草稿里可能存在的其他编辑。
    expect(inputs[0].label).toBe('r1')
    expect(inputs[1].label).toBe('改过的名字')
  })

  it('还没落盘的新草稿不参与提交，避免整份列表被空地址带坏', () => {
    const withDraft = [...drafts, { ...drafts[0], id: 'new-1', baseUrl: '', model: '' }]
    const inputs = resourceSaveInputs(withDraft, new Set(['r1']), persisted)
    expect(inputs.map((entry) => entry.id)).toEqual(['r1', 'r2'])
  })

  it('清空密钥写成 apiKey:null，留空则不带这个字段（保留原值）', () => {
    const cleared = drafts.map((draft) => (draft.id === 'r1' ? { ...draft, clearKey: true } : draft))
    const keep = resourceSaveInputs(cleared, new Set(['r1']), persisted)
    expect(keep[0].apiKey).toBeNull()
    expect('apiKey' in keep[1]).toBe(false)
  })
})
