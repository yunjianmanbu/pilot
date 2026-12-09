/**
 * 技能库：把「随包分发的官方技能」与「远程索引里的技能」装进**用户级**技能目录
 * `<用户主目录>/skills/<名称>/SKILL.md`（`~/.pilot/skills`，见 `pilot-home.ts`）。
 *
 * 曾经装进每个工作区的 `.pilot/skills`：打开第二个项目就多复制六份，改一份不影响
 * 另一份，卸载项目还会把官方技能一起带走。技能是「人拥有的东西」，不是项目资产，
 * 所以只有一份。工作区的 `.pilot/skills` 仍然读，但只用来放这个项目自己的技能。
 *
 * 所有对外函数收的都是**技能目录本身**（不是工作区根），调用方用
 * `workspaceSkillsRoot()` / `userSkillsRoot()` 统一算出来，避免一个参数又是根又是
 * 相对路径的歧义。
 *
 * 可信是这里唯一的硬约束，做法只有三条：
 *
 * 1. 来源：内置包来自应用安装目录；远程索引只接受 https 且 host 在
 *    TRUSTED_SKILL_HOSTS 里的地址，正文 URL 与索引 URL 同一套规则。
 * 2. 字节：索引里每条技能都登记 SHA-256，读到的正文必须对得上才落盘，
 *    所以「索引被改、正文没换」或「正文被换、索引没换」都会拒装。
 * 3. 身份：正文 frontmatter 里的 name 必须与索引条目同名，且只允许
 *    小写 kebab（它同时是目录名），避免一条技能冒领另一条的身份。
 *
 * 技能仍然是文档，不是可执行代码：安装只写 SKILL.md，不运行、不授权。
 */
import { createHash } from 'node:crypto'
import { mkdir, readFile, rm, rmdir, stat, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type {
  SkillInstallResult,
  SkillMarketItem,
  SkillMarketSource,
  SkillMarketView,
} from '../../shared/types'
import { parseSkillMarkdown } from './skills'

export const BUILTIN_SKILLS_DIR = 'builtin-skills'
export const SKILL_INDEX_FILE = 'index.json'
/** 记账文件放在技能目录里，SkillsService 只扫目录，所以它不会被当成技能。 */
export const INSTALLED_SKILLS_FILE = '.installed.json'
/** 远程索引的默认地址；可被 PILOT_SKILLS_REGISTRY 覆盖，但仍要过可信校验。 */
export const REMOTE_SKILL_INDEX = 'https://pilot.medpilot.cc/skills/index.json'

/** 允许作为技能来源的 host。远程索引与正文 URL 都必须落在这些域名下。 */
export const TRUSTED_SKILL_HOSTS: readonly string[] = ['pilot.medpilot.cc', 'medpilot.cc']

const MAX_INDEX_BYTES = 256 * 1024
const MAX_BODY_BYTES = 128 * 1024
const FETCH_TIMEOUT_MS = 8_000
const NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/
const SHA_PATTERN = /^[0-9a-f]{64}$/

/** 索引里的一条技能。正文 URL 在本地索引里是相对路径，在远程索引里是 URL。 */
export interface SkillIndexEntry {
  name: string
  title: string
  description: string
  whenToUse?: string
  version: string
  tags: string[]
  sha256: string
  bodyUrl: string
}

export interface SkillIndex {
  schema: 1
  updatedAt?: string
  skills: SkillIndexEntry[]
}

export function sha256Hex(text: Buffer | string): string {
  return createHash('sha256').update(text).digest('hex')
}

/**
 * 索引里登记的 sha256 是对「行尾统一为 LF 的 UTF-8 文本」算的。
 * 这样同一份技能在 Windows（CRLF 检出）与 Linux 上校验结果一致，
 * 落盘也统一写 LF，不会再出现「本机装得上、另一台装不上」。
 */
export function normalizeSkillText(text: string): string {
  return text.replace(/\r\n?/g, '\n')
}

/** 目录包含判断：用于阻止 `../` 把正文读到内置包外面。 */
function isInside(root: string, target: string): boolean {
  const rel = relative(resolve(root), resolve(target))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/**
 * 解析并严格校验索引。任何一条坏条目都让整个索引失败——半份索引装出来的
 * 工作区比没有技能更难查。
 */
export function parseSkillIndex(raw: string): SkillIndex {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error('技能索引不是合法 JSON')
  }
  if (!parsed || typeof parsed !== 'object') throw new Error('技能索引必须是对象')
  const record = parsed as Record<string, unknown>
  if (record['schema'] !== 1) {
    throw new Error(`技能索引 schema 必须是 1（读到 ${String(record['schema'])}）`)
  }
  const list = record['skills']
  if (!Array.isArray(list) || list.length === 0) throw new Error('技能索引里没有 skills 数组')
  const seen = new Set<string>()
  const skills: SkillIndexEntry[] = []
  for (const [index, item] of list.entries()) {
    if (!item || typeof item !== 'object') throw new Error(`skills[${index}] 不是对象`)
    const entry = item as Record<string, unknown>
    const name = String(entry['name'] ?? '').trim()
    if (!NAME_PATTERN.test(name)) {
      throw new Error(`skills[${index}] 名称不合法：${name || '(空)'}（只允许小写字母、数字、- 和 _）`)
    }
    if (seen.has(name)) throw new Error(`技能索引里 ${name} 出现了两次`)
    seen.add(name)
    const sha256 = String(entry['sha256'] ?? '').trim().toLowerCase()
    if (!SHA_PATTERN.test(sha256)) throw new Error(`${name} 的 sha256 不是 64 位十六进制`)
    const bodyUrl = String(entry['bodyUrl'] ?? '').trim()
    if (!bodyUrl) throw new Error(`${name} 缺少 bodyUrl`)
    const title = String(entry['title'] ?? '').trim() || name
    const description = String(entry['description'] ?? '').trim()
    if (!description) throw new Error(`${name} 缺少 description`)
    const version = String(entry['version'] ?? '').trim() || '1.0.0'
    const whenToUse = String(entry['when_to_use'] ?? entry['whenToUse'] ?? '').trim()
    const tags = Array.isArray(entry['tags'])
      ? entry['tags'].map((tag) => String(tag).trim()).filter(Boolean).slice(0, 8)
      : []
    skills.push({
      name,
      title,
      description: description.slice(0, 300),
      ...(whenToUse ? { whenToUse: whenToUse.slice(0, 300) } : {}),
      version,
      tags,
      sha256,
      bodyUrl,
    })
  }
  const updatedAt = String(record['updatedAt'] ?? '').trim()
  return { schema: 1, ...(updatedAt ? { updatedAt } : {}), skills }
}

/**
 * 远程地址是否可信：https、不带凭据、host 精确匹配可信名单。
 * 不做 `endsWith('.medpilot.cc')` 这类后缀判断——`evil-medpilot.cc` 会过。
 */
export function isTrustedSkillUrl(
  raw: string,
  hosts: readonly string[] = TRUSTED_SKILL_HOSTS,
): boolean {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return false
  }
  if (url.protocol !== 'https:') return false
  if (url.username || url.password) return false
  const host = url.hostname.toLowerCase()
  return hosts.some((allowed) => host === allowed.toLowerCase())
}

