// `document_model`：让 Agent 真正改文档模型（Canonical 文档模型，CDM），
// 而不是重写整份文件或直接改 OOXML。
//
// 边界：
//   - 只读写工作区里的 .docx / .pptx / .xlsx 的伴随模型（同名 `.cdm.json`）；
//     `.md` 直接改原文件，不走这里。原 Office 文件本身不动：改完由
//     `exportDocumentModel`（界面上的「按模型导出」）读模型写出新文件。
//   - 变更集只认 `doc-edit.ts` 的四种操作（insert / update / remove / move），
//     `update` / `remove` 能寻址整棵树里的块（顶层、列表项子块、幻灯片里的块），
//     `insert` / `move` 只作用于顶层块数组。
//   - 未知 id、越界下标、非法块整份拒绝，不留改了一半的模型；写入前模型还要
//     过 `validateDocument`（`writeDocumentModel` 里做）。
//   - 旁边有旧伴随文件却因为锚点对不上或文件损坏没用上时，结果里明确告诉模型
//     「旧改动没带入」，由它转告用户，而不是静默覆盖。
import type { AgentToolDefinition, ToolResult } from '../../../shared/types'
import { DOCUMENT_MODEL } from './spec'
import type { ToolHost } from './spec'
import {
  DocModelError,
  summarizeDocument,
  type DocBlockNode,
  type DocDocument,
  type DocInline,
} from '../../../shared/doc-model'
import { assignBlockIds, type DocChange } from '../../../shared/doc-edit'
import { reportTotals } from '../../../shared/doc-report'
import {
  createDocumentFromModel,
  editDocumentModel,
  exportModelToFile,
  loadModelSource,
  sidecarModelPath,
} from '../../document-model'
import { resolveExisting } from '../../workspace'

/** 一次 inspect 最多列出的顶层块数：再多就该用 search_files 找关键词，列全了只是噪声。 */
const MAX_LISTED_BLOCKS = 80
/** 每个块在列表里的一行文本预览长度。 */
const PREVIEW_CHARS = 80

function str(args: Record<string, unknown>, key: string): string {
  return typeof args[key] === 'string' ? (args[key] as string).trim() : ''
}

/** 块里能读出来的纯文本（只用于 inspect 的预览，不是渲染）。 */
function inlineText(runs: readonly DocInline[] | undefined): string {
  return (runs ?? [])
    .map((run) => (run.type === 'text' ? run.text : run.type === 'break' ? ' ' : run.type === 'image' ? '[图片]' : ''))
    .join('')
}

function textOfBlock(block: DocBlockNode): string {
  switch (block.type) {
    case 'paragraph':
    case 'heading':
      return inlineText(block.runs)
    case 'list':
      return block.items
        .map((item) => item.blocks.map((child) => `- ${textOfBlock(child)}`).join(' '))
        .join(' ')
    case 'table':
      return block.rows.map((row) => row.cells.map((cell) => inlineText(cell.runs)).join(' | ')).join(' / ')
    case 'sheet':
      return `${block.name}：${block.rows.length} 行`
    case 'slide':
      return `${block.title ? inlineText(block.title) : '（无标题）'}：${block.blocks.length} 块`
    default:
      return ''
  }
}

function clip(text: string, limit = PREVIEW_CHARS): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > limit ? `${flat.slice(0, limit)}…` : flat
}

/** 顶层块下面一层层能寻址的嵌套块 id（列表项子块、幻灯片里的块）：不列出来模型改不到它们。 */
function nestedIds(block: DocBlockNode): string[] {
  const found: string[] = []
  const visit = (blocks: readonly DocBlockNode[]): void => {
    for (const child of blocks) {
      if (typeof child.id === 'string' && child.id) found.push(child.id)
      if (child.type === 'list') for (const item of child.items) visit(item.blocks)
      else if (child.type === 'slide') visit(child.blocks)
    }
  }
  if (block.type === 'list') for (const item of block.items) visit(item.blocks)
  else if (block.type === 'slide') visit(block.blocks)
  return found
}

/** 顶层块一行一个：id、类型、文本预览，模型据此决定要改哪一个。 */
function describeBlocks(doc: DocDocument): string {
  const lines: string[] = []
  doc.blocks.slice(0, MAX_LISTED_BLOCKS).forEach((block, index) => {
    const id = typeof block.id === 'string' && block.id ? block.id : `(无 id，第 ${index + 1} 个)`
    const extra =
      block.type === 'heading'
        ? ` H${block.level}`
        : block.type === 'list'
          ? block.ordered
            ? ` 有序列表 ${block.items.length} 项`
            : ` 无序列表 ${block.items.length} 项`
          : block.type === 'table'
            ? ` 表格 ${block.rows.length} 行`
            : ''
    lines.push(`  ${index + 1}. [${id}] ${block.type}${extra}｜${clip(textOfBlock(block))}`)
    const nested = nestedIds(block)
    if (nested.length > 0) lines.push(`      └ 嵌套块 id：${nested.slice(0, 12).join('、')}${nested.length > 12 ? '…' : ''}`)
  })
  const rest = doc.blocks.length - Math.min(doc.blocks.length, MAX_LISTED_BLOCKS)
  if (rest > 0) lines.push(`  …还有 ${rest} 个顶层块没列出`)
  return lines.length > 0 ? lines.join('\n') : '  （模型里没有块）'
}

