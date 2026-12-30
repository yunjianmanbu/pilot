/**
 * Markdown → Canonical 文档模型（边界导入器，导入方向）。
 *
 * 为什么要有它：模型是权威事实源，模型写出来的文档（.md）要进闭环就得先变成
 * 模型，之后渲染、导出、修改都围绕这棵树发生；此前 Markdown 只能走「渲染成
 * HTML 再拼 OOXML」的那条旁路，块级图片在 Word 里只能降级成图注。走模型以后，
 * 标题层级、列表嵌套、表格、粗斜删除线、行内代码与内联图片都是真结构，导出由
 * 注册表里的后端（见 `doc-backends.ts`）负责，缺口一律写进转换报告。
 *
 * 只做 Markdown 里**语义明确**的那部分，而且是手写的小解析器：标题（ATX 与
 * setext）、段落、软/硬换行、无序/有序列表（含一层以上嵌套）、引用块、代码块、
 * GFM 表格、分隔线；行内支持 `**粗体**`、`*斜体*`、`` `代码` ``、`~~删除线~~`、
 * `[文字](链接)`、`![alt](图片)` 与反斜杠转义。刻意不做的：脚注、任务列表、HTML
 * 内联块、数学公式、自动链接 `<url>`——遇到时按普通文字或纯文本处理，不假装无损。
 *
 * 纯数据 + 纯函数：不碰 DOM、不碰磁盘，主进程、渲染进程与 node 测试共用。
 */

import { safeHref } from './doc-render-html'
import {
  DOC_IMAGE_DATA_URL,
  DOC_IMAGE_MAX_CHARS,
  DocModelError,
  createDocument,
  validateDocument,
  type DocAlign,
  type DocBlockNode,
  type DocDocument,
  type DocInline,
  type DocListItem,
  type DocMark,
  type DocParagraphFormat,
  type DocTableRow,
} from './doc-model'
import { createReport, recordReport, type ConversionReport, type ReportFidelity } from './doc-report'

export interface ImportedMarkdown {
  document: DocDocument
  report: ConversionReport
}

interface Counts {
  heading: number
  paragraph: number
  list: number
  listItem: number
  table: number
  tableCell: number
  bold: number
  italic: number
  strike: number
  inlineCode: number
  link: number
  embeddedImage: number
  codeBlock: number
  quote: number
  rule: number
  remoteImage: number
  unsafeLink: number
}

interface Ctx {
  seq: number
  counts: Counts
}

function bump(ctx: Ctx, key: keyof Counts, count = 1): void {
  ctx.counts[key] += count
}

function nextId(ctx: Ctx, prefix: string): string {
  ctx.seq += 1
  return `${prefix}${ctx.seq}`
}

/* ------------------------------------------------------------------ */
/* 行内                                                                */
/* ------------------------------------------------------------------ */

function textRun(text: string, marks: readonly DocMark[]): DocInline {
  return { type: 'text', text, ...(marks.length > 0 ? { marks: [...marks] } : {}) }
}

/** 找到闭合定界符：不能贴着空白，也不能是 `**` 里的一半。 */
function findClosing(text: string, from: number, delim: string): number {
  let at = from
  while (at < text.length) {
    const found = text.indexOf(delim, at)
    if (found === -1) return -1
    const before = text[found - 1] ?? ''
    const after = text[found + delim.length] ?? ''
    const ok = found > from && !/\s/.test(before)
    if (ok && !(delim === '*' && (after === '*' || before === '*'))) return found
    at = found + 1
  }
  return -1
}

