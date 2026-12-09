// 插件与应用的「带出去 / 拿进来」。
//
// 之前这两类资源只有「从目录安装」一条路：用户想把自己做的一条插件带到另一台
// 机器，只能自己进 `.pilot/plugins` 找目录、手动打包；想从别人那里拿一条，也得
// 先解压好再去选目录。这里补上两端：
//   - exportResources：把选中的若干条（插件或应用）打成一个 zip，带 pack.json
//     清单，目录结构 `<kind>/<id>/**`，可以直接交给另一台机器的「导入」；
//   - importResourcePack：接受 zip 或目录，解压到临时目录后逐个识别
//     `plugin.json`，再交给已有的 installPlugin（签名校验、冲突判断、数量上限、
//     体积上限都还是原来那一套，不在这里复制一份）。
//
// 判定「插件还是应用」依旧只看来源目录里有没有 `app.json`，与 installPlugin 一致。
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import type { Dirent } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import JSZip from 'jszip'
import { APP_SPEC_FILE } from './app-spec'
import { PLUGIN_MANIFEST_FILE } from './manifest'
import { appDirFor, installPlugin, pluginDirFor } from './studio'

export type ResourceKind = 'plugin' | 'app'

export interface ResourceRef {
  kind: ResourceKind
  id: string
}

export interface ResourceExportResult {
  path: string
  count: number
  bytes: number
  /** `plugin/member-points` 这样的条目路径，用来说明导出了哪些。 */
  items: string[]
  skipped: string[]
}

export interface ImportedResource {
  kind: ResourceKind
  id: string
  dir: string
}

export interface ResourceImportResult {
  imported: ImportedResource[]
  failed: { source: string; error: string }[]
}

/** zip 里的格式标记：导入时用它区分「Pilot 资源包」和随便一个压缩包。 */
const PACK_FILE = 'pack.json'
const PACK_FORMAT = 'pilot-resource-pack'
const PACK_VERSION = 1

/** 与 installPlugin 的复制规则保持一致：这些目录不进包。 */
const SKIP_DIRS = new Set(['.git', 'node_modules', '.keys', '.state', '.pilot'])

/** 导出上限：单包 64 MB / 4000 个文件，超出的条目跳过并回报。 */
const MAX_PACK_FILES = 4000
const MAX_PACK_BYTES = 64 * 1024 * 1024

/** 解压上限：防止 zip bomb 把临时目录写满。 */
const MAX_UNZIP_BYTES = 128 * 1024 * 1024

interface PackItem {
  kind: ResourceKind
  id: string
  name: string
}

function dirFor(workspace: string, ref: ResourceRef): string {
  return ref.kind === 'app' ? appDirFor(workspace, ref.id) : pluginDirFor(workspace, ref.id)
}

function toZipPath(value: string): string {
  return value.split(sep).join('/')
}

/** 递归收集一个资源目录里的文件（跳过构建产物与签名私钥目录）。 */
async function collectFiles(
  root: string,
  skipped: string[],
): Promise<{ files: string[]; bytes: number }> {
  const files: string[] = []
  let bytes = 0
  const walk = async (dir: string): Promise<void> => {
    let entries: Dirent[]
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue
        await walk(full)
        continue
      }
      if (!entry.isFile()) continue
      try {
        const info = await stat(full)
        if (files.length >= MAX_PACK_FILES) {
          skipped.push(`${toZipPath(relative(root, full))}：文件数超过 ${MAX_PACK_FILES}`)
          continue
        }
        if (bytes + info.size > MAX_PACK_BYTES) {
          skipped.push(`${toZipPath(relative(root, full))}：超过单包 64 MB`)
          continue
        }
        bytes += info.size
        files.push(full)
      } catch {
        skipped.push(toZipPath(relative(root, full)))
      }
    }
  }
  await walk(root)
  return { files, bytes }
}

async function readName(dir: string, fallback: string): Promise<string> {
  try {
    const raw = await readFile(join(dir, PLUGIN_MANIFEST_FILE), 'utf8')
    const parsed = JSON.parse(raw) as { name?: unknown }
    return typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name.trim() : fallback
  } catch {
    return fallback
  }
}

/**
 * 把选中的插件 / 应用打成一个 zip。
 *
 * 只打用户勾选的条目：以前整目录复制能带走的只有全部，挑一条要自己翻目录。
 */