/** 数字段逐段比较，够用于技能版本；非数字段按字符串比较。 */
export function compareSkillVersions(left: string, right: string): number {
  const a = left.split('.')
  const b = right.split('.')
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const x = a[i] ?? '0'
    const y = b[i] ?? '0'
    const nx = Number(x)
    const ny = Number(y)
    if (Number.isFinite(nx) && Number.isFinite(ny)) {
      if (nx !== ny) return nx < ny ? -1 : 1
      continue
    }
    if (x !== y) return x < y ? -1 : 1
  }
  return 0
}

interface InstalledRecord {
  schema: 1
  skills: Record<
    string,
    { sourceId: string; version: string; sha256: string; installedAt: string }
  >
}

const EMPTY_RECORD: InstalledRecord = { schema: 1, skills: {} }

function installedPath(skillsRoot: string): string {
  return join(skillsRoot, INSTALLED_SKILLS_FILE)
}

/** 某个工作区自己的技能目录：只放这个项目专属的技能。 */
export function workspaceSkillsRoot(workspacePath: string): string {
  return join(workspacePath, '.pilot', 'skills')
}

/** 读记账文件；坏文件按空处理，安装时会重建它。 */
export async function readInstalledSkills(root: string): Promise<InstalledRecord> {
  try {
    const parsed: unknown = JSON.parse(await readFile(installedPath(root), 'utf8'))
    if (!parsed || typeof parsed !== 'object') return { ...EMPTY_RECORD, skills: {} }
    const skills = (parsed as Record<string, unknown>)['skills']
    if (!skills || typeof skills !== 'object') return { ...EMPTY_RECORD, skills: {} }
    const out: InstalledRecord['skills'] = {}
    for (const [name, value] of Object.entries(skills as Record<string, unknown>)) {
      if (!value || typeof value !== 'object') continue
      const entry = value as Record<string, unknown>
      const sha256 = String(entry['sha256'] ?? '').trim()
      const version = String(entry['version'] ?? '').trim()
      if (!SHA_PATTERN.test(sha256) || !version) continue
      out[name] = {
        sourceId: String(entry['sourceId'] ?? 'unknown'),
        version,
        sha256,
        installedAt: String(entry['installedAt'] ?? ''),
      }
    }
    return { schema: 1, skills: out }
  } catch {
    return { ...EMPTY_RECORD, skills: {} }
  }
}

