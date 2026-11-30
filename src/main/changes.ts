import { basename, isAbsolute, join, relative, resolve } from 'node:path'
import { open, stat, writeFile } from 'node:fs/promises'
import type {
  RevertChangeResult,
  RevertMergeRequest,
  Session,
  SessionChange,
} from '../shared/types'
import { collectSessionArtifacts } from './agent/artifacts'
import { createUnifiedDiff } from './agent/diff'
import {
  pathTouchedByShell,
  replayWrites,
  sessionWriteSteps,
  shellTouchedPaths,
  undoWrites,
} from './agent/write-ledger'
import type { CheckpointService } from './checkpoints'
import { resolveExisting, withPathLock } from './workspace'

const MAX_FILE_BYTES = 512 * 1024
const MAX_DIFF_CHARS = 80_000
/** 交给模型合并的每份文本上限：够看清上下文，又不至于把请求撑爆。 */
const MERGE_TEXT_CHARS = 60_000

interface CurrentFile {
  state: 'text' | 'binary' | 'missing'
  content: string
  bytes: number
}

function normalizeRel(value: string): string {
  return value.split('\\').join('/')
}

async function readWorkspaceFile(root: string, relPath: string): Promise<CurrentFile> {
  let target: string
  try {
    target = await resolveExisting(root, relPath)
  } catch {
    return { state: 'missing', content: '', bytes: 0 }
  }
  const info = await stat(target).catch(() => null)
  if (!info || !info.isFile()) return { state: 'missing', content: '', bytes: 0 }
  const length = Math.min(info.size, MAX_FILE_BYTES)
  const handle = await open(target, 'r')
  try {
    const buffer = Buffer.alloc(length)
    const { bytesRead } = await handle.read(buffer, 0, length, 0)
    const sample = buffer.subarray(0, Math.min(bytesRead, 8_000))
    if (sample.includes(0)) {
      return { state: 'binary', content: '', bytes: info.size }
    }
    return {
      state: 'text',
      content: buffer.subarray(0, bytesRead).toString('utf8'),
      bytes: info.size,
    }
  } finally {
    await handle.close()
  }
}

/** Count changed lines in a unified diff, excluding headers. */
export function countDiffLines(diff: string): { added: number; removed: number } {
  let added = 0
  let removed = 0
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++') || line.startsWith('---')) continue
    if (line.startsWith('+')) added += 1
    else if (line.startsWith('-')) removed += 1
  }
  return { added, removed }
}

/**
 * Compare every file the agent wrote in this session against the session
 * baseline. The baseline is the first snapshot of the session, which the store
 * pins against retention: "the oldest still retained" would otherwise slide
 * forward and change what "before the run" means.
 */
