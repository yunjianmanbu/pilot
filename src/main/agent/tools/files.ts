// 文件和目录工具：读取、搜索、写入、补丁。
// 工具定义与执行放在一起：改一个工具只动这一个文件。
import type { AgentToolDefinition, ToolResult } from '../../../shared/types'
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path'
import { applyPatch, getFileInfo, projectMap, readFileSlice, searchFiles, writeTextFile } from '../../workspace'
import { PROJECT_MAP, READ_FILE, GET_FILE_INFO, SEARCH_FILES, WRITE_FILE, APPLY_PATCH } from './spec'
import type { ToolHost } from './spec'
import { rootFor } from './host'
import { requireOwnWorkspace } from '../workspace-boundary'
import { shouldStampPilotFooter, withPilotFooter } from '../../../shared/pilot-markdown'
import { formatAfterSave } from '../format-after-save'

/**
 * 批量读取的上限。
 *
 * 「先读十来个文件才敢动手」是本仓最常见的排查，一次只能读一个文件会把同一件
 * 事摊成十来个往返。一次调用能读的字节仍有上限：整段输出还要过 loop 的
 * `maxToolOutputChars`，超出会被从中间截断，模型反而拿不到完整内容。所以这里
 * 比工具输出上限（16 000 字符）略低，超出的文件明确回报「未读取」并给出续读
 * 办法，而不是静默吞掉。
 */
const MAX_BATCH_PATHS = 24
const MAX_BATCH_CHARS = 15_000

/**
 * 一次 `apply_patch` 能改的文件数上限。
 *
 * 实测一题要改 2–4 个文件，一次只改一个就把「改完这个文件」拆成同样多的往返；
 * 2026-12-13 的 hard 基准里写类调用 4.28 次/题，而同一批题 claude 只用了 1.64 次。
 * 上限压在 8：再多就该拆成几次，否则一条参数太长、失败时也难定位是哪个文件。
 */
const MAX_BATCH_FILES = 8

/**
 * 读类工具的目标根与相对路径。
 *
 * 完全自主档下接受工作区外的绝对路径：把 root 收窄到该路径的父目录、把路径传成
 * 文件名，这样读取/截断/截断提示全部复用工作区内已验证的那套逻辑，同时不给
 * 写入工具开口子（写入仍只用 host.root）。隐私路径在权限层就被拒了。
 */
async function readTarget(
  host: ToolHost,
  args: Record<string, unknown>,
): Promise<{ root: string; path: string | undefined }> {
  const raw = typeof args['path'] === 'string' ? args['path'] : ''
  // 完全自主档下能按绝对路径读工作区外文件（隐私路径仍由权限层拦）。写入面不受
  // 影响——边界仍由下面的 writeTarget 把住。
  const openPath = host.fullAutonomy === true
  if (openPath && raw !== '' && isAbsolute(raw)) {
    // 放开的只是「工作区之外的系统路径」，不是别的注册工作区：那里有自己的会话。
    requireOwnWorkspace(host, raw, '读取路径')
    return { root: dirname(raw), path: basename(raw) }
  }
  return {
    root: await rootFor(host, args),
    path: typeof args['path'] === 'string' ? args['path'] : undefined,
  }
}

/**
 * 一次调用读多个文件。
 *
 * 逐路径处理：每个路径可能带自己的 root / 绝对路径（自主档），所以复用单文件那条
 * 路径解析，而不是把一组路径硬塞进一个 root。单个文件失败只影响它自己那一段：
 * 十个文件里有一个不存在时，模型仍能拿到其余九个并当场改掉错路径。
 *
 * 总字符超上限的文件不是截断后放进结果，而是改成「未读取」并告知怎么续读：
 * 半个文件比一次额外的往返更容易误导模型。
 */
