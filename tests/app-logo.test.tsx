import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { AppLogo, needsAppLogo } from '../src/renderer/src/components/AppsPanel'
import type { PluginRecordView } from '../src/shared/types'

// 应用卡片上的 logo 是「这张卡是什么」的第一眼线索：设了图片要画图片，
// 设了 emoji 要画 emoji，什么都没设也不能留空白。

function app(partial: Partial<PluginRecordView> = {}): PluginRecordView {
  return {
    id: 'ledger',
    name: '储值台账',
    version: 1,
    description: '',
    dir: '/ws/.pilot/apps/ledger',
    entry: 'index.mjs',
    permissions: [],
    roles: [],
    routes: [],
    tools: [],
    settings: [],
    triggers: [],
    providesSession: false,
    enabled: true,
    granted: [],
    signature: null,
    error: null,
    app: {
      title: '储值台账',
      description: '',
      type: 'mini',
      icon: '',
      iconData: '',
      actions: [],
    },
    ...partial,
  } as PluginRecordView
}

describe('应用卡片 logo', () => {
  it('draws the emoji from app.json', () => {
    const html = renderToStaticMarkup(
      AppLogo({ app: app({ app: { ...app().app!, icon: '💳' } }) }),
    )
    expect(html).toContain('💳')
    expect(html).not.toContain('<img')
  })

  it('draws the image when app.json points at a file', () => {
    const data = 'data:image/png;base64,AAAA'
    const html = renderToStaticMarkup(
      AppLogo({ app: app({ app: { ...app().app!, icon: 'icon.png', iconData: data } }) }),
    )
    expect(html).toContain(`src="${data}"`)
    // 图片版不该再叠一层底色，否则半透明 png 会变色。
    expect(html).toContain('background:transparent')
  })

  it('falls back to the first character of the name instead of an empty box', () => {
    const html = renderToStaticMarkup(AppLogo({ app: app() }))
    expect(html).toContain('储')
  })

  it('keeps one colour per app id so the list does not flicker on re-render', () => {
    const first = renderToStaticMarkup(AppLogo({ app: app() }))
    const second = renderToStaticMarkup(AppLogo({ app: app() }))
    expect(first).toBe(second)
    const other = renderToStaticMarkup(AppLogo({ app: app({ id: 'patient-intake' }) }))
    expect(other).not.toBe(first)
  })

  // 「小程序都需要设置 logo」：没设的应用要能被认出来，卡片上才好提示去设。
  it('reports an app without icon or image as still missing its logo', () => {
    expect(needsAppLogo(app())).toBe(true)
    expect(needsAppLogo(app({ app: { ...app().app!, icon: '💳' } }))).toBe(false)
    expect(needsAppLogo(app({ app: { ...app().app!, icon: 'icon.png', iconData: 'data:image/png;base64,AAAA' } }))).toBe(false)
  })

  it('does not nag about an app that has no app.json at all', () => {
    // 缺 app.json 的目录已由「缺 app.json」那枚标签报出来，不必再叠一条。
    expect(needsAppLogo(app({ app: null }))).toBe(false)
  })
})
