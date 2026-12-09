// 计划的机械判据：先提交的目标与已完成条目，不能被后一次 update_plan 悄悄改小。
//
// 背景：一次真实会话里 plan.goal 被模型自己改写 5 次，最终从「把原型页面分批落到
// 可存取数据库的真实实现上」收缩成「把内容页视觉改成原型 v6 视觉」。它照着改写后
// 的目标干到底，交出的报告还是自洽的，所以事后看每一步都「合理」。
//
// 这里只放三件能机械判定的事，都基于模型自己提交的两次计划，不做语义理解：
//   1. 已完成的条目不能在下次提交时消失或退回未完成；
//   2. 条目数不能砍掉三分之一以上；
//   3. 目标里原来有的规模限定（整个/全部/1:1…）不能凭空消失。
// 判据都是纯函数，理由文本直接回给模型，由它自己修正下一次提交。
import { PLAN_ITEM_LIMIT } from './plan-limits'

/**
 * 表示「工作量不是一轮能做完」的词。用户原话与计划目标两侧共用一份，
 * 免得一侧认为是整摊活、另一侧按小改动处理。
 */
export const SCALE_WORDS = /(整个|全部|全量|完整|所有|整体|端到端|一次做完|1:1|一比一|全站)/

/**
 * 「这是某一批」的标记。模型把整摊活切成 B01/B02… 逐批推进时，goal 天然写成
 * 「B02 收尾：…」，里面不会有规模词——那是推进，不是把整摊活缩成局部。
 */
export const BATCH_SCOPE_WORDS = /(\bB\d{1,2}\b|批次|本批|第\s*[一二三四五六七八九十\d]+\s*批)/

/** 这次提交的 goal 是否明确限定在某一批。 */
export function isBatchScopedGoal(goal: string): boolean {
  return BATCH_SCOPE_WORDS.test(String(goal ?? ''))
}

export interface PlanGuardItem {
  text: string
  status: string
}

export interface PlanGuardState {
  goal: string
  items: PlanGuardItem[]
}

/**
 * 从 update_plan 的原始参数里取条目。
 *
 * 与 tools/plan.ts 的解析同一口径（同一条目上限、同一状态白名单），否则守卫
 * 会对着一个模型从未提交过的计划做判断。
 */
export function parsePlanItems(raw: unknown, limit = PLAN_ITEM_LIMIT): PlanGuardItem[] {
  const list = Array.isArray(raw) ? raw : []
  const items: PlanGuardItem[] = []
  for (const entry of list.slice(0, limit)) {
    if (!entry || typeof entry !== 'object') continue
    const record = entry as Record<string, unknown>
    const text = typeof record['text'] === 'string' ? record['text'].trim() : ''
    if (!text) continue
    const status = record['status']
    items.push({
      text,
      status: status === 'done' || status === 'in_progress' ? status : 'pending',
    })
  }
  return items
}

/**
 * 守卫对本次提交做的机械修补。
 *
 * `restored` 是从上一版计划补回来的已完成条目原文（模型提交里没有它们），
 * `revertedToDone` 是被模型退回未完成、又被改回 done 的条目数，`dropped` 是为
 * 守住 12 条上限挤掉的末尾 pending 条数。修补过的条目要由调用方写回本次提交，
 * 否则面板上看不到它们。
 */
export interface PlanGuardRepair {
  items: PlanGuardItem[]
  restored: PlanGuardItem[]
  revertedToDone: number
  dropped: number
  /** 上一版还没开始的条目里，这一版没再出现的（只提示不拦）。 */
  removedPending: string[]
  /** 为塞进条数上限而并进一条的补回项数量（0 表示各自按原文补回）。 */
  mergedRestored: number
}

export type PlanGuardVerdict =
  | { ok: true; repair?: PlanGuardRepair; note?: string }
  | { ok: false; reason: string }

/**
 * 比较时的外部锚点。
 *
 * `userScale` 来自用户原话（`isLargeRequest`），模型改不动。提供它时用它决定
 * 「goal 有没有被改小」；不提供时退回上一版 goal——那只是同一轮内的基线，
 * 跨轮拿它当锚点会把「换批次」这种正常推进误判成缩小范围。
 */
export interface PlanGuardContext {
  userScale?: boolean
}

function clip(text: string, max = 40): string {
  const trimmed = text.trim()
  return trimmed.length > max ? `${trimmed.slice(0, max)}…` : trimmed
}

/**
 * 在自己提交的新计划里找上一条已完成条目。
 *
 * 不算精确相等：模型补一句说明（「实现登录」→「实现登录（含验证码）」）不应该被
 * 当成删掉了这一项，所以再退一步允许一方包含另一方，但短文本不参与模糊匹配，
 * 免得「实现」两个字把不相干的条目盖掉。
 */