function describeStats(doc: DocDocument): string {
  const stats = summarizeDocument(doc)
  return `段落 ${stats.paragraphs}、标题 ${stats.headings}、列表 ${stats.lists}、表格 ${stats.tables}、幻灯片 ${stats.slides}、工作表 ${stats.sheets}、字符 ${stats.characters}`
}

const STALE_NOTE: Record<'anchor-mismatch' | 'sidecar-broken', string> = {
  'anchor-mismatch':
    '注意：伴随模型存在，但原文件在模型之外被替换过（锚点对不上），本次是按原文件重新导入的；之前对模型做的改动没有带入，请转告用户。',
  'sidecar-broken':
    '注意：伴随模型文件读不出来（内容损坏），本次是按原文件重新导入的；之前对模型做的改动没有带入，请转告用户。',
}

/** 把外部传入的变更集原样交给 `applyChanges`：它自己会做全部校验并整份拒绝。 */
function readChanges(raw: unknown): DocChange[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error('edit 需要 changes：至少一条 { op: "update" | "insert" | "remove" | "move", ... }')
  }
  return raw as DocChange[]
}

function summarizeApplied(changes: readonly DocChange[]): string {
  const counts: Record<string, number> = {}
  for (const change of changes) counts[change.op] = (counts[change.op] ?? 0) + 1
  return Object.entries(counts)
    .map(([op, count]) => `${op} ${count}`)
    .join('、')
}

export const documentTools: AgentToolDefinition[] = [
  {
    name: DOCUMENT_MODEL,
    description: [
      'Read and edit a document through its canonical document model (the .cdm.json sidecar next to a .docx / .pptx / .xlsx in the workspace). Edits are change sets on the model tree, not a rewrite of the file, so untouched blocks stay byte-identical.',
      'Actions:',
      '  inspect — load the model for path (sidecar first, otherwise import from the original) and list its top-level blocks with ids and text previews, plus the stats. Read this before editing to get block ids.',
      '  edit — apply changes to that model and write the sidecar. changes is an array of { op, ... }:',
      '    {"op":"update","id":"<block id>","block":{...full new block with the same shape as the old one...}}',
      '    {"op":"insert","at":<0..blocks.length>,"block":{...new block; must have an id not used yet...}}',
      '    {"op":"remove","id":"<block id>"}',
      '    {"op":"move","id":"<block id>","at":<index in the resulting top-level array>}',
      '    update/remove find blocks anywhere in the tree (top level, inside list items, inside slides); insert/move only address the top-level array.',
      '    update must carry the complete new block (copy the old one and change what you need) — omitted fields are lost.',
      '  create — build a brand-new .docx / .pptx / .xlsx from a blocks array: the model is the source, the native file is its first projection, and a matching sidecar is written next to it. path must not exist yet; blocks use the same shapes as the model (paragraph/heading/list/table blocks for .docx, slide blocks for .pptx, sheet blocks for .xlsx). Ids are filled in for you, so omit them.',
      '  export — write a NEW native file from the model (sidecar first, otherwise the original is imported again) without a save dialog. Default output is "<name>（模型导出）.<ext>" next to the source; pass output for another workspace-relative path with the same extension.',
      'The original .docx/.pptx/.xlsx is never touched: after editing, the user exports through the model (FilePreviewBody 的「按模型导出」) to get a new file. This tool does not support .md — edit those files directly.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['inspect', 'edit', 'create', 'export'],
          description: 'What to do.',
        },
        path: {
          type: 'string',
          description: 'Workspace-relative path to the .docx / .pptx / .xlsx whose model you want.',
        },
        changes: {
          type: 'array',
          description: 'For action=edit: the change set to apply, in order.',
          items: { type: 'object' },
        },
        blocks: {
          type: 'array',
          description:
            'For action=create: the model blocks to build the document from (ids optional). Must match the format: paragraph/heading/list/table for .docx, slide for .pptx, sheet for .xlsx.',
          items: { type: 'object' },
        },
        title: {
          type: 'string',
          description: 'For action=create: document title (optional).',
        },
        output: {
          type: 'string',
          description:
            'For action=export: workspace-relative destination with the same extension as path. Omit to use "<name>（模型导出）.<ext>" next to the source.',
        },
      },
      required: ['action', 'path'],
      additionalProperties: false,
    },
    risk: 'write',
    source: 'builtin',
  },
]

