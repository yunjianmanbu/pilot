/**
 * 工作区导出包的读与写。
 *
 * `shared/workspace-pack.ts` 定义格式，这里负责真正落盘：用 jszip 生成
 * `.pilotpack.zip`，导入时把包拆回 JSON 与文件。所有条目路径都经过
 * `isSafePackEntryPath` 校验，包里的条目永远不会写到目标目录之外。
 *
 * 密钥在这一层是明文：调用方传进来的 `secrets` 已经是解出来的原文，
 * 导入端拿到的也是原文，由 store 重新用 safeStorage 加密。这个文件不碰
 * safeStorage，也不会把密钥值写进日志。
 */
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import JSZip from 'jszip'
import type {
  MemoryEntry,
  ProfileVersion,
  QuickCommand,
  RunRecord,
  ScheduledTask,
  Session,
} from '../shared/types'
import type { ReflectionReport } from '../shared/reflect'
import type { PersistedSettings } from './store-schema'
import {
  PACK_CHECKPOINTS_DIR,
  PACK_CORE_FILE,
  PACK_FILES_DIR,
  PACK_MANIFEST_FILE,
  PACK_MAX_FILES,
  PACK_MAX_FILE_BYTES,
  PACK_MAX_UNPACKED_BYTES,
  PACK_SESSIONS_DIR,
  PACK_SECRETS_FILE,
  WORKSPACE_PACK_FORMAT,
  WORKSPACE_PACK_VERSION,
  countWorkspaceSecrets,
  emptyWorkspaceSecrets,
  EMPTY_PACK_ESTIMATE,
  estimatePackSize,
  isSafePackEntryPath,
  packExportSecrets,
  packExportSettings,
  parseWorkspacePackManifest,
  sanitizeWorkspaceSecrets,
  scopeIsEmpty,
  workspaceSecretsIsEmpty,
  type PackEstimateEntry,
  type WorkspacePackCounts,
  type WorkspacePackEstimate,
  type WorkspacePackManifest,
  type WorkspacePackProgress,
  type WorkspacePackScope,
  type WorkspaceSecrets,
} from '../shared/workspace-pack'
import { walk } from './personal/tree'

/** 导出端交给打包器的全部内容（已解密、已脱离 store 私有状态）。 */
export interface WorkspacePackSnapshot {
  workspace: {
    memory: MemoryEntry[]
    profiles: ProfileVersion[]
    runs: RunRecord[]
  }
  /** 该工作区的全部会话，`messages` 已加载。 */
  sessions: Session[]
  scheduled: ScheduledTask[]
  settings: {
    settings: PersistedSettings
    quickCommands: QuickCommand[]
    reflectionReports: ReflectionReport[]
  } | null
  secrets: WorkspaceSecrets | null
}

/** manifest 里由打包器补齐之外的静态字段。 */
export type WorkspacePackManifestSeed = Pick<
  WorkspacePackManifest,
  'createdAt' | 'appVersion' | 'platform' | 'workspace' | 'origin'
>

export interface WriteWorkspacePackInput {
  snapshot: WorkspacePackSnapshot
  scope: WorkspacePackScope
  manifest: WorkspacePackManifestSeed
  /** 工作区根目录，`scope.files` 为真时从这里收集文件。 */
  workspacePath: string
  /** 检查点根目录（`<userData>/checkpoints`），`scope.checkpoints` 为真时打包。 */
  checkpointRoot: string
  /** 输出 zip 的绝对路径。 */
  target: string
  onProgress?: (progress: WorkspacePackProgress) => void
}

export interface WriteWorkspacePackResult {
  counts: WorkspacePackCounts
  /** 写进包的 manifest 本身，与文件里的内容逐字一致。 */
  manifest: WorkspacePackManifest
  secretCount: number
  /** 写出后的 zip 字节数。 */
  bytes: number
}

function sessionMeta(session: Session): Record<string, unknown> {
  const { messages: _messages, ...rest } = session
  return rest as unknown as Record<string, unknown>
}

function messagesJsonl(session: Session): string {
  return session.messages.map((message) => JSON.stringify(message)).join('\n')
}

/** 写进 zip 的 JSON 条目：路径与内容在这里定，导出与估算共用。 */
export interface PackJsonEntry {
  path: string
  text: string
}

export interface PackJsonSeed {
  /** 只影响 core 里的 `exportedAt`，估算时可传空串。 */
  createdAt: string
  workspace: { name: string; path: string }
}

