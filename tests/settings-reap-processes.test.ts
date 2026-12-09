import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { setLocale } from '../src/renderer/src/i18n'

// 断言用的是中文源码文案；CI 的 navigator.language 是 en-US，先钉死语言。
setLocale('zh-CN')

/**
 * 「会话结束回收进程」这个开关必须落在「运行参数」里、跟着整表保存。
 *
 * 三条都不能只靠肉眼：
 * 1. 开关真的在 runtime 分节内（写错分节会变成一个永远看不到的设置）；
 * 2. 保存时把值带进 `SettingsUpdate`（只放进 useState 就等于用户点了没用）；
 * 3. 英文词表有对应条目（缺译时英文界面会露出中文原文）。
 */
const root = path.join(__dirname, '..')
const read = (...parts: string[]) => readFileSync(path.join(root, ...parts), 'utf8')
const settingsDialog = read('src', 'renderer', 'src', 'components', 'SettingsDialog.tsx')
const localeEn = read('src', 'renderer', 'src', 'locale-en.ts')

/** 取某个分节的 JSX 区间，含头部到下一个分节开始之前。 */
function sectionBody(id: string): string {
  const start = settingsDialog.indexOf(`hidden={activeSection !== "${id}"}`)
  expect(start, `找不到分节 ${id}`).toBeGreaterThan(0)
  const next = settingsDialog.indexOf('hidden={activeSection !== "', start + 10)
  return settingsDialog.slice(start, next === -1 ? undefined : next)
}

describe('会话结束回收进程开关', () => {
  it('渲染在「运行参数」分节里，并绑定到本地草稿', () => {
    const runtime = sectionBody('runtime')
    expect(runtime).toContain('t("会话结束回收进程")')
    expect(runtime).toContain('onChange={setReapSessionProcesses}')
    expect(runtime).toMatch(/checked=\{reapSessionProcesses\}/)

    // 本地草稿从设置里初始化，否则刚打开弹窗开关永远是关的。
    expect(settingsDialog).toContain(
      'useState(\n    settings.reapSessionProcesses,\n  )',
    )
  })

  it('保存时随整表提交，不是只改界面', () => {
    expect(settingsDialog).toMatch(
      /const input: SettingsUpdate = \{[\s\S]*?\n      reapSessionProcesses,/,
    )
  })

  it('英文界面有译文', () => {
    expect(localeEn).toContain('"会话结束回收进程"')
    expect(localeEn).toContain('"On by default: when a session is deleted, its workspace is removed')
  })
})
