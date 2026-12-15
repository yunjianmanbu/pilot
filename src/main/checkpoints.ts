import { constants, watch, type Dirent, type FSWatcher } from 'node:fs'
import { AsyncLocalStorage } from 'node:async_hooks'
import {
  copyFile,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'
import { setImmediate as yieldEventLoop } from 'node:timers/promises'
import type {
  Checkpoint,
  CheckpointPreview,
  CheckpointRestoreMode,
  CheckpointRestoreResult,
  CheckpointScope,
  CheckpointTrigger,
  SnapshotDirHint,
} from '../shared/types'
import {
  ephemeralDirSegment,
  isEphemeralDirName,
  looksEphemeralDirPath,
  matchesCheckpointIgnore,
  normalizeCheckpointIgnore,
} from '../shared/checkpoint-ignore'
import { appState } from './app-state'
import { writeSnapshotFile } from './snapshot-write'
import { resolveForWrite, SKIP_DIRS } from './workspace'
import type { Store } from './store'

/**
 * Checkpoints are stored as content-addressed blobs:
 *
 *   checkpoints/blobs/<sha256[0:2]>/<sha256>       immutable file content
 *   checkpoints/<sessionId>/<checkpointId>/meta.json
 *   checkpoints/<sessionId>/<checkpointId>/manifest.json
 *   checkpoints/trash/<batch>/<sessionId>/<rel>    files moved out of the workspace
 *
 * A snapshot only writes files whose content is new; unchanged files are
 * shared with every earlier snapshot. Manifests keep `{ path, size, sha256 }`
 * and resolve their content through the blob hash. Version-1 snapshots keep
 * their own `files/` directory and are still readable and restorable.
 *
 * Disk usage is bounded two ways: per-session retention (existing) and a
 * global `checkpointMaxBytes` budget. Maintenance sweeps unreferenced blobs
 * and evicts the oldest snapshots, always keeping the newest one per session
 * and each session's pinned baseline.
 *
 * A restore or per-file revert moves displaced files to `checkpoints/trash`,
 * which lives outside every snapshot directory: retention and the global
 * budget must never delete the only copy of a user file. Trash is swept on its
 * own budget instead (see `sweepTrash`).
 */

const MAX_FILE_BYTES = 20 * 1024 * 1024
const MAX_TOTAL_BYTES = 250 * 1024 * 1024
const META_FILE = 'meta.json'
const MANIFEST_FILE = 'manifest.json'
const BLOBS_DIR = 'blobs'
const BLOB_TEMP_DIR = '.tmp'
const INDEX_DIR = '.workspace-index'
const INDEX_VERSION = 1
const MIN_RETENTION = 5
// Files a restore or a per-file revert moved out of the workspace live in their
// own tree: `checkpoints/trash/<batch>/<sessionId>/<rel>`.
//
// It deliberately sits *outside* the per-session snapshot directories, so
// retention (`prune`), the global budget (`enforceGlobalCap`) and blob sweeping
// can never delete a user file that a revert put there. It has its own budget.
const TRASH_DIR = 'trash'
const TRASH_MAX_AGE_MS = 14 * 24 * 60 * 60_000
const TRASH_MAX_BYTES = 512 * 1024 * 1024
const TRASH_SWEEP_INTERVAL_MS = 24 * 60 * 60_000
const MAINTENANCE_STATE_FILE = '.maintenance.json'
const MAINTENANCE_STATE_VERSION = 1
// A full audit corrects the incremental byte counter and collects blobs that
// became unreferenced. It is deliberately rare: cap pressure handles the normal
// case without any directory walk.
const MAINTENANCE_AUDIT_INTERVAL_MS = 7 * 24 * 60 * 60_000
// Maintenance walks tens of thousands of blob files on large stores. Yield
// regularly so the main process can still paint and answer IPC while it runs.
const YIELD_EVERY = 256
// A full walk is still needed periodically in case the recursive watcher drops
// an event. Between full walks, changed paths reported by the watcher drive the
// snapshot, so a shell command on a large repository costs a few stats instead
// of a walk over every file.
const FULL_SCAN_MAX_AGE_MS = 5 * 60_000
const FULL_SCAN_EVERY = 20
/**
 * 全量走查间隔的自适应上界。固定 5 分钟对大仓库是个陷阱：走查本身 8 秒，
 * 而这 5 分钟里可能只来了三次 shell 快照，等于每次快照都白付一遍走查。
 */
const FULL_SCAN_MAX_AGE_CEILING_MS = 30 * 60_000
/**
 * 两次全量走查之间允许的间隔：按上次实测耗时放大 200 倍，再夹到
 * [5 分钟, 30 分钟]。250ms 以下的小仓库仍是 5 分钟；8 秒的大仓库变成
 * 30 分钟——走查很贵时，宁可多信任一次 watcher，也不每五分钟重走一遍。
 */
export function fullScanMaxAgeMs(lastFullScanMs: number): number {
  const measured = Number.isFinite(lastFullScanMs) ? Math.max(0, lastFullScanMs) : 0
  return Math.min(FULL_SCAN_MAX_AGE_CEILING_MS, Math.max(FULL_SCAN_MAX_AGE_MS, measured * 200))
}
// A walk that already costs more than this is worth replacing with the dirty
// set even when the workspace holds fewer files than `fastPathMinFiles`: the
// threshold is a guess, the measurement is not.
const FULL_SCAN_COST_MS = 250
const WATCH_DIRTY_LIMIT = 5_000
// The recursive watcher can die on its own (Windows buffer overflow, network
// volume, a directory removed under it). Retry it on a bounded schedule
// instead of falling back to a full walk for the rest of the session.
const WATCH_RETRY_BASE_MS = 15_000
const WATCH_RETRY_MAX_DELAY_MS = 10 * 60_000
const WATCH_RETRY_WINDOW_MS = 60 * 60_000
const WATCH_RETRY_BUDGET = 12
// A watcher that worked for this long and then died is treated as a new
// incident (immediate retry, fresh budget). Anything shorter is a flap: the
// retry counter keeps accumulating so a broken filesystem cannot turn into an
// attach-per-snapshot loop.
const WATCH_HEALTHY_MS = 5 * 60_000
const IGNORE_PATTERN_LIMIT = 200
const DIR_CONCURRENCY = 16
const STAT_CONCURRENCY = 32
/**
 * How many files a full walk stats per round before it re-checks the fill
 * budget. Large enough to keep the stat queue saturated, small enough that the
 * first snapshot stops within a few megabytes of the byte cap.
 */
const STAT_BATCH = 512
/**
 * Hashing a cold snapshot is dominated by per-file latency (open, copy, read,
 * rename), not by bandwidth: 2495 files / 27 MB took 20 s at 4-way, i.e. ~8 ms
 * per file. `mapLimit` walks the manifest with this many files in flight, so
 * raising it shortens the cold path without changing a single byte of the
 * result — the same files, the same hashes, just more of them at once.
 */
const HASH_CONCURRENCY = 16
const BLOB_CHECK_CONCURRENCY = 32
// Binary/media files would consume the 250 MB budget without giving the model
// anything to read on rollback. Skipping them keeps the snapshot focused on
// source and documents; the checkpoint stays `complete` because the exclusion
// is intentional.
const SNAPSHOT_SKIP_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.ico', '.bmp', '.tif', '.tiff',
  '.mp3', '.wav', '.flac', '.ogg', '.m4a', '.aac', '.mp4', '.mov', '.avi', '.mkv', '.webm',
  '.zip', '.7z', '.rar', '.gz', '.tgz', '.bz2', '.xz', '.tar',
  '.exe', '.dll', '.so', '.dylib', '.bin', '.dat', '.db', '.sqlite', '.sqlite3', '.mdb',
  '.woff', '.woff2', '.ttf', '.otf', '.eot', '.jar', '.class', '.pyc', '.node', '.wasm',
  '.iso', '.dmg', '.msi', '.apk', '.ipa', '.aab', '.psd', '.ai', '.sketch', '.fig',
])
/**
 * What a snapshot spends its byte budget on first. The budget is per snapshot
 * and first-come-first-served, so a 500 MB `release/` tree reached in path
 * order pushes `src/` out of the snapshot and the rollback then restores
 * everything nobody wants. Source and configuration come first because
 * restoring the code but losing `package.json` is worse than not restoring.
 */
const SNAPSHOT_SOURCE_EXTENSIONS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts', '.vue', '.svelte',
  '.astro', '.html', '.htm', '.css', '.scss', '.sass', '.less', '.styl',
  '.py', '.pyi', '.go', '.rs', '.java', '.kt', '.kts', '.scala', '.groovy',
  '.c', '.h', '.cc', '.cpp', '.cxx', '.hpp', '.hxx', '.cs', '.fs', '.vb',
  '.rb', '.php', '.pl', '.lua', '.dart', '.swift', '.m', '.mm', '.r', '.jl',
  '.ex', '.exs', '.erl', '.hs', '.ml', '.clj', '.sol', '.zig', '.nim',
  '.sh', '.bash', '.zsh', '.fish', '.ps1', '.psm1', '.bat', '.cmd',
  '.sql', '.graphql', '.gql', '.proto', '.thrift',
  '.json', '.jsonc', '.json5', '.yml', '.yaml', '.toml', '.ini', '.cfg', '.conf',
  '.properties', '.env', '.xml', '.xsd', '.plist', '.gradle', '.cmake', '.mk',
  '.lock',
])
const SNAPSHOT_DOC_EXTENSIONS = new Set(['.md', '.mdx', '.txt', '.rst', '.adoc', '.asciidoc', '.tex', '.org'])
/** Extension-less build and repository files that still belong to the code. */
const SNAPSHOT_SOURCE_NAMES = new Set([
  'makefile', 'dockerfile', 'procfile', 'jenkinsfile', 'vagrantfile', 'gemfile', 'rakefile',
  'cmakelists.txt', 'license', 'licence', 'notice', 'copying', 'authors', 'readme', 'changelog',
  '.gitignore', '.gitattributes', '.gitmodules', '.npmrc', '.nvmrc', '.dockerignore',
  '.editorconfig', '.prettierrc', '.prettierignore', '.eslintrc', '.eslintignore',
])
/**
 * A directory is only worth mentioning when leaving it out costs the user
 * something a rollback would miss. Below these thresholds the hint would fire
 * on every snapshot and become noise.
 */
const OMITTED_DIR_HINT_BYTES = 8 * 1024 * 1024
const OMITTED_DIR_HINT_FILES = 200
const OMITTED_DIR_HINT_LIMIT = 6
/**
 * How long the read-only preview may walk a workspace. It runs right after a
 * workspace is opened, so it must never be the reason the window feels stuck;
 * a deeper tree simply reports `truncated`.
 */
const PREVIEW_BUDGET_MS = 6_000
// The settings UI enforces 512 MB–20 GB; the service only rejects nonsense so
// tests and future callers can drive the budget directly.
const MIN_GLOBAL_BYTES = 1
const MAX_GLOBAL_BYTES = 20 * 1024 * 1024 * 1024
const DEFAULT_GLOBAL_BYTES = 2 * 1024 * 1024 * 1024
const MAINTENANCE_INTERVAL_MS = 5 * 60_000
/**
 * How long an identical shell snapshot stays reusable. Long enough to collapse
 * a burst of commands from one run, short enough that "before this command"
 * still means something for a follow-up task minutes later.
 */
const CHECKPOINT_SHELL_REUSE_MS = 10 * 60_000
/**
 * Eviction rounds per pass. Every round re-reads every snapshot manifest, so
 * a store whose remaining snapshots share blobs (logical `bytes` says it freed
 * space, the blob store says it did not) would otherwise grind through all 100
 * rounds, re-parsing hundreds of megabytes each time.
 */
const MAINTENANCE_MAX_ROUNDS = 4
/** A round that frees less than this is not making progress; stop. */
const MIN_EVICT_PROGRESS_BYTES = 1024 * 1024
/**
 * After a maintenance pass ends over budget because the protected snapshots
 * pin shared blobs, another full scan is pointless until the store grows or
 * the weekly audit is due. Without this the estimate stays over the cap and
 * every snapshot (and every launch) kicks off another multi-minute scan.
 */
const OVER_BUDGET_RETRY_MS = 6 * 60 * 60_000
const OVER_BUDGET_GROWTH = 1.1

interface ManifestEntry {
  path: string
  size: number
  sha256: string
}

interface IndexEntry {
  size: number
  mtimeMs: number
  sha256: string
}