/** 行内解析。`marks` 是外层已经确认的样式（嵌套强调时逐层叠加）。 */
function parseInline(text: string, ctx: Ctx, marks: readonly DocMark[]): DocInline[] {
  const out: DocInline[] = []
  let buffer = ''
  const flush = (): void => {
    if (buffer) {
      out.push(textRun(buffer, marks))
      buffer = ''
    }
  }
  let i = 0
  while (i < text.length) {
    const ch = text[i] as string
    if (ch === '\\' && i + 1 < text.length) {
      buffer += text[i + 1]
      i += 2
      continue
    }
    if (ch === '`') {
      const end = text.indexOf('`', i + 1)
      if (end > i + 1) {
        flush()
        // 行内代码不再解析内部的强调与链接，按原样保留文字
        out.push(textRun(text.slice(i + 1, end), [...marks, { type: 'code' }]))
        bump(ctx, 'inlineCode')
        i = end + 1
        continue
      }
    }
    if (ch === '!' && text[i + 1] === '[') {
      const match = /^!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/.exec(text.slice(i))
      if (match) {
        flush()
        const alt = match[1] ?? ''
        const src = match[2] as string
        if (DOC_IMAGE_DATA_URL.test(src) && src.length <= DOC_IMAGE_MAX_CHARS) {
          out.push({ type: 'image', src, ...(alt ? { alt } : {}) })
          bump(ctx, 'embeddedImage')
        } else {
          // 模型只收内联 data URL：外链图不下载、超限图不内嵌，记成未带入并保留 alt 文字
          bump(ctx, 'remoteImage')
          if (alt) out.push(textRun(alt, marks))
        }
        i += match[0].length
        continue
      }
    }
    if (ch === '[') {
      const match = /^\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/.exec(text.slice(i))
      if (match) {
        flush()
        const label = match[1] as string
        const href = safeHref(match[2] as string)
        if (href) {
          out.push(...parseInline(label, ctx, [...marks, { type: 'link', href }]))
          bump(ctx, 'link')
        } else {
          // 只放行 http(s)/mailto/页内锚点：别的链接（javascript:、文件路径）只留文字
          bump(ctx, 'unsafeLink')
          out.push(...parseInline(label, ctx, marks))
        }
        i += match[0].length
        continue
      }
    }
    if ((text.startsWith('**', i) || text.startsWith('__', i)) && text[i + 2] !== undefined) {
      const delim = text.slice(i, i + 2)
      const end = findClosing(text, i + 2, delim)
      if (end > i + 2) {
        flush()
        out.push(...parseInline(text.slice(i + 2, end), ctx, [...marks, { type: 'bold' }]))
        bump(ctx, 'bold')
        i = end + 2
        continue
      }
    }
    if (text.startsWith('~~', i) && text[i + 2] !== undefined) {
      const end = findClosing(text, i + 2, '~~')
      if (end > i + 2) {
        flush()
        out.push(...parseInline(text.slice(i + 2, end), ctx, [...marks, { type: 'strike' }]))
        bump(ctx, 'strike')
        i = end + 2
        continue
      }
    }
    if (ch === '*') {
      const end = findClosing(text, i + 1, '*')
      if (end > i + 1) {
        flush()
        out.push(...parseInline(text.slice(i + 1, end), ctx, [...marks, { type: 'italic' }]))
        bump(ctx, 'italic')
        i = end + 1
        continue
      }
    }
    if (ch === '_') {
      // `_斜体_` 只在词边界上生效，避免把 snake_case 里的下划线当定界符
      const prev = text[i - 1] ?? ''
      const next = text[i + 1] ?? ''
      if (!/[A-Za-z0-9]/.test(prev) && next && !/\s/.test(next)) {
        const end = findClosing(text, i + 1, '_')
        if (end > i + 1 && !/[A-Za-z0-9]/.test(text[end + 1] ?? '')) {
          flush()
          out.push(...parseInline(text.slice(i + 1, end), ctx, [...marks, { type: 'italic' }]))
          bump(ctx, 'italic')
          i = end + 1
          continue
        }
      }
    }
    buffer += ch
    i += 1
  }
  flush()
  return out
}

/** 行内解析结果的硬换行标记：`\u0000` 是内部哨兵，拆成真正的 `break` 节点。 */
function splitBreaks(runs: readonly DocInline[]): DocInline[] {
  const out: DocInline[] = []
  for (const run of runs) {
    if (run.type !== 'text' || !run.text.includes('\u0000')) {
      out.push(run)
      continue
    }
    const parts = run.text.split('\u0000')
    parts.forEach((part, index) => {
      if (index > 0) out.push({ type: 'break' })
      if (part) out.push(run.marks ? { type: 'text', text: part, marks: run.marks } : { type: 'text', text: part })
    })
  }
  return out
}

/**
 * 若干物理行 → 一段行内内容。
 *
 * 软换行按 CommonMark 的默认处理合成一个空格；行尾两个空格或反斜杠是硬换行，
 * 变成一个 `break`。
 */
function runsFromLines(parts: readonly string[], ctx: Ctx): DocInline[] {
  let joined = ''
  parts.forEach((raw, index) => {
    let piece = raw.replace(/^\s+/, '')
    const hard = /(?: {2,}|\\)$/.test(piece)
    if (hard) piece = piece.replace(/(?: {2,}|\\)$/, '')
    joined += piece
    if (index < parts.length - 1) joined += hard ? '\u0000' : ' '
  })
  return splitBreaks(parseInline(joined, ctx, []))
}

/* ------------------------------------------------------------------ */
/* 块级                                                                */
/* ------------------------------------------------------------------ */

