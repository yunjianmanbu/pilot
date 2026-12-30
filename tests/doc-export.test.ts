import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import JSZip from 'jszip'

/**
 * Markdown 导出 PDF / Word 的主进程侧。
 *
 * 这里替掉的只有「系统保存对话框」与「打印用的隐藏窗口」——两者都需要真实
 * 桌面环境。HTML→块、块→打印 HTML、块→OOXML、图片路径本地化、写盘与 zip
 * 编码全部走生产代码，所以断言的是用户真正拿到的文件内容。
 */

const state = vi.hoisted(() => ({
  canceled: false,
  savePath: '',
  defaultPath: '',
  loaded: [] as string[],
  pdfBytes: Buffer.from('%PDF-1.4 test'),
}))

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => (name === 'temp' ? tmpdir() : tmpdir()),
  },
  dialog: {
    showSaveDialog: async (options?: { defaultPath?: string }) => {
      state.defaultPath = options?.defaultPath ?? ''
      return {
        canceled: state.canceled,
        filePath: state.canceled ? undefined : state.savePath,
      }
    },
  },
  BrowserWindow: class {
    webContents = {
      setWindowOpenHandler: () => undefined,
      executeJavaScript: async () => true,
      printToPDF: async () => state.pdfBytes,
    }
    constructor() {
      // no real window: the PDF assertion only needs the bytes path
    }
    async loadFile(path: string): Promise<void> {
      state.loaded.push(path)
    }
    isDestroyed(): boolean {
      return false
    }
    destroy(): void {
      // nothing to tear down
    }
  },
}))

const { blocksFromHtml, printDocumentHtml } = await import('../src/shared/doc-export')
const { localizeMediaSources } = await import('../src/main/doc-export')
const { mediaUrlFor } = await import('../src/shared/media')

let root = ''

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'pilot-doc-export-'))
  state.canceled = false
  state.savePath = join(root, 'out.docx')
  state.loaded.length = 0
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

/** 一段覆盖主要块类型的预览 DOM：标题、列表、表格、代码、引用、图片。 */
const SAMPLE_HTML = [
  '<h2>运行报告</h2>',
  '<p>本轮跑了 <strong>3</strong> 个任务，<code>pnpm test</code> 通过。</p>',
  '<ul><li>第一项</li><li>第二项<ul><li>嵌套</li></ul></li></ul>',
  '<table><thead><tr><th>文件</th><th>状态</th></tr></thead>',
  '<tbody><tr><td>a.ts</td><td>ok</td></tr></tbody></table>',
  '<pre><code class="language-ts">const a = 1 &lt; 2</code></pre>',
  '<blockquote><p>注意：不要直接发布。</p></blockquote>',
  '<hr>',
  '<p><img src="pilot-media://local/__IMG__" alt="示意图"></p>',
].join('')

describe('HTML → 文档块', () => {
  it('keeps every block type the preview can paint', () => {
    const blocks = blocksFromHtml(SAMPLE_HTML)
    const kinds = blocks.map((block) => block.type)
    expect(kinds).toEqual([
      'heading',
      'paragraph',
      'list',
      'table',
      'code',
      'quote',
      'hr',
      'image',
    ])
  })

  it('keeps inline formatting and nested list items', () => {
    const blocks = blocksFromHtml(SAMPLE_HTML)
    const paragraph = blocks[1]
    expect(paragraph?.type).toBe('paragraph')
    if (paragraph?.type !== 'paragraph') return
    expect(paragraph.runs.some((run) => run.bold && run.text === '3')).toBe(true)
    expect(paragraph.runs.some((run) => run.code && run.text === 'pnpm test')).toBe(true)

    const list = blocks[2]
    expect(list?.type).toBe('list')
    if (list?.type !== 'list') return
    expect(list.items).toHaveLength(2)
    // 嵌套的 ul 留在第二项里，而不是被拍平成第三个同级项
    expect(list.items[1]?.some((block) => block.type === 'list')).toBe(true)
  })

  it('decodes entities once and keeps the code language', () => {
    const blocks = blocksFromHtml(SAMPLE_HTML)
    const code = blocks[4]
    expect(code?.type).toBe('code')
    if (code?.type !== 'code') return
    expect(code.text).toBe('const a = 1 < 2')
    expect(code.language).toBe('ts')
  })
})

describe('文档块 → 打印 HTML', () => {
  it('escapes content and keeps the table and code readable', () => {
    const html = printDocumentHtml('运行报告 & 说明', blocksFromHtml(SAMPLE_HTML), 'zh-CN')
    expect(html).toContain('<title>运行报告 &amp; 说明</title>')
    expect(html).toContain('&lt; 2')
    expect(html).toContain('<table')
    expect(html).toContain('注意：不要直接发布')
    // 图片地址原样带上：主进程在出 PDF 前会换成内联的 data URL
    expect(html).toContain('pilot-media://local/')
  })
})

