// 任务 → 专员的路由：一句话进来，回答「这件事归哪个专员负责」。
//
// 与 `dispatch.ts` 的分工要看清，两者都是纯函数但问的不是同一个问题：
//   - 这里是**路由**：命中谁就由谁接手；允许没有常驻会话的专员命中（记录还在，
//     人可以先看清单再决定开不开工），平局按证据新旧取更活跃的那个。
//   - `dispatch.ts` 是**投递**：真的把任务塞进那个专员的会话执行，所以没有会话
//     的专员根本不参与，平局宁可谁都不派。
//
// 零 IO：不读 store、不碰磁盘，`store.listSpecialists()` 的结果由调用方喂进来，
// 这样打分规则可以在测试里逐条钉住。

import type { Specialist } from '../../shared/types'
import { normalizeDispatchText } from './dispatch'

/** 直接叫出专员名字是最强信号。 */
const NAME_SCORE = 4
/**
 * 点名了专员的主仓库（路径或仓库名出现在文本里）。2 分：仓库名是容易误撞的锚点，
 * 它能让一个专员进候选，但不应胜过业务词（KEYWORD_SCORE）或两条职责重合。
 */
const ROOT_SCORE = 2
/**
 * 命中了专员的业务词（keywords）：用户亲手填下的词，说明这类活就是它管的。
 * 3 分高于主仓库，而且一个专员最多算两个词，避免写满关键词把分堆满。
 */
const KEYWORD_SCORE = 3
const KEYWORD_CAP = 2
/** 能力门类与文本里的动作同侧：说「定时」而它有 schedule，才加分。 */
const CAPABILITY_SCORE = 2
/** 业务方向（部署 / 营销 / 反馈 / 产品）两边同时命中。 */
const DOMAIN_SCORE = 2
/** 一条目标命中：单条只有 1 分，两条同类目标才够门槛。 */
const GOAL_SCORE = 1
const GOAL_CAP = 3
/**
 * `kind` 命中只给 1 分：任何提到「产品」的话都会命中 product 专员，
 * 它自己不足以越过门槛，只能与别的信号叠加。
 */
const KIND_SCORE = 1
/**
 * keywords 为空时，从名字 / 目标 / 能力门派生的职责词命中一次给 2 分：
 * 刚好够到门槛，但低于用户手写的业务词（KEYWORD_SCORE = 3）。只算一个词，
 * 免得派生词越堆越高、把别的专员挤掉。
 */
const DERIVED_KEYWORD_SCORE = 2
const DERIVED_KEYWORD_CAP = 1
/** 低于这个分就算「没有匹配」，留在当前会话自己干。 */
export const MIN_MATCH_SCORE = 2

/**
 * 业务方向表：一句任务通常落在四类工作之一，专员的 name / primaryRoot / goals /
 * keywords 覆盖同一类时才算命中。只按「谁提到过这个词」判断，不做语义推断。
 */
const DOMAINS: Array<{ label: string; terms: string[] }> = [
  {
    label: '部署运维',
    terms: [
      'deploy',
      'release',
      'ship',
      'ops',
      '部署',
      '发版',
      '发布',
      '上线',
      '运维',
      '构建',
      '打包',
      '回滚',
    ],
  },
  {
    label: '营销推广',
    terms: [
      'marketing',
      'promotion',
      'campaign',
      '推广',
      '营销',
      '宣传',
      '文案',
      '公众号',
      '小红书',
      '抖音',
      '投放',
      '内容',
    ],
  },
  {
    label: '反馈迭代',
    terms: ['feedback', 'issue', 'bug', '缺陷', '反馈', '工单', '报错', '回归'],
  },
  {
    label: '产品迭代',
    terms: ['product', 'feature', 'roadmap', '产品', '功能', '需求', '迭代', '规划', '体验'],
  },
]

