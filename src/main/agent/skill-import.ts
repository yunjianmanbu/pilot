/**
 * 技能的导入与导出（落盘层）。
 *
 * 格式刻意选最通用的一种：压缩包里每条技能一个目录，里面是 `SKILL.md` 加附属
 * 文件。Claude / Cursor / 各家市场导出的技能包基本都能这样读，Pilot 自己导出
 * 的包也能被别的工具直接用——用户不应该为了搬家而重写一遍技能。
 *
 * 导入侧不做「原样搬运」，而是先过 `skill-pack.ts` 的兼容层，再用
 * `buildSkillMarkdown` 重写一份标准 frontmatter。这样写进磁盘的每一份技能都
 * 满足 `SkillsService` 的读取条件，「导入成功但模型不认识」这条路径被提前掐断。
 */
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join, resolve, sep } from 'node:path'
import JSZip from 'jszip'
import type {
  SkillExportResult,
  SkillImportItem,
  SkillImportResult,
  SkillImportSkip,
} from '../../shared/types'
import { draftFromSkillText, SKILL_TEXT_EXTENSIONS } from './skill-pack'
import { buildSkillMarkdown } from './skills'

const ZIP_EXT = '.zip'
const TEXT_EXTS = new Set<string>(SKILL_TEXT_EXTENSIONS)
/** 单个技能文件上限：技能是给人读的文档，超过 1 MB 基本是误选的大文件。 */
const MAX_TEXT_BYTES = 1_000_000
/** 导出时单个附属文件上限。 */
const MAX_RESOURCE_BYTES = 5_000_000
/** 压缩包解压上限：防「一次性导入一个 500 MB 的包」把主进程拖死。 */
const MAX_ARCHIVE_ENTRIES = 600
const MAX_ARCHIVE_BYTES = 20_000_000
/** 目录导入的遍历深度与文件数上限。 */
const MAX_DIR_DEPTH = 4
const MAX_DIR_FILES = 400
const SKIP_NAMES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini'])
const SKIP_DIRS = new Set(['node_modules', '.git'])

interface ArchiveFile {
  /** 统一用 `/` 分隔的相对路径。 */
  path: string
  data: Buffer
}

interface Candidate {
  /** 结果里给用户看的来源描述。 */
  source: string
  text: string
  fileName: string
  dirName: string
  resources: ArchiveFile[]
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** zip 与磁盘目录都归一成 `/` 分隔，才能共用同一套挑选逻辑。 */
function posixDirname(path: string): string {
  const index = path.lastIndexOf('/')
  return index === -1 ? '' : path.slice(0, index)
}

function assertInside(root: string, target: string): string {
  const base = resolve(root)
  const full = resolve(root, target)
  if (full !== base && !full.startsWith(base + sep)) {
    throw new Error(`路径越界：${target}`)
  }
  return full
}

/**
 * 从一堆文件里挑出「哪几份是技能」。
 *
 * 优先级：任意层级的 `SKILL.md` → 根级 `.md` → 其它 `.md`。这样既能吃下
 * `foo/SKILL.md`、`.claude/skills/foo/SKILL.md` 这类标准包，也能吃下别人
 * 直接丢给你的一份 `daily-standup.md`。
 */
function pickCandidates(files: ArchiveFile[], sourceLabel: string): Candidate[] {
  const skillDocs = files.filter((file) => basename(file.path).toLowerCase() === 'skill.md')
  if (skillDocs.length > 0) {
    return skillDocs.map((doc) => {
      const dir = posixDirname(doc.path)
      const dirName = dir ? (dir.split('/').pop() ?? '') : ''
      const resources = files
        .filter(
          (file) =>
            file !== doc &&
            posixDirname(file.path) === dir &&
            basename(file.path).toLowerCase() !== 'skill.md',
        )
        .map((file) => ({ path: basename(file.path), data: file.data }))
      return {
        source: dir ? `${sourceLabel}/${dir}` : `${sourceLabel}/${doc.path}`,
        text: doc.data.toString('utf8'),
        fileName: dirName,
        dirName,
        resources,
      }
    })
  }

  const texts = files.filter((file) => TEXT_EXTS.has(extname(file.path).toLowerCase()))
  const rootLevel = texts.filter((file) => !file.path.includes('/'))
  const chosen = rootLevel.length > 0 ? rootLevel : texts
  return chosen.map((file) => {
    const ext = extname(file.path)
    return {
      source: `${sourceLabel}/${file.path}`,
      text: file.data.toString('utf8'),
      fileName: basename(file.path, ext),
      dirName: '',
      resources: [],
    }
  })
}

async function collectFromDir(root: string): Promise<Candidate[]> {
  const files: ArchiveFile[] = []
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > MAX_DIR_DEPTH || files.length >= MAX_DIR_FILES) return
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (files.length >= MAX_DIR_FILES) return
      if (SKIP_NAMES.has(entry.name)) continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue
        await walk(full, depth + 1)
        continue
      }
      if (!entry.isFile()) continue
      try {
        const info = await stat(full)
        if (info.size > MAX_TEXT_BYTES) continue
        const relativePath = full.slice(resolve(root).length + 1).split(sep).join('/')
        files.push({ path: relativePath, data: await readFile(full) })
      } catch {
        // 读不了的条目跳过，不让一个坏文件毁掉整次导入。
      }
    }
  }
  await walk(root, 0)
  const candidates = pickCandidates(files, root)
  if (candidates.length === 0) {
    throw new Error('这个目录里没有找到技能文件（SKILL.md 或 .md）')
  }
  return candidates
}

