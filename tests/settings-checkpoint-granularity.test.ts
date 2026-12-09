import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { setLocale } from '../src/renderer/src/i18n'

// 断言用的是中文源码文案；CI 的 navigator.language 是 en-US，先钉死语言。
setLocale('zh-CN')

/**
 * 「自动回退点」开关 + 粒度 + 间隔这三件必须同时成立，缺一项就等于没做：
 * 1. 控件真的在沙箱/回退点分节里（分节写错就是一个永远看不到的设置）；
 * 2. 保存时三个值都进 `SettingsUpdate`（只放进 useState 就是点了没用）；
 * 3. 间隔输入只在 `interval` 粒度下出现，且保存前夹到 1–240；
 * 4. 英文词表有对应条目（缺译时英文界面会露出中文原文）。
 */
const root = path.join(__dirname, '..')
const read = (...parts: string[]) => readFileSync(path.join(root, ...parts), 'utf8')
const settingsDialog = read('src', 'renderer', 'src', 'components', 'SettingsDialog.tsx')
const localeEn = read('src', 'renderer', 'src', 'locale-en.ts')

/** 取某个分节的 JSX 区间：从它的 hidden 条件到下一个分节的 hidden 条件。 */
function section(id: string): string {
  const start = settingsDialog.indexOf(`hidden={activeSection !== "${id}"}`)
  expect(start, `分节 ${id} 不存在`).toBeGreaterThan(-1)
  const rest = settingsDialog.slice(start + 1)
  const next = rest.search(/hidden=\{activeSection !== "/)
  return next === -1 ? rest : rest.slice(0, next)
}

describe('自动快照设置：位置', () => {
  it('开关与粒度都在「运行参数」之外的回退点分节里', () => {
    const sandbox = section('sandbox')
    expect(sandbox).toContain('label={t("自动回退点")}')
    expect(sandbox).toContain('label={t("自动快照粒度")}')
    expect(sandbox).toContain('label={t("自动快照间隔")}')
  })

  it('三个控件都受控，而不是只渲染一个默认值', () => {
    expect(settingsDialog).toMatch(
      /<Toggle\s+checked=\{checkpointEnabled\}\s+onChange=\{setCheckpointEnabled\}/,
    )
    expect(settingsDialog).toMatch(/value=\{checkpointGranularity\}/)
    expect(settingsDialog).toMatch(/value=\{checkpointIntervalMinutes\}/)
  })

  it('间隔输入只在「按间隔」粒度下渲染，其余粒度不会多出一个无效字段', () => {
    expect(settingsDialog).toMatch(
      /\{checkpointGranularity === "interval" \? \([\s\S]{0,400}?自动快照间隔/,
    )
  })
})

describe('自动快照设置：保存', () => {
  it('三个值随整表提交，不是只改界面', () => {
    expect(settingsDialog).toMatch(
      /const input: SettingsUpdate = \{[\s\S]*?\n\s*checkpointEnabled,/,
    )
    expect(settingsDialog).toMatch(
      /const input: SettingsUpdate = \{[\s\S]*?\n\s*checkpointGranularity,/,
    )
    expect(settingsDialog).toMatch(/checkpointIntervalMinutes: Math\.min\(\s*240,/)
  })

  it('空值或非法输入回落到 10 分钟，不会把 NaN 写进设置', () => {
    expect(settingsDialog).toContain('Math.max(1, Math.round(Number(checkpointIntervalMinutes) || 10))')
  })
})

describe('自动快照设置：文案', () => {
  it('英文界面有译文', () => {
    for (const key of [
      '"自动回退点"',
      '"自动快照粒度"',
      '"自动快照间隔"',
      '"每次写操作前"',
      '"每轮一次"',
    ]) {
      expect(localeEn).toContain(key)
    }
  })

  it('关闭后的行为写清楚了：手动创建与回退前安全快照仍可用', () => {
    expect(settingsDialog).toContain('手动创建与回退前的安全快照仍可用')
    expect(localeEn).toContain('manual checkpoints and the safety snapshot before a restore still work')
  })
})