/**
 * 生成包里全部 JSON 条目（会话元数据、消息、core、密钥）。
 *
 * 导出和预估大小必须用同一个序列化，否则预估的 JSON 字节与实际写进去的
 * 对不上（缩进、字段顺序任一不同就会偏）。
 */
export function packJsonEntries(
  snapshot: WorkspacePackSnapshot,
  scope: WorkspacePackScope,
  seed: PackJsonSeed,
): PackJsonEntry[] {
  const entries: PackJsonEntry[] = []
  if (scope.sessions) {
    for (const session of snapshot.sessions) {
      entries.push({
        path: `${PACK_SESSIONS_DIR}/${session.id}.json`,
        text: JSON.stringify(sessionMeta(session)),
      })
      entries.push({
        path: `${PACK_SESSIONS_DIR}/${session.id}.messages.jsonl`,
        text: messagesJsonl(session),
      })
    }
  }
  const core: Record<string, unknown> = {
    version: WORKSPACE_PACK_VERSION,
    exportedAt: seed.createdAt,
    workspace: {
      name: seed.workspace.name,
      path: seed.workspace.path,
      memory: snapshot.workspace.memory,
      profiles: snapshot.workspace.profiles,
      runs: snapshot.workspace.runs,
    },
    scheduled: scope.sessions ? snapshot.scheduled : [],
  }
  if (scope.settings && snapshot.settings) {
    // 模型资源（端点、角色、密钥）是本机配置，不进包。
    core['settings'] = packExportSettings(snapshot.settings.settings)
    core['quickCommands'] = snapshot.settings.quickCommands
    core['reflectionReports'] = snapshot.settings.reflectionReports
  }
  entries.push({ path: PACK_CORE_FILE, text: JSON.stringify(core, null, 2) })
  const secrets = scope.secrets
    ? packExportSecrets(snapshot.secrets ?? emptyWorkspaceSecrets())
    : null
  if (secrets && !workspaceSecretsIsEmpty(secrets)) {
    entries.push({ path: PACK_SECRETS_FILE, text: JSON.stringify(secrets) })
  }
  return entries
}

async function listTree(root: string, limit: number): Promise<Array<{ path: string; absolute: string; size: number }>> {
  const out: Array<{ path: string; absolute: string; size: number }> = []
  const visit = async (relative: string): Promise<void> => {
    if (out.length >= limit) return
    const directory = relative ? join(root, ...relative.split('/')) : root
    let entries
    try {
      entries = await readdir(directory, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        await visit(relative ? `${relative}/${entry.name}` : entry.name)
        continue
      }
      if (!entry.isFile()) continue
      const path = relative ? `${relative}/${entry.name}` : entry.name
      try {
        const info = await stat(join(root, ...path.split('/')))
        out.push({ path, absolute: join(root, ...path.split('/')), size: info.size })
      } catch {
        // 被清理线程挪走的文件：跳过即可，不影响其余快照。
      }
      if (out.length >= limit) return
    }
  }
  await visit('')
  return out
}

/**
 * 生成一个导出包。
 *
 * 先扫一遍再写 zip：manifest 里的计数是给用户确认范围用的，写进 zip
 * 之后就无法再改。
 */
