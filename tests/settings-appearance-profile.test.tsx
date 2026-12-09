import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { setLocale, t } from '../src/renderer/src/i18n'
import { AppearanceSettings } from '../src/renderer/src/components/AppearanceSettings'

// 断言用的是中文源码文案；CI 的 navigator.language 是 en-US，先钉死语言。
setLocale('zh-CN')

/**
 * 「画像」与「偏好」并进设置弹窗。
 *
 * 这两块原先各是左下角一整页：改主题要离开设置、关掉弹窗才能看效果，画像还要
 * 单独切页才刷新。合并后有三件事必须钉住，否则会悄悄退回原样：
 *
 * 1. 设置弹窗里真的有两个分节，且外观那一节是「预览 + 整表保存」，不是又一个
 *    自己的保存按钮；
 * 2. 旧视图从 MainView、侧栏、命令面板、顶层渲染四处一起消失——只删一处会编不过
 *    或留下死入口；
 * 3. 旧页面组件文件不再存在，避免有人顺手又把它挂回主区域。
 */
const here = __dirname
const root = path.join(here, '..')
const read = (...parts: string[]) =>
  readFileSync(path.join(root, ...parts), 'utf8')

const settingsDialog = read(
  'src',
  'renderer',
  'src',
  'components',
  'SettingsDialog.tsx',
)
const appearance = read(
  'src',
  'renderer',
  'src',
  'components',
  'AppearanceSettings.tsx',
)
/** 设置左侧索引与它的过滤规则（含日常/专业模式）都在这里。 */
const settingsSections = read('src', 'renderer', 'src', 'settings-sections.ts')
const sidebar = read('src', 'renderer', 'src', 'components', 'Sidebar.tsx')
const appTsx = read('src', 'renderer', 'src', 'App.tsx')
const mainView = read('src', 'renderer', 'src', 'ui.ts')

describe('设置里有「外观与语言」和「用户画像」两节', () => {
  it('两个分节排在索引最前面', () => {
    const appearanceAt = settingsSections.indexOf("id: 'appearance'")
    const profileAt = settingsSections.indexOf("id: 'profile'")
    const runtimeAt = settingsSections.indexOf("id: 'runtime'")
    expect(appearanceAt).toBeGreaterThan(0)
    expect(profileAt).toBeGreaterThan(appearanceAt)
    expect(runtimeAt).toBeGreaterThan(profileAt)
  })

  it('分节体分别渲染外观字段组与画像面板', () => {
    expect(settingsDialog).toContain('<AppearanceSettings')
    expect(settingsDialog).toMatch(/activeSection === "profile" \? \(\s*<UserProfilePanel/)
    // 画像面板只在切到那一节时挂载：它一挂载就读一次画像文件。
    expect(settingsDialog).toContain('hidden={activeSection !== "profile"}')
  })

  it('外观跟着整表保存，不再有自己的保存按钮', () => {
    // updateSettings 的入参里三项都在
    expect(settingsDialog).toMatch(/const input: SettingsUpdate = \{[\s\S]*?\n      theme,/)
    // 界面模式同属外观这一节，也是整表提交，不另开保存按钮。
    expect(settingsDialog).toMatch(/const input: SettingsUpdate = \{[\s\S]*?\n      uiMode,/)
    expect(settingsDialog).toMatch(/const input: SettingsUpdate = \{[\s\S]*?\n      fontSize,/)
    expect(settingsDialog).toMatch(/const input: SettingsUpdate = \{[\s\S]*?\n      locale,/)
    // 外观组件本身只是受控渲染，不碰 store / ipc
    expect(appearance).not.toContain('window.pilot')
    expect(appearance).not.toContain('updateSettings')
  })

  it('主题与字号选中即预览，关闭不保存则回滚', () => {
    expect(settingsDialog).toContain('previewTheme({ theme })')
    expect(settingsDialog).toContain('previewTheme(null)')
    // 保存成功后不再回滚，否则关弹窗会把刚存的主题刷回旧值
    expect(settingsDialog).toContain('savedRef.current = true')
  })

  it('深链能直接落在两节之一', () => {
    expect(settingsDialog).toMatch(/focusSection === "appearance"\s*\?\s*"appearance"/)
    expect(settingsDialog).toMatch(/focusSection === "profile"\s*\?\s*"profile"/)
  })
})

describe('旧的两个独立页已彻底移除', () => {
  it('MainView 里没有这两个视图', () => {
    expect(mainView).not.toContain("'user-profile'")
    expect(mainView).not.toContain("'preferences'")
  })

  it('侧栏不再有「画像」「偏好」入口', () => {
    expect(sidebar).not.toContain("onView('user-profile')")
    expect(sidebar).not.toContain("onView('preferences')")
  })

  it('主区域不再渲染这两个面板，命令面板改为深链设置', () => {
    expect(appTsx).not.toContain('PreferencesPanel')
    expect(appTsx).not.toMatch(/view === "user-profile" \? \(\s*<UserProfilePanel/)
    expect(appTsx).toContain('openSettings("profile")')
    expect(appTsx).toContain('openSettings("appearance")')
  })

  it('铃铛里的「用户画像已更新」跳设置那一节，不再切视图', () => {
    expect(appTsx).toMatch(/case "user-profile":[\s\S]{0,200}openSettings\("profile"\)/)
    expect(appTsx).not.toContain('setView("user-profile")')
  })

  it('旧的偏好页组件文件已删除', () => {
    expect(
      existsSync(
        path.join(root, 'src', 'renderer', 'src', 'components', 'PreferencesPanel.tsx'),
      ),
    ).toBe(false)
  })
})

describe('AppearanceSettings 受控渲染', () => {
  const noop = () => undefined

  it('主题、字号、语言三项都在，选中态跟着传进来的值走', () => {
    const html = renderToStaticMarkup(
      <AppearanceSettings
        theme="light"
        fontSize="large"
        locale="en"
        systemLocale="zh-CN"
        uiMode="daily"
        onThemeChange={noop}
        onFontSizeChange={noop}
        onLocaleChange={noop}
        onUiModeChange={noop}
      />,
    )
    expect(html).toContain(t('主题模式'))
    expect(html).toContain(t('字号'))
    expect(html).toContain(t('界面语言'))
    // 浅色 + 大 是选中项，深色 / 标准 不是
    expect(html).toMatch(/is-on"[^>]*aria-pressed="true"[^>]*>\s*浅色/)
    expect(html).toMatch(/aria-pressed="false"[^>]*>\s*深色/)
    expect(html).toMatch(/is-on"[^>]*aria-pressed="true"[^>]*>\s*大/)
  })

  it('界面模式排在主题之前，默认选中传进来的那一档', () => {
    const html = renderToStaticMarkup(
      <AppearanceSettings
        theme="dark"
        fontSize="standard"
        locale="auto"
        systemLocale="zh-CN"
        uiMode="daily"
        onThemeChange={noop}
        onFontSizeChange={noop}
        onLocaleChange={noop}
        onUiModeChange={noop}
      />,
    )
    expect(html).toContain(t('界面模式'))
    // 模式是这张表的第一组：切模式会当场改左侧索引，应当先于主题出现。
    expect(html.indexOf(t('界面模式'))).toBeLessThan(html.indexOf(t('主题模式')))
    expect(html).toMatch(/is-on"[^>]*aria-pressed="true"[^>]*>\s*日常/)
    expect(html).toMatch(/aria-pressed="false"[^>]*>\s*专业/)
    // 说明里必须留一句「随时找回」，否则用户以为切日常会丢功能。
    expect(html).toContain(t('切到「专业」随时找回，能力一项没少。'))
  })
})
