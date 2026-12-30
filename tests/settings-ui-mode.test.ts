import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  DAILY_SECTION_IDS,
  SETTING_SECTIONS,
  sectionGroups,
  settingSections,
} from '../src/renderer/src/settings-sections'

/**
 * 「日常 / 专业」两种界面模式只改一件事：设置左侧露出多少项。
 *
 * 这三条断言是这层的全部契约：
 * 1. 日常只有五项（外观、画像、工作区、通知、问题反馈），专业保持全量；
 * 2. 白名单里的 id 必须真的存在于索引里——写错一个字母只会静默少一项，
 *    界面上看不出来，只有这里会报；
 * 3. 分组标题跟着过滤后的结果生成，日常模式下不能出现空的分组。
 *
 * 被收起的是入口不是能力：这里只断言可见性，不涉及权限、模型或存储。
 */
const ids = (list: Array<{ id: string }>) => list.map((entry) => entry.id)

describe('界面模式：设置左侧露出多少项', () => {
  it('日常模式只露出外观、画像、工作区、通知、问题反馈五项', () => {
    expect(ids(settingSections(true, 'daily'))).toEqual([
      'appearance',
      'profile',
      'workspace',
      'notify',
      'feedback',
    ])
  })

  it('专业模式是全量十三项，顺序与索引一致', () => {
    expect(ids(settingSections(true, 'pro'))).toEqual(ids(SETTING_SECTIONS))
    expect(settingSections(true, 'pro')).toHaveLength(13)
  })

  it('产品版（无进化）在两种模式下都不出现「进化」那一项', () => {
    for (const mode of ['daily', 'pro'] as const) {
      expect(ids(settingSections(false, mode))).not.toContain('evolution')
    }
    // 专业 13 项去掉进化是 12 项，日常本来就没有它，仍是 5 项。
    expect(settingSections(false, 'pro')).toHaveLength(12)
    expect(settingSections(false, 'daily')).toHaveLength(5)
  })

  it('日常白名单里的每一项都必须真的存在于索引里', () => {
    const known = new Set(ids(SETTING_SECTIONS))
    for (const id of DAILY_SECTION_IDS) {
      expect(known.has(id)).toBe(true)
    }
    // 反向：日常模式返回的项全部来自白名单，没有漏网之鱼。
    for (const entry of settingSections(true, 'daily')) {
      expect(DAILY_SECTION_IDS.has(entry.id)).toBe(true)
    }
  })
})

describe('分组标题跟着过滤结果走', () => {
  it('日常模式只剩「基础」与「服务与记录」两组，没有空组', () => {
    const groups = sectionGroups(settingSections(true, 'daily'))
    expect(groups.map((group) => group.group)).toEqual(['基础', '服务与记录'])
    expect(groups[0]!.items.map((entry) => entry.id)).toEqual([
      'appearance',
      'profile',
      'workspace',
    ])
    expect(groups[1]!.items.map((entry) => entry.id)).toEqual(['notify', 'feedback'])
    for (const group of groups) expect(group.items.length).toBeGreaterThan(0)
  })

  it('同一组内相邻的项合并成一个标题，切分顺序不变', () => {
    const groups = sectionGroups(settingSections(true, 'pro'))
    expect(groups.map((group) => group.group)).toEqual([
      '基础',
      '运行与权限',
      '服务与记录',
    ])
    expect(groups.reduce((sum, group) => sum + group.items.length, 0)).toBe(13)
  })
})

describe('弹窗不再自己维护一份索引', () => {
  const root = path.join(__dirname, '..')
  const dialog = readFileSync(
    path.join(root, 'src', 'renderer', 'src', 'components', 'SettingsDialog.tsx'),
    'utf8',
  )

  it('索引与过滤规则来自 settings-sections，组件里没有第二份定义', () => {
    expect(dialog).toContain('from "../settings-sections"')
    // 第二份 SETTING_SECTIONS 会让过滤逻辑出现两个真相源。
    expect(dialog).not.toMatch(/const SETTING_SECTIONS\b/)
    expect(dialog).not.toMatch(/function settingSections\(/)
  })

  it('切模式后当前分节若被收起，回落到第一项而不是留一片空白', () => {
    expect(dialog).toContain('visibleSections[0]?.id ?? "appearance"')
    // 深链首帧也要先问一遍可见性，否则从铃铛点「进化」会开出一块空面板。
    expect(dialog).toMatch(
      /settingSections\(evolutionEnabled, settings\.uiMode\)\.some\(/,
    )
  })
})
