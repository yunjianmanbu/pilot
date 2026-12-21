import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export type SkillScope = 'workspace' | 'global'

export interface SkillSummary {
  name: string
  description: string
  whenToUse?: string
  /** 技能来自哪里：当前工作区的 `.pilot/skills`，还是全局的技能目录。 */
  scope: SkillScope
}

export interface SkillDocument extends SkillSummary {
  /** Directory name, so the panel can show the real file path. */
  dir: string
  /** 技能所在目录的绝对路径（工作区或全局根下的技能目录）。 */
  rootDir: string
  body: string
  resources: string[]
}

interface ParsedSkill {
  meta: Record<string, string>
  body: string
}

/** 工作区兼容技能目录（只读发现，不写入）：`.claude/skills`、`.agents/skills`。 */
const COMPAT_WORKSPACE_SKILL_DIRS: readonly (readonly [string, string])[] = [
  ['.claude', 'skills'],
  ['.agents', 'skills'],
]

const MAX_SKILLS = 50
/**
 * 模型侧一次注入的正文上限。导入外部技能时也用同一把尺子判断「太长」，
 * 否则会写进去一份面板看得见、模型永远只读到前半段的技能。
 */
export const MAX_SKILL_BODY_CHARS = 24_000
/** description / when_to_use 的单行上限，导入时截断到同一长度。 */
export const MAX_SKILL_DESCRIPTION_CHARS = 300
const MAX_BODY_CHARS = MAX_SKILL_BODY_CHARS
const MAX_DESCRIPTION_CHARS = MAX_SKILL_DESCRIPTION_CHARS
const NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/
/**
 * 读取侧的名字规则：允许 Unicode 字母（含中文），因为手写的技能目录常直接
 * 用中文命名。写入侧仍用 NAME_PATTERN，不鼓励新技能起中文名；但读不到才是
 * 真正的伤害——目录名不合 ASCII 规则时旧代码直接 continue，技能在面板和系统
 * 提示里都不出现，用户只看到「技能里写了但没用」。仍禁止分隔符与点号，
 * 所以不影响目录穿越防护。
 */
export const SKILL_NAME_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N}_-]{0,63}$/u

/**
 * frontmatter 键名归一化：`when_to_use` / `when-to-use` / `whenToUse` /
 * `When To Use` 都归到同一个键。技能来自別人手写、別的工导出或技能库时
 * 拼法各不相同，只认一种写法的结果就是「技能在，但触发条件读不出来」。
 */