export async function exportResources(input: {
  workspace: string
  items: ResourceRef[]
  targetPath: string
}): Promise<ResourceExportResult> {
  // 插件与应用都跟人走（`~/.pilot`），所以这里不再要求工作区存在。
  const workspace = input.workspace ? resolve(input.workspace) : ''
  const target = resolve(String(input.targetPath ?? '').trim())
  if (!target) throw new Error('请先选择导出位置')

  const seen = new Set<string>()
  const refs = (Array.isArray(input.items) ? input.items : []).filter((ref) => {
    const kind: ResourceKind = ref?.kind === 'app' ? 'app' : 'plugin'
    const id = String(ref?.id ?? '').trim()
    if (!id) return false
    const key = `${kind}/${id}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
  if (refs.length === 0) throw new Error('请先勾选要导出的插件或应用')

  const zip = new JSZip()
  const items: PackItem[] = []
  const skipped: string[] = []
  for (const ref of refs) {
    const kind: ResourceKind = ref.kind === 'app' ? 'app' : 'plugin'
    const id = String(ref.id).trim()
    const label = `${kind}/${id}`
    let dir: string
    try {
      dir = dirFor(workspace, { kind, id })
    } catch (error) {
      skipped.push(`${label}：${error instanceof Error ? error.message : String(error)}`)
      continue
    }
    if (!existsSync(dir)) {
      skipped.push(`${label}：目录不存在`)
      continue
    }
    const { files } = await collectFiles(dir, skipped)
    for (const file of files) {
      const rel = toZipPath(relative(dir, file))
      zip.file(`${kind}/${id}/${rel}`, await readFile(file))
    }
    items.push({ kind, id, name: await readName(dir, id) })
  }
  if (items.length === 0) throw new Error('选中的条目都不在工作区里，没有可导出的内容')

  zip.file(
    PACK_FILE,
    JSON.stringify(
      {
        format: PACK_FORMAT,
        version: PACK_VERSION,
        exportedAt: new Date().toISOString(),
        items,
      },
      null,
      2,
    ),
  )

  const buffer = await zip.generateAsync({
    type: 'nodebuffer',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
  })
  await mkdir(dirname(target), { recursive: true })
  await writeFile(target, buffer)
  return {
    path: target,
    count: items.length,
    bytes: buffer.length,
    items: items.map((item) => `${item.kind}/${item.id}`),
    skipped,
  }
}

/**
 * 找一个目录下所有可导入的条目根（含 `plugin.json` 的那一层）。
 *
 * 深度限制 4 层：资源包是 `<kind>/<id>/…`，手工整理的目录也基本在这个深度内，
 * 再深就是在扫无关的大仓库了。
 */
async function findEntries(root: string, depth = 0): Promise<string[]> {
  if (depth > 4) return []
  if (existsSync(join(root, PLUGIN_MANIFEST_FILE))) return [root]
  let entries: Dirent[]
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    return []
  }
  const found: string[] = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    if (SKIP_DIRS.has(entry.name)) continue
    found.push(...(await findEntries(join(root, entry.name), depth + 1)))
  }
  return found
}

/** 把 zip 解到临时目录；返回目录路径，调用方负责删除。 */
async function extractArchive(archive: string): Promise<string> {
  const buffer = await readFile(archive)
  const zip = await JSZip.loadAsync(buffer)
  const target = await mkdtemp(join(tmpdir(), 'pilot-pack-'))
  let bytes = 0
  for (const [name, entry] of Object.entries(zip.files)) {
    if (entry.dir) continue
    if (name === PACK_FILE || name.startsWith('__MACOSX/')) continue
    // zip slip：解出来的路径必须落在临时目录里。
    const dest = resolve(target, name)
    if (!dest.startsWith(target + sep)) continue
    const data = await entry.async('nodebuffer')
    bytes += data.length
    if (bytes > MAX_UNZIP_BYTES) {
      await rm(target, { recursive: true, force: true })
      throw new Error('压缩包解开超过 128 MB，已中止')
    }
    await mkdir(dirname(dest), { recursive: true })
    await writeFile(dest, data)
  }
  return target
}

/**
 * 导入一个资源包（zip）或一个目录。
 *
 * `force` = 覆盖全局插件目录里的同名 id；不传时冲突条目会被记进 failed，
 * 让用户自己决定。
 */
export async function importResourcePack(input: {
  workspace: string
  sourcePath: string
  force?: boolean
}): Promise<ResourceImportResult> {
  // 同上：插件与应用都在 `~/.pilot` 下，不需要工作区。
  const workspace = input.workspace ? resolve(input.workspace) : ''
  const source = resolve(String(input.sourcePath ?? '').trim())
  if (!source || !existsSync(source)) throw new Error('请先选择要导入的 zip 或目录')

  const failed: { source: string; error: string }[] = []
  const imported: ImportedResource[] = []
  let tempRoot: string | null = null
  try {
    let scanRoot = source
    const info = await stat(source)
    if (info.isFile()) {
      if (!/\.zip$/i.test(source)) throw new Error('只支持 .zip 资源包')
      tempRoot = await extractArchive(source)
      scanRoot = tempRoot
    }
    const roots = await findEntries(scanRoot)
    if (roots.length === 0) {
      failed.push({
        source: basename(source),
        error: `包里没找到 ${PLUGIN_MANIFEST_FILE}，不是可导入的插件或应用包`,
      })
      return { imported, failed }
    }
    for (const root of roots) {
      const kind: ResourceKind = existsSync(join(root, APP_SPEC_FILE)) ? 'app' : 'plugin'
      try {
        const result = await installPlugin({
          workspace,
          sourceDir: root,
          force: input.force === true,
        })
        imported.push({ kind, id: result.id, dir: result.dir })
      } catch (error) {
        failed.push({
          source: relative(scanRoot, root) || basename(root),
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
    return { imported, failed }
  } finally {
    if (tempRoot) await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined)
  }
}