async function writeInstalledSkills(root: string, record: InstalledRecord): Promise<void> {
  const file = installedPath(root)
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, `${JSON.stringify(record, null, 2)}\n`, 'utf8')
}

async function exists(target: string): Promise<boolean> {
  try {
    return (await stat(target)).isFile()
  } catch {
    return false
  }
}

/** 每个候选都是 builtin-skills 目录本身，与 builtin-plugins 的约定一致。 */
export function builtinSkillsRootCandidates(input: {
  packaged?: boolean
  appPath?: string
  resourcesPath?: string
  packageRoot?: string
}): string[] {
  const candidates: string[] = []
  if (input.packaged && input.resourcesPath) {
    candidates.push(join(input.resourcesPath, BUILTIN_SKILLS_DIR))
  }
  if (input.packageRoot) candidates.push(join(input.packageRoot, BUILTIN_SKILLS_DIR))
  if (input.appPath) {
    candidates.push(join(input.appPath, BUILTIN_SKILLS_DIR))
    candidates.push(join(input.appPath, '..', BUILTIN_SKILLS_DIR))
  }
  return [...new Set(candidates.map((candidate) => resolve(candidate)))]
}

async function detectRoots(): Promise<string[]> {
  const { electronAppInfo } = await import('../electron-paths')
  const info = await electronAppInfo()
  return builtinSkillsRootCandidates({
    packaged: info.packaged,
    ...(info.appPath ? { appPath: info.appPath } : {}),
    ...(info.resourcesPath ? { resourcesPath: info.resourcesPath } : {}),
    ...(process.env['PILOT_PACKAGE_ROOT'] ? { packageRoot: process.env['PILOT_PACKAGE_ROOT'] } : {}),
  })
}

export async function findBuiltinSkillsRoot(roots?: string[]): Promise<string | null> {
  for (const root of roots ?? (await detectRoots())) {
    try {
      if ((await stat(root)).isDirectory()) return root
    } catch {
      // 这个安装形态没有内置包，试下一个候选。
    }
  }
  return null
}

async function readBuiltinIndex(root: string): Promise<SkillIndex> {
  return parseSkillIndex(await readFile(join(root, SKILL_INDEX_FILE), 'utf8'))
}

/** 一个可安装来源：内置包（目录）或远程索引（URL）。 */
interface SourceContext {
  source: SkillMarketSource
  index: SkillIndex
  /** 内置来源的目录（正文 bodyUrl 相对它解析），远程来源为 null。 */
  localRoot: string | null
  /** 远程来源的索引地址，本地为 null。 */
  remoteUrl: string | null
}

export interface MarketOptions {
  /** 内置包候选目录，测试可传临时目录。 */
  roots?: string[]
  /** 覆盖远程索引地址；本地 file:// 索引只在测试里用。 */
  registryUrl?: string
  /** 注入 fetch，便于离线单测。 */
  fetchImpl?: typeof fetch
  /** 跳过远程源（离线或测试）。 */
  localOnly?: boolean
}

async function readTextFileBounded(file: string, maxBytes: number): Promise<string> {
  const raw = await readFile(file)
  if (raw.byteLength > maxBytes) throw new Error(`文件超过 ${maxBytes} 字节：${file}`)
  return raw.toString('utf8')
}

