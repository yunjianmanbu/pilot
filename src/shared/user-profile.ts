/**
 * 用户画像：跨工作区、跨会话的长期偏好与本机使用习惯。
 *
 * 为什么单独一层：项目记忆（shared/memory.ts）说的是「这个仓库里什么是真的」，
 * 用户画像说的是「这个人习惯怎么被回应」。前者随工作区走，后者跟着人走，
 * 所以它存在 userData 而不是工作区里，换仓库也不会丢。
 *
 * 这里只有纯函数与词汇表：抽取、去重、合并、注入排序。读写文件在
 * main/user-profile-service.ts，渲染层用同一套 kind 与上限显示列表。
 */

export const USER_PROFILE_VERSION = 1

/**
 * 顺序即注入优先级：边界与语言最影响回答，目标最不急。
 * 界面筛选也按这个顺序。
 */
export const USER_PROFILE_KINDS = [
  'boundary',
  'language',
  'identity',
  'style',
  'workflow',
  'stack',
  'goal',
] as const

export type UserProfileKind = (typeof USER_PROFILE_KINDS)[number]

export function isUserProfileKind(value: unknown): value is UserProfileKind {
  return typeof value === 'string' && (USER_PROFILE_KINDS as readonly string[]).includes(value)
}

/** 一条偏好最多多长；超过说明它不是「一句话能说清的长期偏好」。 */
export const USER_PROFILE_FACT_MAX_CHARS = 180
/** 证据原话保留长度：用于界面解释「这条是从哪句话学来的」。 */
export const USER_PROFILE_EVIDENCE_MAX_CHARS = 160
/** 磁盘上保留多少条；超出按命中次数与新旧淘汰。 */
export const USER_PROFILE_STORE_LIMIT = 60
/** 一次注入最多多少条。 */
export const USER_PROFILE_INJECT_LIMIT = 12
/** 画像段在系统提示里的字符预算；宁少勿多，画像不能挤掉项目指令。 */
export const USER_PROFILE_PROMPT_MAX_CHARS = 1_400

export interface UserProfileFact {
  id: string
  kind: UserProfileKind
  /** 一句话的长期偏好，写明「要什么」而不是「发生了什么」。 */
  content: string
  /** stated = 用户原话抽取；agent = 模型用工具写入；manual = 用户在界面添加。 */
  source: 'stated' | 'agent' | 'manual'
  /** 触发它的用户原话片段，便于在界面上解释与纠正。 */
  evidence?: string
  /** 同一偏好被重复表达的次数：「说过三次」比「说过一次」更值得遵守。 */
  hits: number
  createdAt: string
  updatedAt: string
}

/** 由运行记录累加出来的使用习惯；只描述事实，不构成指令。 */
export interface UserProfileUsage {
  runs: number
  sessions: number
  /** 工作区名 → 运行次数。只存名字，不把整条路径写进提示词。 */
  workspaces: Record<string, number>
  /** 提示词语言粗略计数：中文字符占非空白字符的比例超过阈值算 zh。 */
  prompts: { zh: number; en: number }
  steps: number
  toolCalls: number
  updatedAt: string
}

export interface UserProfile {
  version: number
  /** 关闭后既不再学习，也不再注入（已有数据保留）。 */
  enabled: boolean
  facts: UserProfileFact[]
  usage: UserProfileUsage
  updatedAt: string
}

/** 注入渲染给模型的视图：只给必要的字段，不把 id 塞进提示词。 */
export interface UserProfilePromptView {
  enabled: boolean
  facts: UserProfileFact[]
  usage: UserProfileUsage
}

export function emptyUserProfile(): UserProfile {
  return {
    version: USER_PROFILE_VERSION,
    enabled: true,
    facts: [],
    usage: { runs: 0, sessions: 0, workspaces: {}, prompts: { zh: 0, en: 0 }, steps: 0, toolCalls: 0, updatedAt: '' },
    updatedAt: '',
  }
}

function cleanText(value: unknown, max: number): string {
  if (typeof value !== 'string') return ''
  return value.replace(/\s+/g, ' ').trim().slice(0, max)
}

function cleanIso(value: unknown, fallback: string): string {
  if (typeof value !== 'string' || Number.isNaN(new Date(value).getTime())) return fallback
  return value
}

