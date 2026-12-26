import './locale-zh.mjs'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { applyAutoRefresh, ModelPanel } from '../src/renderer/src/components/ModelPanel'
import { sanitize } from '../src/main/store-schema'
import type { ModelResource, SettingsView } from '../src/shared/types'

function resource(id: string, autoRefreshBalance = true): ModelResource {
  return {
    id,
    label: id,
    baseUrl: 'https://api.example.com/v1',
    model: 'gpt-test',
    tag: '',
    enabled: true,
    hasKey: true,
    keyHint: 'sk-…abcd',
    autoRefreshBalance,
  }
}

const settings = {
  baseUrl: 'https://api.example.com/v1',
  model: 'gpt-test',
  modelResources: [resource('r1'), resource('r2', false)],
  sessionModelId: 'r1',
  reviewModelId: '',
  observerModelId: '',
  evaluationModelIds: ['r1'],
} as unknown as SettingsView

function render(value: SettingsView): string {
  return renderToStaticMarkup(
    <ModelPanel settings={value} onSaved={() => {}} onNotice={() => {}} onError={() => {}} />,
  )
}

const SOURCE = readFileSync(
  join(__dirname, '../src/renderer/src/components/ModelPanel.tsx'),
  'utf8',
)
const BILLING = readFileSync(
  join(__dirname, '../src/renderer/src/components/BillingPanel.tsx'),
  'utf8',
)

/**
 * 自动刷新余额是每张模型卡片自己的开关：列表不再有全局 Toggle，摘要行右侧
 * 每张卡片一个 role=switch，开关状态随 modelResources[].autoRefreshBalance 落盘。
 * 关闭的卡片进入模型页不自动查、保存后也不重查，仍可用行内刷新手动查。
 */
describe('自动刷新余额开关（每张卡片）', () => {
  it('列表里没有全局 Toggle，改为逐卡片开关', () => {
    const html = render(settings)
    expect(html).not.toContain('toggle-row')
    expect(html).toContain('model-refresh-switch is-on')
    expect(html).toContain('aria-checked="true"')
    expect(html).toContain('aria-checked="false"')
    expect(html).toContain('自动刷新余额：开')
    expect(html).toContain('自动刷新余额：关')
  })

  it('每张卡片按自己的值渲染开关', () => {
    const html = render({
      ...settings,
      modelResources: [resource('r1', false), resource('r2', true)],
    } as unknown as SettingsView)
    // 两张卡片的开关都在；第一张关、第二张开。
    expect(html.match(/model-refresh-switch/g)?.length).toBe(2)
    expect(html).toContain('data-resource-id="r1"')
    expect(html).toContain('data-resource-id="r2"')
  })

  it('读侧白名单：每张卡片缺字段默认开，显式 false 保留', () => {
    const raw = {
      settings: {
        modelResources: [
          {
            id: 'res-one',
            label: 'r1',
            baseUrl: 'https://api.example.com/v1',
            model: 'gpt-test',
            tag: '',
            enabled: true,
            keyCipher: null,
            keyPlain: false,
          },
          {
            id: 'res-two',
            label: 'r2',
            baseUrl: 'https://api.example.com/v1',
            model: 'gpt-test',
            tag: '',
            enabled: true,
            keyCipher: null,
            keyPlain: false,
            autoRefreshBalance: false,
          },
        ],
      },
    }
    const list = sanitize(raw).settings.modelResources
    expect(list.find((item) => item.id === 'res-one')?.autoRefreshBalance).toBe(true)
    expect(list.find((item) => item.id === 'res-two')?.autoRefreshBalance).toBe(false)
  })

  it('进页查询、保存后重查与下方余额卡片都受卡片自己的开关控制', () => {
    expect(SOURCE).toContain('if (resource.autoRefreshBalance === false) continue')
    expect(SOURCE).toContain('if (stored && stored.autoRefreshBalance !== false)')
    expect(SOURCE).toContain('autoRefresh={sessionResource?.autoRefreshBalance !== false}')
    expect(SOURCE).toContain('toggleResourceAutoRefresh')
    expect(SOURCE).not.toContain('toggleAutoRefreshBalance')
    expect(BILLING).toContain('if (autoRefresh) void load(true)')
  })

  it('点开关提交的是新值：不会被本次渲染的旧值盖掉', () => {
    // 旧载荷里这张还是开（点之前的值），其余卡片原样带。
    const before = [
      { id: 'r1', label: 'r1', baseUrl: 'https://api.example.com/v1', model: 'gpt-test', tag: '', enabled: true, autoRefreshBalance: true },
      { id: 'r2', label: 'r2', baseUrl: 'https://api.example.com/v1', model: 'gpt-test', tag: '', enabled: true, autoRefreshBalance: true },
    ]
    const off = applyAutoRefresh(before, 'r1', false)
    expect(off.find((item) => item.id === 'r1')?.autoRefreshBalance).toBe(false)
    expect(off.find((item) => item.id === 'r2')?.autoRefreshBalance).toBe(true)
    // 原数组不被就地改写，切回开也只需再覆盖一次。
    expect(before[0]!.autoRefreshBalance).toBe(true)
    expect(applyAutoRefresh(off, 'r1', true).find((item) => item.id === 'r1')?.autoRefreshBalance).toBe(true)
    // 开关处理路径必须走这个覆盖，不能再把 resourceInputs 的旧值直接提交。
    expect(SOURCE).toContain('applyAutoRefresh(')
    const body = SOURCE.slice(SOURCE.indexOf('const toggleResourceAutoRefresh'))
    expect(body.slice(0, 900)).toContain('resourceInputs(new Set([resource.id]))')
    expect(body.slice(0, 900)).not.toContain('{ modelResources: resourceInputs(')
  })
})