async function fetchText(
  url: string,
  options: MarketOptions,
  maxBytes: number,
): Promise<string> {
  const fetcher = options.fetchImpl ?? fetch
  const response = await fetcher(url, {
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    redirect: 'follow',
    headers: { accept: 'application/json, text/markdown, text/plain;q=0.9' },
  })
  if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`.trim())
  const text = await response.text()
  if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new Error(`响应超过 ${maxBytes} 字节`)
  return text
}

/**
 * 读出所有可用来源。内置包缺失或索引坏了只影响自己的来源，远程源失败同理：
 * 面板要能同时显示「官方包可用、远程源连不上」。
 */
async function loadSources(options: MarketOptions): Promise<SourceContext[]> {
  const contexts: SourceContext[] = []

  const builtinRoot = await findBuiltinSkillsRoot(options.roots)
  if (builtinRoot) {
    try {
      const index = await readBuiltinIndex(builtinRoot)
      contexts.push({
        source: {
          id: 'builtin',
          label: '官方内置技能包',
          url: BUILTIN_SKILLS_DIR,
          trusted: true,
          skillCount: index.skills.length,
        },
        index,
        localRoot: builtinRoot,
        remoteUrl: null,
      })
    } catch (error) {
      contexts.push({
        source: {
          id: 'builtin',
          label: '官方内置技能包',
          url: BUILTIN_SKILLS_DIR,
          trusted: true,
          skillCount: 0,
          error: error instanceof Error ? error.message : String(error),
        },
        index: { schema: 1, skills: [] },
        localRoot: builtinRoot,
        remoteUrl: null,
      })
    }
  } else {
    contexts.push({
      source: {
        id: 'builtin',
        label: '官方内置技能包',
        url: BUILTIN_SKILLS_DIR,
        trusted: true,
        skillCount: 0,
        error: '这次安装里没有找到内置技能包',
      },
      index: { schema: 1, skills: [] },
      localRoot: null,
      remoteUrl: null,
    })
  }

  const registryUrl =
    options.registryUrl ?? process.env['PILOT_SKILLS_REGISTRY'] ?? REMOTE_SKILL_INDEX
  if (options.localOnly) {
    return contexts
  }
  if (!isTrustedSkillUrl(registryUrl)) {
    contexts.push({
      source: {
        id: 'remote',
        label: '在线技能库',
        url: registryUrl,
        trusted: false,
        skillCount: 0,
        error: '只接受 https 且域名在可信名单里的技能索引',
      },
      index: { schema: 1, skills: [] },
      localRoot: null,
      remoteUrl: null,
    })
    return contexts
  }
  try {
    const raw = await fetchText(registryUrl, options, MAX_INDEX_BYTES)
    let index: SkillIndex
    try {
      index = parseSkillIndex(raw)
    } catch (error) {
      // 站点还没发布 skills/ 时，这里拿到的是 404 页面而不是索引。把「网页」
      // 与「坏 JSON」分开报，否则用户看到「不是合法 JSON」会去查自己的网络。
      if (/^\s*<(?:!doctype|html|\?xml)/i.test(raw)) {
        throw new Error(
          `在线技能库还没上线（${new URL(registryUrl).host} 返回的是网页，不是技能索引）`,
        )
      }
      throw error
    }
    contexts.push({
      source: {
        id: 'remote',
        label: '在线技能库',
        url: registryUrl,
        trusted: true,
        skillCount: index.skills.length,
      },
      index,
      localRoot: null,
      remoteUrl: registryUrl,
    })
  } catch (error) {
    contexts.push({
      source: {
        id: 'remote',
        label: '在线技能库',
        url: registryUrl,
        trusted: true,
        skillCount: 0,
        error: error instanceof Error ? error.message : String(error),
      },
      index: { schema: 1, skills: [] },
      localRoot: null,
      remoteUrl: null,
    })
  }
  return contexts
}

/** 读取一条技能的正文：本地按目录解析相对路径，远程按索引地址解析。 */
async function readEntryBody(
  context: SourceContext,
  entry: SkillIndexEntry,
  options: MarketOptions,
): Promise<string> {
  if (context.localRoot) {
    const target = resolve(context.localRoot, entry.bodyUrl)
    if (!isInside(context.localRoot, target)) {
      throw new Error(`${entry.name} 的 bodyUrl 指到了内置包外面`)
    }
    return readTextFileBounded(target, MAX_BODY_BYTES)
  }
  if (!context.remoteUrl) throw new Error(`来源 ${context.source.id} 不可用`)
  const url = new URL(entry.bodyUrl, context.remoteUrl).toString()
  if (!isTrustedSkillUrl(url)) {
    throw new Error(`${entry.name} 的正文地址不在可信名单里：${url}`)
  }
  return fetchText(url, options, MAX_BODY_BYTES)
}

/**
 * 落盘前的最后一道校验：字节 sha256、frontmatter 身份、正文非空。
 * 三条都过了才写文件。
 */
function validateBody(entry: SkillIndexEntry, raw: string): string {
  const body = normalizeSkillText(raw)
  const actual = sha256Hex(body)
  if (actual !== entry.sha256) {
    throw new Error(
      `${entry.name} 的正文校验失败：索引登记 ${entry.sha256.slice(0, 12)}…，实际 ${actual.slice(0, 12)}…`,
    )
  }
  const parsed = parseSkillMarkdown(body)
  const declared = parsed.meta['name']?.trim()
  if (declared !== entry.name) {
    throw new Error(`${entry.name} 的正文 frontmatter name 是 ${declared || '(缺失)'}，与索引不符`)
  }
  if (!parsed.body.trim()) throw new Error(`${entry.name} 的正文是空的`)
  return body
}

async function findEntry(
  name: string,
  options: MarketOptions,
): Promise<{ context: SourceContext; entry: SkillIndexEntry } | null> {
  const contexts = await loadSources(options)
  for (const context of contexts) {
    const entry = context.index.skills.find((skill) => skill.name === name)
    if (entry) return { context, entry }
  }
  return null
}

export interface InstallOptions extends MarketOptions {
  /** 覆盖技能目录里同名的、不是技能库装的技能。默认拒绝。 */
  overwrite?: boolean
}

/**
 * 安装/更新一条技能。只写 `<skillsRoot>/<name>/SKILL.md` 与记账文件。
 * 已存在但不是记账里装的同名技能默认拒绝，避免把用户自己写的流程盖掉。
 */
export async function installSkill(
  skillsRoot: string,
  name: string,
  options: InstallOptions = {},
): Promise<SkillInstallResult> {
  const wanted = String(name ?? '').trim()
  if (!NAME_PATTERN.test(wanted)) throw new Error(`技能名称不合法：${wanted || '(空)'}`)
  const found = await findEntry(wanted, options)
  if (!found) throw new Error(`技能库里没有 ${wanted}（可能来源不可用）`)
  const body = validateBody(found.entry, await readEntryBody(found.context, found.entry, options))

  const file = join(skillsRoot, wanted, 'SKILL.md')
  const record = await readInstalledSkills(skillsRoot)
  const existing = await exists(file)
  const known = record.skills[wanted]
  if (existing && !known && options.overwrite !== true) {
    throw new Error(
      `技能目录里已经有同名技能 ${wanted}，它不是技能库安装的。确认覆盖时传 overwrite=true。`,
    )
  }
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, body, 'utf8')
  record.skills[wanted] = {
    sourceId: found.context.source.id,
    version: found.entry.version,
    sha256: found.entry.sha256,
    installedAt: new Date().toISOString(),
  }
  await writeInstalledSkills(skillsRoot, record)
  return { name: wanted, version: found.entry.version, path: file, updated: existing }
}

/**
 * 内置技能是「默认拥有」的：技能目录里还没有同名技能时装进去，已经装过且版本
 * 更新的升级，用户自己写过的同名技能一律不动。
 *
 * 目标是**用户级**技能目录，所以整台机器上只装一次；进程内按技能目录缓存，
 * 正常运行时每轮跑一次的成本就是几条 stat。测试传 `cache: false` 强制重算。
 */
const ensureCache = new Map<string, Promise<string[]>>()

export async function ensureBuiltinSkills(
  skillsRoot: string,
  options: MarketOptions & { cache?: boolean } = {},
): Promise<string[]> {
  const cacheable = options.cache !== false && !options.roots && !options.fetchImpl
  const key = resolve(skillsRoot)
  if (cacheable) {
    const cached = ensureCache.get(key)
    if (cached) return cached
  }
  const task = (async () => {
    const builtinRoot = await findBuiltinSkillsRoot(options.roots)
    if (!builtinRoot) return []
    const index = await readBuiltinIndex(builtinRoot)
    const record = await readInstalledSkills(skillsRoot)
    const changed: string[] = []
    for (const entry of index.skills) {
      const file = join(skillsRoot, entry.name, 'SKILL.md')
      const existing = await exists(file)
      if (!existing) {
        await installSkill(skillsRoot, entry.name, { ...options, roots: [builtinRoot] })
        changed.push(entry.name)
        continue
      }
      const known = record.skills[entry.name]
      // 不是技能库装的就当作用户自己的技能：不覆盖、不升级。
      if (!known) continue
      if (compareSkillVersions(entry.version, known.version) > 0 && known.sha256 !== entry.sha256) {
        await installSkill(skillsRoot, entry.name, { ...options, roots: [builtinRoot] })
        changed.push(entry.name)
      }
    }
    return changed
  })()
  if (cacheable) {
    ensureCache.set(key, task)
    // 失败不能把缓存钉死：下次打开面板或下一轮还要能重试。
    task.catch(() => ensureCache.delete(key))
  }
  return task
}

/** 仅供测试：清掉「这个目录已经装过内置技能」的进程内缓存。 */
export function resetEnsureCache(): void {
  ensureCache.clear()
}

/**
 * 清掉工作区里「技能库曾经装过、现在改由用户级目录统一管理」的旧副本。
 *
 * 判断很保守，三个条件同时成立才删：
 * 1. 用户级目录里已有同名 SKILL.md（删了不会丢技能）；
 * 2. 工作区里的文件字节与记账里的 sha256 一致（用户没改过它）；
 * 3. 该名字在工作区的 `.installed.json` 里（是技能库装的，不是手写的）。
 *
 * 用户改过的、或不是技能库装的同名技能一律保留——那属于这个项目自己的东西，
 * 并且同名时优先于全局那份（SkillsService 的既有规则）。
 */
export async function pruneLegacyWorkspaceSkills(
  skillsRoot: string,
  workspacePath: string,
): Promise<string[]> {
  if (!skillsRoot || !workspacePath) return []
  const legacyRoot = workspaceSkillsRoot(workspacePath)
  if (resolve(legacyRoot) === resolve(skillsRoot)) return []

  const record = await readInstalledSkills(legacyRoot)
  const names = Object.keys(record.skills)
  if (names.length === 0) return []

  const removed: string[] = []
  for (const name of names) {
    // 全局还没有同名技能就不动：宁可留着旧副本，也不能让人凭空少一个技能。
    if (!(await exists(join(skillsRoot, name, 'SKILL.md')))) continue
    let raw: string
    try {
      raw = await readFile(join(legacyRoot, name, 'SKILL.md'), 'utf8')
    } catch {
      continue
    }
    if (sha256Hex(normalizeSkillText(raw)) !== record.skills[name]?.sha256) continue
    try {
      await rm(join(legacyRoot, name), { recursive: true, force: true })
      removed.push(name)
    } catch {
      // 文件被占用（编辑器开着）就留着，下次启动再试。
    }
  }
  if (removed.length === 0) return []

  const rest = { ...record.skills }
  for (const name of removed) delete rest[name]
  if (Object.keys(rest).length === 0) {
    await rm(installedPath(legacyRoot), { force: true }).catch(() => undefined)
  } else {
    await writeInstalledSkills(legacyRoot, { schema: 1, skills: rest }).catch(() => undefined)
  }
  // 目录空了就删掉，别留一个空的 `.pilot/skills` 让人以为技能还在这儿。
  await rmdir(legacyRoot).catch(() => undefined)
  await rmdir(join(workspacePath, '.pilot')).catch(() => undefined)
  return removed
}

export async function listSkillMarket(
  skillsRoot: string,
  options: MarketOptions = {},
): Promise<SkillMarketView> {
  const contexts = await loadSources(options)
  const record = await readInstalledSkills(skillsRoot)
  const skills: SkillMarketItem[] = []
  const claimed = new Set<string>()
  for (const context of contexts) {
    for (const entry of context.index.skills) {
      // 同名技能以内置包为准：远程索引不能顶替官方技能的身份。
      if (claimed.has(entry.name)) continue
      claimed.add(entry.name)
      const installedFile = join(skillsRoot, entry.name, 'SKILL.md')
      const installed = await exists(installedFile)
      const known = record.skills[entry.name]
      let error: string | undefined
      try {
        // 内置包在本机就能校验；远程正文要等安装时才下载，这里只校验元数据。
        if (context.localRoot) {
          validateBody(entry, await readEntryBody(context, entry, options))
        }
      } catch (reason) {
        error = reason instanceof Error ? reason.message : String(reason)
      }
      skills.push({
        name: entry.name,
        title: entry.title,
        description: entry.description,
        ...(entry.whenToUse ? { whenToUse: entry.whenToUse } : {}),
        version: entry.version,
        tags: entry.tags,
        sourceId: context.source.id,
        sourceLabel: context.source.label,
        sha256: entry.sha256,
        installed,
        ...(known ? { installedVersion: known.version } : {}),
        updatable: Boolean(
          known && compareSkillVersions(entry.version, known.version) > 0 && known.sha256 !== entry.sha256,
        ),
        ...(error ? { error } : {}),
      })
    }
  }
  skills.sort((a, b) => a.name.localeCompare(b.name))
  return { sources: contexts.map((context) => context.source), skills }
}
