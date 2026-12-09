/**
 * 外部技能导入的兼容层：把「别人家的技能文件」翻译成 Pilot 认识的一份草稿。
 *
 * 为什么要单独一层：技能来源五花八门——Claude / Cursor / 各家技能市场导出的
 * SKILL.md、完全没有 frontmatter 的纯 Markdown、以中文当键名的手写文件、名字
 * 里带空格点号和括号的目录。Pilot 读取侧的条件其实很死：目录名必须匹配
 * `SKILL_NAME_PATTERN`、description 必须有值。任何一条不满足的后果都是
 * 「导入提示成功、面板里没有、模型永远不触发」，用户只看到技能不生效。
 *
 * 这里只做纯文本归一化与字段推断，不碰磁盘，方便逐条写测试。
 */
import {
  MAX_SKILL_BODY_CHARS,
  MAX_SKILL_DESCRIPTION_CHARS,
  metaValue,
  parseSkillMarkdown,
  SKILL_NAME_PATTERN,
} from './skills'

/**
 * 字段键别名。前三个与 `skills.ts` 读取侧一致，后面是外部工具的常见叫法：
 * 技能市场导出的 `id` / `slug`、中文手写文件的「名称 / 描述」。
 */
const NAME_KEYS = [
  'name',
  'title',
  'skill',
  'skill_name',
  'display_name',
  'id',
  'slug',
  '名称',
  '名字',
  '技能',
  '技能名',
]
const DESCRIPTION_KEYS = [
  'description',
  'summary',
  'desc',
  'about',
  'purpose',
  '描述',
  '简介',
  '说明',
  '用途',
]
const WHEN_KEYS = [
  'when_to_use',
  'when_to_use_if',
  'when',
  'use_when',
  'used_when',
  'trigger',
  'triggers',
  'activation',
  '何时使用',
  '使用场景',
  '什么时候用',
  '触发条件',
]

const META_PREFIXES = ['', 'metadata.', 'meta.']

/** 已经被吸收进草稿的键：其余键会在 notes 里告知「已忽略」。 */
const USED_KEYS = new Set<string>()
for (const key of [...NAME_KEYS, ...DESCRIPTION_KEYS, ...WHEN_KEYS]) {
  for (const prefix of META_PREFIXES) USED_KEYS.add(`${prefix}${key}`)
}

/** 可以当技能文件导入的文本扩展名（`.mdc` 是 Cursor rules，形状同样是 frontmatter + 正文）。 */
export const SKILL_TEXT_EXTENSIONS = ['.md', '.markdown', '.mdc', '.txt', '.skill'] as const

export interface SkillDraft {
  /** 规范化后的目录名，保证匹配 SKILL_NAME_PATTERN。 */
  name: string
  /** 原始声明的名字（规范化前）；文件里没写时为推断来源。 */
  declaredName: string
  description: string
  whenToUse?: string
  body: string
}

export interface SkillDraftResult {
  draft: SkillDraft | null
  /** 兼容处理做了什么：补 name、改目录名、忽略字段、正文超长…… */
  notes: string[]
  /** draft 为 null 时的原因。 */
  error?: string
}

export interface SkillDraftHint {
  /** 不带扩展名的文件名，用作 name 的最后兜底。 */
  fileName?: string
  /** 技能所在目录名（zip 里的父目录 / 磁盘上的目录）。 */
  dirName?: string
}

/**
 * 把任意字符串压成一个合法技能目录名：空格、点号、斜杠、括号、emoji 一律变
 * `-`，折叠重复分隔符，截到 64 字符，并统一小写（Agent Skills 生态的写法，
 * 也是跨工具最通用的形状）。中文原样保留——读取侧本来就允许 Unicode 名字。
 */
export function sanitizeSkillName(raw: string, fallback = ''): string {
  const clean = (value: string): string => {
    const text = String(value ?? '')
      .normalize('NFKC')
      .replace(/[^\p{L}\p{N}_-]+/gu, '-')
      .replace(/-{2,}/g, '-')
      .replace(/^[-_]+/, '')
      .slice(0, 64)
      .replace(/[-_]+$/, '')
    return text.toLowerCase()
  }
  const primary = clean(raw)
  if (primary && SKILL_NAME_PATTERN.test(primary)) return primary
  const secondary = clean(fallback)
  if (secondary && SKILL_NAME_PATTERN.test(secondary)) return secondary
  return 'imported-skill'
}

/** 正文里第一个 Markdown 标题（1-3 级），外部技能常用它代替 name 字段。 */
function firstHeading(body: string): string {
  for (const line of body.split('\n')) {
    const match = /^#{1,3}\s+(.+?)\s*#*$/.exec(line.trim())
    if (match && match[1]) return match[1].trim()
  }
  return ''
}

