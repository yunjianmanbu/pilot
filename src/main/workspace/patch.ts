// apply_patch: tolerant occurrence matching, retry snippets, unified diff.
// Split out of src/main/workspace.ts; statements are moved verbatim.
import { spawn, type ChildProcess } from 'node:child_process'
import { readFile, stat, writeFile } from 'node:fs/promises'
import { relative } from 'node:path'
import type { FileNode, FilePreview, ShellInterpreter } from '../../shared/types'
import {
  mediaFileUrlFor,
  mediaDirUrlFor,
  mediaUrlFor,
  dirOf,
  isTextKind,
  previewKindOf,
  type PreviewKind,
} from '../../shared/media'
import { createUnifiedDiff } from '../agent/diff'
import { ephemeralDirSegment, looksEphemeralDirPath } from '../../shared/checkpoint-ignore'
import { gitBashLoginEnvironment, resolveShellLaunch } from '../shell'
import { diskSpace, diskWarning } from '../system-info'
import { resolveForWrite, toPosix, workspaceRoot } from './shared'
import { invalidateSearchCache } from './search-collect'
import { withPathLock } from './lock'

export interface PatchEdit {
  oldText: string
  newText: string
  replaceAll: boolean
}

export function patchEdits(args: Record<string, unknown>): PatchEdit[] {
  if (Array.isArray(args['edits'])) {
    const edits: PatchEdit[] = []
    for (const entry of (args['edits'] as unknown[]).slice(0, 20)) {
      if (!entry || typeof entry !== 'object') continue
      const record = entry as Record<string, unknown>
      const oldText = typeof record['oldText'] === 'string' ? record['oldText'] : ''
      const newText = typeof record['newText'] === 'string' ? record['newText'] : null
      if (!oldText || newText === null) continue
      edits.push({ oldText, newText, replaceAll: record['replaceAll'] === true })
    }
    return edits
  }
  const oldText = typeof args['oldText'] === 'string' ? args['oldText'] : ''
  const newText = typeof args['newText'] === 'string' ? args['newText'] : null
  if (!oldText || newText === null) return []
  return [{ oldText, newText, replaceAll: args['replaceAll'] === true }]
}

export interface Occurrence {
  index: number
  length: number
}

export function occurrences(text: string, needle: string): Occurrence[] {
  const found: Occurrence[] = []
  let from = 0
  for (;;) {
    const index = text.indexOf(needle, from)
    if (index === -1) break
    found.push({ index, length: needle.length })
    from = index + Math.max(1, needle.length)
  }
  return found
}

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function tolerantOccurrences(text: string, needle: string): Occurrence[] {
  const lines = needle.replace(/\r\n/g, '\n').split('\n')
  const pattern = lines
    .map((line) => `${escapeRegExp(line.replace(/[ \t]+$/, ''))}[ \\t]*`)
    .join('\\r?\\n')
  const matcher = new RegExp(pattern, 'g')
  const found: Occurrence[] = []
  let match: RegExpExecArray | null
  while ((match = matcher.exec(text)) !== null) {
    found.push({ index: match.index, length: match[0].length })
    if (match[0].length === 0) matcher.lastIndex += 1
  }
  return found
}

export function lineNumberAt(text: string, index: number): number {
  let line = 1
  for (let cursor = 0; cursor < index && cursor < text.length; cursor += 1) {
    if (text.charCodeAt(cursor) === 10) line += 1
  }
  return line
}

export const PATCH_SNIPPET_CONTEXT = 2
export const PATCH_SNIPPET_LINE_CHARS = 200
export const PATCH_SNIPPET_MAX_CHARS = 1_200

/**
 * Quote the real file text around a line so a failed patch can be repaired in
 * one retry. Without it the model has to re-read the whole file just to learn
 * how its `oldText` is actually spelled (indentation, commas, quotes).
 */
export function patchFailureSnippet(text: string, line: number): string {
  const lines = text.split(/\r?\n/)
  const from = Math.max(1, line - PATCH_SNIPPET_CONTEXT)
  const to = Math.min(lines.length, line + PATCH_SNIPPET_CONTEXT)
  const width = String(to).length
  const render = (cursor: number): string => {
    const marker = cursor === line ? '>' : ' '
    const raw = lines[cursor - 1] ?? ''
    const clipped =
      raw.length > PATCH_SNIPPET_LINE_CHARS ? `${raw.slice(0, PATCH_SNIPPET_LINE_CHARS)}…` : raw
    return `${marker} ${String(cursor).padStart(width, ' ')}| ${clipped}`
  }
  const rows: number[] = []
  for (let cursor = from; cursor <= to; cursor += 1) rows.push(cursor)
  // Trim the quoted block from the outside in, but never drop the hit itself.
  let rendered = rows.map(render)
  while (
    rendered.join('\n').length > PATCH_SNIPPET_MAX_CHARS &&
    rendered.length > 1
  ) {
    if (rows[0] !== line && rows.length > 2) {
      rows.shift()
    } else if (rows[rows.length - 1] !== line && rows.length > 2) {
      rows.pop()
    } else {
      rows.shift()
    }
    rendered = rows.map(render)
  }
  return rendered.join('\n')
}