async function collectFromZip(zipPath: string): Promise<Candidate[]> {
  const buffer = await readFile(zipPath)
  let zip: JSZip
  try {
    zip = await JSZip.loadAsync(buffer)
  } catch (error) {
    throw new Error(`压缩包读不了：${message(error)}`)
  }
  const entries = Object.values(zip.files).filter((entry) => !entry.dir)
  if (entries.length > MAX_ARCHIVE_ENTRIES) {
    throw new Error(`压缩包里条目过多（${entries.length}），只接受 ${MAX_ARCHIVE_ENTRIES} 个以内`)
  }
  const files: ArchiveFile[] = []
  let total = 0
  for (const entry of entries) {
    const name = entry.name.replace(/\\/g, '/')
    if (name.startsWith('__MACOSX/')) continue
    if (SKIP_NAMES.has(basename(name))) continue
    if (name.startsWith('/') || name.split('/').includes('..')) continue
    const data = await entry.async('nodebuffer')
    total += data.length
    if (total > MAX_ARCHIVE_BYTES) {
      throw new Error(`压缩包解压后超过 ${Math.round(MAX_ARCHIVE_BYTES / 1_000_000)} MB，已中止`)
    }
    files.push({ path: name, data })
  }
  const candidates = pickCandidates(files, basename(zipPath))
  if (candidates.length === 0) {
    throw new Error('这个压缩包里没有找到技能文件（SKILL.md 或 .md）')
  }
  return candidates
}

async function collectFromPath(target: string): Promise<Candidate[]> {
  const info = await stat(target)
  if (info.isDirectory()) return collectFromDir(target)
  if (!info.isFile()) throw new Error(`不是文件也不是目录：${target}`)
  const ext = extname(target).toLowerCase()
  if (ext === ZIP_EXT) return collectFromZip(target)
  if (!TEXT_EXTS.has(ext)) {
    throw new Error(
      `不支持的技能文件 ${basename(target)}：请选 .md / .markdown / .mdc / .txt / .zip，或整个技能目录`,
    )
  }
  if (info.size > MAX_TEXT_BYTES) {
    throw new Error(`文件过大（${info.size} 字节），技能文件应在 ${MAX_TEXT_BYTES} 字节以内`)
  }
  const data = await readFile(target)
  return [
    {
      source: target,
      text: data.toString('utf8'),
      fileName: basename(target, extname(target)),
      dirName: '',
      resources: [],
    },
  ]
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}

/**
 * 导入若干文件 / 目录 / 压缩包到 `targetRoot`（工作区 `.pilot/skills` 或全局技能目录）。
 *
 * 同名技能默认不覆盖：写进 `conflicts` 让界面问一句，用户确认后带
 * `overwrite: true` 再调一次。覆盖只替换 SKILL.md 与同名附属文件，不删旧目录里
 * 用户另外放进去的东西。
 */
