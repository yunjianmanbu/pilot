import type { SkillListItem } from '../../../../shared/types'
import { t } from '../../i18n'
import { excerptAround } from '../../search-highlight-core'

/**
 * 输入框里的 `@技能名` 快速调用。
 *
 * 技能的正文仍然是模型侧的工具（`use_skill` 读全文），这里只解决「用户怎么开口」：
 * 打一个 `@` 就列出当前工作区的技能，选中后把 `@名称` 写进草稿，发送时再把它翻成
 * 一句明确的指令，模型不必去猜这个 `@` 是不是邮箱的一部分。
 *
 * 全部逻辑都是纯函数：面板里只需要记住一个光标位置，其余状态（有哪些候选、草稿里
 * 已经提到了哪几条）都从「草稿 + 技能清单」现算，删掉文字芯片就自动消失，不会出现
 * 文字与芯片对不上的情况。
 */

/** 一次候选最多显示几条：再多就盖住输入框，用户还得滚动着找。 */
export const MENTION_LIMIT = 8

/** `@` 之后允许的最长查询串，超过基本不是在找技能。 */
const MAX_QUERY = 32

/** 技能名允许的字符（与 SKILL.md 的目录名规则一致）。 */
const NAME_CHAR = /[A-Za-z0-9_-]/

/** `@名称` 前面允许的分隔符：空白、括号、引号、冒号、顿号与中文标点。 */
const MENTION_EDGE = /[\s(（[【:：、，,「"']/

export interface MentionTrigger {
  /** `@` 自己所在的下标。 */
  start: number
  /** `@` 之后到光标之间的字符，大小写原样保留。 */
  query: string
}

/**
 * 光标是否正落在一个 `@` 提及里。
 *
 * 三种情况必须排除：`@` 前面还是名字字符（`a@b.com` 不是提及）、`@` 与光标之间
 * 已经有空白（这句已经写完了）、光标落在 `@` 之前。
 */
export function findMentionTrigger(text: string, caret: number): MentionTrigger | null {
  if (!Number.isFinite(caret) || caret < 1 || caret > text.length) return null
  const start = text.lastIndexOf('@', caret - 1)
  if (start < 0) return null
  if (start > 0 && NAME_CHAR.test(text[start - 1] ?? '')) return null
  const query = text.slice(start + 1, caret)
  if (query.length > MAX_QUERY || /\s/.test(query)) return null
  return { start, query }
}

/**
 * 按相关度给候选排序：名字完全一致 > 名字前缀 > 名字包含 > 描述或触发场景包含。
 *
 * 空查询（刚打出 `@`）时全部保留并按名字排序——此时用户还没说想找什么，按字母
 * 排最可预测，也避免「最近用过」这类需要额外状态的排序。
 */
/**
 * 候选行副标题：默认是技能描述。
 *
 * 排序会把「只在 when_to_use 里命中」的技能也列出来（rank 2），而面板只画名字与
 * 描述——那两个字段都不含查询词时整行一个字都不高亮，看着像搜错了。这时把命中
 * 的那段 when_to_use 取窗口当副标题，和侧栏「按路径搜到会话」的做法一致。
 */
export function mentionSubtitle(skill: SkillListItem, query: string, limit = 88): string {
  const needle = query.trim().toLowerCase()
  const description = skill.description ?? ''
  if (!needle || description.toLowerCase().includes(needle)) return description
  const whenToUse = skill.whenToUse ?? ''
  if (!whenToUse.toLowerCase().includes(needle)) return description
  return excerptAround(whenToUse, needle, limit)
}

export function matchSkills(
  skills: SkillListItem[],
  query: string,
  limit = MENTION_LIMIT,
): SkillListItem[] {
  const needle = query.trim().toLowerCase()
  const scored: Array<{ skill: SkillListItem; rank: number }> = []
  for (const skill of skills) {
    const name = skill.name.toLowerCase()
    let rank = 0
    if (!needle) rank = 1
    else if (name === needle) rank = 5
    else if (name.startsWith(needle)) rank = 4
    else if (name.includes(needle)) rank = 3
    else if (
      `${skill.description} ${skill.whenToUse ?? ''}`.toLowerCase().includes(needle)
    ) {
      rank = 2
    }
    if (rank > 0) scored.push({ skill, rank })
  }
  scored.sort((left, right) => right.rank - left.rank || left.skill.name.localeCompare(right.skill.name))
  return scored.slice(0, Math.max(1, limit)).map((entry) => entry.skill)
}

/**
 * 把正在编辑的那一个 `@查询` 换成 `@名称 `，并给出插入后光标该落在哪里。
 *
 * 后面紧跟的是文字时补一个空格：`@word文档` 这种拼在一起的文本既难读，也让之后的
 * 拆词不稳；已经跟着空白或标点时就不补，免得手动清掉多余的双空格。
 */
export function applyMention(
  text: string,
  trigger: MentionTrigger,
  name: string,
): { text: string; caret: number } {
  const end = trigger.start + 1 + trigger.query.length
  const head = text.slice(0, trigger.start)
  const tail = text.slice(end)
  const separator = /^[\s，。、；：！？,.;:!?)]/.test(tail) ? '' : ' '
  const inserted = `@${name}${separator}`
  return { text: `${head}${inserted}${tail}`, caret: head.length + inserted.length }
}

/**
 * 草稿里已经提到的、且确实存在于当前工作区的技能（按出现顺序去重）。
 *
 * 只认 `@` 前是开头或分隔符的写法，所以 `foo@bar` 这类不会被误当成技能；
 * 名字大小写不敏感——用户手打 `@Excel-Workbooks` 也应命中。
 */
export function mentionedSkills(text: string, skills: SkillListItem[]): SkillListItem[] {
  if (!text.includes('@') || skills.length === 0) return []
  const byName = new Map(skills.map((skill) => [skill.name.toLowerCase(), skill]))
  const found: SkillListItem[] = []
  const seen = new Set<string>()
  for (const match of text.matchAll(/@([A-Za-z0-9][A-Za-z0-9_-]{0,63})/g)) {
    const at = match.index ?? -1
    if (at < 0) continue
    if (at > 0 && !MENTION_EDGE.test(text[at - 1] ?? '')) continue
    const key = (match[1] ?? '').toLowerCase()
    const skill = byName.get(key)
    if (!skill || seen.has(key)) continue
    seen.add(key)
    found.push(skill)
  }
  return found
}

/** 去掉草稿里的某一处 `@名称`（附件条上那个 × 用），顺手收掉多余空格。 */
export function removeMention(text: string, name: string): string {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const pattern = new RegExp(`(^|[\\s(（[【:：、，,「"'])@${escaped}\\b ?`, 'gi')
  const stripped = text.replace(pattern, (_whole, lead: string) => lead)
  return stripped.replace(/[ \t]{2,}/g, ' ').replace(/[ \t]+$/gm, '')
}

/**
 * 发送前把 `@名称` 翻成一句模型一定看得懂的指令。
 *
 * 为什么不只是留着 `@名称`：模型猜不出这个符号是「读这条技能」还是用户随手写的
 * 标记。技能清单本来就在系统提示里，明确让它先 `use_skill` 读全文再动手，比赌一次
 * 猜测便宜得多。原文一字不动地保留在后面，用户回看消息时仍认得自己写的话。
 */
export function withSkillDirective(text: string, names: string[]): string {
  if (names.length === 0) return text
  const instruction = names
    .map((name) =>
      t('使用技能 {v1}：先调用 use_skill 读完它，再按它的步骤处理下面的任务。', { v1: name }),
    )
    .join(' ')
  return `${instruction}\n\n${text}`
}