export async function writeWorkspacePack(
  input: WriteWorkspacePackInput,
): Promise<WriteWorkspacePackResult> {
  const { snapshot, scope, workspacePath, checkpointRoot, target } = input
  if (scopeIsEmpty(scope)) throw new Error('至少需要勾选一项导出内容')

  let lastProgressAt = 0
  const report = (
    phase: WorkspacePackProgress['phase'],
    message: string,
    current: number,
    total: number,
    force = false,
  ): void => {
    if (!input.onProgress) return
    const now = Date.now()
    if (!force && now - lastProgressAt < 150) return
    lastProgressAt = now
    input.onProgress({ direction: 'export', phase, message, current, total })
  }

  const zip = new JSZip()
  const counts: WorkspacePackCounts = {
    files: 0,
    fileBytes: 0,
    skippedFiles: 0,
    sessions: 0,
    messages: 0,
    todos: 0,
    scheduled: 0,
    checkpoints: 0,
  }

  // ---- 会话（含待办、队列、计划、评审报告）/ 设置 / 密钥 ----
  // 模型资源与模型密钥不随包导出，计数也按剥离后的实际内容算。
  const secrets = scope.secrets
    ? packExportSecrets(snapshot.secrets ?? emptyWorkspaceSecrets())
    : null
  const secretCount = secrets ? countWorkspaceSecrets(secrets) : 0
  report('scan', '正在整理会话与设置…', 0, 0, true)
  if (scope.sessions) {
    for (const session of snapshot.sessions) {
      counts.sessions += 1
      counts.messages += session.messages.length
      counts.todos += session.todos.length
    }
    counts.scheduled = snapshot.scheduled.length
  }
  for (const entry of packJsonEntries(snapshot, scope, input.manifest)) {
    zip.file(entry.path, entry.text)
  }

  // ---- 工作区文件 ----
  if (scope.files) {
    let entries: Awaited<ReturnType<typeof walk>> = []
    try {
      entries = await walk(workspacePath, '', [], false)
    } catch {
      entries = []
    }
    report('files', `正在读取工作区文件（共 ${entries.length} 个）`, 0, entries.length, true)
    for (let fileIndex = 0; fileIndex < entries.length; fileIndex += 1) {
      const entry = entries[fileIndex]!
      if (counts.files >= PACK_MAX_FILES) {
        counts.skippedFiles += 1
        continue
      }
      if (entry.size > PACK_MAX_FILE_BYTES) {
        counts.skippedFiles += 1
        continue
      }
      try {
        zip.file(`${PACK_FILES_DIR}/${entry.path}`, await readFile(entry.absolute))
        counts.files += 1
        counts.fileBytes += entry.size
      } catch {
        counts.skippedFiles += 1
      }
      report(
        'files',
        `正在读取工作区文件 ${fileIndex + 1} / ${entries.length}`,
        fileIndex + 1,
        entries.length,
      )
    }
  }

  // ---- 检查点 ----
  if (scope.checkpoints) {
    report('files', '正在收集检查点…', 0, 0, true)
    for (const file of await listTree(checkpointRoot, PACK_MAX_FILES * 4)) {
      try {
        zip.file(`${PACK_CHECKPOINTS_DIR}/${file.path}`, await readFile(file.absolute))
        counts.checkpoints += 1
      } catch {
        // 单个快照文件读不到不影响其余内容。
      }
    }
  }

  const manifest: WorkspacePackManifest = {
    ...input.manifest,
    format: WORKSPACE_PACK_FORMAT,
    version: WORKSPACE_PACK_VERSION,
    scope,
    counts,
    includesSecrets: Boolean(secrets && !workspaceSecretsIsEmpty(secrets)),
  }
  zip.file(PACK_MANIFEST_FILE, JSON.stringify(manifest, null, 2))

  report('compress', '正在压缩导出包…', 0, 0, true)
  const buffer = await zip.generateAsync({
    type: 'nodebuffer',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
  })
  await mkdir(dirname(target), { recursive: true })
  await writeFile(target, buffer)
  return { counts, manifest, secretCount, bytes: buffer.length }
}

export interface EstimateWorkspacePackInput {
  snapshot: WorkspacePackSnapshot
  scope: WorkspacePackScope
  workspacePath: string
  /** 只用来拼 core 的字段形状，对字节数的影响仅是名字长度。 */
  workspaceName: string
  checkpointRoot: string
}

/**
 * 不写 zip，只扫一遍算「大概多大」。
 *
 * 与 `writeWorkspacePack` 用同一套排除规则、同一个 `packJsonEntries`，所以
 * 挨除的文件、JSON 字段与真实导出一致；只有压缩率是估算值（见
 * `shared/workspace-pack.ts` 的 `PACK_TEXT_RATIO`）。
 *
 * 不读文件内容，只 stat，所以大工作区也能在秒级返回。
 */
export async function estimateWorkspacePack(
  input: EstimateWorkspacePackInput,
): Promise<WorkspacePackEstimate> {
  const { snapshot, scope, workspacePath, checkpointRoot } = input
  if (scopeIsEmpty(scope)) return { ...EMPTY_PACK_ESTIMATE }

  const dataBytes = packJsonEntries(snapshot, scope, {
    createdAt: '',
    workspace: { name: input.workspaceName, path: workspacePath },
  }).reduce((sum, entry) => sum + Buffer.byteLength(entry.text, 'utf8'), 0)

  const files: PackEstimateEntry[] = []
  let skippedFiles = 0
  let truncated = false
  if (scope.files) {
    let walked: Awaited<ReturnType<typeof walk>> = []
    try {
      walked = await walk(workspacePath, '', [], false)
    } catch {
      // 目录不可读时按「没有文件」估，界面仍能给出会话与设置那部分。
      walked = []
    }
    for (const entry of walked) {
      if (files.length >= PACK_MAX_FILES) {
        skippedFiles += 1
        truncated = true
        continue
      }
      if (entry.size > PACK_MAX_FILE_BYTES) {
        skippedFiles += 1
        continue
      }
      files.push({ path: entry.path, size: entry.size })
    }
  }

  const checkpoints: PackEstimateEntry[] = []
  if (scope.checkpoints) {
    try {
      for (const file of await listTree(checkpointRoot, PACK_MAX_FILES * 4)) {
        checkpoints.push({ path: file.path, size: file.size })
      }
    } catch {
      // 没启用过检查点就没有这个目录。
    }
  }

  return estimatePackSize({ files, checkpoints, dataBytes, skippedFiles, truncated })
}

