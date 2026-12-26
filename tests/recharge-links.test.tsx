import './locale-zh.mjs'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { rechargeUrlFor } from '../src/shared/recharge-links'
import { ModelPanel } from '../src/renderer/src/components/ModelPanel'
import type { ModelResource, SettingsView } from '../src/shared/types'

function resource(id: string, baseUrl: string): ModelResource {
  return {
    id,
    label: id,
    baseUrl,
    model: 'gpt-test',
    tag: '',
    enabled: true,
    hasKey: true,
    keyHint: 'sk-…abcd',
    autoRefreshBalance: true,
  }
}

function render(resources: ModelResource[]): string {
  const settings = {
    baseUrl: resources[0]?.baseUrl ?? '',
    model: 'gpt-test',
    modelResources: resources,
    sessionModelId: resources[0]?.id ?? '',
    reviewModelId: '',
    observerModelId: '',
    evaluationModelIds: [resources[0]?.id ?? ''],
  } as unknown as SettingsView
  return renderToStaticMarkup(
    <ModelPanel settings={settings} onSaved={() => {}} onNotice={() => {}} onError={() => {}} />,
  )
}

const SOURCE = readFileSync(
  join(__dirname, '../src/renderer/src/components/ModelPanel.tsx'),
  'utf8',
)

/**
 * 模型卡片行内的「充值」入口：按接口地址推导服务商的充值/账单页，
 * 用默认浏览器打开；推导不出来的地址（自建/中转）不显示按钮。
 */
describe('模型卡片充值入口', () => {
  it('按官方域名推导充值页', () => {
    expect(rechargeUrlFor('https://api.deepseek.com')).toBe('https://platform.deepseek.com/top_up')
    expect(rechargeUrlFor('https://dashscope.aliyuncs.com/compatible-mode/v1')).toBe(
      'https://usercenter2.aliyun.com/home',
    )
    expect(rechargeUrlFor('https://ws-abc.cn-beijing.maas.aliyuncs.com/compatible-mode/v1')).toBe(
      'https://usercenter2.aliyun.com/home',
    )
    expect(rechargeUrlFor('https://dashscope-intl.aliyuncs.com/compatible-mode/v1')).toBe(
      'https://usercenter2-intl.aliyun.com/home',
    )
    expect(rechargeUrlFor('https://open.bigmodel.cn/api/paas/v4')).toBe(
      'https://open.bigmodel.cn/finance-center/finance/pay',
    )
    expect(rechargeUrlFor('https://api.moonshot.cn/v1')).toBe(
      'https://platform.moonshot.cn/console/pay',
    )
  })

  it('未知主机、空串与非法地址不推导，也不误伤相似域名', () => {
    expect(rechargeUrlFor('https://api.example.com/v1')).toBe('')
    expect(rechargeUrlFor('https://relay.my-deepseek.com/v1')).toBe('')
    expect(rechargeUrlFor('https://notdeepseek.com/v1')).toBe('')
    expect(rechargeUrlFor('')).toBe('')
    expect(rechargeUrlFor('not a url')).toBe('')
  })

  it('官方地址的行渲染「充值」按钮，中转地址的行没有', () => {
    const html = render([
      resource('r1', 'https://api.deepseek.com'),
      resource('r2', 'https://api.example.com/v1'),
    ])
    expect(html.match(/model-resource-recharge/g)?.length).toBe(1)
    expect(html).toContain('https://platform.deepseek.com/top_up')
    expect(html).toContain('打开充值入口')
  })

  it('按钮在默认浏览器里打开（openLink 第二个参数为 true）', () => {
    expect(SOURCE).toContain('openLink(rechargeUrl, true)')
  })
})
