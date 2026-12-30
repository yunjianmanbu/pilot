import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DocBackendError,
  createBackendRegistry,
  defaultBackendRegistry,
  docxRenderBackend,
  pptxRenderBackend,
  xlsxRenderBackend,
  type RenderBackend,
} from '../src/shared/doc-backends'
import { DocModelError, createDocument, type DocBlockNode, type DocDocument } from '../src/shared/doc-model'
import { createReport } from '../src/shared/doc-report'
import { applyChanges } from '../src/shared/doc-edit'
import { importPptxBytes } from '../src/shared/doc-import-pptx'
import { importXlsxBytes } from '../src/shared/doc-import-xlsx'
import {
  importDocxBytes,
  importDocxFile,
  loadModelSource,
  readDocumentModel,
  sidecarModelPath,
  writeDocumentDocx,
  writeDocumentModel,
} from '../src/main/document-model'

const dirs: string[] = []

afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop() as string, { recursive: true, force: true })
})

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'pilot-doc-'))
  dirs.push(dir)
  return dir
}

function sample(title: string): DocDocument {
  const blocks: DocBlockNode[] = [
    { id: 'h1', type: 'heading', level: 1, runs: [{ type: 'text', text: title }] },
    { id: 'p1', type: 'paragraph', runs: [{ type: 'text', text: '正文一段' }] },
  ]
  return { ...createDocument({ format: 'model' }, title), blocks }
}

describe('导出后端注册表', () => {
  it('DOCX 走注册表：大小写与点都容错，未注册的格式抛 DocBackendError 并列出已有格式', () => {
    const registry = defaultBackendRegistry()
    expect(registry.list()).toEqual([
      { id: 'ooxml-docx', targets: ['docx'] },
      { id: 'ooxml-pptx', targets: ['pptx'] },
      { id: 'exceljs-xlsx', targets: ['xlsx'] },
    ])
    expect(registry.resolve('docx').id).toBe('ooxml-docx')
    expect(registry.resolve('.DOCX').id).toBe('ooxml-docx')
    expect(registry.resolve('pptx').id).toBe('ooxml-pptx')
    expect(registry.resolve('XLSX').id).toBe('exceljs-xlsx')
    expect(() => registry.resolve('pdf')).toThrow(DocBackendError)
    expect(() => registry.resolve('pdf')).toThrow(/已注册的格式：docx/)
  })

  it('同一格式只认先注册的后端', () => {
    const spy: RenderBackend = {
      id: 'spy-pdf',
      targets: ['pdf'],
      render: async () => ({
        bytes: new Uint8Array([1]),
        report: createReport({ direction: 'export', sourceFormat: 'model', targetFormat: 'pdf' }),
      }),
    }
    const later: RenderBackend = { ...spy, id: 'later-pdf' }
    const registry = createBackendRegistry([docxRenderBackend(), spy, later])
    expect(registry.resolve('pdf').id).toBe('spy-pdf')
    expect(registry.resolve('docx').id).toBe('ooxml-docx')
  })

  it('render 接模型、出字节与报告：产出的 zip 能被导入器读回，版本不符的后端调用被拦下', async () => {
    const registry = defaultBackendRegistry()
    const { bytes, report } = await registry.render(sample('后端测试'), { format: 'docx', language: 'zh-CN' })
    expect(bytes[0]).toBe(0x50)
    expect(bytes[1]).toBe(0x4b)
    expect(report.direction).toBe('export')
    expect(report.targetFormat).toBe('docx')

    const back = await importDocxBytes(bytes, { path: 'a.docx', title: '后端测试' })
    expect(JSON.stringify(back.document)).toContain('正文一段')

    const broken = { ...sample('版本不符'), version: 99 } as unknown as DocDocument
    await expect(registry.render(broken, { format: 'docx' })).rejects.toThrow(DocBackendError)
  })

  it('PPTX 与 XLSX 后端也出真包：都能被各自的导入器读回', async () => {
    const registry = defaultBackendRegistry()
    const deck = await registry.render(sample('幻灯片测试'), { format: 'pptx', language: 'zh-CN' })
    expect([deck.bytes[0], deck.bytes[1]]).toEqual([0x50, 0x4b])
    expect(deck.report.targetFormat).toBe('pptx')
    const slides = (await importPptxBytes(deck.bytes)).document.blocks.filter((block) => block.type === 'slide')
    expect(JSON.stringify(slides)).toContain('幻灯片测试')

    const book = await registry.render(sample('工作表测试'), { format: 'xlsx' })
    expect([book.bytes[0], book.bytes[1]]).toEqual([0x50, 0x4b])
    expect(book.report.targetFormat).toBe('xlsx')
    const sheets = (await importXlsxBytes(book.bytes)).document.blocks.filter((block) => block.type === 'sheet')
    expect(JSON.stringify(sheets)).toContain('工作表测试')
  })

  it('两个新后端各自可单独注册，且只认自己的格式', () => {
    expect(pptxRenderBackend().targets).toEqual(['pptx'])
    expect(xlsxRenderBackend().targets).toEqual(['xlsx'])
  })
})