export async function listSessionChanges(
  session: Session,
  checkpoints: CheckpointService | null,
): Promise<SessionChange[]> {
  const artifacts = collectSessionArtifacts(session.messages)
  const shellPaths = shellTouchedPaths(session.messages)
  // 这轮只跑过 shell 的会话也要列出文件：返回空列表等于告诉用户“什么都没改”。
  if (artifacts.length === 0 && shellPaths.size === 0) return []
  const baseline = checkpoints ? await checkpoints.oldest(session.id) : null
  const changes: SessionChange[] = []
  const listed = new Set<string>()

  for (const artifact of artifacts) {
    const path = normalizeRel(artifact.path)
    listed.add(path.toLowerCase())
    const outsideLedger = pathTouchedByShell(shellPaths, path)
    const current = await readWorkspaceFile(session.workspacePath, path)
    if (current.state === 'binary') {
      changes.push({
        path,
        name: artifact.name,
        action: artifact.action,
        status: 'unreadable',
        diff: '',
        added: 0,
        removed: 0,
        canRevert: Boolean(baseline),
        outsideLedger,
        note: '二进制文件无法预览差异。',
      })
      continue
    }
    if (!baseline) {
      changes.push({
        path,
        name: artifact.name,
        action: artifact.action,
        status: current.state === 'missing' ? 'deleted' : 'modified',
        diff: '',
        added: 0,
        removed: 0,
        canRevert: false,
        outsideLedger,
        note: '这个会话没有可用的基线回退点，无法安全撤销。',
      })
      continue
    }

    const snapshot = await checkpoints!.readBaselineFile(session.id, baseline.id, path).catch(
      () => null,
    )
    if (snapshot === null) {
      changes.push({
        path,
        name: artifact.name,
        action: artifact.action,
        status: 'unreadable',
        diff: '',
        added: 0,
        removed: 0,
        canRevert: false,
        outsideLedger,
        note: '基线快照读取失败，无法比较或撤销。',
      })
      continue
    }
    if (snapshot.found && snapshot.content === null) {
      changes.push({
        path,
        name: artifact.name,
        action: artifact.action,
        status: 'unreadable',
        diff: '',
        added: 0,
        removed: 0,
        canRevert: true,
        outsideLedger,
        note: '基线中的这个文件是二进制内容，无法预览差异，但仍可撤销。',
      })
      continue
    }

    const baselineContent = snapshot.found ? snapshot.content ?? '' : ''
    const currentContent = current.state === 'text' ? current.content : ''
    const status: SessionChange['status'] = snapshot.found
      ? current.state === 'missing'
        ? 'deleted'
        : 'modified'
      : 'added'
    const diff = baseline.complete || snapshot.found
      ? createUnifiedDiff(path, baselineContent, currentContent).slice(0, MAX_DIFF_CHARS)
      : ''
    const counts = countDiffLines(diff)
    const canRevert = snapshot.found || baseline.complete
    changes.push({
      path,
      name: artifact.name,
      action: artifact.action,
      status,
      diff,
      ...counts,
      canRevert,
      outsideLedger,
      ...(canRevert
        ? outsideLedger
          ? {
              note: '这个文件也被终端命令改过，写账本里没有那部分内容；撤销只能整文件覆盖，可能冲掉别的会话写的行。',
            }
          : {}
        : { note: '基线回退点不完整，无法确认这个文件是否为新建，已禁用撤销。' }),
    })
  }

  changes.push(
    ...(await listBlindSpots(session.workspacePath, shellPaths, listed, Boolean(baseline))),
  )
  return changes
}

/** 从改动列表里一次性最多列多少个只由 shell 改过的文件。 */
const MAX_BLIND_SPOTS = 100

/**
 * shell 改过、但不在写账本里的文件。
 *
 * 这类文件在 `messages` 里只有一行命令，没有写入内容也没有 oldText/newText，
 * 所以既没法预览差异也没法逐行撤销。以前的做法是直接不显示 —— 用户看到的
 * 「变更列表」于是漏掉了真实改过的文件。现在把它们单独列出来并带上
 * `outsideLedger`，让用户知道这里的撤销是整文件覆盖而不是反向补丁。
 */
async function listBlindSpots(
  root: string,
  shellPaths: Set<string>,
  listed: Set<string>,
  hasBaseline: boolean,
): Promise<SessionChange[]> {
  const out: SessionChange[] = []
  for (const candidate of shellPaths) {
    if (out.length >= MAX_BLIND_SPOTS) break
    const rel = workspaceRelative(root, candidate)
    if (!rel) continue
    const key = rel.toLowerCase()
    if (listed.has(key)) continue
    listed.add(key)
    const info = await stat(join(root, rel)).catch(() => null)
    if (!info?.isFile()) continue
    if (info.size > MAX_FILE_BYTES) {
      out.push({
        path: rel,
        name: basename(rel),
        action: 'write',
        status: 'unreadable',
        diff: '',
        added: 0,
        removed: 0,
        canRevert: hasBaseline,
        outsideLedger: true,
        note: '这个文件由终端命令修改，且超过 512 KB，无法预览差异；撤销只能整文件覆盖。',
      })
      continue
    }
    out.push({
      path: rel,
      name: basename(rel),
      action: 'write',
      status: 'modified',
      diff: '',
      added: 0,
      removed: 0,
      canRevert: hasBaseline,
      outsideLedger: true,
      note: '这个文件由终端命令修改，写账本里没有它的内容，无法逐行撤销；撤销会用基线快照整文件覆盖。',
    })
  }
  return out
}

/** shell 命令里的路径 token → 工作区内相对路径；在工作区外就返回 null。 */
function workspaceRelative(root: string, candidate: string): string | null {
  const absolute = isAbsolute(candidate) ? candidate : resolve(root, candidate)
  const rel = relative(root, absolute)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null
  return normalizeRel(rel)
}