function findSameItem(items: PlanGuardItem[], text: string): PlanGuardItem | undefined {
  const target = text.replace(/\s+/g, '')
  if (!target) return undefined
  const exact = items.find((item) => item.text.replace(/\s+/g, '') === target)
  if (exact) return exact
  if (target.length < 4) return undefined
  return items.find((item) => {
    const key = item.text.replace(/\s+/g, '')
    return key.length >= 4 && (key.includes(target) || target.includes(key))
  })
}

/**
 * 一次缺口提醒里最多点名的条目数。再多只报数量：这条提醒是 internal 消息，
 * 长篇列表会挤占上下文，而它的作用只是让模型知道「有活被砍了」。
 */
export const REMOVAL_GAP_SHOWN = 6

/**
 * 未开始条目被砍掉时给模型的提醒。
 *
 * `removedPending` 原先只进用户通知，模型自己看不到「这一版计划少了什么」，于是
 * 砍掉剩余工作是静默的：面板上少了几行，最终回答里也不提。这里按条目原文去重，
 * 同一项只提醒一次——换批次重写整份计划是常态，每次重写都问一遍会把一轮的步数
 * 耗在同一个问题上。
 */
export interface RemovalGapNotice {
  /** 本次首次点名的条目原文。 */
  added: string[]
  /** 与 `added` 一一对应的去重键，由调用方收进自己的集合。 */
  keys: string[]
  /** 直接作为 internal 消息内容的文本。 */
  text: string
}

export function removalGapNotice(
  removed: readonly string[],
  announced: ReadonlySet<string>,
  shown = REMOVAL_GAP_SHOWN,
): RemovalGapNotice | null {
  const limit = Math.max(1, Math.round(shown))
  const added: string[] = []
  const keys: string[] = []
  const seen = new Set<string>()
  for (const raw of removed) {
    const text = String(raw ?? '').trim()
    const key = text.replace(/\s+/g, '')
    if (!key || seen.has(key) || announced.has(key)) continue
    seen.add(key)
    added.push(text)
    keys.push(key)
  }
  if (added.length === 0) return null
  const listed = added
    .slice(0, limit)
    .map((text) => `「${clip(text, 60)}」`)
    .join('、')
  const rest = added.length > limit ? ` 等 ${added.length} 条` : ''
  return {
    added,
    keys,
    text:
      `[计划缺口] 上一版计划里有 ${added.length} 条还没开始的条目，在这次提交里没有出现：${listed}${rest}。` +
      '换批次时重写计划会出现这种情况，但它们不能静默消失。请明确每一条的去向：\n' +
      '1) 已经做完的，保留在新计划里并标 done；\n' +
      '2) 明确不做的，在最终回答里写「已放弃：条目原文 + 理由」，不要只从计划里删掉；\n' +
      '3) 还要做的，保留在新计划里（可以标 pending，或改写为新批次的条目）。',
  }
}

/**
 * 把上一版计划里已完成、这一版却消失或退回未完成的条目补回来。
 *
 * 早先这里是拒绝整次提交，并把缺失条目的**全文**写进理由，指望模型照抄。真实
 * 会话证明这条路会卡死：上下文压缩之后模型手里没有自己的原文，只能猜，猜不准
 * 就一次次被拒（一次会话里 update_plan 连错 15 次），最后它放弃写计划面板，
 * 转头去 grep 用户数据目录翻原文。
 *
 * 判据本身没错，错在把「代码已知的事实」变成「模型必须复述的事实」。所以改成
 * 代码自己修：缺的按原文补回、退回的改回 done，一次提交照样放行。守卫要防的是
 * 记录丢失，不是让模型猜谜。
 */
export function repairPlanItems(
  previous: PlanGuardState,
  next: PlanGuardState,
  limit = PLAN_ITEM_LIMIT,
): PlanGuardRepair {
  const items = next.items.map((item) => ({ ...item }))
  const restored: PlanGuardItem[] = []
  const removedPending: string[] = []
  let revertedToDone = 0
  let mergedRestored = 0

  for (const item of previous.items) {
    const same = findSameItem(items, item.text)
    if (item.status !== 'done') {
      // 未开始的条目被换来换去是正常调整（换批次时整份计划重写最常见），不拦，
      // 但记下来在通知里点名，免得「把剩下的活砍掉」这种静默缩水没人看见。
      if (!same) removedPending.push(item.text)
      continue
    }
    if (!same) {
      restored.push({ text: item.text, status: 'done' })
      continue
    }
    if (same.status !== 'done') {
      same.status = 'done'
      revertedToDone += 1
    }
  }

  // 补回的条目要放得下：条目数够时各自按原文补回（面板上看到的就是模型自己写
  // 过的句子）；放不下时先把它们并成一条，再挤末尾未开始项。顺序很要紧——先挤
  // pending 再合并，会把补回项逐条挤光（真实测试就是这么挂的）。
  let restoreList: PlanGuardItem[] = restored.map((item) => ({ ...item }))
  if (restoreList.length > 1 && items.length + restoreList.length > limit) {
    restoreList = [
      {
        text: `已完成（原文补齐）：${restored.map((item) => item.text).join('；')}`,
        status: 'done',
      },
    ]
    mergedRestored = restored.length
  }
  for (const item of restoreList) items.push({ ...item })

  let dropped = 0
  while (items.length > limit) {
    // 只挤还没开始的条目；done/in_progress 一条都不删，否则守卫自己把记录弄丢。
    let target = -1
    for (let index = items.length - 1; index >= 0; index -= 1) {
      if (items[index]!.status === 'pending') {
        target = index
        break
      }
    }
    if (target < 0) {
      // 整份提交全是 done/in_progress，没有未开始项可挤：把末尾一条的原文并进
      // 前一条，同样不删记录（合并里两个句子都在）。
      const last = items.pop()
      const host = items[items.length - 1]
      if (!last || !host) break
      host.text = `${host.text}；${last.text}`
      continue
    }
    items.splice(target, 1)
    dropped += 1
  }

  return {
    items: items.slice(0, limit),
    restored,
    revertedToDone,
    dropped,
    removedPending,
    mergedRestored,
  }
}