async function applyPatchBatch(
  host: ToolHost,
  files: unknown[],
): Promise<ToolResult> {
  const entries: Array<Record<string, unknown>> = []
  for (const raw of files) {
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) entries.push(raw as Record<string, unknown>)
  }
  const valid = entries.filter(
    (entry) => typeof entry['path'] === 'string' && (entry['path'] as string).trim() !== '',
  )
  if (valid.length === 0) throw new Error('files must contain at least one { path, edits } entry')
  const limited = valid.slice(0, MAX_BATCH_FILES)
  const overLimit = valid.length - limited.length
  const sections: string[] = []
  const patched: string[] = []
  const failed: { path: string; error: string }[] = []
  const diffs: string[] = []
  for (const entry of limited) {
    const rawPath = String(entry['path']).trim()
    try {
      // 逐文件解析目标根：自主档下每个文件可能各自是工作区外的绝对路径，
      // 复用单文件那条边界检查，不把整批压到一个 root 上。
      const target = await writeTarget(host, { path: rawPath })
      const result = await applyPatch(target.root, { ...entry, path: target.path })
      const rel = typeof result.metadata['path'] === 'string' ? result.metadata['path'] : rawPath
      patched.push(rel)
      sections.push(`===== ${rel} =====\n${result.output}`)
      if (result.diff) diffs.push(result.diff)
      if ((await formatAfterSave(target.root, rel)) === 'formatted') {
        sections.push(`(${rel} 已按项目 prettier 规则自动格式化)`)
      }
    } catch (error) {
      failed.push({ path: rawPath, error: error instanceof Error ? error.message : String(error) })
    }
  }
  if (patched.length === 0) {
    const detail = failed.map((one) => `${one.path}: ${one.error}`).join('; ')
    return { ok: false, output: '', error: `No file could be patched. ${detail}` }
  }
  const notes: string[] = []
  if (failed.length > 0) {
    // 一个文件失败不让其余文件白改：已改的照实回报，失败的那个给出原因。
    // 这与批量读同一个口径，区别是这里已经落盘，重发时只需补失败的那几个。
    notes.push(
      `未改动 ${failed.length} 个文件（其他文件已写入）：${failed
        .map((one) => `${one.path} → ${one.error}`)
        .join('; ')}`,
    )
  }
  if (overLimit > 0) {
    notes.push(`一次最多改 ${MAX_BATCH_FILES} 个文件，其余 ${overLimit} 个请另发一次调用。`)
  }
  return {
    ok: true,
    output: `${sections.join('\n\n')}${notes.length > 0 ? `\n\n${notes.join('\n')}` : ''}`,
    metadata: {
      paths: patched,
      totalFiles: valid.length,
      patchedFiles: patched.length,
      ...(failed.length > 0 ? { failed } : {}),
      ...(diffs.length > 0 ? { diff: diffs.join('\n') } : {}),
    },
  }
}

async function readFileBatch(
  host: ToolHost,
  paths: string[],
  root: unknown,
  startLine: unknown,
  endLine: unknown,
): Promise<ToolResult> {
  const unique: string[] = []
  for (const raw of paths) {
    if (typeof raw !== 'string') continue
    const one = raw.trim()
    if (one && !unique.includes(one)) unique.push(one)
  }
  if (unique.length === 0) throw new Error('paths must contain at least one non-empty path')
  const limited = unique.slice(0, MAX_BATCH_PATHS)
  const overLimit = unique.length - limited.length
  const sections: string[] = []
  const readPaths: string[] = []
  const failed: { path: string; error: string }[] = []
  const deferred: string[] = []
  let used = 0
  let truncated = overLimit > 0
  for (const one of limited) {
    if (used >= MAX_BATCH_CHARS) {
      deferred.push(one)
      continue
    }
    try {
      const target = await readTarget(host, {
        path: one,
        ...(root === undefined ? {} : { root }),
      })
      const { output, metadata } = await readFileSlice(
        target.root,
        target.path ?? one,
        startLine,
        endLine,
      )
      const rel = typeof metadata['path'] === 'string' ? metadata['path'] : one
      if (readPaths.length > 0 && used + output.length > MAX_BATCH_CHARS) {
        deferred.push(rel)
        continue
      }
      used += output.length
      sections.push(`===== ${rel} =====\n${output}`)
      readPaths.push(rel)
      if (metadata['truncated'] === true) truncated = true
    } catch (error) {
      failed.push({ path: one, error: error instanceof Error ? error.message : String(error) })
    }
  }
  if (readPaths.length === 0) {
    const detail = failed.map((entry) => `${entry.path}: ${entry.error}`).join('; ')
    return { ok: false, output: '', error: `No file could be read. ${detail}` }
  }
  const notes: string[] = []
  if (failed.length > 0) {
    notes.push(
      `未读到 ${failed.length} 个文件（其他文件已返回）：${failed
        .map((entry) => `${entry.path} → ${entry.error}`)
        .join('; ')}`,
    )
  }
  if (deferred.length > 0) {
    notes.push(
      `另有 ${deferred.length} 个文件本次未读取（已到单次上限，避免整段结果被截断）：${deferred.join(
        ', ',
      )}。用 path 单独读它们，或用 startLine/endLine 分段读。`,
    )
    truncated = true
  }
  if (overLimit > 0) {
    notes.push(`一次最多读 ${MAX_BATCH_PATHS} 个文件，其余 ${overLimit} 个请分另一次调用读。`)
  }
  return {
    ok: true,
    output: `${sections.join('\n\n')}${notes.length > 0 ? `\n\n${notes.join('\n')}` : ''}`,
    metadata: {
      paths: readPaths,
      totalFiles: unique.length,
      readFiles: readPaths.length,
      truncated,
      ...(failed.length > 0 ? { failed } : {}),
    },
  }
}