export interface PackSessionPayload {
  /** 包里的会话 id。 */
  id: string
  meta: Record<string, unknown>
  messages: unknown[]
}

export interface ReadWorkspacePackPlan {
  /** 会落地的文件相对路径列表（`workspace/` 之后的部分）。 */
  workspaceFiles: string[]
  /** 会落地的检查点相对路径列表（`checkpoints/` 之后的部分）。 */
  checkpointFiles: string[]
  /** core 里带了可移植设置：导入会覆盖本机同名设置项。 */
  hasSettings: boolean
  /** core 里带了快速指令：导入会替换本机列表。 */
  hasQuickCommands: boolean
}

export interface ReadWorkspacePackOptions {
  /**
   * 包内结构校验通过后立刻回调一次，让调用方能在落盘大量文件前确认
   * 「这个包里有密钥 / 有多大」。
   */
  onManifest?: (manifest: WorkspacePackManifest) => void | Promise<void>
  /** 解析完包内条目、开始落盘前的回调：调用方可据此预检覆盖并确认。 */
  onPlan?: (plan: ReadWorkspacePackPlan) => void | Promise<void>
  /** 解包进度（read / extract 阶段）。 */
  onProgress?: (progress: WorkspacePackProgress) => void
  /** 工作区文件落地回调，`relative` 是 `workspace/` 之后的部分。 */
  writeWorkspaceFile?: (relative: string, data: Buffer) => Promise<void>
  /** 检查点条目落地回调，`relative` 是 `checkpoints/` 之后的部分。 */
  writeCheckpointFile?: (relative: string, data: Buffer) => Promise<void>
}

export interface ReadWorkspacePackResult {
  manifest: WorkspacePackManifest
  core: Record<string, unknown>
  sessions: PackSessionPayload[]
  secrets: WorkspaceSecrets | null
  /** 被跳过的条目：路径不安全、单文件超限或读不出来。 */
  skipped: string[]
  filesWritten: number
  checkpointFilesWritten: number
}

/**
 * 读一个导出包。
 *
 * 先解析 manifest 与 JSON 结构，再逐个落地文件：同一时刻只有一个文件在
 * 内存里，累计解压量超过上限就中止，避免 zip 炸弹写满磁盘。
 */