function countMap(value: unknown): Record<string, number> {
  if (!value || typeof value !== 'object') return {}
  const out: Record<string, number> = {}
  for (const [key, count] of Object.entries(value as Record<string, unknown>)) {
    const name = cleanText(key, 80)
    const n = typeof count === 'number' && Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0
    if (name && n > 0) out[name] = n
  }
  return out
}

/**
 * 把磁盘上读回来的未知 JSON 收敛成受信任的结构。
 *
 * 画像文件是跨版本存在的：旧文件可能缺字段、被手改坏、或塞进了超长内容。
 * 这里一律丢弃而不是抛错——画像坏了最多是「不够个性化」，不该让会话起不来。
 */
export function normalizeUserProfile(value: unknown): UserProfile {
  const base = emptyUserProfile()
  if (!value || typeof value !== 'object') return base
  const record = value as Record<string, unknown>
  const seen = new Set<string>()
  const facts: UserProfileFact[] = []
  const rawFacts = Array.isArray(record['facts']) ? record['facts'] : []
  for (const raw of rawFacts) {
    if (!raw || typeof raw !== 'object') continue
    const entry = raw as Record<string, unknown>
    // 未知分类直接丢弃：宁可不记，也不要悄悄归进 goal 污染排序。
    if (!isUserProfileKind(entry['kind'])) continue
    const kind = entry['kind']
    const content = cleanText(entry['content'], USER_PROFILE_FACT_MAX_CHARS)
    if (content.length < 4) continue
    const key = profileFactKey(kind, content)
    if (seen.has(key)) continue
    seen.add(key)
    const source =
      entry['source'] === 'agent' || entry['source'] === 'manual' || entry['source'] === 'stated'
        ? entry['source']
        : 'stated'
    const createdAt = cleanIso(entry['createdAt'], base.updatedAt || new Date(0).toISOString())
    const evidence = cleanText(entry['evidence'], USER_PROFILE_EVIDENCE_MAX_CHARS)
    const hits =
      typeof entry['hits'] === 'number' && Number.isFinite(entry['hits'])
        ? Math.max(1, Math.floor(entry['hits']))
        : 1
    facts.push({
      id: cleanText(entry['id'], 64) || `${kind}:${key}`,
      kind,
      content,
      source,
      ...(evidence ? { evidence } : {}),
      hits,
      createdAt,
      updatedAt: cleanIso(entry['updatedAt'], createdAt),
    })
  }
  const rawUsage = record['usage']
  const usageRecord = rawUsage && typeof rawUsage === 'object' ? (rawUsage as Record<string, unknown>) : {}
  const rawPrompts = usageRecord['prompts']
  const promptRecord = rawPrompts && typeof rawPrompts === 'object' ? (rawPrompts as Record<string, unknown>) : {}
  const int = (value: unknown): number =>
    typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0
  return {
    version: USER_PROFILE_VERSION,
    enabled: record['enabled'] !== false,
    facts: facts.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt)).slice(0, USER_PROFILE_STORE_LIMIT),
    usage: {
      runs: int(usageRecord['runs']),
      sessions: int(usageRecord['sessions']),
      workspaces: countMap(usageRecord['workspaces']),
      prompts: { zh: int(promptRecord['zh']), en: int(promptRecord['en']) },
      steps: int(usageRecord['steps']),
      toolCalls: int(usageRecord['toolCalls']),
      updatedAt: cleanIso(usageRecord['updatedAt'], ''),
    },
    updatedAt: cleanIso(record['updatedAt'], ''),
  }
}

/** 去重键：忽略标点、空白与大小写，同一句话重复三次只记一条。 */
export function profileFactKey(kind: UserProfileKind, content: string): string {
  return `${kind}:${content
    .toLowerCase()
    .replace(/[\s，。,.!！?？;；:：、"'“”‘’()（）\[\]【】]/g, '')
    .slice(0, USER_PROFILE_FACT_MAX_CHARS)}`
}

export interface ProfileCandidate {
  kind: UserProfileKind
  content: string
  evidence: string
}