interface WorkspaceState {
  index: Map<string, IndexEntry>
  loaded: boolean
  dirty: Set<string>
  watcher: FSWatcher | null
  watchHealthy: boolean
  /** Files the last full scan would snapshot, i.e. after every ignore rule. */
  snapshottable: number
  /** What the last full walk cost, used to decide whether the fast path pays. */
  lastScanMs: number
  /**
   * Cost of the last full walk as well, but read for another question:
   * `lastScanMs` asks "is the fast path cheaper?", this one asks "how far
   * apart may two full walks be?" (see `fullScanMaxAgeMs`).
   */
  lastFullScanMs: number
  lastFullScanAt: number
  snapshotsSinceFullScan: number
  /** Patterns in effect last time this workspace was scanned. */
  ignore: string[]
  /** Watcher self-heal bookkeeping: attempts inside the current window. */
  watchAttempts: number
  watchRetryAt: number
  watchWindowStart: number
  watchAttachedAt: number
  /**
   * Why the watcher is not trusted, for `PILOT_CHECKPOINT_TRACE` only: the
   * difference between "no watcher here" and "the event queue overflowed once"
   * is the difference between a permanent 17 s walk per snapshot and a one-off.
   */
  watchFailReason: string
  /**
   * The watcher dropped events (queue overflow), so the dirty list understates
   * what changed. The next snapshot must walk the whole tree once; the watcher
   * itself stays attached, because throwing it away turns a single overflow
   * into a full walk before every command for the rest of the session.
   */
  dirtyOverflow: boolean
  /** The last full walk hit the size budget or failed to read a file. */
  lastIncomplete: boolean
  /**
   * Directories a tool created that look generated (`build-output`, `run-tmp`)
   * and are therefore kept out of snapshots for this session. Built-in names
   * do not land here: they are ignored unconditionally.
   */
  autoIgnore: string[]
}

export interface CheckpointServiceOptions {
  /** Watch the workspace so repeated snapshots skip the full tree walk. */
  watch?: boolean
  /** Workspaces with fewer files are small enough that a walk is cheap. */
  fastPathMinFiles?: number
  /**
   * Turn snapshots off entirely for this engine.
   *
   * A product that is not aimed at source code (Dream is an everyday assistant:
   * documents, spreadsheets, notes) has no use for a pre-run workspace snapshot,
   * and on a folder full of media it is the most expensive thing the app does.
   * Fully off means off: no walk, no blob, no watcher — and the leftover store is
   * swept once so an install that used to snapshot gets its disk back.
   *
   * Absent means on, so every existing host keeps its current behaviour.
   */
  enabled?: boolean
}

/** Run `worker` over `items` with at most `limit` in flight. */
async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length)
  let next = 0
  const runners = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    for (;;) {
      const index = next
      next += 1
      if (index >= items.length) return
      const item = items[index]
      if (item === undefined) return
      results[index] = await worker(item, index)
    }
  })
  await Promise.all(runners)
  return results
}

function hasSkippedExtension(rel: string): boolean {
  return SNAPSHOT_SKIP_EXTENSIONS.has(extname(rel).toLowerCase())
}

/**
 * Snapshot priority of a file: 0 source/config, 1 docs, 2 other, 3 media and
 * binaries (which are skipped anyway). Lower wins the remaining budget.
 */
function snapshotRank(rel: string): number {
  const base = rel.slice(rel.lastIndexOf('/') + 1).toLowerCase()
  if (SNAPSHOT_SOURCE_NAMES.has(base)) return 0
  const ext = extname(base)
  if (SNAPSHOT_SOURCE_EXTENSIONS.has(ext)) return 0
  if (SNAPSHOT_DOC_EXTENSIONS.has(ext)) return 1
  if (SNAPSHOT_SKIP_EXTENSIONS.has(ext)) return 3
  return 2
}

/** `code` scope keeps source, docs and config only. */
function isCodeScopePath(rel: string): boolean {
  return snapshotRank(rel) <= 1
}

/**
 * Turn "these files did not make it into the snapshot" into "these directories
 * are not covered", which is what the panel can actually offer an action for.
 *
 * A directory qualifies only when *every* file under it was left out: a partial
 * coverage hint would suggest ignoring a directory whose source files are
 * already in the snapshot. When nested directories qualify, only the shallowest
 * one is kept, because ignoring the parent covers the children.
 */
function omittedDirectoryHints(
  all: Map<string, number>,
  missing: Map<string, number>,
): SnapshotDirHint[] {
  if (missing.size === 0) return []
  const total = new Map<string, { files: number; bytes: number }>()
  const left = new Map<string, { files: number; bytes: number }>()
  const accumulate = (
    target: Map<string, { files: number; bytes: number }>,
    rel: string,
    size: number,
  ): void => {
    const segments = rel.split('/')
    // Root-level files have no directory to offer, so they never become hints.
    for (let depth = 1; depth < segments.length; depth += 1) {
      const dir = segments.slice(0, depth).join('/')
      const entry = target.get(dir)
      if (entry) {
        entry.files += 1
        entry.bytes += size
      } else {
        target.set(dir, { files: 1, bytes: size })
      }
    }
  }
  for (const [rel, size] of all) accumulate(total, rel, size)
  for (const [rel, size] of missing) accumulate(left, rel, size)

  const candidates: SnapshotDirHint[] = []
  for (const [dir, part] of left) {
    const whole = total.get(dir)
    if (!whole || whole.files !== part.files) continue
    if (part.bytes < OMITTED_DIR_HINT_BYTES && part.files < OMITTED_DIR_HINT_FILES) continue
    candidates.push({ path: dir, files: part.files, bytes: part.bytes })
  }
  candidates.sort((l, r) => r.bytes - l.bytes || l.path.localeCompare(r.path))

  const kept: SnapshotDirHint[] = []
  for (const hint of candidates) {
    if (kept.some((parent) => hint.path.startsWith(`${parent.path}/`))) continue
    kept.push(hint)
    if (kept.length >= OMITTED_DIR_HINT_LIMIT) break
  }
  return kept
}

function clampPreviewBudget(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return PREVIEW_BUDGET_MS
  return Math.min(Math.max(Math.round(value), 500), 60_000)
}

/**
 * 阶段耗时诊断开关。快照卡在“第一个工具之前”时，唯一能回答问题的是
 * 「这次快照到底把时间花在 walk、blob 校验、hash 还是写盘上」。默认关闭，
 * 打开只多几行 stderr，不改变任何分支。
 */
function checkpointTraceEnabled(): boolean {
  return process.env['PILOT_CHECKPOINT_TRACE'] === '1'
}

function isIgnoredPath(rel: string, ignore?: readonly string[]): boolean {
  const segments = rel.split('/')
  // Scratch and generated names are excluded whether or not the user
  // configured anything: a build tree must never join the walk.
  if (ephemeralDirSegment(rel) !== null) return true
  if (segments.includes('.pilot-checkpoints')) return true
  for (const segment of segments) {
    if (SKIP_DIRS.has(segment)) return true
  }
  return ignore !== undefined && matchesCheckpointIgnore(rel, ignore)
}

/** Normalized label for a snapshot; shared by the reuse fast path. */
function checkpointLabel(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim().slice(0, 120) || '快照'
}

function workspaceIndexKey(workspacePath: string): string {
  return createHash('sha256').update(comparePath(resolve(workspacePath))).digest('hex')
}

interface CheckpointMeta extends Checkpoint {
  version: 1 | 2
  /**
   * Digest of the manifest contents. Lets a shell-triggered snapshot notice
   * that the workspace is byte-identical to the previous snapshot and reuse it
   * instead of writing a duplicate directory with the same tree.
   */
  manifestDigest?: string
}

interface CheckpointRef {
  sessionId: string
  dir: string
  meta: CheckpointMeta
}

interface ScanResult {
  refs: CheckpointRef[]
  hashes: Set<string>
  /** Bytes held by legacy version-1 `files/` directories. */
  legacyBytes: number
}

/**
 * Persisted between launches so startup does not have to walk the blob store to
 * decide whether maintenance is needed. `blobBytes` is incremented when a new
 * blob is written and corrected by a full scan; the audit interval bounds any
 * drift (a crash between a blob write and the state save).
 */
interface MaintenanceState {
  version: typeof MAINTENANCE_STATE_VERSION
  blobBytes: number
  legacyBytes: number
  lastMaintenanceAt: number
  lastAuditAt: number
  lastTrashSweepAt: number
  /**
   * Set when a pass finished still over budget (only possible when the newest
   * snapshot of every session, which is never evicted, pins the blobs). The
   * next automatic attempt waits for `OVER_BUDGET_RETRY_MS` unless the estimate
   * has grown materially.
   */
  overBudgetAt?: number
  overBudgetBytes?: number
}

type MetaState =
  | { state: 'ok'; meta: CheckpointMeta }
  | { state: 'missing' }
  | { state: 'invalid' }

function now(): string {
  return new Date().toISOString()
}

function normalizeRel(value: string): string {
  return value.split('\\').join('/')
}

function safeSessionDir(sessionId: string): string {
  if (!/^[A-Za-z0-9_-]{1,120}$/.test(sessionId)) throw new Error('Invalid session id')
  return sessionId
}

function safeCheckpointDir(id: string): string {
  if (!/^[A-Za-z0-9-]{1,120}$/.test(id)) throw new Error('Invalid checkpoint id')
  return id
}

function safeRelative(rel: string): boolean {
  if (!rel || isAbsolute(rel) || rel.includes('\0')) return false
  const normalized = normalizeRel(rel)
  if (normalized === '..' || normalized.startsWith('../')) return false
  if (normalized.split('/').includes('..')) return false
  return true
}

function comparePath(value: string): string {
  return process.platform === 'win32' ? value.toLowerCase() : value
}