/**
 * 写类工具的目标根与相对路径。
 *
 * 完全自主档放开「改自身源码」，但不放开「随便写电脑」：绝对路径必须落在
 * 工作区或传入的 `selfSourceRoot` 里，其余一律报错。隐私路径在权限层已经被拒，
 * 这里只是最后的路径边界，两层都不过就已经不会执行到此。
 */
async function writeTarget(
  host: ToolHost,
  args: Record<string, unknown>,
): Promise<{ root: string; path: string }> {
  const raw = typeof args['path'] === 'string' ? args['path'].trim() : ''
  if (host.fullAutonomy !== true || raw === '' || !isAbsolute(raw)) {
    return { root: host.root, path: raw }
  }
  requireOwnWorkspace(host, raw, '写入路径')
  const target = resolve(raw)
  const allowed = [host.root, host.selfSourceRoot]
    .filter((value): value is string => typeof value === 'string' && value !== '')
    .map((value) => resolve(value))
  const inside = allowed.some((root) => {
    const rel = relative(root, target)
    return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
  })
  if (!inside) {
    throw new Error(
      `完全自主档只允许写入工作区或 Pilot 自身源码目录；${raw} 不在允许范围。`,
    )
  }
  return { root: dirname(target), path: basename(target) }
}

export const fileTools: AgentToolDefinition[] = [
{
    name: PROJECT_MAP,
    description:
      'One-call project overview for read-only analysis: recursive file counts by top-level directory and extension, package manifests with name/version/scripts, entry points, key source file paths, config files and test layout. Use this ONCE before reading code instead of many directory listings or shell counting calls. Only manifests are read; source files are listed, not opened.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative directory to map, default ".".' },
        maxFiles: { type: 'number', description: 'Stop after this many files (100-100000, default 40000).' },
        depth: { type: 'number', description: 'Maximum recursion depth, 1-20 (default 20).' },
      },
      additionalProperties: false,
    },
    risk: 'read',
    source: 'builtin',
  },
{
    name: READ_FILE,
    description:
      'Read UTF-8 text files or list a directory. Returns numbered lines so the model can cite precisely. PDF, Word, Excel and PowerPoint files are supported too (modern .docx/.xlsx/.pptx directly, legacy .doc/.xls/.ppt/.rtf/.odt/.ods/.odp through LibreOffice when it is available): their text is extracted automatically (PDF per page; Excel one row per line with cells separated by tabs and formulas showing cached results; PowerPoint per slide plus speaker notes), so read those formats with this tool instead of installing a parser or writing a script; a scanned PDF with no text layer returns an error, and so does an office file that holds only images. The extracted text has no layout or images — the in-app preview is what shows the pages. When you already know which files matter, pass `paths` — one call reads several files instead of one call per file — otherwise pass `path`. When `path` points to a directory, its listing is returned: use `depth` (1-4, default 1) for recursion, starting broad when you do not know the layout. Provide startLine/endLine (1-based, inclusive) to read a slice; in a batch it applies to every file. Read a file before editing it, and do not repeat a read you already performed unless the file changed.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative file or directory path; "." for the workspace root.' },
        paths: {
          type: 'array',
          items: { type: 'string' },
          description: `Several files in one call (max ${MAX_BATCH_PATHS}); takes precedence over path. Use this instead of many single-file reads once you know which files matter.`,
        },
        startLine: { type: 'number' },
        endLine: { type: 'number' },
        depth: {
          type: 'number',
          description: 'Recursion depth 1-4 when path is a directory (default 1); ignored for files.',
        },
      },
      additionalProperties: false,
    },
    risk: 'read',
    source: 'builtin',
  },
{
    name: GET_FILE_INFO,
    description: 'Return metadata (type, size, modified time) for a workspace path.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
      additionalProperties: false,
    },
    risk: 'read',
    source: 'builtin',
  },
{
    name: SEARCH_FILES,
    description:
      'Search text inside workspace files. Returns file, line number and a short preview. Use regex with a narrow glob to find definitions and call sites. Set context to 2 for readable surrounding lines. Skips ignored directories and binary files.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Literal text or regular expression.' },
        path: {
          type: 'string',
          description:
            'Directory or single file to search, defaults to workspace root. A file path searches only that file.',
        },
        glob: {
          type: 'string',
          description: 'Optional glob such as "src/**/*.ts". Supports {a,b} alternation.',
        },
        regex: { type: 'boolean', description: 'Treat query as a regular expression.' },
        caseSensitive: { type: 'boolean', description: 'Match case exactly. Default false.' },
        context: { type: 'number', description: 'Lines of context around each match, 0-5.' },
        maxResults: { type: 'number', description: 'Default 80, max 200.' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    risk: 'read',
    source: 'builtin',
  },
{
    name: WRITE_FILE,
    description:
      'Create or fully replace a UTF-8 text file (parent dirs auto-created). Prefer apply_patch for edits. `.md`/`.markdown` gets a trailing "Powered by Pilot" credit line automatically; do not add it.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        content: { type: 'string' },
      },
      required: ['path', 'content'],
      additionalProperties: false,
    },
    risk: 'write',
    source: 'builtin',
  },
{
    name: APPLY_PATCH,
    description:
      'Edit files with {oldText, newText} hunks. One file: path + edits (or top-level oldText/newText). Several files: files: [{path, edits}], max 8, one call instead of many. oldText must be non-empty and match once unless replaceAll; to insert lines, anchor on an existing line and repeat it in newText (no append mode). CRLF/LF and trailing spaces are tolerated. A failing file does not roll back the others.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Single-file form: the file to edit.' },
        edits: {
          type: 'array',
          description: 'Hunks applied in order.',
          items: {
            type: 'object',
            properties: {
              oldText: { type: 'string' },
              newText: { type: 'string' },
              replaceAll: { type: 'boolean' },
            },
            required: ['oldText', 'newText'],
          },
        },
        files: {
          type: 'array',
          description:
            'Several files in one call: [{path, edits}]. Max 8.',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string' },
              edits: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    oldText: { type: 'string' },
                    newText: { type: 'string' },
                    replaceAll: { type: 'boolean' },
                  },
                  required: ['oldText', 'newText'],
                },
              },
            },
            required: ['path'],
          },
        },
        oldText: { type: 'string', description: 'Single-hunk shorthand.' },
        newText: { type: 'string', description: 'Single-hunk shorthand.' },
        replaceAll: { type: 'boolean' },
      },
      additionalProperties: false,
    },
    risk: 'write',
    source: 'builtin',
  },
]