/** 能力门类词：文本说了这类动作，且专员的 capabilities 含该项，才算同侧。 */
const CAPABILITY_TERMS: Array<{ capability: Specialist['capabilities'][number]; terms: string[] }> = [
  { capability: 'tools', terms: ['工具', 'tool', 'shell', '命令'] },
  { capability: 'skills', terms: ['技能', 'skill', 'use_skill'] },
  { capability: 'mcp', terms: ['mcp', '插件服务'] },
  { capability: 'schedule', terms: ['定时', 'schedule', 'cron', '每天', '每周', '到点'] },
  { capability: 'spawn', terms: ['派生', '子专员', 'spawn', '下属'] },
  { capability: 'self-improve', terms: ['自我改进', 'self-improve', '优化自己', '提示词调优'] },
  // 上批新增的三种资源门：说了对应动作、且专员的门开着，才算同侧。
  {
    capability: 'workspace',
    terms: ['工作区', 'workspace', '另一个仓库', '别的仓库', '换个仓库'],
  },
  { capability: 'remote', terms: ['远程', 'remote', '另一台机器', '别的机器', '另一台电脑'] },
  { capability: 'batch', terms: ['分批', '批量', '多批', '拆成几批', 'plan_batches'] },
  // 委托与记忆两扇门同样能从任务文本里读出来，keywords 空时也作为派生词的来源。
  { capability: 'delegate', terms: ['派单', '派活', '交给其他专员', 'delegate'] },
  { capability: 'memory', terms: ['记住', '长期记忆', 'memory'] },
]

/**
 * 两个字的通用词：它们在任何任务描述里都出现，拿来比对只会在所有专员之间
 * 平均加分，等于没区分。专有词（「发版」「公众号」）不在此列。
 */
const NOISE_BIGRAMS = new Set([
  '专员',
  '负责',
  '工作',
  '任务',
  '目标',
  '需要',
  '可以',
  '进行',
  '完成',
  '我们',
  '这个',
  '那个',
  '以及',
  '如果',
  '然后',
  '现在',
  '一下',
  '帮我',
  '每次',
  '事情',
  '相关',
  '时候',
])

/** 中文按两字滑窗切：中文没有空格，只有两字以上的片段同时出现才算有共同话题。 */
function cjkBigrams(text: string): string[] {
  const found = new Set<string>()
  for (const chunk of text.match(/[\u4e00-\u9fff]+/g) ?? []) {
    for (let index = 0; index + 2 <= chunk.length; index += 1) {
      const gram = chunk.slice(index, index + 2)
      if (!NOISE_BIGRAMS.has(gram)) found.add(gram)
    }
  }
  return [...found]
}