function isSha256(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function refKey(ref: CheckpointRef): string {
  return `${ref.sessionId}/${ref.meta.id}`
}

/** Thrown inside a scan when a snapshot is waiting for the store-wide gate. */
class MaintenanceDeferred extends Error {}

function clampGlobalBytes(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_GLOBAL_BYTES
  return Math.round(Math.max(MIN_GLOBAL_BYTES, Math.min(MAX_GLOBAL_BYTES, value)))
}

async function hashFile(path: string): Promise<string> {
  const hash = createHash('sha256')
  hash.update(await readFile(path))
  return hash.digest('hex')
}

async function moveFile(source: string, target: string): Promise<void> {
  await mkdir(dirname(target), { recursive: true })
  try {
    await rename(source, target)
  } catch {
    await copyFile(source, target)
    await rm(source, { force: true })
  }
}

export class CheckpointService {
  private readonly root: string
  /**
   * Serialization is per workspace, not global.
   *
   * Its original form was one promise chain for the whole service, so three
   * concurrent runs put every snapshot of every workspace behind each other:
   * the third run's `beforeShell` snapshot waited for two unrelated trees to be
   * walked, and that wait landed in its checkpoint timing. Snapshots of two
   * workspaces share nothing but the blob store, whose writes are
   * content-addressed (`<hash>.tmp` + rename) and therefore safe to interleave.
   *
   * `undefined` means store-wide work (maintenance, blob sweeps): it is gated
   * on the global chain and additionally waits for whatever is already
   * executing, because a sweep must never delete a blob another workspace is
   * about to reference.
   */
  private storeChain: Promise<unknown> = Promise.resolve()
  private readonly chains = new Map<string, Promise<unknown>>()
  /** Tokens of tasks that passed the gate and are executing right now. */
  private readonly running = new Set<Promise<void>>()
  // Tracks the async context of the task currently holding a lock, so a nested
  // call (a restore creating its safety snapshot) runs inline instead of
  // queueing behind itself, while an unrelated concurrent caller still waits.
  private readonly lockContext = new AsyncLocalStorage<true>()
  /** Keyed tasks waiting for the store-wide chain; a scan yields to them. */
  private pendingSnapshotWaiters = 0
  private lastMaintenance = 0
  private maintenanceState: MaintenanceState | null = null
  private maintenanceStatePromise: Promise<MaintenanceState | null> | null = null
  private maintenanceStateDirty = false
  // A blob can be written twice concurrently for the same content (two files
  // with identical bytes in one snapshot). Count it once; a full scan clears
  // this set so a blob deleted and later recreated is counted again.
  private readonly countedBlobs = new Set<string>()
  private readonly workspaces = new Map<string, WorkspaceState>()
  private readonly watchEnabled: boolean
  private readonly fastPathMinFiles: number

  constructor(
    baseDir: string,
    private readonly store: Store,
    options: CheckpointServiceOptions = {},
  ) {
    this.root = join(baseDir, 'checkpoints')
    this.watchEnabled = options.watch !== false
    this.fastPathMinFiles = Math.max(0, Math.round(options.fastPathMinFiles ?? 2_000))
  }

  /** Stop workspace watchers; safe to call more than once. */
  dispose(): void {
    for (const state of this.workspaces.values()) {
      state.watcher?.close()
      state.watcher = null
    }
    this.workspaces.clear()
    this.knownBlobs.clear()
  }

  /**
   * Serialize store mutations for one `key` (a workspace path), or for the
   * whole store when `key` is omitted. A task that already holds a lock may
   * call `exclusive` again (a restore creates a safety snapshot), in which case
   * the nested work runs inline instead of queueing behind itself.
   */
  private exclusive<T>(
    task: () => Promise<T>,
    key?: string,
    options?: { givesWay?: boolean },
  ): Promise<T> {
    if (this.lockContext.getStore()) return task()
    const gate = this.storeChain
    const chainKey = key ?? ''
    const previous = this.chains.get(chainKey)
    let release: () => void = () => undefined
    // Resolves when this task finishes, so a store-wide task can wait for it.
    const token = new Promise<void>((resolve) => {
      release = resolve
    })
    // Keyed work is a run the user is watching (a snapshot, a restore, a file
    // revert) queued for its workspace; it counts as a waiter so a maintenance
    // scan gives way instead of holding the store-wide gate for a full walk.
    const counts = key !== undefined
    const run = (async () => {
      if (counts) this.pendingSnapshotWaiters += 1
      try {
        if (previous) await previous.catch(() => undefined)
        await gate.catch(() => undefined)
      } finally {
        if (counts) this.pendingSnapshotWaiters -= 1
      }
      try {
        // A sweep must not overlap a snapshot that is already writing blobs.
        // `givesWay` only changes what happens when such a snapshot is also
        // queued behind us: wait for the running ones, but abort instead of
        // holding the gate for them.
        if (key === undefined) await this.drainRunning(options?.givesWay === true)
        this.running.add(token)
        return await this.lockContext.run(true, task)
      } finally {
        this.running.delete(token)
        release()
      }
    })()
    const tail = run.catch(() => undefined)
    this.chains.set(chainKey, tail)
    void tail.finally(() => {
      if (this.chains.get(chainKey) === tail) this.chains.delete(chainKey)
    })
    if (key === undefined) this.storeChain = tail
    return run
  }

  /**
   * Wait for every task that is already executing to settle.
   *
   * With `givesWay`, a task waiting for the store-wide gate is a run the user is
   * watching start, so the pass aborts instead of holding the gate until every
   * running snapshot finishes. The persisted state stays untouched, so the next
   * idle moment retries. Store work the user is waiting on (a snapshot, a
   * restore) never gives way: deferring it would fail the very operation the
   * waiters are queued for.
   */
  private async drainRunning(givesWay = false): Promise<void> {
    for (;;) {
      if (givesWay && this.pendingSnapshotWaiters > 0) throw new MaintenanceDeferred()
      const tokens = [...this.running]
      if (tokens.length === 0) return
      await Promise.allSettled(tokens)
    }
  }

  /**
   * Keep a directory a tool just created out of the next snapshot.
   *
   * Without this a `write_file` into `build-output/` adds that whole tree to
   * every later walk. Registering the path at creation time costs one string;
   * discovering it on the next snapshot costs a walk over the new files.
   *
   * Returns the workspace-relative directory when it was newly excluded.
   */
  noteEphemeralDir(workspacePath: string, relDir: string): string | null {
    const rel = normalizeRel(relDir).replace(/^\/+|\/+$/g, '')
    if (!rel || !safeRelative(rel)) return null
    if (!looksEphemeralDirPath(rel)) return null
    const state = this.stateFor(workspacePath)
    // A built-in name or a settings pattern already covers it: that decision
    // belongs to the setting, and the next snapshot drops the entry by itself.
    if (isIgnoredPath(rel, state.ignore)) return null
    if (state.autoIgnore.includes(rel)) return null
    state.autoIgnore.push(rel)
    // The cached index still lists that tree; one walk is what removes it, and
    // it runs on the next snapshot instead of on every snapshot after.
    state.lastFullScanAt = 0
    state.snapshotsSinceFullScan = 0
    // Persist the decision with the index when it is already loaded; otherwise
    // the snapshot that follows this write saves it.
    if (state.loaded) void this.saveIndex(workspacePath, state)
    return rel
  }

  /** Root of the revert/restore trash; independent from the snapshot tree. */
  private get trashRoot(): string {
    return join(this.root, TRASH_DIR)
  }

  /**
   * Open one trash batch for a single revert/restore. The batch name sorts by
   * time and carries a random suffix so two operations in the same millisecond
   * cannot overwrite each other's backups.
   *
   * Created lazily: an operation that replaces nothing must not leave an empty
   * batch behind for the sweeper to keep forever.
   */
  private trashOpener(sessionId: string): () => Promise<string> {
    let created: Promise<string> | null = null
    return () => {
      created ??= (async () => {
        const dir = join(
          this.trashRoot,
          `${Date.now()}-${randomUUID().slice(0, 8)}`,
          safeSessionDir(sessionId),
        )
        await mkdir(dir, { recursive: true })
        return dir
      })()
      return created
    }
  }

  /** Keep a copy of a workspace file that is about to be overwritten. */
  private async trashCopy(trashDir: string, rel: string, source: string): Promise<void> {
    const target = join(trashDir, rel)
    await mkdir(dirname(target), { recursive: true })
    await copyFile(source, target)
  }

  /**
   * 用一个快照 blob 盖回工作区文件。回退会写用户的原始文件，不能假定它们可写。
   * 只读属性与占用报错的处理见 `snapshot-write.ts`。
   */
  private async overwriteFromSnapshot(source: string, target: string, rel: string): Promise<void> {
    await writeSnapshotFile(source, target, rel)
  }

  private async measureTree(dir: string): Promise<number> {
    let total = 0
    let entries: Dirent[]
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return 0
    }
    for (const entry of entries) {
      const child = join(dir, entry.name)
      if (entry.isDirectory()) {
        total += await this.measureTree(child)
        continue
      }
      if (!entry.isFile()) continue
      const info = await stat(child).catch(() => null)
      if (info) total += info.size
    }
    return total
  }

  /**
   * Trim the trash on its own budget. Reverted files must outlive checkpoint
   * eviction, but not forever: the newest batch is always kept.
   */
  private async sweepTrash(): Promise<void> {
    let entries: Dirent[]
    try {
      entries = await readdir(this.trashRoot, { withFileTypes: true })
    } catch {
      return
    }
    const batches = entries
      .filter((entry) => entry.isDirectory() && /^\d{13}(-[0-9a-f]{8})?$/.test(entry.name))
      .map((entry) => entry.name)
      .sort((left, right) => right.localeCompare(left))
    const cutoff = Date.now() - TRASH_MAX_AGE_MS
    let kept = 0
    for (let index = 0; index < batches.length; index += 1) {
      const name = batches[index] as string
      const dir = join(this.trashRoot, name)
      const bytes = await this.measureTree(dir)
      // `index === 0` is the newest batch and is never dropped.
      const expired = Number(name.slice(0, 13)) < cutoff
      const overBudget = index > 0 && kept + bytes > TRASH_MAX_BYTES
      if (index > 0 && (expired || overBudget)) {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined)
        continue
      }
      kept += bytes
    }
  }

  /**
   * Last snapshot written per session. Lets a repeated shell command reuse a
   * byte-identical snapshot without scanning the session directory.
   */
  private readonly recentShellSnapshot = new Map<string, CheckpointMeta>()

  private async isFirstSnapshot(sessionId: string): Promise<boolean> {
    try {
      const entries = await readdir(this.sessionRoot(sessionId))
      return entries.length === 0
    } catch {
      return true
    }
  }

  /** Flag an existing snapshot as the session baseline (legacy sessions). */
  private async markBaseline(sessionId: string, checkpointId: string): Promise<void> {
    const meta = await this.readMeta(sessionId, checkpointId)
    if (!meta || meta.baseline) return
    await writeFile(
      join(this.checkpointRoot(sessionId, checkpointId), META_FILE),
      JSON.stringify({ ...meta, baseline: true }),
      { encoding: 'utf8', mode: 0o600 },
    ).catch(() => undefined)
  }

  private sessionRoot(sessionId: string): string {
    return join(this.root, safeSessionDir(sessionId))
  }

  private checkpointRoot(sessionId: string, checkpointId: string): string {
    return join(this.sessionRoot(sessionId), safeCheckpointDir(checkpointId))
  }

  private get blobsRoot(): string {
    return join(this.root, BLOBS_DIR)
  }

  private blobPath(sha256: string): string {
    if (!isSha256(sha256)) throw new Error('Invalid checkpoint blob hash')
    return join(this.blobsRoot, sha256.slice(0, 2), sha256)
  }

  private get maintenanceStateFile(): string {
    return join(this.root, MAINTENANCE_STATE_FILE)
  }

  /**
   * Load the persisted byte estimate once. Concurrent callers share the same
   * promise: a `mapLimit` blob-copy batch must not observe a half-loaded state.
   */
  private loadMaintenanceState(): Promise<MaintenanceState | null> {
    this.maintenanceStatePromise ??= this.readMaintenanceState()
    return this.maintenanceStatePromise
  }

  private async readMaintenanceState(): Promise<MaintenanceState | null> {
    try {
      const parsed = JSON.parse(
        await readFile(this.maintenanceStateFile, 'utf8'),
      ) as Partial<MaintenanceState>
      if (
        parsed.version !== MAINTENANCE_STATE_VERSION ||
        !isNonNegativeFinite(parsed.blobBytes) ||
        !isNonNegativeFinite(parsed.legacyBytes) ||
        !isNonNegativeFinite(parsed.lastMaintenanceAt) ||
        !isNonNegativeFinite(parsed.lastAuditAt)
      ) {
        return null
      }
      this.maintenanceState = {
        version: MAINTENANCE_STATE_VERSION,
        blobBytes: parsed.blobBytes,
        legacyBytes: parsed.legacyBytes,
        lastMaintenanceAt: parsed.lastMaintenanceAt,
        lastAuditAt: parsed.lastAuditAt,
        // State written before the trash timer existed gets one immediate sweep.
        lastTrashSweepAt: isNonNegativeFinite(parsed.lastTrashSweepAt)
          ? parsed.lastTrashSweepAt
          : 0,
        ...(isNonNegativeFinite(parsed.overBudgetAt)
          ? { overBudgetAt: parsed.overBudgetAt }
          : {}),
        ...(isNonNegativeFinite(parsed.overBudgetBytes)
          ? { overBudgetBytes: parsed.overBudgetBytes }
          : {}),
      }
      return this.maintenanceState
    } catch {
      // Missing or corrupt state means "scan once, then start tracking".
      return null
    }
  }

  private async saveMaintenanceState(): Promise<void> {
    if (!this.maintenanceState) return
    const path = this.maintenanceStateFile
    const temp = `${path}.${randomUUID()}.tmp`
    try {
      await mkdir(this.root, { recursive: true })
      await writeFile(temp, JSON.stringify(this.maintenanceState), {
        encoding: 'utf8',
        mode: 0o600,
      })
      await moveFile(temp, path)
      this.maintenanceStateDirty = false
    } catch {
      // Losing the estimate only costs one extra scan on a later launch.
      await rm(temp, { force: true }).catch(() => undefined)
    }
  }

  /** Account for a newly written blob without walking the store. */
  private async noteBlobCreated(sha256: string, size: number): Promise<void> {
    const state = await this.loadMaintenanceState()
    if (!state || this.countedBlobs.has(sha256)) return
    this.countedBlobs.add(sha256)
    state.blobBytes = Math.max(0, state.blobBytes + Math.max(0, size))
    this.maintenanceStateDirty = true
  }

  private indexFile(workspacePath: string): string {
    return join(this.root, INDEX_DIR, `${workspaceIndexKey(workspacePath)}.json`)
  }

  private stateFor(workspacePath: string): WorkspaceState {
    const key = comparePath(resolve(workspacePath))
    let state = this.workspaces.get(key)
    if (!state) {
      state = {
        index: new Map(),
        loaded: false,
        dirty: new Set(),
        watcher: null,
        watchHealthy: this.watchEnabled,
        snapshottable: 0,
        lastScanMs: 0,
        lastFullScanMs: 0,
        // Force a full scan after an app restart: files changed while Pilot was
        // closed produced no watcher events, so the cached index cannot be
        // trusted until one walk has refreshed it.
        lastFullScanAt: 0,
        snapshotsSinceFullScan: 0,
        ignore: [],
        watchAttempts: 0,
        watchRetryAt: 0,
        watchWindowStart: 0,
        watchAttachedAt: 0,
        watchFailReason: '',
        dirtyOverflow: false,
        lastIncomplete: false,
        autoIgnore: [],
      }
      this.workspaces.set(key, state)
    }
    return state
  }

  private async loadIndexIfNeeded(
    workspacePath: string,
    state: WorkspaceState,
    indexDirty: { value: boolean },
  ): Promise<void> {
    if (state.loaded) return
    state.loaded = true
    try {
      const parsed = JSON.parse(await readFile(this.indexFile(workspacePath), 'utf8')) as {
        version?: unknown
        files?: Record<string, { size?: unknown; mtimeMs?: unknown; sha256?: unknown }>
        autoIgnore?: unknown
      }
      if (parsed.version !== INDEX_VERSION) return
      // Directories a tool excluded survive a restart with the index that knows
      // about them, so the tree does not rejoin a walk after an app upgrade.
      // Anything registered before the index was read stays: a write can land
      // in the same run before the first snapshot loads the index.
      state.autoIgnore = normalizeCheckpointIgnore([...state.autoIgnore, ...(Array.isArray(parsed.autoIgnore) ? parsed.autoIgnore : [])])
      if (!parsed.files) {
        indexDirty.value = true
        return
      }
      for (const [rel, entry] of Object.entries(parsed.files)) {
        if (!entry || typeof entry !== 'object') continue
        if (
          typeof entry.size !== 'number' ||
          !Number.isFinite(entry.size) ||
          entry.size < 0 ||
          typeof entry.mtimeMs !== 'number' ||
          !Number.isFinite(entry.mtimeMs) ||
          !isSha256(entry.sha256) ||
          !safeRelative(rel)
        ) {
          continue
        }
        state.index.set(normalizeRel(rel), {
          size: entry.size,
          mtimeMs: entry.mtimeMs,
          sha256: entry.sha256,
        })
      }
    } catch {
      // No index yet (or it was truncated): the first snapshot walks the tree.
      indexDirty.value = true
    }
  }

  /** @background-isolated 见 tests/background-isolation.test.ts：异常在本方法内收口。 */
  private async saveIndex(workspacePath: string, state: WorkspaceState): Promise<void> {
    const files: Record<string, IndexEntry> = {}
    for (const [rel, entry] of state.index) files[rel] = entry
    const path = this.indexFile(workspacePath)
    const temp = `${path}.${randomUUID()}.tmp`
    try {
      // mkdir 也必须在这轮兜底里：调用点是 fire-and-forget，逸出的 rejection 会掀掉主进程。
      await mkdir(dirname(path), { recursive: true })
      await writeFile(
        temp,
        JSON.stringify({ version: INDEX_VERSION, files, autoIgnore: state.autoIgnore }),
        {
          encoding: 'utf8',
          mode: 0o600,
        },
      )
      await moveFile(temp, path)
    } catch {
      await rm(temp, { force: true }).catch(() => undefined)
    }
  }

  /**
   * Attach the recursive watcher, or retry it when an earlier attempt died.
   *
   * A dead watcher used to be final for the session: every later snapshot fell
   * back to a full walk. On a repository with a generated tree that is the
   * difference between ~140 ms and ~4.6 s per snapshot, so it is worth a bounded
   * retry schedule. Retries stay inside a one-hour window and a fixed budget;
   * once either is spent the workspace stays on the full-walk path.
   */
  private ensureWatcher(workspacePath: string, state: WorkspaceState): void {
    if (!this.watchEnabled || state.watcher) return
    if (!state.watchHealthy) {
      const now = Date.now()
      if (state.watchWindowStart === 0) state.watchWindowStart = now
      if (now - state.watchWindowStart > WATCH_RETRY_WINDOW_MS) return
      if (state.watchAttempts >= WATCH_RETRY_BUDGET) return
      if (now < state.watchRetryAt) return
      state.watchAttempts += 1
      state.watchRetryAt =
        now + Math.min(WATCH_RETRY_BASE_MS * 2 ** (state.watchAttempts - 1), WATCH_RETRY_MAX_DELAY_MS)
    }
    let watcher: FSWatcher | null = null
    // Every failure path has to release the handle and forget the dirty set:
    // once the watcher reported an error or dropped events, the collected paths
    // are incomplete, and a leaked handle keeps firing into a dead state.
    const fail = (reason: string): void => {
      const now = Date.now()
      state.watchFailReason = reason
      // A watcher that ran long enough to be trusted starts a fresh incident;
      // a flap keeps the retry budget it already burned.
      if (state.watchAttachedAt > 0 && now - state.watchAttachedAt >= WATCH_HEALTHY_MS) {
        state.watchAttempts = 0
        state.watchWindowStart = now
        state.watchRetryAt = 0
      }
      state.watchAttachedAt = 0
      state.watchHealthy = false
      state.dirty.clear()
      if (state.watcher === watcher) state.watcher = null
      try {
        watcher?.close()
      } catch {
        // Already closed.
      }
    }
    try {
      watcher = watch(workspacePath, { recursive: true }, (_event, filename) => {
        if (!filename) {
          // A null filename means the platform could not attribute the change.
          fail('no-filename')
          return
        }
        const rel = normalizeRel(String(filename))
        if (isIgnoredPath(rel, state.ignore)) return
        state.dirty.add(rel)
        // Overflow is not a reason to lose the watcher: the paths it reported are
        // real, only incomplete. `create()` walks the whole tree once when this
        // flag is set and then trusts the dirty set again. "Incomplete" becomes a
        // full scan for one snapshot instead of a full scan before every command.
        if (state.dirty.size > WATCH_DIRTY_LIMIT) {
          state.dirtyOverflow = true
          state.dirty.clear()
          state.watchFailReason = `overflow>${WATCH_DIRTY_LIMIT}`
        }
      })
      watcher.on('error', (error: NodeJS.ErrnoException) =>
        fail(`error:${error.code ?? 'unknown'}`),
      )
      state.watcher = watcher
      state.watchHealthy = true
      state.watchFailReason = ''
      state.watchAttachedAt = Date.now()
      // `watchRetryAt` deliberately stays where the attempt gate put it: if this
      // watcher dies immediately, the next attempt still has to wait.
    } catch {
      // Recursive watching is unavailable on some platforms/filesystems. A
      // full walk remains correct, just slower; the retry budget stops us from
      // re-attempting it on every snapshot.
      fail('attach-failed')
    }
  }

  private async statRelative(
    workspacePath: string,
    rel: string,
    ignore?: readonly string[],
  ): Promise<{ rel: string; size: number; mtimeMs: number } | null> {
    if (!safeRelative(rel) || isIgnoredPath(rel, ignore)) return null
    const absolute = join(workspacePath, rel)
    const info = await stat(absolute).catch(() => null)
    if (!info || !info.isFile()) return null
    return { rel, size: info.size, mtimeMs: info.mtimeMs }
  }

  /**
   * Walk the workspace with bounded concurrency. The old sequential walk spent
   * ~5s on a 16k-file repository just in `stat` calls on Windows.
   */
  private async collectWorkspaceFiles(
    workspacePath: string,
    ignore: readonly string[] = [],
    deadline = 0,
    /**
     * When > 0 the walk stops measuring files once this many bytes of
     * snapshottable content are worth capturing. Everything past that point is
     * `capHit` for the snapshot anyway, so its size cannot change the result;
     * not statting it is what keeps a full scan cheap. `0` measures everything
     * (the preview needs the true footprint).
     */
    statBudgetBytes = 0,
    /** Which paths can claim bytes; `code` scope ignores everything else. */
    scope: CheckpointScope = 'all',
  ): Promise<{
    files: Map<string, { size: number; mtimeMs: number }>
    /** Every regular file the walk saw, measured or not. */
    rels: string[]
    /** Files the walk saw but did not measure because the budget was full. */
    unstatted: number
    /** Media/binaries the walk left out: a snapshot never stores them. */
    binarySkipped: number
    truncated: boolean
  }> {
    const directories: string[] = ['']
    const files: Array<{ rel: string; absolute: string }> = []
    const checkpointRootKey = comparePath(resolve(this.root))
    let truncated = false
    let binarySkipped = 0
    while (directories.length > 0) {
      // A preview passes a deadline; a snapshot leaves it at 0 and always walks
      // the whole tree, because an incomplete snapshot would be wrong rather
      // than merely slow.
      if (deadline > 0 && Date.now() > deadline) {
        truncated = true
        break
      }
      const batch = directories.splice(0, DIR_CONCURRENCY)
      const listings = await Promise.all(
        batch.map(async (relativeDir) => {
          const absolute = relativeDir ? join(workspacePath, relativeDir) : workspacePath
          const entries = await readdir(absolute, { withFileTypes: true }).catch(() => null)
          return { relativeDir, entries }
        }),
      )
      for (const listing of listings) {
        if (!listing.entries) continue
        for (const entry of listing.entries) {
          if (entry.isSymbolicLink()) continue
          const rel = normalizeRel(
            listing.relativeDir ? join(listing.relativeDir, entry.name) : entry.name,
          )
          if (entry.isDirectory()) {
            if (isIgnoredPath(rel, ignore)) continue
            // Don't recursively snapshot our own checkpoint store when the
            // selected workspace happens to contain Electron's userData.
            if (comparePath(resolve(workspacePath, rel)) === checkpointRootKey) continue
            directories.push(rel)
            continue
          }
          if (!entry.isFile() || entry.name === '.DS_Store') continue
          if (isIgnoredPath(rel, ignore)) continue
          // A snapshot never stores media or binaries (`hasSkippedExtension`),
          // so a budgeted walk does not pay a `stat` per file just to report the
          // size of something it will not keep. The unbudgeted walk (preview)
          // still measures them because the omitted-directory hints report them.
          if (statBudgetBytes > 0 && hasSkippedExtension(rel)) {
            binarySkipped += 1
            continue
          }
          files.push({ rel, absolute: join(workspacePath, rel) })
        }
      }
    }

    const result = new Map<string, { size: number; mtimeMs: number }>()
    const rels = files.map((file) => file.rel)
    if (statBudgetBytes <= 0) {
      const stats = await mapLimit(files, STAT_CONCURRENCY, async (file) => {
        const info = await stat(file.absolute).catch(() => null)
        if (!info || !info.isFile()) return null
        return { rel: file.rel, size: info.size, mtimeMs: info.mtimeMs }
      })
      for (const info of stats) {
        if (info) result.set(info.rel, { size: info.size, mtimeMs: info.mtimeMs })
      }
      return { files: result, rels, unstatted: 0, binarySkipped, truncated }
    }

    // Measure in snapshot order: whatever wins the byte budget is decided by
    // rank and path, so the first files to be measured are exactly the ones a
    // snapshot would keep. Media and binary paths never claim bytes, so they
    // are not measured at all once the budget is tight.
    const ordered = [...files].sort(
      (left, right) =>
        snapshotRank(left.rel) - snapshotRank(right.rel) || left.rel.localeCompare(right.rel),
    )
    let filled = 0
    let measured = 0
    for (let index = 0; index < ordered.length; index += STAT_BATCH) {
      const batch = ordered.slice(index, index + STAT_BATCH)
      const stats = await mapLimit(batch, STAT_CONCURRENCY, async (file) => {
        const info = await stat(file.absolute).catch(() => null)
        if (!info || !info.isFile()) return null
        return { rel: file.rel, size: info.size, mtimeMs: info.mtimeMs }
      })
      for (const info of stats) {
        if (!info) continue
        result.set(info.rel, { size: info.size, mtimeMs: info.mtimeMs })
        measured += 1
        if (hasSkippedExtension(info.rel) || info.size > MAX_FILE_BYTES) continue
        if (scope !== 'all' && !isCodeScopePath(info.rel)) continue
        // Accumulate unconditionally: `filled` answers "how much capturable
        // content have I already measured", and a file that does not fit the
        // remaining budget still tells us the cap is close. Testing
        // `filled + size <= budget` here would stall just below the cap and walk
        // the whole tree anyway.
        filled += info.size
      }
      if (filled >= statBudgetBytes) break
    }
    return {
      files: result,
      rels,
      unstatted: Math.max(0, rels.length - measured),
      binarySkipped,
      truncated,
    }
  }

  /**
   * Blobs this process has confirmed on disk. Reuse is only valid while the
   * content-addressed file is still there, and answering that question used to
   * cost one `readdir` of the shard before *every* snapshot (~330 ms on a
   * 8k-file workspace) — the single largest fixed cost on the warm path. The set
   * is filled from the same listings and by `storeBlob`, and kept honest by
   * `sweepBlobs`, which re-reads every shard and is the only code that deletes
   * blobs. A sweep running in another process is not observed; `verifyEntry`
   * still fails loudly when a restore meets a missing blob, so the worst case is
   * a reported missing file, never silent corruption.
   */
  private readonly knownBlobs = new Set<string>()

  /**
   * Which of these hashes still have a blob on disk.
   *
   * Blobs live in `blobs/<sha[0:2]>/<sha>`, so one `readdir` per shard answers
   * the question for every hash in that shard, and only shards holding an
   * uncached hash need to be read at all. None of the directories involved grow
   * with the workspace (there are at most 256), so this stays cheap however many
   * files a snapshot holds.
   *
   * A shard that cannot be read (missing, transient error) counts as "absent",
   * which makes the caller re-hash the file: slower, never wrong.
   */
  private async existingBlobs(hashes: Iterable<string>): Promise<Set<string>> {
    const present = new Set<string>()
    const shards = new Map<string, string[]>()
    for (const sha256 of new Set(hashes)) {
      if (!isSha256(sha256)) continue
      if (this.knownBlobs.has(sha256)) {
        present.add(sha256)
        continue
      }
      const prefix = sha256.slice(0, 2)
      const bucket = shards.get(prefix)
      if (bucket) bucket.push(sha256)
      else shards.set(prefix, [sha256])
    }
    if (shards.size === 0) return present
    await mapLimit([...shards], BLOB_CHECK_CONCURRENCY, async ([prefix, wanted]) => {
      const names = await readdir(join(this.blobsRoot, prefix)).catch(() => null)
      if (!names) return null
      const available = new Set(names)
      for (const sha256 of wanted) {
        if (!available.has(sha256)) continue
        this.knownBlobs.add(sha256)
        present.add(sha256)
      }
      return null
    })
    return present
  }

  /**
   * Load and validate `meta.json`. Distinguishes "not written yet" (a crash
   * during create) from "present but unusable" so maintenance can clean up the
   * former without ever deleting data it does not understand.
   */
  private async loadMeta(sessionId: string, checkpointId: string): Promise<MetaState> {
    let raw: string
    try {
      raw = await readFile(join(this.checkpointRoot(sessionId, checkpointId), META_FILE), 'utf8')
    } catch {
      return { state: 'missing' }
    }
    try {
      const parsed = JSON.parse(raw) as Partial<CheckpointMeta> & { version?: unknown }
      if (
        (parsed.version !== 1 && parsed.version !== 2) ||
        parsed.sessionId !== sessionId ||
        typeof parsed.id !== 'string' ||
        typeof parsed.workspacePath !== 'string'
      ) {
        return { state: 'invalid' }
      }
      return { state: 'ok', meta: parsed as CheckpointMeta }
    } catch {
      return { state: 'invalid' }
    }
  }

  private async readMeta(sessionId: string, checkpointId: string): Promise<CheckpointMeta | null> {
    const loaded = await this.loadMeta(sessionId, checkpointId)
    return loaded.state === 'ok' ? loaded.meta : null
  }

  /** `null` means the manifest exists but is unreadable/unsafe to act on. */
  private async loadManifest(dir: string): Promise<ManifestEntry[] | null> {
    try {
      const parsed = JSON.parse(await readFile(join(dir, MANIFEST_FILE), 'utf8')) as unknown
      if (!Array.isArray(parsed)) return null
      const out: ManifestEntry[] = []
      for (const item of parsed) {
        if (!item || typeof item !== 'object') return null
        const record = item as Record<string, unknown>
        if (
          typeof record['path'] !== 'string' ||
          typeof record['size'] !== 'number' ||
          !Number.isFinite(record['size']) ||
          record['size'] < 0 ||
          !isSha256(record['sha256'])
        ) {
          return null
        }
        out.push({ path: record['path'], size: record['size'], sha256: record['sha256'] })
      }
      return out
    } catch {
      return null
    }
  }

  private async manifestOrThrow(dir: string): Promise<ManifestEntry[]> {
    const manifest = await this.loadManifest(dir)
    if (!manifest) throw new Error('Checkpoint manifest is unreadable')
    return manifest
  }

  /** Resolve a manifest entry to its backing file (blob or version-1 copy). */
  private entrySource(version: number, dir: string, entry: ManifestEntry): string {
    if (version >= 2) return this.blobPath(entry.sha256)
    return join(dir, 'files', normalizeRel(entry.path))
  }

  /** Verify a snapshot file is present and intact before reading or copying it. */
  private async verifyEntry(
    version: number,
    dir: string,
    entry: ManifestEntry,
  ): Promise<string> {
    const rel = normalizeRel(entry.path)
    const source = this.entrySource(version, dir, entry)
    const info = await stat(source).catch(() => null)
    if (!info || info.size !== entry.size) {
      throw new Error(`Checkpoint file is missing or damaged: ${rel}`)
    }
    // Verify content on every access, including blobs: a restore must never
    // write data that no longer matches the snapshot's manifest.
    if ((await hashFile(source)) !== entry.sha256) {
      throw new Error(`Checkpoint file failed integrity check: ${rel}`)
    }
    return source
  }

  async list(sessionId: string): Promise<Checkpoint[]> {
    let entries
    try {
      entries = await readdir(this.sessionRoot(sessionId), { withFileTypes: true })
    } catch {
      return []
    }
    const result: Checkpoint[] = []
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const meta = await this.readMeta(sessionId, entry.name)
      if (meta) result.push(meta)
    }
    return result.sort((left, right) => right.createdAt.localeCompare(left.createdAt))
  }

  /**
   * Baseline snapshot for change review: the session's first snapshot, which is
   * pinned so neither retention nor the global budget evicts it. Sessions
   * created before baselines were pinned fall back to the oldest retained
   * snapshot (and are healed on the next prune).
   */
  async oldest(sessionId: string): Promise<Checkpoint | null> {
    const list = await this.list(sessionId)
    const pinned = list.find((checkpoint) => checkpoint.baseline)
    return pinned ?? list[list.length - 1] ?? null
  }

  /**
   * Read one file from a snapshot without restoring anything. Returns
   * `found: false` when the snapshot does not contain the path; a binary file
   * yields `content: null`.
   */
  async readBaselineFile(
    sessionId: string,
    checkpointId: string,
    relPath: string,
  ): Promise<{ found: boolean; content: string | null }> {
    if (!safeRelative(relPath)) throw new Error('Invalid file path')
    const meta = await this.readMeta(sessionId, checkpointId)
    if (!meta) throw new Error('Checkpoint not found')
    const dir = this.checkpointRoot(sessionId, checkpointId)
    const manifest = await this.manifestOrThrow(dir)
    const rel = normalizeRel(relPath)
    const entry = manifest.find((item) => comparePath(item.path) === comparePath(rel))
    if (!entry) return { found: false, content: null }
    const source = await this.verifyEntry(meta.version, dir, entry)
    const buffer = await readFile(source)
    if (buffer.subarray(0, Math.min(buffer.length, 8_000)).includes(0)) {
      return { found: true, content: null }
    }
    return { found: true, content: buffer.toString('utf8') }
  }

  /**
   * Restore or remove specific files from a snapshot. Files that were created
   * after the snapshot are moved into that checkpoint's trash folder instead
   * of being deleted, so a mistaken revert remains recoverable on disk.
   */
  async revertPaths(
    sessionId: string,
    checkpointId: string,
    paths: string[],
  ): Promise<{ restored: number; removed: number }> {
    return this.exclusive(async () => {
      this.recentShellSnapshot.delete(sessionId)
      const meta = await this.readMeta(sessionId, checkpointId)
      if (!meta) throw new Error('Checkpoint not found')
      const session = this.store.session(sessionId)
      if (!session) throw new Error('Session not found')
      const checkpointWorkspace = await realpath(meta.workspacePath).catch(() => null)
      const currentWorkspace = await realpath(session.workspacePath).catch(() => null)
      if (
        !checkpointWorkspace ||
        !currentWorkspace ||
        comparePath(checkpointWorkspace) !== comparePath(currentWorkspace)
      ) {
        throw new Error('Checkpoint belongs to a different workspace')
      }

      const dir = this.checkpointRoot(sessionId, checkpointId)
      const manifest = await this.manifestOrThrow(dir)
      const byPath = new Map(manifest.map((entry) => [comparePath(entry.path), entry]))
      const requested = new Map<string, { rel: string; target: string }>()
      for (const raw of paths) {
        if (!safeRelative(raw)) throw new Error(`Invalid file path: ${raw}`)
        const rel = normalizeRel(raw)
        const target = await resolveForWrite(session.workspacePath, rel)
        const within = relative(session.workspacePath, target)
        if (within.startsWith('..') || isAbsolute(within)) {
          throw new Error(`Path escapes the workspace: ${rel}`)
        }
        requested.set(comparePath(rel), { rel, target })
      }

      // Verify every snapshot file before touching the workspace.
      const verified: Array<{ rel: string; source: string; target: string }> = []
      const deletions: Array<{ rel: string; target: string }> = []
      for (const [key, item] of requested) {
        const entry = byPath.get(key)
        const { rel, target } = item
        if (entry) {
          const source = await this.verifyEntry(meta.version, dir, entry)
          verified.push({ rel, source, target })
        } else {
          if (!meta.complete) {
            throw new Error(`回退点不完整，无法安全删除 ${rel}`)
          }
          if (hasSkippedExtension(rel)) {
            throw new Error(`回退点未包含 ${rel}（媒体或二进制文件），无法安全删除`)
          }
          const info = await stat(target).catch(() => null)
          if (info && info.size > MAX_FILE_BYTES) {
            throw new Error(`回退点未包含 ${rel}（文件超过单文件上限），无法安全删除`)
          }
          deletions.push({ rel, target })
        }
      }

      let restored = 0
      // One trash batch per call, outside the snapshot tree.
      const openTrash = this.trashOpener(sessionId)
      for (const item of verified) {
        const info = await lstat(item.target).catch(() => null)
        if (info?.isSymbolicLink()) throw new Error(`Refusing to write through a symlink: ${item.rel}`)
        await mkdir(dirname(item.target), { recursive: true })
        // Keep the content being replaced: a per-file revert has no safety
        // snapshot, so this trash copy is the only way back.
        if (info?.isFile()) await this.trashCopy(await openTrash(), item.rel, item.target)
        await this.overwriteFromSnapshot(item.source, item.target, item.rel)
        restored += 1
      }

      let removed = 0
      for (const item of deletions) {
        const info = await lstat(item.target).catch(() => null)
        if (!info) continue
        if (info.isSymbolicLink() || !info.isFile()) {
          throw new Error(`Refusing to remove a non-regular file: ${item.rel}`)
        }
        await moveFile(item.target, join(await openTrash(), item.rel))
        removed += 1
      }
      return { restored, removed }
    }, this.workspaceLockKey(sessionId))
  }

  /** Lock key for a session's workspace; store-wide work uses `undefined`. */
  private workspaceLockKey(sessionId: string): string {
    const session = this.store.session(sessionId)
    return session ? comparePath(resolve(session.workspacePath)) : `session:${sessionId}`
  }

  private async prune(
    sessionId: string,
    retention: number,
    protectIds: readonly string[] = [],
  ): Promise<void> {
    const list = await this.list(sessionId)
    // Keep the newest run-start snapshot even when a long run writes more
    // shell snapshots than the retention window: it is the only rollback
    // point that covers everything the run changed.
    const runStart = list.find((checkpoint) => checkpoint.trigger === 'prompt')
    const pinned = new Set<string>(protectIds)
    if (runStart) pinned.add(runStart.id)
    // The baseline is what review and per-file revert compare against, so it is
    // pinned too. Sessions whose snapshots predate the flag are healed here: the
    // oldest survivor becomes the baseline and stops sliding from now on.
    const baseline = list.find((checkpoint) => checkpoint.baseline)
    if (baseline) {
      pinned.add(baseline.id)
    } else {
      const oldest = list[list.length - 1]
      if (oldest) {
        pinned.add(oldest.id)
        await this.markBaseline(sessionId, oldest.id)
      }
    }
    const removable = list.slice(Math.max(0, retention)).filter((c) => !pinned.has(c.id))
    for (const checkpoint of removable) {
      await rm(this.checkpointRoot(sessionId, checkpoint.id), {
        recursive: true,
        force: true,
      }).catch(() => undefined)
    }
  }

  /** Copy a workspace file into the blob store, reusing identical content. */
  private async storeBlob(source: string): Promise<{ sha256: string; size: number }> {
    // Copy first, then hash the copy. Hashing the source and again the copy read
    // the file twice; one read of the copy proves the same thing (the bytes we
    // keep are the bytes we hashed) and is the bulk of a cold snapshot's I/O.
    const temp = join(this.blobsRoot, BLOB_TEMP_DIR, randomUUID())
    await mkdir(dirname(temp), { recursive: true })
    try {
      await copyFile(source, temp, constants.COPYFILE_FICLONE)
      const copied = await stat(temp)
      const sha256 = await hashFile(temp)
      const target = this.blobPath(sha256)
      const existing = await stat(target).catch(() => null)
      if (existing?.isFile()) {
        await rm(temp, { force: true }).catch(() => undefined)
        this.knownBlobs.add(sha256)
        return { sha256, size: existing.size }
      }
      await moveFile(temp, target)
      this.knownBlobs.add(sha256)
      await this.noteBlobCreated(sha256, copied.size)
      return { sha256, size: copied.size }
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined)
      throw error
    }
  }

  /**
   * What the next snapshot of this workspace would cover, without writing one.
   * A workspace is only as protected as the part of it a snapshot reaches, and
   * the size budget is what decides that — so the panel can say "these folders
   * will not come back" when the workspace is opened, instead of leaving it to
   * be discovered after a rollback.
   */
  async preview(input: {
    workspacePath: string
    ignore?: readonly string[]
    scope?: CheckpointScope
    budgetMs?: number
  }): Promise<CheckpointPreview> {
    const scope = input.scope ?? 'all'
    const state = this.stateFor(input.workspacePath)
    const ignore = normalizeCheckpointIgnore([...(input.ignore ?? []), ...state.autoIgnore])
    const walked = await this.collectWorkspaceFiles(
      input.workspacePath,
      ignore,
      Date.now() + clampPreviewBudget(input.budgetMs),
    )
    const candidates = [...walked.files]
      .filter(([rel]) => scope === 'all' || isCodeScopePath(rel))
      .map(([rel, info]) => ({ rel, size: info.size, rank: snapshotRank(rel) }))
      .sort((left, right) => left.rank - right.rank || left.rel.localeCompare(right.rel))
    const all = new Map<string, number>()
    const missing = new Map<string, number>()
    let bytes = 0
    let files = 0
    let codeBytes = 0
    let codeFiles = 0
    for (const entry of candidates) {
      all.set(entry.rel, entry.size)
      // The same three reasons a real snapshot drops a file, applied in the same
      // rank order, so the answer matches what create() would actually do.
      const dropped =
        hasSkippedExtension(entry.rel) ||
        entry.size > MAX_FILE_BYTES ||
        bytes + entry.size > MAX_TOTAL_BYTES
      // The code numbers answer "what would I keep if the snapshot followed the
      // source only", so they spend their own budget instead of the all-scope
      // one — a large asset tree must not shrink the source count.
      if (
        entry.rank <= 1 &&
        !hasSkippedExtension(entry.rel) &&
        entry.size <= MAX_FILE_BYTES &&
        codeBytes + entry.size <= MAX_TOTAL_BYTES
      ) {
        codeBytes += entry.size
        codeFiles += 1
      }
      if (dropped) {
        missing.set(entry.rel, entry.size)
        continue
      }
      bytes += entry.size
      files += 1
    }
    return {
      scope,
      files,
      bytes,
      codeFiles,
      codeBytes,
      omittedDirs: omittedDirectoryHints(all, missing),
      truncated: walked.truncated,
    }
  }

  async create(input: {
    sessionId: string
    workspacePath: string
    label: string
    messageCount: number
    trigger: CheckpointTrigger
    retention: number
    maxBytes?: number
    /**
     * Snapshot-only ignore patterns for this workspace (Settings → 回退点).
     * They narrow what a snapshot captures; `SKIP_DIRS` stays untouched so the
     * file tree still shows and edits these paths.
     */
    ignore?: readonly string[]
    /**
     * How much of the workspace to capture. Defaults to `all`: a restore, and
     * the safety snapshot taken before one, must be able to bring back every
     * file they are about to overwrite.
     */
    scope?: CheckpointScope
    /**
     * Checkpoints that must survive the eviction this snapshot triggers. A
     * restore passes its own target so the protection step cannot delete the
     * snapshot that is about to be applied.
     */
    protectIds?: readonly string[]
  }): Promise<Checkpoint> {
    const maxBytes = clampGlobalBytes(input.maxBytes)
    let reusedSnapshot: Checkpoint | null = null
    const traceStart = checkpointTraceEnabled() ? Date.now() : 0
    let traceMark = traceStart
    const trace: Record<string, number | string> = {}
    const mark = (phase: string): void => {
      if (!traceStart) return
      const now = Date.now()
      trace[phase] = now - traceMark
      traceMark = now
    }
    const meta = await this.exclusive(async () => {
      const state = this.stateFor(input.workspacePath)
      const indexDirty = { value: false }
      // Directories the tools excluded at creation time travel with the settings
      // list, so one comparison covers both and a change forces one full walk.
      const ignore = normalizeCheckpointIgnore([...(input.ignore ?? []), ...state.autoIgnore])
      let ignoreChanged = false
      if (state.ignore.join('\n') !== ignore.join('\n')) {
        state.ignore = ignore
        // A narrower ignore list leaves stale entries behind; a full walk is
        // the cheapest way to drop them, and it happens exactly once per edit.
        state.lastFullScanAt = 0
        state.dirty.clear()
        ignoreChanged = true
      }
      await this.loadIndexIfNeeded(input.workspacePath, state, indexDirty)
      this.ensureWatcher(input.workspacePath, state)

      // Nothing changed since this session's last snapshot: the watcher reported
      // no event, the ignore list is the one that walk used, and the cached
      // index is trusted. Rolling back to that tree restores exactly the same
      // bytes, so relabel it instead of walking and hashing the workspace again.
      // `beforeShell` fires before every command, and this is what keeps the
      // hundredth command of a long run as cheap as the first.
      if (
        input.trigger === 'shell' &&
        state.watchHealthy &&
        !ignoreChanged &&
        !indexDirty.value &&
        state.dirty.size === 0
      ) {
        // A tool's write completes before this snapshot but its watcher event is
        // delivered on the event loop. One turn lets a pending event land, so the
        // reuse decision is never made against an event still in flight.
        await yieldEventLoop()
        const previous = this.recentShellSnapshot.get(input.sessionId)
        const previousMeta = previous
          ? join(this.checkpointRoot(input.sessionId, previous.id), META_FILE)
          : null
        if (
          previous &&
          previousMeta &&
          // Only a `shell` snapshot may be relabelled: `prompt` marks a boundary
          // the user asked for and `prerestore` guards a rollback, so collapsing
          // either into the next command's snapshot would silently delete it.
          previous.trigger === 'shell' &&
          state.dirty.size === 0 &&
          Date.now() - Date.parse(previous.createdAt) < CHECKPOINT_SHELL_REUSE_MS &&
          (await stat(previousMeta).catch(() => null))
        ) {
          // Keep `createdAt`: the reuse window stays bounded by the tree the user
          // could actually roll back to, not by the last command that ran.
          const refreshed: CheckpointMeta = {
            ...previous,
            label: checkpointLabel(input.label),
            messageCount: Math.max(0, Math.round(input.messageCount)),
            // The tree did not change, so this snapshot took the cheapest path
            // there is; the run record counts it as `reuse`.
            scan: 'reuse',
          }
          if (
            refreshed.label !== previous.label ||
            refreshed.messageCount !== previous.messageCount
          ) {
            await writeFile(previousMeta, JSON.stringify(refreshed), {
              encoding: 'utf8',
              mode: 0o600,
            }).catch(() => undefined)
          }
          this.recentShellSnapshot.set(input.sessionId, refreshed)
          reusedSnapshot = refreshed
          return refreshed
        }
      }

      // The fast path exists to avoid a walk that costs seconds. That is a
      // question about the size of the snapshot, not the size of the workspace:
      // 19k files of build output and 600 files of source cost very different
      // walks, and a workspace that is mostly ignored is small whatever its
      // raw file count says. `lastScanMs` catches the case the threshold guesses
      // wrong. The staleness window follows the measured walk cost, so a
      // workspace whose walk takes seconds is not re-walked every five minutes.
      const maxAge = fullScanMaxAgeMs(state.lastFullScanMs)
      const fastEligible =
        state.loaded &&
        state.watchHealthy &&
        !state.dirtyOverflow &&
        (state.snapshottable >= this.fastPathMinFiles || state.lastScanMs >= FULL_SCAN_COST_MS) &&
        state.snapshotsSinceFullScan < FULL_SCAN_EVERY &&
        Date.now() - state.lastFullScanAt < maxAge
      const fullScan = !fastEligible
      if (traceStart) {
        trace['fullScan'] = fullScan ? 1 : 0
        // Which condition decided the path: the answer that tells a slow run
        // apart from a healthy one without reading the index by hand.
        trace['why'] =
          (state.loaded ? '' : 'notloaded ') +
          (state.watchHealthy ? '' : `unwatched(${state.watchFailReason || 'unknown'}) `) +
          (state.dirtyOverflow ? 'overflow ' : '') +
          (state.snapshottable >= this.fastPathMinFiles || state.lastScanMs >= FULL_SCAN_COST_MS
            ? ''
            : 'small ') +
          (state.snapshotsSinceFullScan < FULL_SCAN_EVERY ? '' : 'every20 ') +
          (Date.now() - state.lastFullScanAt < maxAge ? '' : 'stale ') +
          `dirty=${state.dirty.size} scannable=${state.snapshottable} lastScan=${state.lastScanMs}`
      }

      // `stats` holds the files inspected this round. On a full scan it is the
      // whole workspace; on the fast path it is only the paths the watcher
      // reported since the last snapshot.
      const stats = new Map<string, { size: number; mtimeMs: number }>()
      const scope = input.scope ?? 'all'
      // Media/binaries the walk left out, plus what the ranked pass below skips.
      let skipped = 0
      // Files the walk saw but could not afford to measure: they exist, they are
      // simply outside the byte cap, so they must not make the snapshot look
      // complete.
      let unmeasured = 0
      if (fullScan) {
        const walkStartedAt = Date.now()
        const walked = await this.collectWorkspaceFiles(
          input.workspacePath,
          ignore,
          0,
          MAX_TOTAL_BYTES,
          scope,
        )
        state.lastScanMs = Date.now() - walkStartedAt
        state.lastFullScanMs = state.lastScanMs
        for (const [rel, info] of walked.files) stats.set(rel, info)
        // Existence comes from the walk, not from what got measured: a file that
        // lost the byte budget still exists and must stay out of the delete pass.
        const alive = new Set(walked.rels)
        for (const rel of [...state.index.keys()]) {
          if (!alive.has(rel)) {
            state.index.delete(rel)
            indexDirty.value = true
          }
        }
        state.snapshottable = walked.rels.length + walked.binarySkipped
        unmeasured = walked.unstatted
        skipped += walked.binarySkipped
        state.snapshotsSinceFullScan = 0
        state.lastFullScanAt = Date.now()
        // The walk just covered everything the dropped events could have listed.
        state.dirtyOverflow = false
        mark('walk')
      } else {
        state.snapshotsSinceFullScan += 1
        const dirty = [...state.dirty]
        state.dirty.clear()
        const changes = await mapLimit(dirty, STAT_CONCURRENCY, (rel) =>
          this.statRelative(input.workspacePath, rel, ignore),
        )
        for (const change of changes) {
          if (change) stats.set(change.rel, { size: change.size, mtimeMs: change.mtimeMs })
        }
        const seen = new Set(changes.filter(Boolean).map((change) => change!.rel))
        for (const rel of dirty) {
          if (seen.has(rel)) continue
          if (state.index.delete(rel)) indexDirty.value = true
        }
      }

      // An entry outside the current ignore list can only come from an older
      // configuration; drop it instead of describing a file we would not walk.
      if (ignore.length > 0) {
        for (const rel of [...state.index.keys()]) {
          if (!isIgnoredPath(rel, ignore)) continue
          state.index.delete(rel)
          indexDirty.value = true
        }
      }

      const candidates = new Set<string>(state.index.keys())
      for (const rel of stats.keys()) candidates.add(rel)
      // The snapshot has one byte budget and fills it in walk order, so the
      // order decides what a rollback gets back. Source and config first: a
      // 200 MB build tree reached first would otherwise push every source file
      // out and leave a "complete" snapshot that restores nothing useful.
      const ranked = (scope === 'code' ? [...candidates].filter(isCodeScopePath) : [...candidates])
        .map((rel) => ({ rel, rank: snapshotRank(rel) }))
        .sort((left, right) => left.rank - right.rank || left.rel.localeCompare(right.rel))
      const ordered = ranked.map((entry) => entry.rel)
      // Sizes of everything this snapshot could have held. A full walk has them
      // all in `stats`; the fast path falls back to the cached index. Rooted
      // here because the loop below deletes skipped entries from that index.
      const sizes = new Map<string, number>()
      for (const entry of ranked) {
        const info = stats.get(entry.rel) ?? state.index.get(entry.rel)
        if (info) sizes.set(entry.rel, info.size)
      }

      // A blob can disappear when maintenance evicts snapshots, so reuse is
      // only valid while the content-addressed file is still on disk.
      const present = await this.existingBlobs(
        [...state.index.values()].map((entry) => entry.sha256),
      )
      mark('blob-check')

      const manifest: ManifestEntry[] = []
      const toHash: Array<{ rel: string; size: number; mtimeMs: number }> = []
      let reservedBytes = 0
      let capHit = false
      let errors = 0
      let hashed = 0
      let reused = 0
      // Paths left out of this snapshot, with the size we measured for them.
      // `skipped` counts them; the directory hints below explain them.
      const missing = new Map<string, number>()

      for (const rel of ordered) {
        const info = stats.get(rel) ?? state.index.get(rel)
        if (!info) {
          if (state.index.delete(rel)) indexDirty.value = true
          continue
        }
        if (hasSkippedExtension(rel) || info.size > MAX_FILE_BYTES) {
          if (state.index.delete(rel)) indexDirty.value = true
          skipped += 1
          missing.set(rel, info.size)
          continue
        }
        if (reservedBytes + info.size > MAX_TOTAL_BYTES) {
          if (state.index.delete(rel)) indexDirty.value = true
          skipped += 1
          capHit = true
          missing.set(rel, info.size)
          continue
        }
        const known = state.index.get(rel)
        if (
          known &&
          known.size === info.size &&
          known.mtimeMs === info.mtimeMs &&
          present.has(known.sha256)
        ) {
          manifest.push({ path: rel, size: info.size, sha256: known.sha256 })
          reservedBytes += info.size
          reused += 1
          continue
        }
        toHash.push({ rel, size: info.size, mtimeMs: info.mtimeMs })
        reservedBytes += info.size
      }

      const hashedEntries = await mapLimit(toHash, HASH_CONCURRENCY, async (item) => {
        const source = join(input.workspacePath, item.rel)
        try {
          const stored = await this.storeBlob(source)
          const fresh = await stat(source).catch(() => null)
          return {
            rel: item.rel,
            entry: {
              size: fresh?.size ?? stored.size,
              mtimeMs: fresh?.mtimeMs ?? item.mtimeMs,
              sha256: stored.sha256,
            } satisfies IndexEntry,
          }
        } catch {
          return null
        }
      })

      for (let index = 0; index < hashedEntries.length; index += 1) {
        const result = hashedEntries[index]
        const item = toHash[index]
        if (!item) continue
        if (!result) {
          skipped += 1
          errors += 1
          reservedBytes -= item.size
          missing.set(item.rel, item.size)
          continue
        }
        state.index.set(result.rel, result.entry)
        manifest.push({ path: result.rel, size: result.entry.size, sha256: result.entry.sha256 })
        reservedBytes += result.entry.size - item.size
        hashed += 1
        indexDirty.value = true
      }

      mark('hash')
      manifest.sort((left, right) => left.path.localeCompare(right.path))
      const bytes = manifest.reduce((total, entry) => total + entry.size, 0)
      const complete =
        !capHit && errors === 0 && unmeasured === 0 && !(fullScan ? false : state.lastIncomplete)
      if (fullScan) state.lastIncomplete = !complete
      // A shell-triggered snapshot fires before every command; a model that
      // re-runs the same command (or a bare retry of it) would otherwise write
      // byte-identical directories. Reuse the previous snapshot only when the
      // label and the tree both match exactly and it is still fresh: rolling
      // back to it restores precisely the same bytes.
      const label = checkpointLabel(input.label)
      // Files the budget or a read error left out, grouped to top-level
      // directories the panel can offer to ignore. This is reporting only:
      // nothing here edits the ignore list behind the user's back.
      const omittedDirs = omittedDirectoryHints(sizes, missing)
      const manifestDigest = createHash('sha256')
        .update(manifest.map((entry) => `${entry.path}\u0000${entry.sha256}`).join('\n'))
        .digest('hex')
      if (input.trigger === 'shell') {
        // The candidate is the last snapshot this process wrote, not a directory
        // scan: a shell snapshot must stay cheap, and after a restart the cache
        // is simply empty (reuse is an optimisation, not a correctness rule).
        const previous = this.recentShellSnapshot.get(input.sessionId)
        if (
          previous &&
          // A `prompt` or `prerestore` snapshot is never collapsed: checkpoints
          // of those triggers are boundaries, and reusing one would leave the
          // session with no snapshot for what actually happened there.
          previous.trigger === 'shell' &&
          previous.label === label &&
          previous.manifestDigest === manifestDigest &&
          Date.now() - Date.parse(previous.createdAt) < CHECKPOINT_SHELL_REUSE_MS &&
          // Retention may have evicted it since; never hand back a dead id.
          (await stat(join(this.checkpointRoot(input.sessionId, previous.id), META_FILE)).catch(
            () => null,
          ))
        ) {
          if (indexDirty.value) {
            await this.saveIndex(input.workspacePath, state).catch(() => undefined)
          }
          reusedSnapshot = { ...previous, scan: 'reuse' }
          return reusedSnapshot
        }
      }
      // The first snapshot of a session is its baseline. Change review and the
      // per-file revert compare against it, so it must stay pinned: "the oldest
      // still retained" slides forward every time retention evicts a snapshot
      // and would silently change what "before the run" means.
      const baseline = await this.isFirstSnapshot(input.sessionId)
      const id = randomUUID()
      const dir = this.checkpointRoot(input.sessionId, id)
      await mkdir(dir, { recursive: true })
      const meta: CheckpointMeta = {
        version: 2,
        id,
        sessionId: input.sessionId,
        workspacePath: input.workspacePath,
        label: label,
        createdAt: now(),
        messageCount: Math.max(0, Math.round(input.messageCount)),
        files: manifest.length,
        bytes,
        trigger: input.trigger,
        complete,
        skipped,
        hashed,
        reused,
        scan: fullScan ? 'full' : 'fast',
        manifestDigest,
        ...(baseline ? { baseline: true } : {}),
        scope,
        ...(omittedDirs.length > 0 ? { omittedDirs } : {}),
      }
      // Manifest first: a crash in between leaves a directory without meta,
      // which maintenance treats as abandoned.
      await writeFile(join(dir, MANIFEST_FILE), JSON.stringify(manifest), {
        encoding: 'utf8',
        mode: 0o600,
      })
      await writeFile(join(dir, META_FILE), JSON.stringify(meta), {
        encoding: 'utf8',
        mode: 0o600,
      })
      await this.prune(
        input.sessionId,
        Math.max(MIN_RETENTION, input.retention),
        input.protectIds ?? [],
      )
      if (indexDirty.value) {
        await this.saveIndex(input.workspacePath, state).catch(() => undefined)
      }
      mark('write')
      this.recentShellSnapshot.set(input.sessionId, meta)
      return meta
    }, comparePath(resolve(input.workspacePath)))

    if (traceStart) {
      trace['total'] = Date.now() - traceStart
      console.error(
        `[checkpoint-trace] ${JSON.stringify({ trigger: input.trigger, label: input.label, files: meta.files, bytes: meta.bytes, hashed: meta.hashed, reused: meta.reused, complete: meta.complete, ...trace })}`,
      )
    }

    // Persist the incremental byte count even when the maintenance gate below
    // decides no scan is needed (the common case). Otherwise a crash would lose
    // the bytes written by this snapshot.
    if (this.maintenanceStateDirty) await this.saveMaintenanceState()

    // Keep the store bounded without paying a full scan on every snapshot.
    // A pre-restore safety snapshot is different: the restore is waiting on it
    // and a full scan there would only delay the operation it protects.
    // A reused snapshot did not grow the store, so it needs no sweep either.
    //
    // 维护是副线，绝不在这条路径上 await：快照本身是对话的关键路径（`shell` 前
    // 快照会挡住命令执行，运行前快照会挡住第一个工具），而一次维护可能走全盘扫描
    // 几十秒。排进副线队列后，会话在跑时它自动让路，失败只记日志；没有队列
    // （CLI / 测试）时维持原来的就地等待语义，避免改变调用方对磁盘占用的假设。
    if (input.trigger !== 'prerestore' && !reusedSnapshot) {
      const scheduler = appState.background
      if (scheduler) {
        void scheduler.schedule(
          'checkpoint-maintenance',
          () => this.maintain({ maxBytes }),
          { whenIdle: true, delayMs: 500, timeoutMs: 10 * 60_000, retryDelayMs: 30_000 },
        )
      } else {
        await this.maintain({ maxBytes }).catch(() => undefined)
      }
    }
    return meta
  }

  async restore(
    sessionId: string,
    checkpointId: string,
    mode: CheckpointRestoreMode,
  ): Promise<CheckpointRestoreResult> {
    return this.exclusive(async () => {
      // The restore rewrites the tree, so a snapshot cached a moment ago no
      // longer describes what is on disk.
      this.recentShellSnapshot.delete(sessionId)
      const meta = await this.readMeta(sessionId, checkpointId)
      if (!meta) throw new Error('Checkpoint not found')
      const session = this.store.session(sessionId)
      if (!session) throw new Error('Session not found')
      if (mode !== 'code' && mode !== 'conversation' && mode !== 'both') {
        throw new Error('Invalid restore mode')
      }
      if ((mode === 'code' || mode === 'both') && !meta.complete) {
        throw new Error('Incomplete checkpoint cannot restore files safely')
      }

      let restoredFiles = 0
      let removedFiles = 0
      let safety: Checkpoint | null = null
      if (mode === 'code' || mode === 'both') {
        const checkpointWorkspace = await realpath(meta.workspacePath).catch(() => null)
        const currentWorkspace = await realpath(session.workspacePath).catch(() => null)
        if (
          !checkpointWorkspace ||
          !currentWorkspace ||
          comparePath(checkpointWorkspace) !== comparePath(currentWorkspace)
        ) {
          throw new Error('Checkpoint belongs to a different workspace')
        }

        const dir = this.checkpointRoot(sessionId, checkpointId)
        const manifest = await this.manifestOrThrow(dir)
        const known = new Set<string>()

        // Verify the whole manifest and every destination path before writing
        // anything, so a damaged snapshot cannot leave a half-restored tree.
        const verified: Array<{ rel: string; source: string; target: string }> = []
        for (const entry of manifest) {
          if (!safeRelative(entry.path)) continue
          const rel = normalizeRel(entry.path)
          const source = await this.verifyEntry(meta.version, dir, entry)
          const target = resolve(session.workspacePath, rel)
          const within = relative(session.workspacePath, target)
          if (within.startsWith('..') || isAbsolute(within)) {
            throw new Error(`Checkpoint path escapes the workspace: ${rel}`)
          }
          verified.push({ rel, source, target })
        }

        // A restore overwrites and deletes user files, so it has to be undoable.
        // Snapshot the current workspace first; the target checkpoint is pinned
        // so this new snapshot's eviction pass cannot delete what we are about
        // to apply. If the snapshot cannot be taken, the restore is aborted
        // instead of destroying data with no way back.
        const settings = this.store.settings()
        try {
          safety = await this.create({
            sessionId,
            workspacePath: session.workspacePath,
            label: '回退前自动快照',
            messageCount: session.messages.length,
            trigger: 'prerestore',
            retention: settings.checkpointRetention,
            maxBytes: settings.checkpointMaxBytes,
            ignore: settings.checkpointIgnore,
            scope: settings.checkpointScope,
            protectIds: [checkpointId],
          })
        } catch (error) {
          throw new Error(
            `无法创建回退前快照，已取消回退：${error instanceof Error ? error.message : String(error)}`,
          )
        }

        // The safety snapshot normally covers every file being overwritten. If
        // it came back incomplete (budget cap or unreadable file) it may miss
        // some of them, so fall back to copying each one into the trash.
        const safetyComplete = safety?.complete === true
        const openTrash = this.trashOpener(sessionId)
        for (const item of verified) {
          await mkdir(dirname(item.target), { recursive: true })
          if (!safetyComplete) {
            const current = await lstat(item.target).catch(() => null)
            if (current?.isFile()) await this.trashCopy(await openTrash(), item.rel, item.target)
          }
          await this.overwriteFromSnapshot(item.source, item.target, item.rel)
          known.add(comparePath(item.rel))
          restoredFiles += 1
        }

        // A `code` snapshot never held the workspace's other files, so deleting
        // whatever the manifest does not list would destroy data it could not
        // restore. Restrict such a restore to overwriting what it captured.
        if (meta.complete && meta.scope !== 'code') {
          const removeExtras = async (relativePath: string): Promise<void> => {
            const absolute = relativePath
              ? join(session.workspacePath, relativePath)
              : session.workspacePath
            let entries
            try {
              entries = await readdir(absolute, { withFileTypes: true })
            } catch {
              return
            }
            for (const entry of entries) {
              if (entry.isSymbolicLink()) continue
              const rel = normalizeRel(
                relativePath ? join(relativePath, entry.name) : entry.name,
              )
              if (entry.isDirectory()) {
                // Directories a snapshot never captured (build output, scratch,
                // checkpoints) are not in the manifest by design. Deleting their
                // files here would destroy data no rollback point could restore.
                if (
                  SKIP_DIRS.has(entry.name) ||
                  isEphemeralDirName(entry.name) ||
                  entry.name === '.pilot-checkpoints'
                ) {
                  continue
                }
                await removeExtras(rel)
                continue
              }
              if (!entry.isFile()) continue
              if (known.has(comparePath(rel))) continue
              // Snapshotting intentionally leaves binary/media files and files
              // over the size limit out of the manifest. They were never
              // captured, so deleting them here would destroy user data that
              // the snapshot could not restore. Apply the same rules as create.
              if (hasSkippedExtension(rel)) continue
              const info = await stat(join(session.workspacePath, rel)).catch(() => null)
              if (!info || info.size > MAX_FILE_BYTES) continue
              await moveFile(join(session.workspacePath, rel), join(await openTrash(), rel))
              removedFiles += 1
            }
          }
          await removeExtras('')
        }
      }

      let truncatedMessages = 0
      if (mode === 'conversation' || mode === 'both') {
        truncatedMessages = await this.store.truncateMessages(sessionId, meta.messageCount)
      }
      const updated = this.store.session(sessionId)
      if (!updated) throw new Error('Session not found after restore')
      return {
        checkpoint: meta,
        session: updated,
        restoredFiles,
        removedFiles,
        truncatedMessages,
        safetyCheckpointId: safety?.id,
      }
    }, this.workspaceLockKey(sessionId))
  }

  async removeSession(sessionId: string): Promise<void> {
    await rm(this.sessionRoot(sessionId), { recursive: true, force: true }).catch(() => undefined)
  }

  /**
   * Sweep unreferenced blobs and enforce the global size budget.
   *
   * The scan is all-or-nothing: if any manifest is present but unreadable, the
   * reference set cannot be trusted and nothing is deleted. Snapshots whose
   * `meta.json` was never written (crash during create) are removed instead.
   *
   * A full scan is expensive on a large store, so it only runs when the
   * persisted estimate says the budget is exceeded, when the weekly audit is
   * due, or when forced. `lastMaintenanceAt` also throttles repeated attempts
   * while a run is writing snapshots.
   */
  async maintain(options: { maxBytes?: number; force?: boolean } = {}): Promise<void> {
    const maxBytes = clampGlobalBytes(options.maxBytes)
    const force = options.force === true
    const startedAt = Date.now()
    // Every snapshot calls this when it finishes, but a pass is only due every
    // five minutes. Deciding that before taking the store-wide gate is the
    // difference between a no-op and a stall: a store-wide task waits for every
    // running snapshot (`drainRunning`) *and* blocks the first snapshot of any
    // new run in any workspace until it is done. Two scheduled runs snapshotting
    // before each shell therefore kept a fresh no-op in that gate almost
    // continuously, and a task typed by hand in another workspace waited for
    // minutes before its own first snapshot started.
    if (!force && !this.maintenanceDue(maxBytes, startedAt)) return
    await this.exclusive(
      async () => {
        try {
          await this.runMaintenance(maxBytes, startedAt, force)
        } catch (error) {
          // A queued snapshot wins: leave the persisted state untouched so the
          // next idle moment retries instead of blocking the run.
          if (!(error instanceof MaintenanceDeferred)) throw error
        }
      },
      undefined,
      { givesWay: true },
    ).catch((error: unknown) => {
      // `drainRunning` defers before the task body runs, so the deferral can
      // surface from the gate itself.
      if (!(error instanceof MaintenanceDeferred)) throw error
    })
  }

  /**
   * Lock-free version of the throttle at the top of `runMaintenance`: does a
   * pass have anything to do?
   *
   * `true` while the persisted state is unloaded, because only a pass can load
   * it (that happens once per launch). Both this and `runMaintenance` read the
   * same fields, so a `false` here is exactly the early return there — with no
   * gate, no `drainRunning` and no wait for the snapshots in flight.
   */
  private maintenanceDue(maxBytes: number, at: number): boolean {
    const state = this.maintenanceState
    if (!state) return true
    if (at - state.lastTrashSweepAt >= TRASH_SWEEP_INTERVAL_MS) return true
    const lastRun = Math.max(this.lastMaintenance, state.lastMaintenanceAt)
    if (lastRun > 0 && at - lastRun < MAINTENANCE_INTERVAL_MS) return false
    const usage = state.blobBytes + state.legacyBytes
    const auditDue = at - state.lastAuditAt >= MAINTENANCE_AUDIT_INTERVAL_MS
    if (usage <= maxBytes && !auditDue) return false
    if (
      usage > maxBytes &&
      !auditDue &&
      state.overBudgetAt !== undefined &&
      at - state.overBudgetAt < OVER_BUDGET_RETRY_MS &&
      state.blobBytes < (state.overBudgetBytes ?? 0) * OVER_BUDGET_GROWTH
    ) {
      return false
    }
    return true
  }

  /** The body of `maintain`, split out so a deferral can unwind cleanly. */
  private async runMaintenance(maxBytes: number, startedAt: number, force: boolean): Promise<void> {
    const state = await this.loadMaintenanceState()
    // Trash has its own budget and is independent from the snapshot store.
    // Sweep it daily even when the blob gate below skips the full scan.
    if (state && startedAt - state.lastTrashSweepAt >= TRASH_SWEEP_INTERVAL_MS) {
      await this.sweepTrash().catch(() => undefined)
      state.lastTrashSweepAt = startedAt
      this.maintenanceStateDirty = true
      await this.saveMaintenanceState()
    }
    const lastRun = Math.max(this.lastMaintenance, state?.lastMaintenanceAt ?? 0)
    if (!force && lastRun > 0 && startedAt - lastRun < MAINTENANCE_INTERVAL_MS) {
      return
    }
    if (!force && state) {
      const usage = state.blobBytes + state.legacyBytes
      const auditDue = startedAt - state.lastAuditAt >= MAINTENANCE_AUDIT_INTERVAL_MS
      if (usage <= maxBytes && !auditDue) return
      // The never-evicted newest snapshots can pin the store over budget, in
      // which case another scan frees nothing. Wait for the estimate to grow
      // (or the audit) instead of rescanning every five minutes.
      if (
        usage > maxBytes &&
        !auditDue &&
        state.overBudgetAt !== undefined &&
        startedAt - state.overBudgetAt < OVER_BUDGET_RETRY_MS &&
        state.blobBytes < (state.overBudgetBytes ?? 0) * OVER_BUDGET_GROWTH
      ) {
        return
      }
    }
    this.lastMaintenance = startedAt
    if (!state) await this.sweepTrash().catch(() => undefined)
    const scan = await this.scanAll()
    if (!scan) {
      // Keep the throttle so a corrupt manifest does not force a full scan on
      // every launch; leave the byte estimate untouched until the next audit.
      if (state) {
        state.lastMaintenanceAt = startedAt
        await this.saveMaintenanceState()
      }
      return
    }
    let blobBytes = await this.sweepBlobs(scan.hashes)
    let legacyBytes = scan.legacyBytes
    if (blobBytes + legacyBytes > maxBytes) {
      const capped = await this.enforceGlobalCap(maxBytes, scan, blobBytes, true)
      blobBytes = capped.blobBytes
      legacyBytes = capped.legacyBytes
      if (capped.over) {
        // Still over budget with baselines pinned: the hard limit wins.
        const retry = await this.scanAll()
        if (retry) {
          const forced = await this.enforceGlobalCap(maxBytes, retry, blobBytes, false)
          blobBytes = forced.blobBytes
          legacyBytes = forced.legacyBytes
        }
      }
    }
    const overBudget = blobBytes + legacyBytes > maxBytes
    this.maintenanceState = {
      version: MAINTENANCE_STATE_VERSION,
      blobBytes,
      legacyBytes,
      lastMaintenanceAt: startedAt,
      lastAuditAt: startedAt,
      lastTrashSweepAt: state?.lastTrashSweepAt ?? startedAt,
      ...(overBudget
        ? { overBudgetAt: startedAt, overBudgetBytes: blobBytes }
        : {}),
    }
    this.maintenanceStatePromise = Promise.resolve(this.maintenanceState)
    this.maintenanceStateDirty = false
    this.countedBlobs.clear()
    await this.saveMaintenanceState()
  }

  private async scanAll(): Promise<ScanResult | null> {
    const refs: CheckpointRef[] = []
    const hashes = new Set<string>()
    let legacyBytes = 0
    let steps = 0
    const yieldIfNeeded = async (): Promise<void> => {
      // A run's first snapshot is queued behind this walk; let it through.
      if (this.pendingSnapshotWaiters > 0) throw new MaintenanceDeferred()
      steps += 1
      if (steps % YIELD_EVERY === 0) await yieldEventLoop()
    }
    let sessions
    try {
      sessions = await readdir(this.root, { withFileTypes: true })
    } catch {
      // Never sweep without a complete view of the store: a permission or I/O
      // error must not look like "no snapshots reference these blobs".
      return null
    }
    for (const session of sessions) {
      if (!session.isDirectory() || session.name === BLOBS_DIR || session.name === TRASH_DIR) continue
      if (!/^[A-Za-z0-9_-]{1,120}$/.test(session.name)) continue
      let entries
      try {
        entries = await readdir(join(this.root, session.name), { withFileTypes: true })
      } catch {
        return null
      }
      await yieldIfNeeded()
      for (const entry of entries) {
        if (!entry.isDirectory()) continue
        if (!/^[A-Za-z0-9-]{1,120}$/.test(entry.name)) continue
        const loaded = await this.loadMeta(session.name, entry.name)
        const dir = join(this.root, session.name, entry.name)
        if (loaded.state === 'missing') {
          // Crash between mkdir and meta.json: not a listable snapshot.
          await rm(dir, { recursive: true, force: true }).catch(() => undefined)
          await yieldIfNeeded()
          continue
        }
        if (loaded.state === 'invalid') return null
        const manifest = await this.loadManifest(dir)
        if (!manifest) return null
        for (const item of manifest) hashes.add(item.sha256)
        refs.push({ sessionId: session.name, dir, meta: loaded.meta })
        if (loaded.meta.version === 1) legacyBytes += Math.max(0, loaded.meta.bytes)
        await yieldIfNeeded()
      }
    }
    return { refs, hashes, legacyBytes }
  }

  /**
   * Delete blobs no manifest references and return the bytes kept.
   *
   * Summing kept blob sizes here avoids a second full `stat` walk solely to
   * measure the store. Orphans are removed, so they are not part of the total.
   */
  private async sweepBlobs(hashes: Set<string>): Promise<number> {
    await rm(join(this.blobsRoot, BLOB_TEMP_DIR), { recursive: true, force: true }).catch(
      () => undefined,
    )
    let prefixes
    try {
      prefixes = await readdir(this.blobsRoot)
    } catch {
      return 0
    }
    let bytes = 0
    let steps = 0
    const yieldIfNeeded = async (): Promise<void> => {
      // A run's first snapshot is queued behind this walk; let it through.
      if (this.pendingSnapshotWaiters > 0) throw new MaintenanceDeferred()
      steps += 1
      if (steps % YIELD_EVERY === 0) await yieldEventLoop()
    }
    for (const prefix of prefixes) {
      if (!/^[0-9a-f]{2}$/.test(prefix)) continue
      const dir = join(this.blobsRoot, prefix)
      let names
      try {
        names = await readdir(dir)
      } catch {
        continue
      }
      let kept = 0
      for (const name of names) {
        if (hashes.has(name)) {
          kept += 1
          // This pass sees every remaining blob, so it both refreshes and prunes
          // the in-process cache that `existingBlobs` trusts.
          this.knownBlobs.add(name)
          const info = await stat(join(dir, name)).catch(() => null)
          if (info?.isFile()) bytes += info.size
          await yieldIfNeeded()
          continue
        }
        await rm(join(dir, name), { force: true }).catch(() => undefined)
        this.knownBlobs.delete(name)
        await yieldIfNeeded()
      }
      if (kept === 0 && names.length > 0) {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined)
      }
    }
    return bytes
  }

  /**
   * Evict snapshots until the blob store fits `maxBytes`. `over` is true when
   * the budget is still exceeded, which only happens when everything left is
   * protected.
   */
  private async enforceGlobalCap(
    maxBytes: number,
    initial: ScanResult,
    initialBlobBytes: number,
    protectBaselines = true,
  ): Promise<{ over: boolean; blobBytes: number; legacyBytes: number }> {
    let scan = initial
    let blobBytes = initialBlobBytes
    let usage = blobBytes + scan.legacyBytes
    for (let round = 0; round < MAINTENANCE_MAX_ROUNDS && usage > maxBytes; round += 1) {
      // Always keep the newest snapshot of every session: it is the baseline
      // users are most likely to need.
      const protectedKeys = new Set<string>()
      const newestBySession = new Map<string, CheckpointRef>()
      for (const ref of scan.refs) {
        const current = newestBySession.get(ref.sessionId)
        if (!current || ref.meta.createdAt > current.meta.createdAt) {
          newestBySession.set(ref.sessionId, ref)
        }
      }
      for (const ref of newestBySession.values()) protectedKeys.add(refKey(ref))
      // Baselines are what review and per-file revert compare against; evicting
      // one would silently redefine "before the run" for that session. The hard
      // budget still wins: `maintain` retries with this disabled.
      if (protectBaselines) {
        for (const ref of scan.refs) {
          if (ref.meta.baseline) protectedKeys.add(refKey(ref))
        }
      }

      const candidates = scan.refs
        .filter((ref) => !protectedKeys.has(refKey(ref)))
        .sort((left, right) => left.meta.createdAt.localeCompare(right.meta.createdAt))
      if (candidates.length === 0) {
        return { over: usage > maxBytes, blobBytes, legacyBytes: scan.legacyBytes }
      }

      // Delete at least the overshoot before paying for another full scan.
      // Logical sizes over-count shared blobs, so this still tends to free
      // less than the target; the progress check below stops when it frees
      // nothing at all rather than deleting history for another four rounds.
      const target = usage - maxBytes
      let freed = 0
      const doomed = new Set<string>()
      for (const ref of candidates) {
        if (doomed.size > 0 && freed >= target) break
        doomed.add(refKey(ref))
        freed += Math.max(0, ref.meta.bytes)
      }
      if (doomed.size === 0) {
        return { over: usage > maxBytes, blobBytes, legacyBytes: scan.legacyBytes }
      }
      for (const ref of scan.refs) {
        if (!doomed.has(refKey(ref))) continue
        await rm(ref.dir, { recursive: true, force: true }).catch(() => undefined)
      }

      const before = blobBytes
      const next = await this.scanAll()
      if (!next) return { over: usage > maxBytes, blobBytes, legacyBytes: scan.legacyBytes }
      blobBytes = await this.sweepBlobs(next.hashes)
      scan = next
      usage = blobBytes + scan.legacyBytes
      // Shared blobs make `meta.bytes` promise far more than eviction can
      // return. Once a whole round frees almost nothing, deleting more
      // snapshots only loses history; report the store as over budget.
      if (before - blobBytes < MIN_EVICT_PROGRESS_BYTES) break
    }
    return { over: usage > maxBytes, blobBytes, legacyBytes: scan.legacyBytes }
  }
}