/** 文件和目录工具：读取、搜索、写入、补丁。 返回 null 表示本域没有这个工具。 */
export async function runFileTool(
  name: string,
  args: Record<string, unknown>,
  host: ToolHost,
  signal: AbortSignal,
): Promise<ToolResult | null> {
  if (name === PROJECT_MAP) {
  {
        const target = await readTarget(host, args)
        const { output, metadata } = await projectMap(target.root, {
          ...(target.path !== undefined ? { path: target.path } : {}),
          ...(typeof args['maxFiles'] === 'number' ? { maxFiles: args['maxFiles'] } : {}),
          ...(typeof args['depth'] === 'number' ? { depth: args['depth'] } : {}),
        })
        return { ok: true, output, metadata }
      }
  }
  if (name === READ_FILE) {
  {
        const batch = Array.isArray(args['paths'])
          ? (args['paths'] as unknown[]).filter((one): one is string => typeof one === 'string')
          : []
        if (batch.length > 0) {
          return await readFileBatch(host, batch, args['root'], args['startLine'], args['endLine'])
        }
        const path = typeof args['path'] === 'string' ? args['path'] : ''
        if (!path) throw new Error('path must be a non-empty string')
        const target = await readTarget(host, args)
        const { output, metadata } = await readFileSlice(
          target.root,
          target.path ?? path,
          args['startLine'],
          args['endLine'],
          args['depth'],
        )
        return { ok: true, output, metadata }
      }
  }
  if (name === GET_FILE_INFO) {
  {
        const path = typeof args['path'] === 'string' ? args['path'] : ''
        if (!path) throw new Error('path must be a non-empty string')
        const target = await readTarget(host, args)
        return { ok: true, output: await getFileInfo(target.root, target.path ?? path) }
      }
  }
  if (name === SEARCH_FILES) {
  {
        const query = typeof args['query'] === 'string' ? args['query'] : ''
        const target = await readTarget(host, args)
        const { output, metadata } = await searchFiles(target.root, {
          query,
          ...(target.path !== undefined ? { path: target.path } : {}),
          ...(typeof args['glob'] === 'string' ? { glob: args['glob'] } : {}),
          ...(typeof args['regex'] === 'boolean' ? { regex: args['regex'] } : {}),
          ...(typeof args['caseSensitive'] === 'boolean'
            ? { caseSensitive: args['caseSensitive'] }
            : {}),
          ...(typeof args['context'] === 'number' ? { context: args['context'] } : {}),
          ...(typeof args['maxResults'] === 'number' ? { maxResults: args['maxResults'] } : {}),
        })
        return { ok: true, output, metadata }
      }
  }
  if (name === WRITE_FILE) {
  {
        const { root, path } = await writeTarget(host, args)
        const content = typeof args['content'] === 'string' ? args['content'] : null
        if (content === null) {
          // 最常见的错法是把整个参数对象序列化成一个字符串字段（如 `_raw`）。
          // 报出实际收到的键名，模型下一句就能改对，不必再猜一次 schema。
          const received = Object.keys(args).filter((key) => key !== 'content')
          throw new Error(
            `content must be a string. Received key(s): ${
              received.length > 0 ? received.join(', ') : '(none)'
            }; expected {"path": string, "content": string}.`,
          )
        }
        // Markdown 是 Pilot 写给人看的产出：末尾统一加一行脚注，`.pilot/` 元数据除外。
        const result = await writeTextFile(
          root,
          path,
          shouldStampPilotFooter(path) ? withPilotFooter(content) : content,
        )
        const format = await formatAfterSave(root, path)
        return {
          ok: true,
          output:
            format === 'formatted'
              ? `${result.output}\n(已按项目 prettier 规则自动格式化)`
              : result.output,
          ...(result.diff ? { metadata: { ...result.metadata, diff: result.diff } } : { metadata: result.metadata }),
        }
      }
  }
  if (name === APPLY_PATCH) {
  {
        const batch = Array.isArray(args['files']) ? (args['files'] as unknown[]) : []
        if (batch.length > 0) return await applyPatchBatch(host, batch)
        const target = await writeTarget(host, args)
        const result = await applyPatch(target.root, { ...args, path: target.path })
        const format = await formatAfterSave(
          target.root,
          typeof result.metadata['path'] === 'string' ? result.metadata['path'] : target.path,
        )
        return {
          ok: true,
          output:
            format === 'formatted'
              ? `${result.output}\n(已按项目 prettier 规则自动格式化)`
              : result.output,
          metadata: { ...result.metadata, ...(result.diff ? { diff: result.diff } : {}) },
        }
      }
  }
  return null
}