export async function runDocumentModelTool(
  name: string,
  args: Record<string, unknown>,
  host: ToolHost,
): Promise<ToolResult | null> {
  if (name !== DOCUMENT_MODEL) return null
  const action = str(args, 'action')
  const file = str(args, 'path')
  if (!file) return { ok: false, output: '', error: 'document_model 需要 path：工作区里的 .docx / .pptx / .xlsx' }

  if (action === 'inspect') {
    const source = await resolveExisting(host.root, file)
    const loaded = await loadModelSource(source)
    const doc = assignBlockIds(loaded.document)
    const lines = [
      `模型来源：${
        loaded.source === 'model'
          ? `伴随文件 ${loaded.sidecar ?? sidecarModelPath(source)}`
          : `从原文件重新导入（${loaded.source}）`
      }`,
    ]
    if (loaded.stale) lines.push(STALE_NOTE[loaded.stale])
    lines.push(`结构：${describeStats(doc)}`)
    lines.push('顶层块：')
    lines.push(describeBlocks(doc))
    return { ok: true, output: lines.join('\n') }
  }

  if (action === 'edit') {
    let changes: DocChange[]
    try {
      changes = readChanges(args['changes'])
    } catch (error) {
      return { ok: false, output: '', error: error instanceof Error ? error.message : String(error) }
    }
    try {
      const result = await editDocumentModel({ workspace: host.root, file, changes })
      const lines = [
        `已按变更集改写模型并写入 ${result.sidecar}`,
        `应用了 ${result.applied.length} 条变更（${summarizeApplied(result.applied)}）；模型来源：${
          result.source === 'model' ? '原伴随文件' : `从原文件导入（${result.source}）`
        }`,
        '原文件没有改动：导出新文件请让用户用「按模型导出」，模型会读到这份改动。',
      ]
      if (result.stale) lines.push(STALE_NOTE[result.stale])
      return {
        ok: true,
        output: lines.join('\n'),
        metadata: {
          sidecar: result.sidecar,
          applied: result.applied.length,
          ...(result.stale ? { stale: result.stale } : {}),
        },
      }
    } catch (error) {
      // 变更集被整份拒绝（未知 id / 越界 / 非法块）：把原因原样交回模型修正，
      // 磁盘上什么也没改。
      if (error instanceof DocModelError) {
        return { ok: false, output: '', error: error.message }
      }
      throw error
    }
  }

  if (action === 'create') {
    const raw = args['blocks']
    if (!Array.isArray(raw) || raw.length === 0) {
      return {
        ok: false,
        output: '',
        error:
          'create 需要 blocks：至少一个块（.docx 用 paragraph / heading / list / table，.pptx 用 slide，.xlsx 用 sheet）',
      }
    }
    const title = str(args, 'title')
    try {
      const created = await createDocumentFromModel({
        workspace: host.root,
        file,
        blocks: raw as DocBlockNode[],
        ...(title ? { title } : {}),
      })
      const totals = reportTotals(created.report)
      return {
        ok: true,
        output: [
          `已从模型新建 ${created.path}，并写入伴随模型 ${created.sidecar}`,
          `结构：${describeStats(created.document)}`,
          `导出说明：无损保留 ${totals.preserved} 处、降级 ${totals.degraded} 处、未带入 ${totals.dropped} 处`,
          '之后改这份文档用 action=edit（块 id 见 action=inspect）；预览与「按模型导出」读的都是这份模型。',
        ].join('\n'),
        metadata: { path: created.path, sidecar: created.sidecar },
      }
    } catch (error) {
      // 校验失败、目标已存在、路径越界：都没有写出文件，把原因交回模型修正。
      return { ok: false, output: '', error: error instanceof Error ? error.message : String(error) }
    }
  }

  if (action === 'export') {
    const output = str(args, 'output')
    try {
      const exported = await exportModelToFile({
        workspace: host.root,
        file,
        ...(output ? { output } : {}),
      })
      const totals = reportTotals(exported.report)
      const lines = [
        `已按文档模型导出 ${exported.path}（伴随模型 ${exported.sidecar}）`,
        `模型来源：${
          exported.source === 'model' ? '伴随文件' : `从原文件导入（${exported.source}）`
        }`,
        `导出说明：无损保留 ${totals.preserved} 处、降级 ${totals.degraded} 处、未带入 ${totals.dropped} 处`,
        '源文件与它的模型没有改动。',
      ]
      if (exported.stale) lines.push(STALE_NOTE[exported.stale])
      return {
        ok: true,
        output: lines.join('\n'),
        metadata: {
          path: exported.path,
          sidecar: exported.sidecar,
          ...(exported.stale ? { stale: exported.stale } : {}),
        },
      }
    } catch (error) {
      return { ok: false, output: '', error: error instanceof Error ? error.message : String(error) }
    }
  }

  return {
    ok: false,
    output: '',
    error: `未知 action「${action}」：只支持 inspect、edit、create 与 export`,
  }
}