/**
 * A checkpoint service that does nothing.
 *
 * Products that are not aimed at source code (Dream is an everyday assistant:
 * documents, spreadsheets, notes, ledgers) have no use for a pre-run workspace
 * snapshot. Removing the feature from every call site would fork the kernel into
 * two versions, so the interface stays and the implementation becomes inert: the
 * agent still calls `create`, nothing is walked or written.
 *
 * The constructor sweeps whatever store an earlier build left behind, because
 * "off" should give the disk back instead of keeping a snapshot tree that no
 * panel can reach any more.
 */
export class DisabledCheckpointService extends CheckpointService {
  private readonly storeRoot: string

  constructor(baseDir: string, store: Store) {
    super(baseDir, store, { watch: false })
    this.storeRoot = join(baseDir, 'checkpoints')
  }

  override dispose(): void {}

  /** Nothing is ever snapshotted, so no directory can be new to a snapshot. */
  override noteEphemeralDir(): string | null {
    return null
  }

  override async list(): Promise<Checkpoint[]> {
    return []
  }

  override async oldest(): Promise<Checkpoint | null> {
    return null
  }

  override async readBaselineFile(): Promise<{ found: boolean; content: string | null }> {
    return { found: false, content: null }
  }

  override async revertPaths(): Promise<{ restored: number; removed: number }> {
    return { restored: 0, removed: 0 }
  }

  override async preview(): Promise<CheckpointPreview> {
    return {
      scope: 'all',
      files: 0,
      bytes: 0,
      codeFiles: 0,
      codeBytes: 0,
      omittedDirs: [],
      truncated: false,
    }
  }

  override async create(): Promise<Checkpoint> {
    return {
      id: 'disabled',
      sessionId: '',
      workspacePath: '',
      label: '',
      createdAt: new Date().toISOString(),
      messageCount: 0,
      files: 0,
      bytes: 0,
      trigger: 'manual',
      complete: false,
      skipped: 0,
    }
  }

  override async restore(): Promise<CheckpointRestoreResult> {
    throw new Error('Checkpoints are disabled in this product')
  }

  override async removeSession(): Promise<void> {}

  /** Sweep the leftover store instead of maintaining it forever. */
  override async maintain(): Promise<void> {
    await rm(this.storeRoot, { recursive: true, force: true }).catch(() => undefined)
  }
}