/** 正文里第一段普通文字，用作 description 的兜底。 */
function firstParagraph(body: string): string {
  for (const line of body.split('\n')) {
    const text = line.trim()
    if (!text) continue
    if (text.startsWith('#') || text.startsWith('---') || text.startsWith('```')) continue
    if (/^[[\]()]/.test(text)) continue
    return text.replace(/^[-*+]\s+/, '').replace(/^>\s*/, '').trim()
  }
  return ''
}

/**
 * 一份技能文本 → Pilot 认识的草稿。
 *
 * 认不出来的只有两种情况：文件空、正文空。其余一律尽力推断并在 notes 里
 * 说清做了什么——静默改写名字比报错更伤人，用户会在目录里找不到自己的技能。
 */
export function draftFromSkillText(text: string, hint: SkillDraftHint = {}): SkillDraftResult {
  const notes: string[] = []
  const raw = String(text ?? '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
  if (!raw.trim()) return { draft: null, notes, error: '文件是空的' }

  const opened = raw.startsWith('---')
  const closed = opened && raw.indexOf('\n---', 3) !== -1
  const { meta, body } = parseSkillMarkdown(raw)
  const metaKeys = Object.keys(meta)
  if (opened && !closed) notes.push('开头的 frontmatter 没有闭合的 ---，已连同正文一起按普通 Markdown 处理')
  else if (opened && metaKeys.length === 0) notes.push('开头像 frontmatter 但没解析出任何字段，已按普通 Markdown 处理')

  const declaredName = metaValue(meta, NAME_KEYS)
  const heading = firstHeading(body)
  const descriptionRaw = metaValue(meta, DESCRIPTION_KEYS)
  const whenToUseRaw = metaValue(meta, WHEN_KEYS)

  const bodyText = body.trim()
  if (!bodyText) return { draft: null, notes, error: '技能没有正文（frontmatter 之后是空的）' }

  let nameSource = ''
  if (declaredName) nameSource = 'name 字段'
  else if (heading) {
    nameSource = '一级标题'
    notes.push(`没有 name 字段，用一级标题「${heading}」作技能名`)
  } else if (hint.dirName) {
    nameSource = '目录名'
    notes.push(`没有 name 字段，用目录名「${hint.dirName}」作技能名`)
  } else if (hint.fileName) {
    nameSource = '文件名'
    notes.push(`没有 name 字段，用文件名「${hint.fileName}」作技能名`)
  }

  const fallback = hint.fileName || hint.dirName || ''
  const name = sanitizeSkillName(declaredName || heading || hint.dirName || hint.fileName || '', fallback)
  const rawName = declaredName || heading || hint.dirName || hint.fileName || ''
  if (rawName && name !== rawName.trim()) {
    notes.push(`技能名「${rawName.trim()}」按 ${nameSource || '文件名'}规范化为「${name}」（目录名只能用字母、数字、- 和 _）`)
  }

  const description = (descriptionRaw || firstParagraph(bodyText) || name).slice(
    0,
    MAX_SKILL_DESCRIPTION_CHARS,
  )
  if (!descriptionRaw) notes.push('没有 description 字段，已用正文第一段补上')

  if (bodyText.length > MAX_SKILL_BODY_CHARS) {
    notes.push(
      `正文 ${bodyText.length} 字符，超过模型单次注入上限 ${MAX_SKILL_BODY_CHARS}，已按全文保存（模型只会读到前面那段）`,
    )
  }

  const ignored = metaKeys.filter((key) => !USED_KEYS.has(key))
  if (ignored.length > 0) {
    notes.push(
      `已忽略 ${ignored.length} 个 Pilot 不使用的字段：${ignored.slice(0, 6).join('、')}${
        ignored.length > 6 ? ' 等' : ''
      }`,
    )
  }

  const whenToUse = whenToUseRaw
    ? whenToUseRaw.slice(0, MAX_SKILL_DESCRIPTION_CHARS)
    : undefined

  return {
    draft: {
      name,
      declaredName: declaredName || name,
      description,
      ...(whenToUse ? { whenToUse } : {}),
      body: bodyText,
    },
    notes,
  }
}

/** 导出单条技能时的压缩包名；多条时用日期，便于一台机器一次搬走全部技能。 */
export function skillArchiveName(names: string[], stamp: string): string {
  if (names.length === 1 && names[0]) return `${sanitizeSkillName(names[0], 'skill')}-skill.zip`
  return `pilot-skills-${stamp}.zip`
}