/**
 * 失败时附一段不带行号前缀的原文，让模型能直接整段粘回 oldText。
 *
 * `patchFailureSnippet` 带 `> 123| ` 前缀是给人眼定位的；模型照抄时会把前缀一起
 * 发回，于是再失败一次。这里另给一份纯文本：oldText 原行数 + 前后各一行。
 */
export function patchRecoveryBlock(text: string, line: number, oldText: string): string {
  const lines = text.split(/\r?\n/)
  const want = Math.min(8, Math.max(1, oldText.replace(/\r\n/g, '\n').split('\n').length) + 2)
  const start = Math.max(1, line - 1)
  const end = Math.min(lines.length, start + want - 1)
  const chosen = lines.slice(start - 1, end)
  if (chosen.length === 0) return ''
  let block = chosen.join('\n')
  if (block.length > 600) block = `${block.slice(0, 600)}\n…`
  return `\nOr paste this block verbatim as oldText (file lines ${start}-${end}, no line numbers):\n${block}`
}

export function applyEdit(
  text: string,
  edit: PatchEdit,
): { ok: true; text: string; line: number } | { ok: false; error: string } {
  let found = occurrences(text, edit.oldText)
  if (found.length === 0 && text.includes('\r\n') && !edit.oldText.includes('\r\n')) {
    found = occurrences(text, edit.oldText.replace(/\n/g, '\r\n'))
  }
  if (found.length === 0) found = tolerantOccurrences(text, edit.oldText)
  if (found.length === 0) {
    const firstLine = edit.oldText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean)
    const hits: number[] = []
    const fileLines = text.split(/\r?\n/)
    if (firstLine && firstLine.length >= 4) {
      for (let index = 0; index < fileLines.length; index += 1) {
        if ((fileLines[index] ?? '').includes(firstLine)) hits.push(index + 1)
      }
    }
    if (hits.length === 0) {
      // 首行都命中不了时，旧文案只有「去读文件」一句：模型下一句只能再猜一次
      // 或者重复同一份 oldText。这里补上「文件多少行、最像的是哪一行」，让它
      // 能判断是读错了文件、路径串了，还是内容已经变了。
      const squashed = (firstLine ?? '').replace(/\s+/g, '').toLowerCase()
      const near: number[] = []
      // 短首行（`}`、`)`、`end`）在文件里到处都是，去掉空白后做包含匹配只会把
      // 模型引到无关行，重试一次仍旧失败。宁可只回「没找到」，也不给假位置。
      if (squashed.length >= 4) {
        for (let index = 0; index < fileLines.length; index += 1) {
          const actual = (fileLines[index] ?? '').replace(/\s+/g, '').toLowerCase()
          if (!actual) continue
          if (actual.includes(squashed) || squashed.includes(actual)) near.push(index + 1)
        }
      }
      if (near.length > 0) {
        const listed = near.slice(0, 3).join(', ')
        const others = near.length > 3 ? ` (and ${near.length - 3} more)` : ''
        return {
          ok: false,
          error: `Could not find oldText in the file (${fileLines.length} lines). Ignoring whitespace, its first line appears at line(s) ${listed}${others}:\n${patchFailureSnippet(
            text,
            near[0]!,
          )}\nRead these lines and send oldText again with the exact text, indentation included.${patchRecoveryBlock(
            text,
            near[0]!,
            edit.oldText,
          )}`,
        }
      }
      return {
        ok: false,
        error: `Could not find oldText in the file (${fileLines.length} lines; no line matches even ignoring whitespace). Re-read the file before retrying${
          firstLine ? `; the first line of oldText was "${firstLine.slice(0, 80)}"` : ''
        }.`,
      }
    }
    const listed = hits.slice(0, 3).join(', ')
    const others = hits.length > 3 ? ` (and ${hits.length - 3} more)` : ''
    return {
      ok: false,
      error: `Could not find the full oldText. Its first line appears at line(s) ${listed}${others}:\n${patchFailureSnippet(
        text,
        hits[0]!,
      )}\nRe-send oldText using these exact lines (indentation included).${patchRecoveryBlock(
        text,
        hits[0]!,
        edit.oldText,
      )}`,
    }
  }
  if (found.length > 1 && !edit.replaceAll) {
    const lines = found.slice(0, 5).map((entry) => lineNumberAt(text, entry.index))
    return {
      ok: false,
      error: `oldText occurs ${found.length} times (lines ${lines.join(', ')}). Add surrounding context or set replaceAll=true.`,
    }
  }
  const targets = edit.replaceAll ? [...found].reverse() : [found[0]!]
  const newText =
    text.includes('\r\n') && !edit.newText.includes('\r\n')
      ? edit.newText.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n')
      : edit.newText
  let after = text
  for (const target of targets) {
    after = after.slice(0, target.index) + newText + after.slice(target.index + target.length)
  }
  return { ok: true, text: after, line: lineNumberAt(text, targets[targets.length - 1]!.index) }
}