/** 英文按词切：三个字母以上，避免 a / of / to 这类虚词。 */
function latinWords(text: string): string[] {
  return [...new Set(text.toLowerCase().match(/[a-z][a-z0-9+#.-]{2,}/g) ?? [])]
}

/**
 * 这个专员自己写下的文本，用来和请求比共同词。只取名字与目标：主仓库路径与业务词
 * 各有自己的信号（ROOT_SCORE / KEYWORD_SCORE），再算一遍等于同一个锚点点两次。
 */
function profileText(specialist: Specialist): string {
  return [specialist.name, ...specialist.goals.map((goal) => goal.text)].join(' ')
}

/** 派生职责词的来源，用来写出可读的「为什么命中」。 */
export interface DerivedKeyword {
  word: string
  from: 'name' | 'goal' | 'capability'
  /** from=capability 时是哪一扇门（例如 schedule）。 */
  capability?: Specialist['capabilities'][number]
}

/**
 * keywords 没填时，从专员已有的职责字段派生出可以参与路由的词。
 *
 * 真实记录里 keywords 常常是空的（专员001 就是）：这时只靠名字和 kind 命中，
 * 路由退化成「谁叫得像谁」。派生只取记录里本来写着的三处：
 *   - 名字去掉「专员 / 助手 / 员工」这类职务后缀后的部分（「发版专员」→「发版」）；
 *   - 目标文本里的英文词与中文两字滑窗（通用词已在 cjkBigrams 里滤掉）；
 *   - 能力门自带的术语表（开了 schedule，就认「定时」「每天」这些说法）。
 * 用户写了 keywords 时不调用它：手写词才是用户的判断，派生只做兜底。
 */
export function deriveSpecialistKeywords(
  specialist: Pick<Specialist, 'name' | 'goals' | 'capabilities'>,
): DerivedKeyword[] {
  const out: DerivedKeyword[] = []
  const seen = new Set<string>()
  const push = (
    raw: string,
    from: DerivedKeyword['from'],
    capability?: Specialist['capabilities'][number],
  ): void => {
    const word = raw.trim()
    const normalized = normalizeDispatchText(word)
    // 单字词几乎必然误中（「改」「看」），纯数字也不算职责词。
    if (normalized.length < 2 || /^\d+$/.test(normalized) || seen.has(normalized)) return
    seen.add(normalized)
    out.push(capability ? { word, from, capability } : { word, from })
  }
  const trimmedName = specialist.name.trim()
  const bare = trimmedName.replace(/(专员|助手|员工|agent)$/i, '').trim()
  if (bare !== trimmedName) push(bare, 'name')
  for (const goal of specialist.goals ?? []) {
    for (const word of latinWords(goal.text)) push(word, 'goal')
    for (const gram of cjkBigrams(goal.text)) push(gram, 'goal')
  }
  for (const door of CAPABILITY_TERMS) {
    if (!specialist.capabilities.includes(door.capability)) continue
    for (const term of door.terms) push(term, 'capability', door.capability)
  }
  return out
}

/** 派生词命中的一句话理由：说清「用了什么词、从哪来、填的是空」。 */
function describeDerivedHits(hits: DerivedKeyword[]): string {
  const parts = hits.map((hit) => {
    const source =
      hit.from === 'name'
        ? '名字'
        : hit.from === 'goal'
          ? '目标'
          : `能力 ${hit.capability ?? ''}`.trim()
    return `「${hit.word}」（来自${source}）`
  })
  return `keywords 未填，按职责派生的词${parts.join('、')}命中`
}

function latestEvidenceAt(specialist: Specialist): number {
  let latest = 0
  for (const entry of specialist.evidence) {
    const at = Date.parse(entry.at)
    if (Number.isFinite(at) && at > latest) latest = at
  }
  return latest
}

/** 平局时的次序：证据最新的先；再平就比记录更新时间；最后按 id 固定下来。 */
function activityKey(specialist: Specialist): [number, number, string] {
  const updated = Date.parse(specialist.updatedAt)
  return [latestEvidenceAt(specialist), Number.isFinite(updated) ? updated : 0, specialist.id]
}

function compareActivity(a: Specialist, b: Specialist): number {
  const left = activityKey(a)
  const right = activityKey(b)
  if (left[0] !== right[0]) return right[0] - left[0]
  if (left[1] !== right[1]) return right[1] - left[1]
  // id 只用来让同分同活跃的两个专员有确定顺序，不表达偏好。
  return left[2] < right[2] ? -1 : left[2] > right[2] ? 1 : 0
}

export interface SpecialistMatch {
  specialist: Specialist
  score: number
  /** 为什么选它，直接给模型/用户看的一句话。 */
  why: string
}

/**
 * 把一句任务描述对到唯一一个专员；没有合适应答者时返回 `null`，
 * 调用方据此留在当前会话自己执行（不要停下来问用户「派给谁」）。
 */
export function matchSpecialist(
  specialists: readonly Specialist[],
  request: { text: string },
): SpecialistMatch | null {
  const requestText = request.text ?? ''
  const hay = normalizeDispatchText(requestText)
  if (hay === '') return null
  const requestGrams = cjkBigrams(requestText)
  const requestWords = new Set(latinWords(requestText))
  const requestGramSet = new Set(requestGrams)

  const scored = specialists.map((specialist) => {
    const reasons: string[] = []
    let score = 0

    const name = normalizeDispatchText(specialist.name)
    if (name.length >= 2 && hay.includes(name)) {
      score += NAME_SCORE
      reasons.push(`叫出了名字「${specialist.name}」`)
    }

    const rootName = normalizeDispatchText(
      specialist.primaryRoot.replace(/\\/g, '/').replace(/\/+$/, '').split('/').pop() ?? '',
    )
    if (rootName.length >= 2 && hay.includes(rootName)) {
      score += ROOT_SCORE
      reasons.push(`点名了主仓库 ${rootName}`)
    }

    if (specialist.kind === 'product') {
      if (hay.includes('产品专员') || requestWords.has('product')) {
        score += KIND_SCORE
        reasons.push('提到产品型专员')
      }
    } else if (specialist.kind === 'scenario') {
      if (hay.includes('场景专员') || requestWords.has('scenario')) {
        score += KIND_SCORE
        reasons.push('提到场景型专员')
      }
    }
    // kind=general：没固定归属可点名，不加不减。它的分只来自名字、业务词、
    // 职责与能力门——这正是「全能员工」应该被匹配到的方式，而不是抢走别人的活。

    const keywordHits = (specialist.keywords ?? []).filter((keyword) => {
      const normalized = normalizeDispatchText(keyword)
      return normalized.length >= 2 && hay.includes(normalized)
    })
    if (keywordHits.length > 0) {
      score += Math.min(keywordHits.length, KEYWORD_CAP) * KEYWORD_SCORE
      reasons.push(`命中业务词「${keywordHits.slice(0, 3).join('、')}」`)
    }

    // keywords 没填的专员不再只靠名字：从名字 / 目标 / 能力门派生的职责词参与匹配，
    // 分值低于手写业务词、只算一个词，够到门槛即可，不堆高。
    if ((specialist.keywords ?? []).length === 0) {
      const derivedHits = deriveSpecialistKeywords(specialist).filter((entry) =>
        hay.includes(normalizeDispatchText(entry.word)),
      )
      if (derivedHits.length > 0) {
        const counted = derivedHits.slice(0, DERIVED_KEYWORD_CAP)
        score += counted.length * DERIVED_KEYWORD_SCORE
        reasons.push(describeDerivedHits(counted))
      }
    }

    const profile = profileText(specialist)
    const profileGrams = new Set(cjkBigrams(profile))
    const profileWords = new Set(latinWords(profile))
    const goalHits = requestGrams.filter((gram) => profileGrams.has(gram))
    if (goalHits.length > 0) {
      const bounded = Math.min(goalHits.length, GOAL_CAP) * GOAL_SCORE
      score += bounded
      reasons.push(`职责里同样说到「${goalHits.slice(0, 3).join('、')}」`)
    }

    for (const domain of DOMAINS) {
      const askedAboutIt = domain.terms.some((term) =>
        term.length <= 3 && /^[\u4e00-\u9fff]+$/.test(term)
          ? requestGramSet.has(term) || hay.includes(term)
          : requestWords.has(term) || hay.includes(term),
      )
      if (!askedAboutIt) continue
      const coversIt = domain.terms.some(
        (term) =>
          (profileGrams.has(term) || profileWords.has(term) || normalizeDispatchText(profile).includes(term)),
      )
      if (coversIt) {
        score += DOMAIN_SCORE
        reasons.push(`业务方向对上「${domain.label}」`)
        break
      }
    }

    if (specialist.capabilities.length > 0) {
      for (const door of CAPABILITY_TERMS) {
        if (!specialist.capabilities.includes(door.capability)) continue
        const asked = door.terms.some((term) => hay.includes(term))
        if (!asked) continue
        score += CAPABILITY_SCORE
        reasons.push(`它开的门正好是「${door.capability}」`)
        break
      }
    }

    return { specialist, score, why: reasons.join('；') }
  })

  const eligible = scored.filter((entry) => entry.score >= MIN_MATCH_SCORE)
  if (eligible.length === 0) return null
  const top = Math.max(...eligible.map((entry) => entry.score))
  const contenders = eligible
    .filter((entry) => entry.score === top)
    .map((entry) => entry.specialist)
  // 同分时取最近有证据更新的那个：还在推进的岗位比闲置的更适合接手。
  const winner = [...contenders].sort(compareActivity)[0]
  if (!winner) return null
  const own = scored.find((entry) => entry.specialist.id === winner.id)
  return {
    specialist: winner,
    score: top,
    why: own?.why || '职责与这条任务最接近',
  }
}