export async function importSkills(input: {
  paths: string[]
  targetRoot: string
  scope: 'workspace' | 'global'
  overwrite?: boolean
}): Promise<SkillImportResult> {
  const imported: SkillImportItem[] = []
  const skipped: SkillImportSkip[] = []
  const conflicts: string[] = []
  const used = new Set<string>()

  await mkdir(input.targetRoot, { recursive: true })

  for (const target of input.paths) {
    let candidates: Candidate[]
    try {
      candidates = await collectFromPath(target)
    } catch (error) {
      skipped.push({ source: target, reason: message(error) })
      continue
    }

    for (const candidate of candidates) {
      const { draft, notes, error } = draftFromSkillText(candidate.text, {
        fileName: candidate.fileName,
        dirName: candidate.dirName,
      })
      if (!draft) {
        skipped.push({ source: candidate.source, reason: error ?? '无法识别这份技能' })
        continue
      }
      if (used.has(draft.name)) {
        skipped.push({
          source: candidate.source,
          reason: `与本次导入的另一个技能同名（${draft.name}），只保留了前一份`,
        })
        continue
      }
      used.add(draft.name)

      const dir = join(input.targetRoot, draft.name)
      const file = join(dir, 'SKILL.md')
      const exists = await isFile(file)
      if (exists && input.overwrite !== true) {
        conflicts.push(draft.name)
        continue
      }

      await mkdir(dir, { recursive: true })
      await writeFile(
        file,
        buildSkillMarkdown({
          name: draft.name,
          description: draft.description,
          ...(draft.whenToUse ? { whenToUse: draft.whenToUse } : {}),
          body: draft.body,
        }),
        'utf8',
      )

      for (const resource of candidate.resources) {
        let destination: string
        try {
          destination = assertInside(dir, resource.path)
        } catch {
          continue
        }
        if (resource.data.length > MAX_RESOURCE_BYTES) {
          notes.push(`附属文件 ${resource.path} 超过 5 MB，已跳过`)
          continue
        }
        await mkdir(dirname(destination), { recursive: true })
        await writeFile(destination, resource.data)
      }

      imported.push({
        name: draft.name,
        path: file,
        scope: input.scope,
        replaced: exists,
        ...(draft.declaredName && draft.declaredName !== draft.name
          ? { declaredName: draft.declaredName }
          : {}),
        notes,
      })
    }
  }

  return { imported, skipped, conflicts, sources: input.paths, scope: input.scope }
}

/** 递归收集一个技能目录里的全部文件（相对路径统一 `/`），用于打包导出。 */
async function collectDirFiles(root: string): Promise<{
  files: ArchiveFile[]
  skipped: string[]
}> {
  const files: ArchiveFile[] = []
  const skipped: string[] = []
  const walk = async (dir: string, prefix: string, depth: number): Promise<void> => {
    if (depth > MAX_DIR_DEPTH || files.length >= MAX_DIR_FILES) return
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (SKIP_NAMES.has(entry.name)) continue
      const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue
        await walk(full, relativePath, depth + 1)
        continue
      }
      if (!entry.isFile()) continue
      try {
        const info = await stat(full)
        if (info.size > MAX_RESOURCE_BYTES) {
          skipped.push(relativePath)
          continue
        }
        files.push({ path: relativePath, data: await readFile(full) })
      } catch {
        skipped.push(relativePath)
      }
    }
  }
  await walk(root, '', 0)
  return { files, skipped }
}

/**
 * 把若干条技能导出成一个 zip：每条一个目录，`<name>/SKILL.md` 加附属文件。
 *
 * 这个形状是刻意的：其它工具（以及本文件的导入侧）都按「目录 + SKILL.md」
 * 找技能，所以同一个包既能给 Pilot 用，也能直接丢进别的 agent 的技能目录。
 */
export async function exportSkills(input: {
  skills: { name: string; dir: string }[]
  targetPath: string
}): Promise<SkillExportResult> {
  if (input.skills.length === 0) throw new Error('没有可导出的技能')
  const zip = new JSZip()
  const skipped: string[] = []
  const exported: string[] = []

  for (const skill of input.skills) {
    const { files, skipped: missing } = await collectDirFiles(skill.dir)
    const skillFile = files.find((file) => file.path.toLowerCase() === 'skill.md')
    if (!skillFile) {
      skipped.push(`${skill.name}/SKILL.md（缺少技能文件）`)
      continue
    }
    for (const file of files) zip.file(`${skill.name}/${file.path}`, file.data)
    for (const item of missing) skipped.push(`${skill.name}/${item}`)
    exported.push(skill.name)
  }

  if (exported.length === 0) throw new Error('这些技能目录里都没有 SKILL.md，无法导出')

  const buffer = await zip.generateAsync({
    type: 'nodebuffer',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
  })
  await mkdir(dirname(input.targetPath), { recursive: true })
  await writeFile(input.targetPath, buffer)
  return { path: input.targetPath, count: exported.length, bytes: buffer.length, skills: exported, skipped }
}
