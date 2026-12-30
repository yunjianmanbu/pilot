import type { UiMode } from '../../shared/types'
import { t } from './i18n'

/**
 * 设置弹窗左侧索引的数据与过滤规则。
 *
 * 从 `SettingsDialog.tsx` 里搬出来，是因为「日常模式只露出四项」是产品行为，
 * 不该只能靠在组件源码里做文本断言：这里全是纯数据与纯函数，测试直接传数组
 * 就能验，不必挂载 React 组件。
 */
export type SettingsSectionId =
  | 'appearance'
  | 'profile'
  | 'workspace'
  | 'runtime'
  | 'testing'
  | 'sandbox'
  | 'evolution'
  | 'server'
  | 'notify'
  | 'logs'
  | 'prompts'
  | 'super'
  | 'feedback'

/**
 * 索引的三大块。十二项平铺时「工作区」和「运行日志」长得一样重，找东西只能
 * 逐条读；分成「改我自己的」「影响它怎么干活」「它留下什么」三段后，用户按
 * 意图就能定位到那一条。
 */
export type SettingsSectionGroup = '基础' | '运行与权限' | '服务与记录'

export interface SettingSection {
  id: SettingsSectionId
  label: string
  group: SettingsSectionGroup
}

/**
 * 进化是唯一入口：复盘评估、自动复盘、自动进化、探索学习与质量闸门都是它
 * 下面的页签，所以索引里不再单列「自我学习」。
 */
export const SETTING_SECTIONS: SettingSection[] = [
  // 外观与画像原先各自是左下角的一整页：改一次主题要离开设置、关掉再看效果。
  // 现在并进设置，索引最前面两项就是它们——改完直接在同一张表里保存。
  { id: 'appearance', label: t('外观与语言'), group: '基础' },
  { id: 'profile', label: t('用户画像'), group: '基础' },
  // 工作区紧跟在画像之后：普通用户最先要改的就是「文件放在哪」。
  { id: 'workspace', label: t('工作区'), group: '基础' },
  { id: 'runtime', label: t('运行参数'), group: '运行与权限' },
  { id: 'testing', label: t('测试与工具'), group: '运行与权限' },
  { id: 'sandbox', label: t('权限与沙箱'), group: '运行与权限' },
  { id: 'evolution', label: t('进化'), group: '运行与权限' },
  { id: 'server', label: t('网页服务'), group: '服务与记录' },
  { id: 'notify', label: t('通知'), group: '服务与记录' },
  { id: 'logs', label: t('运行日志'), group: '服务与记录' },
  { id: 'prompts', label: t('提示词'), group: '服务与记录' },
  { id: 'super', label: t('超级 Pilot'), group: '服务与记录' },
  // 反馈原先在左下角底栏单独弹窗；现搬进设置，与十二项同一套分节骨架。
  { id: 'feedback', label: t('问题反馈'), group: '服务与记录' },
]

/**
 * 日常模式露出的设置项。
 *
 * 收起的八项（运行参数 / 测试与工具 / 权限与沙箱 / 进化 / 网页服务 / 运行日志 /
 * 提示词 / 超级 Pilot）都是「配一次就不动」或「出问题才看」的面板；普通用户
 * 只看外观、画像、改工作区、开通知、报问题。白名单比黑名单安全：新加的设置项默认不
 * 出现，不会因为漏了一行就把没打磨过的面板塞给日常用户。
 */
export const DAILY_SECTION_IDS: ReadonlySet<SettingsSectionId> = new Set<
  SettingsSectionId
>(['appearance', 'profile', 'workspace', 'notify', 'feedback'])

/**
 * 设置左侧索引。产品版不提供「进化」：索引项、分节、页签都不出现，否则点进去
 * 只会看到一块空白。日常模式再按白名单收窄一层。
 */
export function settingSections(
  evolution: boolean,
  uiMode: UiMode,
): SettingSection[] {
  return SETTING_SECTIONS.filter((entry) => {
    if (!evolution && entry.id === 'evolution') return false
    // 日常模式只摆日常要用的几项。被收起的是入口，不是能力：切回专业原样回来。
    return uiMode === 'pro' || DAILY_SECTION_IDS.has(entry.id)
  })
}

/**
 * 按分组切开索引，分组标题只在第一条前面出现一次。
 * 返回数组而不是 Map：渲染顺序就是索引顺序，键顺序在 JS 里不够直观。
 */
export function sectionGroups(
  sections: SettingSection[],
): Array<{ group: SettingsSectionGroup; items: SettingSection[] }> {
  const groups: Array<{ group: SettingsSectionGroup; items: SettingSection[] }> =
    []
  for (const entry of sections) {
    const last = groups[groups.length - 1]
    if (last && last.group === entry.group) last.items.push(entry)
    else groups.push({ group: entry.group, items: [entry] })
  }
  return groups
}

/** 分组标题：每个名字写成字面量 `t(...)`，英文词表才能扫到。 */
export function groupLabel(group: SettingsSectionGroup): string {
  switch (group) {
    case '基础':
      return t('基础')
    case '运行与权限':
      return t('运行与权限')
    default:
      return t('服务与记录')
  }
}