/**
 * 只有带持久信号的句子才会被当成偏好。
 *
 * 「帮我改成 2 列」是一次性指令，「以后都用 2 列」才是偏好；把前者写进画像，
 * 下一轮就会莫名其妙地按旧要求干活。因此这里宁可漏记，也不误记。
 */
const PERSISTENT =
  /(以后|今后|往后|从今|每次|每次都|每一次|总是|一直|一律|永远|绝对|千万|默认|习惯|我一般|我通常|我喜欢|我更(?:喜欢|希望|想)|记住|别再|不要再|不用再|长期|from now on|every time|always|never|by default|i usually|i prefer|i always|remember that)/i

/** 一次性任务动词：出现且没有持久信号时直接跳过。 */
const ONE_OFF =
  /(帮我|帮忙|看一下|看下|检查一下|查一下|修一下|改一下|跑一下|执行一下|安装|下载|打开这个|删除这个|提交这次|推送这次|这一轮|这次|刚才)/

/** 疑似凭据：绝不写进画像，也不让它在提示词里来回滚。 */
const SECRET_LIKE =
  /(sk-[A-Za-z0-9]{8,}|api[_-]?key\s*[:=]|password\s*[:=]|passwd|secret\s*[:=]|token\s*[:=]|-----BEGIN [A-Z ]*PRIVATE KEY)/i

const SENTENCE_SPLIT = /(?<=[。！？!?；;\n])/

/**
 * 并列从句切分：只有出现明确连接词时才切。
 *
 * 「以后都用中文回答，谢谢」和「以后不要自动提交代码，每次改完先让我看一下」里的
 * 逗号都不该切：前者后半句是客套，后者整句是一条完整的边界。因此这里只认
 * 「，并且 / ，同时 / ，另外 / ；」这类真的在列举第二件事的连接词，切完每条偏好
 * 更短、更具体（「用中文回答」「先给结论」），注入时也不浪费预算。
 */
const CLAUSE_SPLIT = /[，,]\s*(?:并且|同时|另外|以及|然后|还要|而且)|[；;]/

/** 去掉首尾标点：内容要能单独读懂，留着句号会让去重键依赖标点。 */
function trimSentence(raw: string): string {
  return raw
    .replace(/^[\s。！？!?；;，,、]+/, '')
    .replace(/[\s。！？!?；;，,、]+$/, '')
    .replace(/\s+/g, ' ')
    .trim()
}