export function normalizeFrontmatterKey(raw: string): string {
  return raw
    .trim()
    .replace(/^["']+|["']+$/g, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[\s.\-]+/g, '_')
    .toLowerCase()
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
}

/**
 * 描述技能的键名别名。外部技能的写法差异集中在这三组；`metadata.x` 这类
 * 嵌套键在解析时被拼成 `metadata.x`，所以前缀也一起查。
 */
const NAME_KEYS = ['name', 'title', 'skill']
const DESCRIPTION_KEYS = ['description', 'summary']
const WHEN_KEYS = [
  'when_to_use',
  'when_to_use_if',
  'when',
  'use_when',
  'used_when',
  'trigger',
  'triggers',
  'activation',
]
const META_PREFIXES = ['', 'metadata.', 'meta.']

/** 按别名顺序取第一个非空值；大小写、-/_、嵌套前缀都在这里吸收。 */
export function metaValue(meta: Record<string, string>, keys: string[]): string {
  for (const key of keys) {
    for (const prefix of META_PREFIXES) {
      const value = meta[`${prefix}${key}`]?.trim()
      if (value) return value
    }
  }
  return ''
}

export interface CreateSkillInput {
  name: string
  description: string
  /** Short trigger hint shown in the system prompt list. */
  whenToUse?: string
  /** Markdown instructions the model loads on demand. */
  body: string
  /** Replace a skill with the same name. Off by default. */
  overwrite?: boolean
}

export interface CreatedSkill {
  name: string
  /** Workspace-relative path of the written SKILL.md. */
  path: string
  overwritten: boolean
}

/** Collapse a value onto one line so the frontmatter subset stays parseable. */
function scalar(value: string, max: number): string {
  return value
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^["']+/, '')
    .replace(/["']+$/, '')
    .slice(0, max)
}

/** Build SKILL.md text: the frontmatter subset parseSkillMarkdown reads, then the body. */
export function buildSkillMarkdown(input: CreateSkillInput): string {
  const lines = [
    '---',
    `name: ${scalar(input.name, 64)}`,
    `description: ${scalar(input.description, MAX_DESCRIPTION_CHARS)}`,
  ]
  const whenToUse = input.whenToUse ? scalar(input.whenToUse, MAX_DESCRIPTION_CHARS) : ''
  if (whenToUse) lines.push(`when_to_use: ${whenToUse}`)
  lines.push('---', '', input.body.trim(), '')
  return lines.join('\n')
}

/**
 * Write `.pilot/skills/<name>/SKILL.md`. A skill is documentation the model
 * loads on demand, so it is refused when the name could escape that directory
 * or when the body is empty or oversized; an existing skill is kept unless the
 * caller asks to overwrite it.
 */
export async function writeSkill(
  root: string,
  input: CreateSkillInput,
): Promise<CreatedSkill> {
  const created = await writeSkillDir(join(root, '.pilot', 'skills'), input)
  return { ...created, path: `.pilot/skills/${created.name}/SKILL.md` }
}

/**
 * 写到指定技能根目录下的 `<name>/SKILL.md`。
 *
 * 工作区的技能根是 `<工作区>/.pilot/skills`，全局技能根是 `~/.pilot/skills`：
 * 后者拼不出 `.pilot/skills` 这段，所以校验与写入放在这里，由 `writeSkill`
 * 和面板里的「保存技能」共用同一份规则。
 */
export async function writeSkillDir(
  dirRoot: string,
  input: CreateSkillInput,
): Promise<CreatedSkill> {
  const name = input.name.trim()
  if (!SKILL_NAME_PATTERN.test(name)) {
    throw new Error(
      'Skill name must match ^[\\p{L}\\p{N}][\\p{L}\\p{N}_-]{0,63}$ (letters including CJK, digits, - and _; no dots or slashes).',
    )
  }
  const description = input.description.trim()
  if (!description) throw new Error('Skill description must be a non-empty string.')
  const body = input.body.trim()
  if (!body) throw new Error('Skill body must be a non-empty Markdown document.')
  if (body.length > MAX_BODY_CHARS) {
    throw new Error(
      `Skill body is ${body.length} characters; the limit is ${MAX_BODY_CHARS}. Split it into a main SKILL.md plus resource files instead of one long body.`,
    )
  }
  const dir = join(dirRoot, name)
  const file = join(dir, 'SKILL.md')
  let existing = false
  try {
    existing = (await stat(file)).isFile()
  } catch {
    existing = false
  }
  if (existing && input.overwrite !== true) {
    throw new Error(
      `Skill ${name} already exists at ${file}. Pass overwrite=true to replace it.`,
    )
  }
  await mkdir(dir, { recursive: true })
  await writeFile(file, buildSkillMarkdown({ ...input, name, description, body }), 'utf8')
  return { name, path: `${name}/SKILL.md`, overwritten: existing }
}

/**
 * 把 `key: >` 块标量的缩进行折叠成一行。空行变成换行，其余行之间补一个空格。
 */
function foldBlock(lines: string[]): string {
  let out = ''
  for (const line of lines) {
    if (!line) {
      out += '\n'
      continue
    }
    out += out === '' || out.endsWith('\n') ? line : ` ${line}`
  }
  return out.trim()
}

/** Parse the small YAML subset used by SKILL.md frontmatter. */
export function parseSkillMarkdown(text: string): ParsedSkill {
  const source = text.replace(/^﻿/, '')
  if (!source.startsWith('---')) return { meta: {}, body: source.trim() }
  const end = source.indexOf('\n---', 3)
  if (end === -1) return { meta: {}, body: source.trim() }
  const header = source.slice(3, end)
  const body = source.slice(end + 4).replace(/^\r?\n/, '').trim()
  const meta: Record<string, string> = {}
  const lines = header.split(/\r?\n/)
  // 上一个顶格键。带缩进的行是它的子键，拼成 `metadata.when_to_use` 这种
  // 路径，这样嵌套写在 metadata 里的触发条件也能被别名查到。
  let topKey = ''
  for (let index = 0; index < lines.length; index += 1) {
    const rawLine = lines[index] ?? ''
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const colon = line.indexOf(':')
    if (colon <= 0) continue
    const indented = /^[ \t]/.test(rawLine)
    const ownKey = normalizeFrontmatterKey(line.slice(0, colon))
    if (!ownKey) continue
    const key = indented && topKey ? `${topKey}.${ownKey}` : ownKey
    let value = line.slice(colon + 1).trim()
    // `description: |` / `description: >`：手写的 SKILL.md 常用块标量写多行
    // 描述。只按单行解析时值会退化成字符「|」，系统提示里那条技能就成了
    // 「- 名字: |」，模型永远判断不出何时该用它——技能存在却从不触发。
    if (value === '|' || value === '>') {
      const folded = value === '>'
      const collected: string[] = []
      let cursor = index + 1
      while (cursor < lines.length) {
        const next = lines[cursor] ?? ''
        if (!next.trim()) {
          collected.push('')
          cursor += 1
          continue
        }
        if (!/^[ \t]/.test(next)) break
        collected.push(next.trim())
        cursor += 1
      }
      index = cursor - 1
      value = folded ? foldBlock(collected) : collected.join('\n').trim()
    }
    if (
      value.length > 1 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1)
    }
    if (key && value) meta[key] = value
    if (!indented) topKey = ownKey
  }
  return { meta, body }
}

/**
 * Skills: the workspace's `.pilot/skills/<name>/SKILL.md` plus a user-level
 * directory shared by every workspace (`~/.pilot/skills`, see `pilot-home.ts`).
 * A skill is documentation the model can load on demand; it is not executable
 * and never overrides safety, approval, evidence or credential rules.
 *
 * 同名时工作区胜——「这个项目就是不要这么做」应该能盖掉全局那条，否则一处
 * 改动要点两次（还要去全局目录里改）。总数上限是合并后共用的，避免十几个
 * 工作区的技能堆在一起把系统提示预算吃掉。
 */
export class SkillsService {
  private documents: SkillDocument[] = []
  private loaded = false

  constructor(
    private readonly root: string,
    private readonly globalRoot?: string,
  ) {}

  async load(): Promise<SkillSummary[]> {
    if (this.loaded) return this.list()
    this.loaded = true
    await this.loadDir(join(this.root, '.pilot', 'skills'), 'workspace')
    // 兼容 Claude Code 等生态的技能目录：工作区里没有同名 .pilot 技能时也能用。
    // `.pilot/skills` 先加载，所以同一技能仍以 Pilot 自己的目录为准。
    for (const dir of COMPAT_WORKSPACE_SKILL_DIRS) {
      await this.loadDir(join(this.root, ...dir), 'workspace')
    }
    if (this.globalRoot && this.globalRoot !== join(this.root, '.pilot', 'skills')) {
      await this.loadDir(this.globalRoot, 'global')
    }
    this.documents.sort((a, b) => a.name.localeCompare(b.name))
    return this.list()
  }

  list(): SkillSummary[] {
    return this.documents.map(({ name, description, whenToUse, scope }) => ({
      name,
      description,
      ...(whenToUse ? { whenToUse } : {}),
      scope,
    }))
  }

  read(name: string): SkillDocument | null {
    return this.documents.find((skill) => skill.name === name) ?? null
  }

  /** Re-read the skills directories after a skill was created in this session. */
  async reload(): Promise<SkillSummary[]> {
    this.loaded = false
    this.documents = []
    return this.load()
  }

  /** 已加载的技能文件绝对路径（面板显示真实位置，模型侧不用它）。 */
  filePath(doc: SkillDocument): string {
    return join(doc.rootDir, 'SKILL.md')
  }

  private async loadDir(dirRoot: string, scope: SkillScope): Promise<void> {
    let entries
    try {
      entries = await readdir(dirRoot, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries.slice(0, MAX_SKILLS)) {
      if (this.documents.length >= MAX_SKILLS) return
      if (!entry.isDirectory()) continue
      const name = entry.name
      if (!SKILL_NAME_PATTERN.test(name)) continue
      try {
        const raw = await readFile(join(dirRoot, name, 'SKILL.md'), 'utf8')
        const { meta, body } = parseSkillMarkdown(raw)
        const declared = metaValue(meta, NAME_KEYS)
        const skillName = declared && SKILL_NAME_PATTERN.test(declared) ? declared : name
        // 工作区先加载，所以全局的同名技能走的是这一条 continue。
        if (this.documents.some((skill) => skill.name === skillName)) continue
        const whenToUse = metaValue(meta, WHEN_KEYS)
        const description =
          metaValue(meta, DESCRIPTION_KEYS) ||
          body.split(/\r?\n/).find((line) => line.trim() && !line.startsWith('#'))?.trim() ||
          name
        const skillDir = join(dirRoot, name)
        this.documents.push({
          name: skillName,
          dir: name,
          rootDir: skillDir,
          scope,
          description: description.slice(0, MAX_DESCRIPTION_CHARS),
          ...(whenToUse
            ? { whenToUse: whenToUse.slice(0, MAX_DESCRIPTION_CHARS) }
            : {}),
          body: body.slice(0, MAX_BODY_CHARS),
          resources: await this.listResources(skillDir),
        })
      } catch {
        // A broken skill must not stop a run.
      }
    }
  }

  private async listResources(skillDir: string): Promise<string[]> {
    try {
      const entries = await readdir(skillDir, { withFileTypes: true })
      return entries
        .filter((entry) => entry.isFile() && entry.name !== 'SKILL.md')
        .map((entry) => entry.name)
        .slice(0, 50)
    } catch {
      return []
    }
  }
}