// 撤销一个文件时优先走反向补丁：只撤本会话自己的编辑，会话 B 写的行不受影响。
// 只有反向补丁不适用（二进制、超大、账本断了）时才退回原来的整文件基线覆盖。
export async function revertSessionFile(
  session: Session,
  checkpoints: CheckpointService | null,
  path: string,
): Promise<RevertChangeResult> {
  if (!checkpoints) throw new Error('回退点服务未初始化')
  const rel = normalizeRel(path)
  const steps = sessionWriteSteps(session.messages, rel)
  // shell 改过的文件不在写账本里，但仍然是这个会话改的：允许撤销，只是只能整文件覆盖。
  const outsideLedger = pathTouchedByShell(shellTouchedPaths(session.messages), rel)
  const known =
    steps.length > 0 ||
    outsideLedger ||
    collectSessionArtifacts(session.messages).some(
      (artifact) => normalizeRel(artifact.path).toLowerCase() === rel.toLowerCase(),
    )
  if (!known) throw new Error('这个文件不是本次会话修改的产物')
  const baseline = await checkpoints.oldest(session.id)
  if (!baseline) throw new Error('这个会话没有可用的基线回退点')
  const root = session.workspacePath

  const snapshot = await checkpoints.readBaselineFile(session.id, baseline.id, rel).catch(() => null)
  if (snapshot === null) throw new Error('基线快照读取失败，无法撤销')
  const current = await readWorkspaceFile(root, rel)
  const currentText = current.state === 'missing' ? null : current.content
  const baselineText = snapshot.found ? snapshot.content : null
  const baselineBinary = snapshot.found && snapshot.content === null

  const usable =
    steps.length > 0 && !baselineBinary && current.state !== 'binary' && current.bytes <= MAX_FILE_BYTES
  if (usable) {
    const outcome = undoWrites({ current: currentText, baseline: baselineText, steps })
    if (outcome.status === 'ok') {
      const target = await resolveExisting(root, rel)
      await withPathLock(target, async () => {
        await writeFile(target, outcome.text, 'utf8')
      })
      return { path: rel, restored: true, removed: false, strategy: 'reverse-apply' }
    }
    if (outcome.status === 'delete') {
      const result = await checkpoints.revertPaths(session.id, baseline.id, [rel])
      return {
        path: rel,
        restored: result.restored > 0,
        removed: result.removed > 0,
        strategy: 'reverse-apply',
      }
    }
    return {
      path: rel,
      restored: false,
      removed: false,
      strategy: 'none',
      merge: buildMergeRequest({
        rel,
        baseline: baselineText,
        expected: replayWrites(baselineText, steps),
        current: currentText,
        reason: outcome.reason as RevertMergeRequest['reason'],
        outsideLedger,
      }),
    }
  }

  // 兜底：没有账本（例如文件只被 shell 改过）、二进制或超过大小上限。
  // 这是原来的行为 —— 用基线整文件盖回去，会连别人写的行一起覆盖，所以显式标记。
  const result = await checkpoints.revertPaths(session.id, baseline.id, [rel])
  return {
    path: rel,
    restored: result.restored > 0,
    removed: result.removed > 0,
    strategy: 'whole-file',
    ...(outsideLedger && steps.length === 0
      ? { note: '这个文件由终端命令修改，写账本里没有它的内容，只能整文件覆盖；其他会话在这个文件里写的行会被一起冲掉。' }
      : {}),
  }
}

function buildMergeRequest(input: {
  rel: string
  baseline: string | null
  expected: string | null
  current: string | null
  reason: RevertMergeRequest['reason']
  outsideLedger: boolean
}): RevertMergeRequest {
  const baseline = clipMergeText(input.baseline)
  const expected = clipMergeText(input.expected)
  const current = clipMergeText(input.current)
  return {
    path: input.rel,
    baseline: baseline.text,
    expected: expected.text,
    current: current.text,
    reason: input.reason,
    outsideLedger: input.outsideLedger,
    truncated: baseline.truncated || expected.truncated || current.truncated,
  }
}

function clipMergeText(value: string | null): { text: string | null; truncated: boolean } {
  if (value === null) return { text: null, truncated: false }
  if (value.length <= MERGE_TEXT_CHARS) return { text: value, truncated: false }
  return { text: `${value.slice(0, MERGE_TEXT_CHARS)}\n…（内容过长，已截断）`, truncated: true }
}