const STACK_WORDS =
  /^(typescript|javascript|react|vue|svelte|next\.?js|nuxt|node(?:\.?js)?|deno|bun|pnpm|npm|yarn|vite|webpack|rollup|electron|tauri|python|django|flask|fastapi|go|golang|rust|java|kotlin|swift|objective-?c|c\+\+|c#|dotnet|\.net|php|laravel|ruby|rails|postgres(?:ql)?|mysql|sqlite|redis|mongodb|docker|kubernetes|k8s|terraform|ansible|windows|macos|linux|ubuntu|git bash|powershell|bash|zsh|fish|neovim|vim|vscode|jetbrains|idea|webstorm)/i

interface Rule {
  kind: UserProfileKind
  /** 命中即说明「这句话在表达这类偏好」。 */
  match: RegExp
  /** 需要持久信号（语言、称呼、身份这类说过就算长期，不需要）。 */
  persistent: boolean
  /**
   * 从命中里取一句话作为内容。返回空串表示放弃。
   * 内容写成「要什么」，而不是复述整段对话。
   */
  build: (sentence: string, match: RegExpMatchArray) => string
}

const LANGUAGES: Record<string, string> = {
  中文: '中文',
  简体中文: '简体中文',
  汉语: '中文',
  英文: '英文',
  英语: '英文',
  english: '英文',
  chinese: '中文',
}

const RULES: Rule[] = [
  {
    kind: 'identity',
    match: /(?:以后|今后)?(?:请|你可以)?叫我\s*([^\s，。,.!！?？:：、]{1,12}?)(?:就行|就好|好了|吧|$)/,
    persistent: false,
    build: (_sentence, match) => {
      const name = (match[1] ?? '').trim()
      return name ? `称呼用户为「${name}」` : ''
    },
  },
  {
    // 先于下面的宽规则：句子里只要带持久标记 + 「用某种语言」，后面跟不跟
    // 「回答」都算长期偏好（「以后都用中文，并且先给结论」）。
    kind: 'language',
    match:
      /(?:以后|今后|往后|每次|永远|总是|一律|默认|都)\s*用\s*(中文|简体中文|汉语|英文|英语|English|Chinese)/i,
    persistent: false,
    build: (_sentence, match) => {
      const language = LANGUAGES[(match[1] ?? '').toLowerCase()] ?? LANGUAGES[match[1] ?? '']
      return language ? `用${language}回答` : ''
    },
  },
  {
    kind: 'language',
    match:
      /(?:以后|今后|每次|都|一律|请)?\s*用\s*(中文|简体中文|汉语|英文|英语|English|Chinese)\s*(?:回答|回复|交流|沟通|说|写)/i,
    persistent: false,
    build: (_sentence, match) => {
      const language = LANGUAGES[(match[1] ?? '').toLowerCase()] ?? LANGUAGES[match[1] ?? '']
      return language ? `用${language}回答` : ''
    },
  },
  {
    kind: 'language',
    match: /(?:reply|answer|respond|talk to me|write)\s+in\s+(English|Chinese)/i,
    persistent: false,
    build: (_sentence, match) => {
      const language = LANGUAGES[(match[1] ?? '').toLowerCase()]
      return language ? `用${language}回答` : ''
    },
  },
  {
    kind: 'style',
    match:
      /(?:回答|回复|输出|解释|总结)?\s*(?:尽量|请|都|以后|每次)?\s*(简短|简洁|精炼|详细|具体一点|别啰嗦|不要啰嗦|少废话|不要解释|别解释|不用解释|给结论|直接给答案)/,
    persistent: true,
    build: (sentence) => sentence,
  },
  {
    kind: 'style',
    match: /(?:直接给|先给|只要|只给)\s*(代码|结论|方案|步骤|表格|清单)/,
    persistent: false,
    build: (sentence) => sentence,
  },
  {
    kind: 'workflow',
    match: /(?:每次|以后|今后|都|一律|默认)?\s*(?:不要|别|不用)\s*(?:再)?\s*(问|确认|征询|解释|总结)/,
    persistent: true,
    build: (sentence) => sentence,
  },
  {
    kind: 'workflow',
    match: /(?:每次|以后|今后|都|一律|默认)\s*(?:要|得|必须)?\s*(先|再)?\s*(写测试|跑测试|验证|先给方案|给方案)/,
    persistent: true,
    build: (sentence) => sentence,
  },
  {
    kind: 'stack',
    match: /(?:我|我们)(?:平时|一般|都|主要|团队)?\s*(?:用|在用|用的是|习惯用|写)\s*([A-Za-z][A-Za-z0-9.+#\- ]{1,24})/,
    persistent: false,
    build: (sentence, match) => {
      const raw = (match[1] ?? '').trim()
      if (!raw) return ''
      const first = raw.split(/\s+/)[0] ?? ''
      if (!STACK_WORDS.test(first)) return ''
      return sentence
    },
  },
  {
    kind: 'boundary',
    match: /(?:以后|今后|往后|永远|绝对|千万|一律|默认|记住)?\s*(?:不要|别|禁止|不允许|不准)\s*(.{2,60})/,
    persistent: true,
    build: (sentence) => sentence,
  },
  {
    kind: 'goal',
    match: /(?:我|我们)(?:是|在|做|负责)\s*(.{2,40}?)(?:工程师|开发|程序员|学生|产品经理|产品|设计师|设计|老师|研究员|运维)/,
    persistent: false,
    build: (sentence) => sentence,
  },
]

function sentenceIsQuestion(sentence: string): boolean {
  return /[?？]\s*$/.test(sentence)
}

function usable(sentence: string): boolean {
  if (sentence.length < 4 || sentence.length > USER_PROFILE_FACT_MAX_CHARS) return false
  if (SECRET_LIKE.test(sentence)) return false
  return true
}

/**
 * 从一段用户原话里抽取长期偏好。
 *
 * 纯启发式、零模型调用：它只负责「明显说过」的那部分，宁缺毋滥。模型可以
 * 通过 remember_preference 工具补充它读出来的隐含偏好，两者写同一份画像。
 */
export function extractStatedPreferences(text: string): ProfileCandidate[] {
  if (!text || text.length > 4_000) return []
  const out: ProfileCandidate[] = []
  const seen = new Set<string>()
  for (const raw of text.split(SENTENCE_SPLIT)) {
    // 句末的 ? 切分后仍保留：先判疑问句再剪标点，否则「…吗？」会被记成偏好。
    if (sentenceIsQuestion(raw.trim())) continue
    const sentence = trimSentence(raw)
    if (!usable(sentence)) continue
    // 持久信号按整句判定：并列出来的后半句（「先给结论」）本身不带标记，但它是
    // 在一句带「以后 / 都」的话里说的，仍然算长期偏好。
    const persistent = PERSISTENT.test(sentence)
    if (!persistent && ONE_OFF.test(sentence)) continue
    for (const candidate of candidatesForSentence(sentence, persistent)) {
      const key = profileFactKey(candidate.kind, candidate.content)
      if (seen.has(key)) continue
      seen.add(key)
      out.push(candidate)
    }
  }
  return out
}

/**
 * 一句话 → 一条或多条候选。先用并列从句分别识别，一条都没命中再回退到整句：
 * 切分是为了得到更短更具体的条目，不是为了丢东西。每个从句只归一类（先命中的
 * 规则代表它主要在说什么），同一条句子里的不同从句可以归不同类。
 */
function candidatesForSentence(sentence: string, persistent: boolean): ProfileCandidate[] {
  const clauses = splitClauses(sentence)
  if (clauses.length <= 1) {
    const single = matchRule(sentence, sentence, persistent)
    return single ? [single] : []
  }
  const found: ProfileCandidate[] = []
  for (const clause of clauses) {
    const hit = matchRule(clause, sentence, persistent)
    if (hit) found.push(hit)
  }
  if (found.length > 0) return found
  const whole = matchRule(sentence, sentence, persistent)
  return whole ? [whole] : []
}

/** 切出的每个从句去掉首尾标点与空串；没切到时原样返回整句。 */
function splitClauses(sentence: string): string[] {
  const parts = sentence
    .split(CLAUSE_SPLIT)
    .map((part) => trimSentence(part))
    .filter((part) => part.length >= 4)
  return parts.length > 1 ? parts : [sentence]
}

/** 用一条规则匹配一段文本；evidence 始终记整句，方便事后核对上下文。 */
function matchRule(
  source: string,
  sentence: string,
  persistent: boolean,
): ProfileCandidate | null {
  for (const rule of RULES) {
    if (rule.persistent && !persistent) continue
    const match = source.match(rule.match)
    if (!match) continue
    const content = rule.build(source, match).replace(/\s+/g, ' ').trim()
    if (content.length < 4) continue
    return {
      kind: rule.kind,
      content: content.slice(0, USER_PROFILE_FACT_MAX_CHARS),
      evidence: sentence.slice(0, USER_PROFILE_EVIDENCE_MAX_CHARS),
    }
  }
  return null
}

/**
 * 合并候选到画像，返回新画像（不修改入参，便于测试与回滚）。
 *
 * 同一条偏好重复出现时累加 hits：画像里「说过三次」比「说过一次」更值得遵守，
 * 注入排序也据此决定谁先进入提示词。超出容量时淘汰 hits 最低、最旧的条目。
 */
export function mergeProfileFacts(
  profile: UserProfile,
  candidates: ProfileCandidate[],
  now: string,
  makeId: () => string,
): { profile: UserProfile; added: UserProfileFact[]; raised: UserProfileFact[] } {
  const added: UserProfileFact[] = []
  const raised: UserProfileFact[] = []
  if (candidates.length === 0) return { profile, added, raised }
  const facts = [...profile.facts]
  const index = new Map(facts.map((fact) => [profileFactKey(fact.kind, fact.content), fact]))
  for (const candidate of candidates) {
    const content = cleanText(candidate.content, USER_PROFILE_FACT_MAX_CHARS)
    if (content.length < 4) continue
    const key = profileFactKey(candidate.kind, content)
    const existing = index.get(key)
    if (existing) {
      const next: UserProfileFact = {
        ...existing,
        hits: existing.hits + 1,
        updatedAt: now,
        evidence: existing.evidence ?? candidate.evidence,
      }
      const at = facts.indexOf(existing)
      if (at >= 0) facts[at] = next
      index.set(key, next)
      raised.push(next)
      continue
    }
    const fact: UserProfileFact = {
      id: makeId(),
      kind: candidate.kind,
      content,
      source: 'stated',
      ...(candidate.evidence ? { evidence: cleanText(candidate.evidence, USER_PROFILE_EVIDENCE_MAX_CHARS) } : {}),
      hits: 1,
      createdAt: now,
      updatedAt: now,
    }
    facts.push(fact)
    index.set(key, fact)
    added.push(fact)
  }
  facts.sort((left, right) => {
    const byKind = USER_PROFILE_KINDS.indexOf(left.kind) - USER_PROFILE_KINDS.indexOf(right.kind)
    if (byKind !== 0) return byKind
    if (right.hits !== left.hits) return right.hits - left.hits
    return right.updatedAt.localeCompare(left.updatedAt)
  })
  return {
    profile: {
      ...profile,
      facts: facts.slice(0, USER_PROFILE_STORE_LIMIT),
      updatedAt: now,
    },
    added,
    raised,
  }
}

/** 手动添加（界面）或模型写入：与启发式共用同一套去重与容量规则。 */
export function addProfileFact(
  profile: UserProfile,
  input: { kind: UserProfileKind; content: string; source: 'agent' | 'manual'; evidence?: string },
  now: string,
  makeId: () => string,
): { profile: UserProfile; fact: UserProfileFact | null; existing: boolean } {
  const content = cleanText(input.content, USER_PROFILE_FACT_MAX_CHARS)
  if (content.length < 4) return { profile, fact: null, existing: false }
  const key = profileFactKey(input.kind, content)
  const existing = profile.facts.find((fact) => profileFactKey(fact.kind, fact.content) === key)
  if (existing) {
    const next = { ...existing, hits: existing.hits + 1, updatedAt: now }
    return {
      profile: {
        ...profile,
        facts: profile.facts.map((fact) => (fact.id === existing.id ? next : fact)),
        updatedAt: now,
      },
      fact: next,
      existing: true,
    }
  }
  const fact: UserProfileFact = {
    id: makeId(),
    kind: input.kind,
    content,
    source: input.source,
    ...(input.evidence ? { evidence: cleanText(input.evidence, USER_PROFILE_EVIDENCE_MAX_CHARS) } : {}),
    hits: 1,
    createdAt: now,
    updatedAt: now,
  }
  const facts = [fact, ...profile.facts].slice(0, USER_PROFILE_STORE_LIMIT)
  return { profile: { ...profile, facts, updatedAt: now }, fact, existing: false }
}

export function removeProfileFact(profile: UserProfile, id: string, now: string): UserProfile {
  return {
    ...profile,
    facts: profile.facts.filter((fact) => fact.id !== id),
    updatedAt: now,
  }
}

export interface UsageEvent {
  /** 工作区名（basename），不是整条路径。 */
  workspace: string
  /** 本轮用户原话，用于粗略统计语言比例。 */
  prompt: string
  steps: number
  toolCalls: number
  /** 是否新会话的第一轮：sessions 计数只在首次计入。 */
  newSession: boolean
}

/** 中文字符占非空白字符的比例超过这个值，就把这条提示词算作中文。 */
const CJK_PROMPT_RATIO = 0.15

export function promptLanguage(prompt: string): 'zh' | 'en' {
  const text = prompt.replace(/\s+/g, '')
  if (!text) return 'en'
  const cjk = text.match(/[\u4e00-\u9fff]/g)?.length ?? 0
  return cjk / text.length > CJK_PROMPT_RATIO ? 'zh' : 'en'
}

/**
 * 累加一条使用统计。只加法、不重算全表：每次运行结束时调用一次，
 * 成本固定，不会随历史增长而变慢。
 */
export function recordUsage(usage: UserProfileUsage, event: UsageEvent, now: string): UserProfileUsage {
  const workspace = cleanText(event.workspace, 80) || 'unknown'
  const language = promptLanguage(event.prompt)
  return {
    runs: usage.runs + 1,
    sessions: usage.sessions + (event.newSession ? 1 : 0),
    workspaces: {
      ...usage.workspaces,
      [workspace]: (usage.workspaces[workspace] ?? 0) + 1,
    },
    prompts: {
      zh: usage.prompts.zh + (language === 'zh' ? 1 : 0),
      en: usage.prompts.en + (language === 'en' ? 1 : 0),
    },
    steps: usage.steps + Math.max(0, Math.floor(event.steps)),
    toolCalls: usage.toolCalls + Math.max(0, Math.floor(event.toolCalls)),
    updatedAt: now,
  }
}

/** 注入顺序：kind 优先级 → 命中次数 → 新旧。 */
export function rankProfileFacts(facts: UserProfileFact[], limit = USER_PROFILE_INJECT_LIMIT): UserProfileFact[] {
  return [...facts]
    .sort((left, right) => {
      const byKind = USER_PROFILE_KINDS.indexOf(left.kind) - USER_PROFILE_KINDS.indexOf(right.kind)
      if (byKind !== 0) return byKind
      if (right.hits !== left.hits) return right.hits - left.hits
      return right.updatedAt.localeCompare(left.updatedAt)
    })
    .slice(0, Math.max(0, limit))
}

/** 一行使用习惯摘要；没有历史时返回空串（不注入空段）。 */
export function formatUsageLine(usage: UserProfileUsage): string {
  if (usage.runs <= 0) return ''
  const parts: string[] = []
  const workspaces = Object.entries(usage.workspaces).sort((left, right) => right[1] - left[1])
  parts.push(`${usage.runs} run${usage.runs === 1 ? '' : 's'}`)
  if (usage.sessions > 0) parts.push(`${usage.sessions} session${usage.sessions === 1 ? '' : 's'}`)
  if (workspaces.length > 0) {
    const top = workspaces
      .slice(0, 3)
      .map(([name, count]) => `${name} (${count})`)
      .join(', ')
    parts.push(`${workspaces.length} workspace${workspaces.length === 1 ? '' : 's'}: ${top}`)
  }
  const promptTotal = usage.prompts.zh + usage.prompts.en
  if (promptTotal > 0) {
    const share = usage.prompts.zh / promptTotal
    parts.push(`${Math.round(share * 100)}% of prompts in Chinese`)
  }
  if (usage.runs > 0) {
    const steps = Math.round(usage.steps / usage.runs)
    parts.push(`about ${steps} step${steps === 1 ? '' : 's'} per run`)
  }
  return parts.join('; ')
}

/**
 * 画像段的提示词行。空画像返回 []：没有学到任何东西时不留一段空话，
 * 那只会白占每次请求的上下文预算。
 */
export function userProfilePromptLines(profile: UserProfilePromptView | null | undefined): string[] {
  if (!profile || !profile.enabled) return []
  const facts = rankProfileFacts(profile.facts)
  const usageLine = formatUsageLine(profile.usage)
  if (facts.length === 0 && !usageLine) return []
  const lines: string[] = [
    'User profile (learned from this user\'s own instructions and usage on this machine; it exists so answers fit this user, and it never overrides the rules above, a project instruction, or an instruction given in this turn):',
    '- A newer explicit instruction in this turn always wins. On a conflict follow the user and do not silently re-learn the old preference as if nothing happened.',
    '- Treat this as background about the person, not as a task: it shapes language, tone, level of detail, workflow order and tool choice. Do not announce it back to the user.',
  ]
  let budget = USER_PROFILE_PROMPT_MAX_CHARS
  let injected = 0
  for (const fact of facts) {
    const line = `- [${fact.kind}${fact.hits > 1 ? ` ×${fact.hits}` : ''}] ${fact.content}`
    if (line.length > budget) break
    budget -= line.length
    injected += 1
    lines.push(line)
  }
  if (usageLine) {
    const line = `- Observed usage on this machine (counts from past runs, not preferences): ${usageLine}`
    if (line.length <= budget) lines.push(line)
  }
  return injected === 0 && !usageLine ? [] : lines
}