describe('图片地址本地化', () => {
  it('inlines a pilot-media reference as a data URL', async () => {
    await mkdir(join(root, 'img'), { recursive: true })
    await writeFile(join(root, 'img', 'a.png'), Buffer.from([1, 2, 3]))
    const blocks = [
      { type: 'image' as const, src: mediaUrlFor('img/a.png'), alt: '示意图' },
      { type: 'image' as const, src: 'https://example.com/x.png', alt: '外链' },
    ]
    const localized = await localizeMediaSources(blocks, root)
    const inlined = localized[0]?.type === 'image' ? localized[0].src : ''
    expect(inlined.startsWith('data:image/png;base64,')).toBe(true)
    // 字节必须与磁盘上的原图一致，否则导出的 PDF 里是坏图
    expect(Buffer.from(inlined.split(',')[1] ?? '', 'base64')).toEqual(Buffer.from([1, 2, 3]))
    // 外链不是工作区文件，保持原样，出图时自然缺失而不是整次导出失败
    expect(localized[1]?.type === 'image' && localized[1].src).toBe('https://example.com/x.png')
  })

  it('leaves a non-image extension alone instead of guessing a MIME type', async () => {
    await writeFile(join(root, 'notes.txt'), 'x')
    const url = mediaUrlFor('notes.txt')
    const localized = await localizeMediaSources([{ type: 'image', src: url, alt: '' }], root)
    expect(localized[0]?.type === 'image' && localized[0].src).toBe(url)
  })

  it('keeps the original reference when the file is gone', async () => {
    const url = mediaUrlFor('img/missing.png')
    const localized = await localizeMediaSources([{ type: 'image', src: url, alt: '' }], root)
    expect(localized[0]?.type === 'image' && localized[0].src).toBe(url)
  })

  it('refuses a reference that escapes the workspace', async () => {
    const url = mediaUrlFor('../outside.png')
    const localized = await localizeMediaSources([{ type: 'image', src: url, alt: '' }], root)
    expect(localized[0]?.type === 'image' && localized[0].src).toBe(url)
  })
})

describe('导出落盘', () => {
  it('writes a real .docx zip whose document part carries the text', async () => {
    const { exportDocument } = await import('../src/main/doc-export')
    const saved = await exportDocument({
      title: '运行报告',
      html: SAMPLE_HTML,
      format: 'docx',
      baseName: 'report',
      defaultDir: root,
    })
    expect(saved).toBe(join(root, 'out.docx'))
    const zip = await JSZip.loadAsync(await readFile(saved as string))
    const document = await zip.file('word/document.xml')?.async('string')
    expect(document).toContain('运行报告')
    expect(document).toContain('不要直接发布')
    // Word 里图片降级成图注，不是裂图
    expect(document).toContain('示意图')
    expect(zip.file('[Content_Types].xml')).toBeTruthy()
  })

  it('writes PDF bytes from the hidden window path', async () => {
    const { exportDocument } = await import('../src/main/doc-export')
    state.savePath = join(root, 'out.pdf')
    const saved = await exportDocument({
      title: '运行报告',
      html: SAMPLE_HTML,
      format: 'pdf',
      baseName: 'report',
      defaultDir: root,
    })
    expect(saved).toBe(state.savePath)
    expect((await readFile(saved as string)).subarray(0, 5).toString()).toBe('%PDF-')
    // 打印页确实从临时文件加载过，而不是直接把 HTML 塞进 bytes
    expect(state.loaded).toHaveLength(1)
    expect(state.loaded[0]?.endsWith('.html')).toBe(true)
  })

  it('treats cancelling the save dialog as no-op instead of an error', async () => {
    const { exportDocument } = await import('../src/main/doc-export')
    state.canceled = true
    await expect(
      exportDocument({
        title: '运行报告',
        html: SAMPLE_HTML,
        format: 'docx',
        baseName: 'report',
        defaultDir: root,
      }),
    ).resolves.toBeNull()
  })
})

describe('按文档模型导出 .docx', () => {
  /** 先落一份真实 .docx 当原文件，再经文档模型导出它。 */
  async function seedSource(): Promise<string> {
    const { exportDocument } = await import('../src/main/doc-export')
    const source = join(root, 'source.docx')
    state.savePath = source
    const written = await exportDocument({
      title: '运行报告',
      html: SAMPLE_HTML,
      format: 'docx',
      baseName: 'source',
      defaultDir: root,
    })
    return written ?? ''
  }

  it('reads the workspace file into the model, writes it back and reports what it carried', async () => {
    expect(await seedSource()).toBe(join(root, 'source.docx'))
    const { exportDocumentModel } = await import('../src/main/doc-export')
    const target = join(root, '季度总结.docx')
    state.savePath = target

    const result = await exportDocumentModel({
      workspace: root,
      file: 'source.docx',
      baseName: '季度总结',
      language: 'zh-CN',
    })

    expect(result?.path).toBe(target)
    // 默认文件名带「模型导出」后缀，用户顺手确认也不会把原文件覆盖掉
    expect(state.defaultPath.endsWith('季度总结（模型导出）.docx')).toBe(true)
    expect(result?.report.direction).toBe('export')
    expect(result?.report.sourceFormat).toBe('model')
    expect(result?.report.targetFormat).toBe('docx')
    const paragraphs = result?.report.entries.find((entry) => entry.feature === '段落')
    expect(paragraphs?.fidelity).toBe('preserved')
    expect(paragraphs?.count ?? 0).toBeGreaterThan(0)

    const zip = await JSZip.loadAsync(await readFile(target))
    const documentXml = (await zip.file('word/document.xml')?.async('string')) ?? ''
    expect(documentXml).toContain('运行报告')
    expect(documentXml).toContain('不要直接发布')
    expect(documentXml).toContain('<w:tbl>')
  })

  it('treats cancelling the save dialog as nothing written', async () => {
    await seedSource()
    const { exportDocumentModel } = await import('../src/main/doc-export')
    state.canceled = true
    await expect(
      exportDocumentModel({ workspace: root, file: 'source.docx' }),
    ).resolves.toBeNull()
  })

  it('refuses anything that is not a docx or that escapes the workspace', async () => {
    const { exportDocumentModel } = await import('../src/main/doc-export')
    await writeFile(join(root, 'notes.txt'), 'not a word file')
    await expect(
      exportDocumentModel({ workspace: root, file: 'notes.txt' }),
    ).rejects.toThrow('.docx')
    await expect(
      exportDocumentModel({ workspace: root, file: '../outside.docx' }),
    ).rejects.toThrow()
  })
})