const FENCE = /^\s{0,3}(`{3,}|~{3,})(.*)$/
const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/
const RULE = /^\s{0,3}(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/
const QUOTE = /^\s{0,3}>\s?(.*)$/
const LIST_ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/
const TABLE_DELIMITER = /^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)*\|?\s*$/
const SETEXT = /^\s{0,3}(=+|-+)\s*$/

function isTableStart(lines: readonly string[], index: number): boolean {
  const head = lines[index] ?? ''
  const next = lines[index + 1] ?? ''
  return head.includes('|') && TABLE_DELIMITER.test(next) && next.includes('-')
}

/** 这一行是否开启一个新块（段落读到这里就停）。 */
function startsBlock(lines: readonly string[], index: number): boolean {
  const line = lines[index] ?? ''
  if (!line.trim()) return true
  if (FENCE.test(line) || HEADING.test(line) || RULE.test(line) || QUOTE.test(line) || LIST_ITEM.test(line)) return true
  return isTableStart(lines, index)
}

function readFence(lines: readonly string[], start: number, marker: string, ctx: Ctx): { block: DocBlockNode; next: number } {
  const char = marker[0] as string
  const body: string[] = []
  let i = start + 1
  while (i < lines.length) {
    const line = lines[i] as string
    const closing = new RegExp(`^\\s{0,3}${char === '`' ? '`' : '~'}{${marker.length},}\\s*$`)
    if (closing.test(line)) {
      i += 1
      break
    }
    body.push(line)
    i += 1
  }
  const runs: DocInline[] = []
  body.forEach((line, index) => {
    if (index > 0) runs.push({ type: 'break' })
    // 空行保留成一个空格，否则导出时这一段会被当成没有内容
    runs.push(textRun(line.length > 0 ? line : ' ', [{ type: 'code' }]))
  })
  bump(ctx, 'codeBlock')
  const format: DocParagraphFormat = {
    shade: '#F6F8FA',
    spaceBefore: 6,
    spaceAfter: 6,
    borders: {
      top: { style: 'solid', width: 0.5, color: '#D0D7DE' },
      bottom: { style: 'solid', width: 0.5, color: '#D0D7DE' },
      left: { style: 'solid', width: 0.5, color: '#D0D7DE' },
      right: { style: 'solid', width: 0.5, color: '#D0D7DE' },
    },
  }
  return {
    block: { id: nextId(ctx, 'p'), type: 'paragraph', runs: runs.length > 0 ? runs : [{ type: 'text', text: ' ' }], format },
    next: i,
  }
}

function readTable(lines: readonly string[], start: number, ctx: Ctx): { block: DocBlockNode; next: number } {
  const splitRow = (line: string): string[] => {
    const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '')
    // 转义的竖线先换成占位符，切完再换回来
    return trimmed.split(/(?<!\\)\|/).map((cell) => cell.replace(/\\\|/g, '|').trim())
  }
  const aligns = splitRow(lines[start + 1] as string).map((cell): DocAlign | undefined => {
    const left = cell.startsWith(':')
    const right = cell.endsWith(':')
    if (left && right) return 'center'
    if (right) return 'right'
    return undefined
  })
  const toRow = (line: string, header: boolean): DocTableRow => {
    const cells = splitRow(line).map((text, column) => {
      const align = aligns[column]
      return {
        runs: parseInline(text, ctx, []),
        ...(align ? { align } : {}),
      }
    })
    bump(ctx, 'tableCell', cells.length)
    return { ...(header ? { header: true } : {}), cells }
  }
  const rows: DocTableRow[] = [toRow(lines[start] as string, true)]
  let i = start + 2
  while (i < lines.length) {
    const line = lines[i] as string
    if (!line.trim() || !line.includes('|') || FENCE.test(line) || HEADING.test(line)) break
    rows.push(toRow(line, false))
    i += 1
  }
  bump(ctx, 'table')
  return { block: { id: nextId(ctx, 't'), type: 'table', rows }, next: i }
}

function readQuote(lines: readonly string[], start: number, ctx: Ctx): { blocks: DocBlockNode[]; next: number } {
  const inner: string[] = []
  let i = start
  while (i < lines.length) {
    const match = QUOTE.exec(lines[i] as string)
    if (!match) break
    inner.push(match[1] as string)
    i += 1
  }
  const border = { style: 'solid' as const, width: 1.5, color: '#D0D7DE' }
  const blocks: DocBlockNode[] = []
  let group: string[] = []
  const emit = (): void => {
    if (group.length === 0) return
    blocks.push({
      id: nextId(ctx, 'p'),
      type: 'paragraph',
      runs: runsFromLines(group, ctx),
      format: { leftIndent: 1, borders: { left: border } },
    })
    group = []
  }
  for (const line of inner) {
    if (!line.trim()) emit()
    else group.push(line)
  }
  emit()
  bump(ctx, 'quote')
  return { blocks, next: i }
}

/** 一层列表：同一缩进的行是同级项，更深的是该项的子列表。 */
function readList(lines: readonly string[], start: number, ctx: Ctx, blocks: DocBlockNode[]): number {
  const first = LIST_ITEM.exec(lines[start] as string)
  if (!first) return start + 1
  const baseIndent = (first[1] as string).length
  const ordered = /\d/.test(first[2] as string)
  const startNumber = ordered ? Number.parseInt(first[2] as string, 10) : 1
  const items: DocListItem[] = []
  let i = start
  while (i < lines.length) {
    const line = lines[i] as string
    if (!line.trim()) {
      // 空行之后还有同级项就继续这一串；否则列表到此结束
      let next = i + 1
      while (next < lines.length && !(lines[next] as string).trim()) next += 1
      const upcoming = next < lines.length ? LIST_ITEM.exec(lines[next] as string) : null
      if (upcoming && (upcoming[1] as string).length >= baseIndent) {
        i = next
        continue
      }
      break
    }
    const match = LIST_ITEM.exec(line)
    const indent = match ? (match[1] as string).length : (/^\s*/.exec(line)?.[0].length ?? 0)
    if (match && indent === baseIndent) {
      items.push({
        id: nextId(ctx, 'li'),
        blocks: [{ id: nextId(ctx, 'p'), type: 'paragraph', runs: runsFromLines([match[3] as string], ctx) }],
      })
      bump(ctx, 'listItem')
      i += 1
      continue
    }
    if (match && indent > baseIndent) {
      const owner = items[items.length - 1]
      if (!owner) break
      const nested: DocBlockNode[] = []
      i = readList(lines, i, ctx, nested)
      owner.blocks.push(...nested)
      continue
    }
    if (!match && indent > baseIndent && items.length > 0) {
      // 续行：并到上一项的段落后面，或另起一段
      const owner = items[items.length - 1] as DocListItem
      const last = owner.blocks[owner.blocks.length - 1]
      const runs = runsFromLines([line.trim()], ctx)
      if (last && last.type === 'paragraph' && last.format === undefined) {
        last.runs.push({ type: 'break' }, ...runs)
      } else {
        owner.blocks.push({ id: nextId(ctx, 'p'), type: 'paragraph', runs })
      }
      i += 1
      continue
    }
    break
  }
  bump(ctx, 'list')
  blocks.push({
    id: nextId(ctx, 'l'),
    type: 'list',
    ordered,
    ...(ordered && startNumber > 1 ? { start: startNumber } : {}),
    items,
  })
  return i
}

/** 段落（含 setext 标题）。读到空行或下一个块的开头为止。 */
function readParagraph(lines: readonly string[], start: number, ctx: Ctx): { blocks: DocBlockNode[]; next: number } {
  const parts: string[] = []
  let i = start
  while (i < lines.length) {
    const line = lines[i] as string
    if (!line.trim()) break
    if (i > start && SETEXT.test(line) && parts.length === 1) break
    if (i > start && startsBlock(lines, i)) break
    parts.push(line)
    i += 1
  }
  // setext 标题：只有一行文字 + 下一行全是 `=` 或 `-`
  const underline = i < lines.length ? SETEXT.exec(lines[i] as string) : null
  if (parts.length === 1 && underline) {
    const level = (underline[1] as string)[0] === '=' ? 1 : 2
    bump(ctx, 'heading')
    return {
      blocks: [
        {
          id: nextId(ctx, 'h'),
          type: 'heading',
          level: level as 1 | 2,
          runs: runsFromLines(parts, ctx),
        },
      ],
      next: i + 1,
    }
  }
  bump(ctx, 'paragraph')
  return {
    blocks: [{ id: nextId(ctx, 'p'), type: 'paragraph', runs: runsFromLines(parts, ctx) }],
    next: i,
  }
}

/* ------------------------------------------------------------------ */
/* 入口                                                                */
/* ------------------------------------------------------------------ */

const FEATURES: Array<{ key: keyof Counts; feature: string; fidelity: ReportFidelity; detail?: string }> = [
  { key: 'heading', feature: '标题', fidelity: 'preserved' },
  { key: 'paragraph', feature: '段落', fidelity: 'preserved' },
  { key: 'list', feature: '列表', fidelity: 'preserved' },
  { key: 'listItem', feature: '列表项', fidelity: 'preserved' },
  { key: 'table', feature: '表格', fidelity: 'preserved' },
  { key: 'tableCell', feature: '表格单元格（文字与对齐）', fidelity: 'preserved' },
  { key: 'bold', feature: '粗体', fidelity: 'preserved' },
  { key: 'italic', feature: '斜体', fidelity: 'preserved' },
  { key: 'strike', feature: '删除线', fidelity: 'preserved' },
  { key: 'inlineCode', feature: '行内代码', fidelity: 'preserved' },
  { key: 'link', feature: '链接', fidelity: 'preserved' },
  { key: 'embeddedImage', feature: '图片（内嵌）', fidelity: 'preserved' },
  {
    key: 'codeBlock',
    feature: '代码块',
    fidelity: 'degraded',
    detail: '按等宽字体 + 底纹边框的段落表示，没有语法高亮',
  },
  { key: 'quote', feature: '引用块', fidelity: 'degraded', detail: '按左边框 + 左缩进的段落表示，不是独立的引用节点' },
  { key: 'rule', feature: '分隔线', fidelity: 'dropped', detail: '模型没有分隔线块，已跳过' },
  { key: 'remoteImage', feature: '图片（外链或超限）', fidelity: 'dropped', detail: '模型只收内联 data URL 图片，未下载；已保留 alt 文字' },
  { key: 'unsafeLink', feature: '不安全的链接', fidelity: 'dropped', detail: '只放行 http(s)、mailto 与页内锚点，链接地址已去掉、文字保留' },
]

/**
 * 把一份 Markdown 文本读成文档模型。
 *
 * 返回模型与导入方向的转换报告；`options.title` 缺省时用第一个标题，再没有就用
 * 「文档」。产出的模型一定过 `validateDocument`，坏数据在那里抛 `DocModelError`。
 */
export function importMarkdown(text: string, options: { path?: string; title?: string } = {}): ImportedMarkdown {
  const ctx: Ctx = {
    seq: 0,
    counts: {
      heading: 0,
      paragraph: 0,
      list: 0,
      listItem: 0,
      table: 0,
      tableCell: 0,
      bold: 0,
      italic: 0,
      strike: 0,
      inlineCode: 0,
      link: 0,
      embeddedImage: 0,
      codeBlock: 0,
      quote: 0,
      rule: 0,
      remoteImage: 0,
      unsafeLink: 0,
    },
  }
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  const blocks: DocBlockNode[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i] as string
    if (!line.trim()) {
      i += 1
      continue
    }
    const fence = FENCE.exec(line)
    if (fence) {
      const { block, next } = readFence(lines, i, fence[1] as string, ctx)
      blocks.push(block)
      i = next
      continue
    }
    const heading = HEADING.exec(line)
    if (heading) {
      const level = Math.min(heading[1]?.length ?? 1, 6) as 1 | 2 | 3 | 4 | 5 | 6
      bump(ctx, 'heading')
      blocks.push({ id: nextId(ctx, 'h'), type: 'heading', level, runs: parseInline(heading[2] as string, ctx, []) })
      i += 1
      continue
    }
    if (RULE.test(line)) {
      bump(ctx, 'rule')
      i += 1
      continue
    }
    if (QUOTE.test(line)) {
      const { blocks: quoted, next } = readQuote(lines, i, ctx)
      blocks.push(...quoted)
      i = next
      continue
    }
    if (isTableStart(lines, i)) {
      const { block, next } = readTable(lines, i, ctx)
      blocks.push(block)
      i = next
      continue
    }
    if (LIST_ITEM.test(line)) {
      i = readList(lines, i, ctx, blocks)
      continue
    }
    const { blocks: paragraph, next } = readParagraph(lines, i, ctx)
    blocks.push(...paragraph)
    i = next
  }

  const firstHeading = blocks.find((block) => block.type === 'heading')
  const titleText =
    firstHeading && firstHeading.type === 'heading'
      ? firstHeading.runs
          .map((run) => (run.type === 'text' ? run.text : ''))
          .join('')
          .trim()
      : ''
  const title = (options.title ?? titleText).trim()
  const document: DocDocument = {
    ...createDocument({ format: 'markdown', ...(options.path ? { path: options.path } : {}) }, title || undefined),
    blocks,
  }
  const problems = validateDocument(document)
  if (problems.length > 0) {
    throw new DocModelError(`Markdown 导入的模型校验失败（${problems.length} 项）：${problems.slice(0, 3).join('；')}`, problems)
  }

  const report = createReport({ direction: 'import', sourceFormat: 'markdown', targetFormat: 'model' })
  for (const entry of FEATURES) {
    recordReport(report, entry.feature, entry.fidelity, ctx.counts[entry.key], entry.detail)
  }
  return { document, report }
}
