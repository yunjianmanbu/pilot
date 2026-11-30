#!/usr/bin/env node
/**
 * 生成 builtin-skills/index.json：扫 `builtin-skills/<name>/SKILL.md`，把
 * frontmatter 与正文 SHA-256 写进索引，运行时安装前逐字节校验。
 *
 * 用法（在 pilot/pilot 下）：
 *   node scripts/build-builtin-skills.mjs           # 重写索引
 *   node scripts/build-builtin-skills.mjs --check   # 只校验，索引过期则 exit 1
 *
 * 退出码：0 成功/已最新；1 校验失败（缺 frontmatter、名字与目录不符、索引过期）。
 * 索引里的 sha256 是对「行尾统一为 LF」的文本算的，脚本与运行时用同一规则。
 */
import { createHash } from 'node:crypto'
import { readdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..', 'builtin-skills')
const indexFile = join(root, 'index.json')
const checkOnly = process.argv.includes('--check')

const NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/

function normalize(text) {
  return text.replace(/\r\n?/g, '\n')
}

function sha256(text) {
  return createHash('sha256').update(normalize(text), 'utf8').digest('hex')
}

function parseFrontmatter(text) {
  const source = normalize(text)
  if (!source.startsWith('---')) return { meta: {}, body: source }
  const end = source.indexOf('\n---', 3)
  if (end === -1) return { meta: {}, body: source }
  const meta = {}
  for (const rawLine of source.slice(3, end).split('\n')) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const colon = line.indexOf(':')
    if (colon <= 0) continue
    meta[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim()
  }
  return { meta, body: source.slice(end + 4).replace(/^\n/, '') }
}

function firstHeading(body) {
  for (const line of body.split('\n')) {
    const match = /^#\s+(.+)$/.exec(line.trim())
    if (match) return match[1].trim()
  }
  return ''
}

const entries = []
for (const dirent of await readdir(root, { withFileTypes: true })) {
  if (!dirent.isDirectory()) continue
  const name = dirent.name
  if (!NAME_PATTERN.test(name)) throw new Error(`目录名不合法（只允许小写 kebab）：${name}`)
  const file = join(root, name, 'SKILL.md')
  const text = normalize(await readFile(file, 'utf8'))
  const { meta, body } = parseFrontmatter(text)
  if (meta['name'] !== name) {
    throw new Error(`${name}/SKILL.md 的 frontmatter name 是 ${meta['name'] || '(缺失)'}，必须与目录名一致`)
  }
  const description = (meta['description'] || '').trim()
  if (!description) throw new Error(`${name}/SKILL.md 缺少 description`)
  if (description.length > 300) throw new Error(`${name} 的 description 超过 300 字符`)
  const version = (meta['version'] || '1.0.0').trim()
  if (!/^\d+\.\d+\.\d+/.test(version)) throw new Error(`${name} 的 version 不是 x.y.z：${version}`)
  const tags = (meta['tags'] || '').split(',').map((tag) => tag.trim()).filter(Boolean).slice(0, 8)
  entries.push({
    name,
    title: meta['title']?.trim() || firstHeading(body) || name,
    description,
    ...(meta['when_to_use'] ? { when_to_use: meta['when_to_use'].trim() } : {}),
    version,
    tags,
    sha256: sha256(text),
    bodyUrl: `./${name}/SKILL.md`,
  })
}

if (entries.length === 0) throw new Error('builtin-skills 下没有技能')
entries.sort((a, b) => a.name.localeCompare(b.name))

let previous = null
try {
  previous = JSON.parse(await readFile(indexFile, 'utf8'))
} catch {
  previous = null
}

// updatedAt 只在条目真的变了时才更新，否则 --check 会每天报过期。
const unchanged =
  previous &&
  previous.schema === 1 &&
  Array.isArray(previous.skills) &&
  JSON.stringify(previous.skills) === JSON.stringify(entries)
const updatedAt = unchanged
  ? previous.updatedAt
  : new Date().toISOString().slice(0, 10)
const index = { schema: 1, updatedAt, skills: entries }
const serialized = `${JSON.stringify(index, null, 2)}\n`

if (checkOnly) {
  let current = ''
  try {
    current = await readFile(indexFile, 'utf8')
  } catch {
    current = ''
  }
  if (current !== serialized) {
    const before = new Set((previous?.skills ?? []).map((skill) => `${skill.name}@${skill.sha256}`))
    for (const entry of entries) {
      if (!before.has(`${entry.name}@${entry.sha256}`)) {
        console.error(`索引过期：${entry.name} 需要重新生成（sha256 ${entry.sha256.slice(0, 12)}…）`)
      }
    }
    console.error('请运行：node scripts/build-builtin-skills.mjs')
    process.exit(1)
  }
  console.log(`builtin-skills 索引已是最新（${entries.length} 条）`)
  process.exit(0)
}

await writeFile(indexFile, serialized, 'utf8')
console.log(`wrote ${indexFile} (${entries.length} skills, updatedAt ${updatedAt})`)
for (const entry of entries) {
  console.log(` - ${entry.name} v${entry.version} ${entry.sha256.slice(0, 12)}… ${entry.title}`)
}