export async function readWorkspacePack(
  zipPath: string,
  options: ReadWorkspacePackOptions = {},
): Promise<ReadWorkspacePackResult> {
  const buffer = await readFile(zipPath)
  let lastProgressAt = 0
  const report = (
    phase: WorkspacePackProgress['phase'],
    message: string,
    current: number,
    total: number,
    force = false,
  ): void => {
    if (!options.onProgress) return
    const now = Date.now()
    if (!force && now - lastProgressAt < 150) return
    lastProgressAt = now
    options.onProgress({ direction: 'import', phase, message, current, total })
  }
  report('read', '正在读取导出包…', 0, 0, true)
  const zip = await JSZip.loadAsync(buffer)
  const skipped: string[] = []

  const manifestEntry = zip.file(PACK_MANIFEST_FILE)
  if (!manifestEntry) throw new Error('这不是 Pilot 工作区导出包：缺少 manifest.json')
  const manifest = parseWorkspacePackManifest(JSON.parse(await manifestEntry.async('string')))
  if (!manifest) throw new Error('导出包的 manifest 不完整或版本不受支持')
  await options.onManifest?.(manifest)

  const coreEntry = zip.file(PACK_CORE_FILE)
  const core = coreEntry
    ? (JSON.parse(await coreEntry.async('string')) as Record<string, unknown>)
    : {}

  const secretsEntry = zip.file(PACK_SECRETS_FILE)
  const secrets = secretsEntry
    ? sanitizeWorkspaceSecrets(JSON.parse(await secretsEntry.async('string')))
    : null

  const sessionMetaFiles = new Map<string, typeof manifestEntry>()
  const sessionMessageFiles = new Map<string, typeof manifestEntry>()
  const payloadEntries: Array<{ name: string; entry: (typeof manifestEntry) & object }> = []
  for (const entry of Object.values(zip.files)) {
    if (entry.dir) continue
    const name = entry.name
    if (!isSafePackEntryPath(name)) {
      skipped.push(name)
      continue
    }
    if (name.startsWith(`${PACK_SESSIONS_DIR}/`)) {
      const rest = name.slice(PACK_SESSIONS_DIR.length + 1)
      if (rest.endsWith('.messages.jsonl')) {
        sessionMessageFiles.set(rest.slice(0, -'.messages.jsonl'.length), entry)
      } else if (rest.endsWith('.json')) {
        sessionMetaFiles.set(rest.slice(0, -'.json'.length), entry)
      }
      continue
    }
    if (name.startsWith(`${PACK_FILES_DIR}/`) || name.startsWith(`${PACK_CHECKPOINTS_DIR}/`)) {
      payloadEntries.push({ name, entry })
    }
  }

  let unpacked = 0
  let filesWritten = 0
  let checkpointFilesWritten = 0
  const workspaceFiles: string[] = []
  const checkpointFiles: string[] = []
  for (const { name } of payloadEntries) {
    if (name.startsWith(`${PACK_FILES_DIR}/`)) {
      workspaceFiles.push(name.slice(PACK_FILES_DIR.length + 1))
    } else if (name.startsWith(`${PACK_CHECKPOINTS_DIR}/`)) {
      checkpointFiles.push(name.slice(PACK_CHECKPOINTS_DIR.length + 1))
    }
  }
  await options.onPlan?.({
    workspaceFiles,
    checkpointFiles,
    hasSettings: Boolean(core['settings'] && typeof core['settings'] === 'object'),
    hasQuickCommands: Array.isArray(core['quickCommands']),
  })
  report('extract', `正在解包 ${payloadEntries.length} 个文件…`, 0, payloadEntries.length, true)
  let entryIndex = 0
  for (const { name, entry } of payloadEntries) {
    entryIndex += 1
    const data = await entry.async('nodebuffer')
    unpacked += data.length
    if (unpacked > PACK_MAX_UNPACKED_BYTES) {
      throw new Error('导出包解压后超过 2 GiB，已中止导入')
    }
    if (data.length > PACK_MAX_FILE_BYTES) {
      skipped.push(name)
      report('extract', `正在解包 ${entryIndex} / ${payloadEntries.length}`, entryIndex, payloadEntries.length)
      continue
    }
    if (name.startsWith(`${PACK_FILES_DIR}/`)) {
      if (options.writeWorkspaceFile) {
        await options.writeWorkspaceFile(name.slice(PACK_FILES_DIR.length + 1), data)
        filesWritten += 1
      }
      report('extract', `正在解包 ${entryIndex} / ${payloadEntries.length}`, entryIndex, payloadEntries.length)
      continue
    }
    if (!options.writeCheckpointFile) {
      report('extract', `正在解包 ${entryIndex} / ${payloadEntries.length}`, entryIndex, payloadEntries.length)
      continue
    }
    await options.writeCheckpointFile(name.slice(PACK_CHECKPOINTS_DIR.length + 1), data)
    checkpointFilesWritten += 1
    report('extract', `正在解包 ${entryIndex} / ${payloadEntries.length}`, entryIndex, payloadEntries.length)
  }

  const sessions: PackSessionPayload[] = []
  for (const [id, metaEntry] of sessionMetaFiles) {
    let meta: Record<string, unknown>
    try {
      meta = JSON.parse(await metaEntry.async('string')) as Record<string, unknown>
    } catch {
      skipped.push(`${PACK_SESSIONS_DIR}/${id}.json`)
      continue
    }
    const messages: unknown[] = []
    const messageEntry = sessionMessageFiles.get(id)
    if (messageEntry) {
      const text = await messageEntry.async('string')
      for (const line of text.split('\n')) {
        const trimmed = line.trim()
        if (!trimmed) continue
        try {
          messages.push(JSON.parse(trimmed))
        } catch {
          // 损坏的一行跳过，其余消息仍然可用。
        }
      }
    }
    sessions.push({ id, meta, messages })
  }

  return { manifest, core, sessions, secrets, skipped, filesWritten, checkpointFilesWritten }
}