// 空 oldText 的调用几乎都是模型想「插入」某行之后：patchEdits() 会丢掉这种 edit，
// 只留下一句 oldText cannot be empty 时模型只会原样重发。把「没有插入模式」和
// 可照抄的锚点写法一起说出来，一次就能改对。
export function emptyOldTextHint(args: Record<string, unknown>): string | null {
  let sawEmpty = false
  const entries = Array.isArray(args['edits']) ? (args['edits'] as unknown[]) : []
  if (entries.length > 0) {
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') continue
      const record = entry as Record<string, unknown>
      const oldText = typeof record['oldText'] === 'string' ? record['oldText'] : ''
      if (!oldText && typeof record['newText'] === 'string') sawEmpty = true
    }
  } else {
    const oldText = typeof args['oldText'] === 'string' ? args['oldText'] : ''
    if (!oldText && typeof args['newText'] === 'string') sawEmpty = true
  }
  if (!sawEmpty) return null
  return (
    'oldText cannot be empty: apply_patch only replaces text that already exists, it has no insert or append mode. ' +
    'To add lines after an existing one, use that line as the anchor and repeat it in newText, e.g. ' +
    'edits: [{"oldText": "const b = 2", "newText": "const b = 2\\nconst c = 3"}] (re-read the file if you need the exact line). ' +
    'To create a new file, use write_file instead.'
  )
}

export async function applyPatch(
  root: string,
  args: Record<string, unknown>,
): Promise<{ output: string; diff: string; metadata: Record<string, unknown> }> {
  const edits = patchEdits(args)
  if (edits.length === 0) {
    const hint = emptyOldTextHint(args)
    if (hint) throw new Error(hint)
    throw new Error('Provide edits: [{oldText, newText}], or top-level oldText/newText.')
  }
  const path = typeof args['path'] === 'string' ? args['path'] : ''
  if (!path) throw new Error('path must be a non-empty string')
  const target = await resolveForWrite(root, path)
  // 读全文 → 在内存里改 → 整文件写回。两个会话交错时后写的会把前一个的改动抹掉，
  // 所以从 stat 到 writeFile 整段串行。`identical` / `noop` 两个返回都在锁内。
  return withPathLock(target, async () => {
    const info = await stat(target).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new Error(`File does not exist: ${path}. Create it with write_file first, or check the path.`)
      }
      throw error
    })
    if (!info.isFile()) throw new Error('Target is not a file')
    const text = (await readFile(target)).toString('utf8')
    let after = text
    const lines: number[] = []
    for (const edit of edits) {
      const outcome = applyEdit(after, edit)
      if (!outcome.ok) throw new Error(outcome.error)
      after = outcome.text
      lines.push(outcome.line)
    }
    if (after === text) {
      // oldText and newText were identical (or normalized to the same text).
      // The file already has the requested state; report that instead of an
      // error that makes the model retry or rewrite the whole file.
      const unchangedBase = await workspaceRoot(root)
      const unchangedRel = toPosix(relative(unchangedBase, target))
      return {
        output: `No changes needed for ${unchangedRel}; the file already matches the requested edit.`,
        diff: '',
        metadata: { path: unchangedRel, edits: edits.length, noop: true },
      }
    }
    await writeFile(target, after, 'utf8')
    // 与 writeTextFile 一致：写盘后让搜索列表缓存失效，否则刚落盘的改动在
    // 15 秒 TTL 内搜不到。
    invalidateSearchCache()
    const base = await workspaceRoot(root)
    const rel = toPosix(relative(base, target))
    return {
      output: `Patched ${rel} (${edits.length} edit${edits.length === 1 ? '' : 's'}; anchor line ${lines.join(', ')})`,
      diff: createUnifiedDiff(rel, text, after),
      metadata: { path: rel, edits: edits.length, bytes: Buffer.byteLength(after, 'utf8') },
    }
  })
}
