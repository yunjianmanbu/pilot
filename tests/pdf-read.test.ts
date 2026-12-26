// `read_file` 读取 PDF 的回归测试。
//
// 背景：工作区默认目录里的一次「简历解析」会话中，模型为了读一份上传的 PDF，
// 临时装 pdfjs-dist、写脚本、用完再清理。现在 read_file 内置文字层提取，
// 这里守住三件事：普通 PDF 能读出文字并按页标记、扫描件（无文字层）给出明确
// 错误而不是空内容、普通文本文件的读取行为不变。
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { executePilotTool, READ_FILE, type ToolHost } from '../src/main/agent/tools'
import { extractPdfText } from '../src/main/pdf-text'

const cleanups: string[] = []

afterEach(async () => {
  while (cleanups.length) {
    await rm(cleanups.pop() as string, { recursive: true, force: true })
  }
})

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'pilot-pdf-read-'))
  cleanups.push(dir)
  return dir
}

function host(root: string): ToolHost {
  return {
    root,
    remember: async () => ({ id: 'memory-1' }),
    updatePlan: () => undefined,
    proposeSelfUpdate: async () => ({ version: 1 }),
  }
}

function escapePdfText(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)')
}

/** 生成一个最小的合法 PDF（Helvetica 标准字体，只能放 ASCII 文本）。 */
function buildPdf(pages: string[][]): Buffer {
  const objects: string[] = []
  const pageIds: number[] = []
  const pageBodies: { pageId: number; contentId: number; content: string }[] = []
  let next = 4
  for (const lines of pages) {
    const content = lines
      .map((line, index) => `BT /F1 12 Tf 72 ${720 - index * 18} Td (${escapePdfText(line)}) Tj ET`)
      .join('\n')
    pageIds.push(next)
    pageBodies.push({ pageId: next, contentId: next + 1, content })
    next += 2
  }
  objects[0] = '<< /Type /Catalog /Pages 2 0 R >>'
  objects[1] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`
  objects[2] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'
  for (const page of pageBodies) {
    objects[page.pageId - 1] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${page.contentId} 0 R ` +
      '/Resources << /Font << /F1 3 0 R >> >> >>'
    objects[page.contentId - 1] =
      `<< /Length ${Buffer.byteLength(page.content, 'latin1')} >>\nstream\n${page.content}\nendstream`
  }
  let pdf = '%PDF-1.4\n'
  const offsets: number[] = []
  objects.forEach((body, index) => {
    offsets.push(pdf.length)
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`
  })
  const xrefStart = pdf.length
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (const offset of offsets) pdf += `${String(offset).padStart(10, '0')} 00000 n \n`
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`
  return Buffer.from(pdf, 'latin1')
}

describe('read_file 读取 PDF', () => {
  it('extracts the text layer and labels each page', async () => {
    const dir = await tempDir()
    await writeFile(
      join(dir, 'resume.pdf'),
      buildPdf([
        ['Hello Pilot PDF', 'Second line here'],
        ['Page two text'],
      ]),
    )

    const result = await executePilotTool(
      READ_FILE,
      { path: 'resume.pdf' },
      host(dir),
      new AbortController().signal,
    )
    expect(result.output).toContain('Hello Pilot PDF')
    expect(result.output).toContain('Second line here')
    expect(result.output).toContain('Page two text')
    expect(result.output).toContain('----- page 1 / 2 -----')
    expect(result.output).toContain('----- page 2 / 2 -----')
    expect(result.output).toContain('[PDF text extracted from 2 pages')
    expect(result.metadata?.['pdf']).toEqual({ pages: 2, extractionTruncated: false })
  })

  it('fails clearly when a PDF has no text layer', async () => {
    const dir = await tempDir()
    await writeFile(join(dir, 'scan.pdf'), buildPdf([[]]))

    await expect(
      executePilotTool(READ_FILE, { path: 'scan.pdf' }, host(dir), new AbortController().signal),
    ).rejects.toThrow(/no text layer/i)
  })

  it('marks extraction as truncated when the character budget is small', async () => {
    const pdf = buildPdf([['Hello Pilot PDF']])
    const result = await extractPdfText(new Uint8Array(pdf), { maxChars: 30 })
    expect(result.truncated).toBe(true)
    expect(result.pages).toBe(1)
  })

  it('keeps plain text reading unchanged', async () => {
    const dir = await tempDir()
    await writeFile(join(dir, 'note.md'), '# 笔记\n普通文本照常读取\n')

    const result = await executePilotTool(
      READ_FILE,
      { path: 'note.md' },
      host(dir),
      new AbortController().signal,
    )
    expect(result.output).toContain('普通文本照常读取')
    expect(result.output).not.toContain('[PDF text extracted')
  })

  it('reads a PDF inside a batch of paths', async () => {
    const dir = await tempDir()
    await writeFile(join(dir, 'resume.pdf'), buildPdf([['Batch PDF text']]))
    await writeFile(join(dir, 'notes.md'), 'batch note\n')

    const result = await executePilotTool(
      READ_FILE,
      { paths: ['resume.pdf', 'notes.md'] },
      host(dir),
      new AbortController().signal,
    )
    expect(result.metadata?.['readFiles']).toBe(2)
    expect(result.output).toContain('Batch PDF text')
    expect(result.output).toContain('batch note')
  })
})
