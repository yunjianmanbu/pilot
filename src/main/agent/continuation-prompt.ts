// 续跑提示：不只说「继续」，还要说「你已经走到哪、下一项是什么」。
//
// 为什么需要：控制消息续跑（手动继续、自动继续、计划续跑）原本只发一句「从上次
// 中断的地方继续」。模型看不到上一轮的步数，也不知道计划里还剩哪些项，于是又从头
// 通读已经确认过的文件——用户看到的就是「续跑之后又漂了一遍」。
//
// 两个约束：
//   1. 文本会成为新的用户消息发给模型，并且参与本轮预算的任务数估算
//      （shared/step-budget.ts 的 countRequestedTasks），所以必须是单行、不带
//      行首编号，否则一句提示会被数成好几个「独立任务」而把预算抬高；
//   2. 只在真有上下文时追加，没有上一轮记录就原样返回，不给提示加噪音。

/** 手动/自动继续完成当前任务（resume、失败续跑、步数撞顶续跑）。 */
export const CONTINUE_PROMPT =
  '从上次中断的地方继续完成当前任务。先检查工作区当前状态，不要重复已经完成或已经验证过的步骤，直接推进剩余工作。'

/** 计划还有未完成项时的续跑指令。 */
export const PLAN_CONTINUE_PROMPT =
  '继续完成当前计划中尚未完成的条目。先检查工作区现状，不要重复已完成的工作；每完成一部分就更新计划，最后按交付契约汇报结果、验证、使用方式和未验证项。'

export interface ContinuationContext {
  /** 上一轮实际走过的步数；0 或缺失表示没有可用记录。 */
  steps?: number | null
  /** 上一轮的结束状态，`max_steps` 说明它是被单轮阀门切开的。 */
  status?: string | null
  /** 计划里还没完成的条目数。 */
  openItems?: number | null
  /** 计划里第一项未完成的内容，给模型一个具体起点。 */
  nextItem?: string | null
}

/** 计划项会原样进入提示：压成单行、去掉行首编号、截断。 */
const MAX_ITEM_CHARS = 40
const LEADING_MARKER = /^(?:\d{1,2}\s*[、.．)）]|[(（]\s*\d{1,2}\s*[)）]|[-*•·]\s+)/

function inlineItem(text: string): string {
  return text
    .replace(/\s+/g, ' ')
    .trim()
    .replace(LEADING_MARKER, '')
    .trim()
    .slice(0, MAX_ITEM_CHARS)
}

/**
 * 把续跑指令与已知进度拼成一条提示。
 *
 * 拼接内容刻意保持「一句话 + 分号分隔」：换行加编号会被任务计数器当成分项列表。
 */
export function continuationPrompt(
  base: string,
  context: ContinuationContext = {},
): string {
  const steps = Math.max(0, Math.round(Number(context.steps ?? 0) || 0))
  const openItems = Math.max(0, Math.round(Number(context.openItems ?? 0) || 0))
  const facts: string[] = []
  if (steps > 0) {
    facts.push(
      context.status === 'max_steps'
        ? `上一轮用了 ${steps} 步后被单轮步数上限切开，这一轮的预算接着它算`
        : `上一轮已经用掉 ${steps} 步`,
    )
  }
  if (openItems > 0) {
    const nextItem = typeof context.nextItem === 'string' ? inlineItem(context.nextItem) : ''
    facts.push(nextItem ? `计划里还剩 ${openItems} 项，下一项是「${nextItem}」` : `计划里还剩 ${openItems} 项`)
  }
  if (facts.length === 0) return base
  return `${base} 已知：${facts.join('；')}。已经确认过的文件不要重读，已经给出结论的排查不要重做。`
}