/**
 * 比较上一次被接受的目标/条目与这次提交的，返回是否放行。
 *
 * `previous` 为空（本次会话第一份计划）时一律放行：没有可以收窄的基线。
 *
 * 只剩一个拒绝点：目标里的规模限定凭空消失（真实现场：goal 从「把原型页面分批
 * 落到可存取数据库的真实实现上」改成「把内容页视觉改成原型」）。其余偏离都改成
 * 代码修补 + 通知，因为它们都能机械修正，拒下去只会把一轮耗在复述旧条目上。
 */
export function checkPlanUpdate(
  previous: PlanGuardState | null,
  next: PlanGuardState,
  context?: PlanGuardContext,
): PlanGuardVerdict {
  if (!previous || previous.items.length === 0) return { ok: true }

  const repair = repairPlanItems(previous, next)

  // 早先这里还有一条「条目数减到三分之二以下就拒」。它误伤的正是最常见的合法写法：
  // 换批次时只把当前这一批的条目写上来（真实会话里 B02 的 9 条计划就常被写成 1-2 条）。
  // done 条目已由 repair 补回，剩下的未开始条目被换掉属于调整计划，记进通知就够了。

  return withRepair(guardGoal(previous, next, context), repair)
}

function withRepair(verdict: PlanGuardVerdict, repair: PlanGuardRepair): PlanGuardVerdict {
  if (!verdict.ok) return verdict
  const note = verdict.note
  if (
    repair.restored.length === 0 &&
    repair.revertedToDone === 0 &&
    repair.removedPending.length === 0 &&
    repair.dropped === 0
  ) {
    return note ? { ok: true, note } : { ok: true }
  }
  return note ? { ok: true, repair, note } : { ok: true, repair }
}

/**
 * 只判「目标里的规模限定是否凭空消失」。这是守卫唯一还保留的拒绝点。
 */
function guardGoal(
  previous: PlanGuardState,
  next: PlanGuardState,
  context?: PlanGuardContext,
): PlanGuardVerdict {
  // goal 不是必填：这次提交没带 goal 表示目标没改，不算收窄。
  const anchoredOnUser = context !== undefined
  const scaleExpected = anchoredOnUser
    ? context.userScale === true
    : SCALE_WORDS.test(previous.goal)
  if (next.goal && scaleExpected && !SCALE_WORDS.test(next.goal)) {
    // 批次推进不是缩小范围：真实会话里用户要求「1:1 落地整个业务系统」，随后每一
    // 轮都是「B02 收尾…」这类批次目标，旧判据把它连拒 13 次直到模型放弃写面板。
    if (isBatchScopedGoal(next.goal)) {
      return {
        ok: true,
        note:
          '计划目标写成了批次范围（不含规模限定），按换批次推进放行；' +
          '整体目标仍然有效，收尾时不要把剩下的批次略过。',
      }
    }
    return {
      ok: false,
      reason: anchoredOnUser
        ? '计划守卫：用户这轮的指令要求整摊落地（整个项目/全部/1:1），' +
          `而新目标「${clip(next.goal, 200)}」里没有这类规模限定。` +
          '把「整个项目/全部页面」改写成某个局部，是这次会话被误用的具体形式。' +
          '保留原来的规模限定（例如「整个项目，本批先做 B03」），否则不要改 goal。'
        : `计划守卫：原目标「${clip(previous.goal, 200)}」含规模限定，新目标「${clip(next.goal, 200)}」` +
          '已经不含。把「整个项目/全部页面」改写成某个局部，是这次会话被误用的具体形式。' +
          '要缩小范围，先把用户的确认写进 goal，否则保留原来的规模限定。',
    }
  }

  return { ok: true }
}