describe('模型伴随文件与导出取值', () => {
  it('伴随文件落盘后能读回；原 docx 没变时导出取改过的模型，且改动进得了新 docx', async () => {
    const dir = await tempDir()
    const docxPath = join(dir, '合同.docx')
    await writeDocumentDocx(sample('原始标题'), docxPath)

    const imported = await importDocxFile(docxPath)
    const heading = imported.document.blocks.find((node) => node.type === 'heading')
    if (!heading || heading.type !== 'heading') throw new Error('导入结果里找不到标题块')

    const sidecar = sidecarModelPath(docxPath)
    expect(sidecar.endsWith('合同.cdm.json')).toBe(true)
    await writeDocumentModel(imported.document, sidecar)

    // 磁盘上确实写进了 JSON 模型，且独立读回与内存里的模型相同
    const raw = await readFile(sidecar, 'utf8')
    expect(raw).toContain('原始标题')
    expect(await readDocumentModel(sidecar)).toEqual(imported.document)

    // 改一个标题节点：只动这一块
    const edited = applyChanges(imported.document, [
      {
        op: 'update',
        id: heading.id as string,
        block: { ...heading, runs: [{ type: 'text', text: '改过的标题' }] },
      },
    ]).document
    await writeDocumentModel(edited, sidecar)

    const loaded = await loadModelSource(docxPath)
    expect(loaded.source).toBe('model')
    expect(loaded.sidecar).toBe(sidecar)
    expect(JSON.stringify(loaded.document)).toContain('改过的标题')

    const outPath = join(dir, '合同（模型导出）.docx')
    await writeDocumentDocx(loaded.document, outPath)
    const back = await importDocxFile(outPath)
    expect(JSON.stringify(back.document)).toContain('改过的标题')
    expect(JSON.stringify(back.document)).not.toContain('原始标题')
  })

  it('原 docx 被换掉（锚点不一致）或伴随文件坏了时退回按原文件导入', async () => {
    const dir = await tempDir()
    const docxPath = join(dir, '合同.docx')
    await writeDocumentDocx(sample('原始标题'), docxPath)
    const imported = await importDocxFile(docxPath)
    const sidecar = sidecarModelPath(docxPath)
    await writeDocumentModel(imported.document, sidecar)

    // 伴随文件损坏
    await writeFile(sidecar, '{ 这不是合法的模型', 'utf8')
    const broken = await loadModelSource(docxPath)
    expect(broken.source).toBe('docx')
    expect(JSON.stringify(broken.document)).toContain('原始标题')

    // 伴随文件是好的、但原 docx 换成了另一份：sha256 对不上，不能把旧模型导成新文件的内容
    await writeDocumentModel(imported.document, sidecar)
    await writeDocumentDocx(sample('换过的文档'), docxPath)
    const replaced = await loadModelSource(docxPath)
    expect(replaced.source).toBe('docx')
    expect(JSON.stringify(replaced.document)).toContain('换过的文档')
  })

  it('.pptx / .xlsx 也走「伴随文件优先，否则导入」，伴随文件名随扩展名回退', async () => {
    const dir = await tempDir()
    const registry = defaultBackendRegistry()

    const pptxPath = join(dir, '演示.pptx')
    const deck = await registry.render(sample('演示标题'), { format: 'pptx' })
    await writeFile(pptxPath, deck.bytes)
    const pptx = await loadModelSource(pptxPath)
    expect(pptx.source).toBe('pptx')
    expect(pptx.document.provenance?.anchor?.format).toBe('pptx')
    expect(JSON.stringify(pptx.document)).toContain('演示标题')
    const pptxSidecar = sidecarModelPath(pptxPath)
    expect(pptxSidecar.endsWith('演示.cdm.json')).toBe(true)
    // 伴随文件拖进改过的模型后，再取就用模型而不是重新导入
    await writeDocumentModel({ ...pptx.document, title: '模型里的标题' }, pptxSidecar)
    const edited = await loadModelSource(pptxPath)
    expect(edited.source).toBe('model')
    expect(edited.document.title).toBe('模型里的标题')

    const xlsxPath = join(dir, '数据.xlsx')
    const book = await registry.render(sample('表格标题'), { format: 'xlsx' })
    await writeFile(xlsxPath, book.bytes)
    const xlsx = await loadModelSource(xlsxPath)
    expect(xlsx.source).toBe('xlsx')
    expect(xlsx.document.provenance?.anchor?.format).toBe('xlsx')
    expect(sidecarModelPath(xlsxPath).endsWith('数据.cdm.json')).toBe(true)
  })

  it('.md 走 Markdown 边界导入器；别的扩展名直接拒绝；坏模型不许落盘', async () => {
    const dir = await tempDir()
    const mdPath = join(dir, '周报.md')
    await writeFile(mdPath, '# 周报\n\n本周进展 **良好**。\n', 'utf8')
    const loaded = await loadModelSource(mdPath)
    expect(loaded.source).toBe('markdown')
    expect(loaded.document.blocks.map((node) => node.type)).toEqual(['heading', 'paragraph'])

    const pngPath = join(dir, '图片.png')
    await writeFile(pngPath, 'not a document')
    await expect(loadModelSource(pngPath)).rejects.toThrow(/只认 \.docx、\.pptx、\.xlsx 与 \.md/)

    const bad = { ...sample('坏的'), blocks: [{ id: 'h1', type: 'heading', level: 9, runs: [] }] } as unknown as DocDocument
    await expect(writeDocumentModel(bad, join(dir, '坏的.cdm.json'))).rejects.toThrow(DocModelError)
  })
})
