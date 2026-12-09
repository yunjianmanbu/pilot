import './locale-zh.mjs'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { ModelPanel, resourceSaveInputs } from '../src/renderer/src/components/ModelPanel'
import type { ModelResource, SettingsView } from '../src/shared/types'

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

  it('每张卡片都有自己的保存按钮', () => {
    const buttons = html.match(/保存这张卡片/g) ?? []
    expect(buttons).toHaveLength(settings.modelResources.length)
  })

  it('页顶不再有统一保存按钮', () => {
    // 统一按钮的文案恰好是「保存」，卡片与分组按钮都带后缀，所以按整词统计。
    const bare = html.match(/>保存</g) ?? []
    expect(bare).toHaveLength(0)
    expect(html).not.toContain('page-head-actions')
  })

  it('会话/复盘与评估各自有保存入口', () => {
    expect(html).toContain('保存会话与复盘')
    expect(html).toContain('保存评估模型')
  })
})

describe('API Key 小眼睛', () => {
  const html = render()

  it('每张卡片的密钥默认仍是密文，定位钩子不依赖 type', () => {
    /* 默认必须是 password：明文只能由用户点开，不能因为写错初始值就常驻可见。 */
    expect(html.match(/data-key-input=""/g) ?? []).toHaveLength(
      settings.modelResources.length,
    )
    expect(html.match(/type="password"/g) ?? []).toHaveLength(settings.modelResources.length)
    expect(html).not.toContain('type="text"')
  })

  it('每张卡片各有一个可访问名的切换按钮，初始为未按下', () => {
    expect(html.match(/aria-label="密钥明文可见性"/g) ?? []).toHaveLength(
      settings.modelResources.length,
    )
    expect(html.match(/aria-pressed="false"/g) ?? []).toHaveLength(
      settings.modelResources.length,
    )
  })

  it('没有草稿值时按钮禁用（已存密钥不回显，点开也没有内容）', () => {
    /* 草稿 apiKey 初始为空，所以每张卡片的眼睛都应不可点；页面上其他按钮也带
       disabled（测试连接、查询余额），所以只统计带 key-reveal 的那几个。 */
    expect(html.split('key-reveal').length - 1).toBe(settings.modelResources.length)
    expect(html.match(/<button[^>]*key-reveal[^>]*disabled/g) ?? []).toHaveLength(
      settings.modelResources.length,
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
