/**
 * 文档模型的写入口：`editDocumentModel`（落盘层）与 `document_model` 工具。
 *
 * 必须证明两件事，否则「Agent 能改模型」只是看起来能用：
 *   1. 改动真落盘并能冷读回 —— 断言磁盘上的 sidecar 字节，再用 `readDocumentModel` 重读；
 *   2. 原文件不被触碰 —— 改模型前后 .docx 的字节完全相同，导出仍走「模型为真相源」。
 * 坏变更集（未知 id、非法块）要整份拒绝且磁盘上什么都不留。
 *
 * 注意：导入器会按自己的规则分配块 id（`h1` / `l5` / `p4`…），不是样板里写的那些，
 * 所以测试先读一遍模型拿真实 id，再拿它提交变更集 —— 这与 Agent 的用法一致：
 * 先用 `inspect` 看 id，再 `edit`。
 */
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import { DOCUMENT_MODEL, type ToolHost } from '../src/main/agent/tools'
import { runDocumentModelTool } from '../src/main/agent/tools/document'
import { executePilotTool, filterDeferredTools, pilotTools } from '../src/main/agent/tools'
import {
  editDocumentModel,
  loadModelSource,
  readDocumentModel,
  readSidecarModelForPreview,
  sidecarModelPath,
  writeDocumentDocx,
} from '../src/main/document-model'
import { renderModelPreviewHtml } from '../src/shared/doc-preview-html'
import { createDocument, type DocBlockNode, type DocDocument } from '../src/shared/doc-model'

const dirs: string[] = []
const signal = new AbortController().signal

afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop() as string, { recursive: true, force: true })
})

async function tempRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'pilot-doc-model-'))
  dirs.push(dir)
  return dir
}

function sample(title: string): DocDocument {
  const blocks: DocBlockNode[] = [
    { id: 'h1', type: 'heading', level: 1, runs: [{ type: 'text', text: title }] },
    {
      id: 'l1',
      type: 'list',
      ordered: false,
      items: [{ id: 'li1', blocks: [{ id: 'li-p1', type: 'paragraph', runs: [{ type: 'text', text: '条目一' }] }] }],
    },
    { id: 'p1', type: 'paragraph', runs: [{ type: 'text', text: '正文一段' }] },
  ]
  return { ...createDocument({ format: 'model' }, title), blocks }
}

async function sha256(path: string): Promise<string> {
  return createHash('sha256').update(await readFile(path)).digest('hex')
}

function host(root: string): ToolHost {
  return { root, sandbox: null } as unknown as ToolHost
}

/** 把一份刚导出的 .docx 读进模型，按内容找出各类块的真实 id。 */
async function readIds(path: string): Promise<{ heading: string; list: string; nested: string; paragraph: string }> {
  const { document } = await loadModelSource(path)
  const heading = document.blocks.find((block) => block.type === 'heading')
  const list = document.blocks.find((block) => block.type === 'list')
  const paragraph = document.blocks.find((block) => block.type === 'paragraph')
  if (!heading?.id || !list?.id || !paragraph?.id) {
    throw new Error(`导入结果里缺少标题/列表/段落块：${JSON.stringify(document.blocks.map((b) => b.type))}`)
  }
  if (list.type !== 'list') throw new Error('列表块类型不符')
  const nested = list.items[0]?.blocks[0]
  if (!nested?.id) throw new Error('列表项里找不到嵌套段落块')
  return { heading: heading.id, list: list.id, nested: nested.id, paragraph: paragraph.id }
}

describe('editDocumentModel：改模型并写回伴随文件', () => {
  it('改一个标题：sidecar 真落盘、冷读回一致、原 docx 字节不变', async () => {
    const root = await tempRoot()
    const docxPath = join(root, '合同.docx')
    await writeDocumentDocx(sample('原始标题'), docxPath)
    const before = await sha256(docxPath)
    const ids = await readIds(docxPath)

    const result = await editDocumentModel({
      workspace: root,
      file: '合同.docx',
      changes: [
        {
          op: 'update',
          id: ids.heading,
          block: { id: ids.heading, type: 'heading', level: 1, runs: [{ type: 'text', text: '改过的标题' }] },
        },
      ],
    })

    expect(result.applied).toHaveLength(1)
    // 伴随文件路径按工作区真实路径算（macOS 的 /tmp 是 /private/tmp 的软链）
    expect(result.sidecar).toBe(sidecarModelPath(join(await realpath(root), '合同.docx')))
    const raw = await readFile(result.sidecar, 'utf8')
    expect(raw).toContain('改过的标题')
    expect(raw).not.toContain('原始标题')
    // 冷启动读回：新的 parse 与内存结果相同，不是只改了内存
    expect(await readDocumentModel(result.sidecar)).toEqual(result.document)
    // 原文件一个字节都不动
    expect(await sha256(docxPath)).toBe(before)

    const loaded = await loadModelSource(docxPath)
    expect(loaded.source).toBe('model')
    expect(JSON.stringify(loaded.document)).toContain('改过的标题')
  })

  it('嵌套块也能改：列表项里的段落按下钻寻址', async () => {
    const root = await tempRoot()
    const docxPath = join(root, '嵌套.docx')
    await writeDocumentDocx(sample('标题'), docxPath)
    const ids = await readIds(docxPath)

    const result = await editDocumentModel({
      workspace: root,
      file: '嵌套.docx',
      changes: [
        {
          op: 'update',
          id: ids.nested,
          block: { id: ids.nested, type: 'paragraph', runs: [{ type: 'text', text: '条目一（改）' }] },
        },
      ],
    })

    const list = result.document.blocks.find((block) => block.id === ids.list)
    if (!list || list.type !== 'list') throw new Error('找不到列表块')
    expect(JSON.stringify(list.items[0]?.blocks[0])).toContain('条目一（改）')
    expect(await readDocumentModel(result.sidecar)).toEqual(result.document)
  })

  it('未知 id 整份拒绝，且磁盘上不留 sidecar（第一次编辑失败时）', async () => {
    const root = await tempRoot()
    await writeDocumentDocx(sample('标题'), join(root, '拒绝.docx'))

    await expect(
      editDocumentModel({
        workspace: root,
        file: '拒绝.docx',
        changes: [{ op: 'remove', id: '不存在' }],
      }),
    ).rejects.toThrow(/找不到块 id/)

    const loaded = await loadModelSource(join(root, '拒绝.docx'))
    expect(loaded.source).toBe('docx')
    expect(loaded.stale).toBeUndefined()
  })

  it('原文件被换掉后编辑：stale 报出「旧改动没带入」，新模型来自新文件', async () => {
    const root = await tempRoot()
    const docxPath = join(root, '换过.docx')
    await writeDocumentDocx(sample('第一版'), docxPath)
    const first = await readIds(docxPath)
    await editDocumentModel({
      workspace: root,
      file: '换过.docx',
      changes: [
        { op: 'update', id: first.heading, block: { id: first.heading, type: 'heading', level: 1, runs: [{ type: 'text', text: '第一版（改）' }] } },
      ],
    })

    await writeDocumentDocx(sample('第二版'), docxPath)
    const second = await readIds(docxPath)
    const result = await editDocumentModel({
      workspace: root,
      file: '换过.docx',
      changes: [
        { op: 'update', id: second.paragraph, block: { id: second.paragraph, type: 'paragraph', runs: [{ type: 'text', text: '新文件上的改动' }] } },
      ],
    })

    expect(result.stale).toBe('anchor-mismatch')
    expect(result.source).toBe('docx')
    expect(JSON.stringify(result.document)).toContain('第二版')
    expect(JSON.stringify(result.document)).toContain('新文件上的改动')
    expect(JSON.stringify(result.document)).not.toContain('第一版（改）')
  })

  it('.md 直接改原文件，不走模型；越出工作区的路径被拒', async () => {
    const root = await tempRoot()
    await writeFile(join(root, '周报.md'), '# 周报\n', 'utf8')
    await expect(
      editDocumentModel({ workspace: root, file: '周报.md', changes: [] }),
    ).rejects.toThrow(/\.docx、\.pptx 与 \.xlsx/)
    await expect(
      editDocumentModel({ workspace: root, file: '../外面.docx', changes: [] }),
    ).rejects.toThrow()
  })
})

describe('document_model 工具', () => {
  it('inspect 列出顶层块 id、文本预览与嵌套 id', async () => {
    const root = await tempRoot()
    const docxPath = join(root, '季度.docx')
    await writeDocumentDocx(sample('季度总结'), docxPath)
    const ids = await readIds(docxPath)

    const result = await runDocumentModelTool(DOCUMENT_MODEL, { action: 'inspect', path: '季度.docx' }, host(root))
    expect(result?.ok).toBe(true)
    expect(result?.output).toContain(`[${ids.heading}] heading`)
    expect(result?.output).toContain('季度总结')
    expect(result?.output).toContain(ids.list)
    expect(result?.output).toContain(ids.nested)
    expect(result?.output).toContain('嵌套块 id：')
    expect(result?.output).toContain('段落 2')
  })

  it('edit 应用变更集并写回 sidecar；坏变更集回报原因且不写盘', async () => {
    const root = await tempRoot()
    const docxPath = join(root, '工具.docx')
    await writeDocumentDocx(sample('原标题'), docxPath)
    const ids = await readIds(docxPath)

    const bad = await runDocumentModelTool(
      DOCUMENT_MODEL,
      {
        action: 'edit',
        path: '工具.docx',
        changes: [{ op: 'update', id: '没有这个', block: { id: '没有这个', type: 'paragraph', runs: [] } }],
      },
      host(root),
    )
    expect(bad?.ok).toBe(false)
    expect(bad?.error).toContain('找不到块 id')
    const loadedAfterBad = await loadModelSource(docxPath)
    expect(loadedAfterBad.source).toBe('docx')

    const good = await runDocumentModelTool(
      DOCUMENT_MODEL,
      {
        action: 'edit',
        path: '工具.docx',
        changes: [
          {
            op: 'update',
            id: ids.paragraph,
            block: { id: ids.paragraph, type: 'paragraph', runs: [{ type: 'text', text: '工具改的正文' }] },
          },
          { op: 'insert', at: 0, block: { id: 'new-first', type: 'paragraph', runs: [{ type: 'text', text: '插在最前面' }] } },
        ],
      },
      host(root),
    )
    expect(good?.ok).toBe(true)
    expect(good?.output).toContain('应用了 2 条变更')
    expect(good?.output).toContain('update 1、insert 1')

    const sidecar = sidecarModelPath(join(await realpath(root), '工具.docx'))
    const raw = await readFile(sidecar, 'utf8')
    expect(raw).toContain('工具改的正文')
    expect(raw).toContain('插在最前面')
    const reread = await readDocumentModel(sidecar)
    expect(reread.blocks[0]?.id).toBe('new-first')
  })

  it('未知 action 与缺 path 都给出可纠正的错误', async () => {
    const root = await tempRoot()
    const unknown = await runDocumentModelTool(DOCUMENT_MODEL, { action: '删除', path: 'a.docx' }, host(root))
    expect(unknown?.ok).toBe(false)
    expect(unknown?.error).toContain('inspect')
    const missing = await runDocumentModelTool(DOCUMENT_MODEL, { action: 'inspect' }, host(root))
    expect(missing?.ok).toBe(false)
    expect(missing?.error).toContain('path')
  })

  it('默认不下发，解锁 document 组后才随 enable_tools 出现', async () => {
    const offered = filterDeferredTools(pilotTools, new Set()).map((tool) => tool.name)
    expect(offered).not.toContain(DOCUMENT_MODEL)
    const unlocked = filterDeferredTools(pilotTools, new Set(['document'])).map((tool) => tool.name)
    expect(unlocked).toContain(DOCUMENT_MODEL)

    const result = await executePilotTool(
      'enable_tools',
      { group: 'document' },
      {
        root: process.cwd(),
        sandbox: null,
        enableToolGroup: () => ({ ok: true, tools: [DOCUMENT_MODEL] }),
      } as unknown as ToolHost,
      signal,
    )
    expect(result.output).toContain(DOCUMENT_MODEL)
  })
})

describe('document_model 工具：create 从模型新建、export 按模型另存', () => {
  it('create 新建 .pptx：原生文件与伴随模型都落盘，冷读回是同一棵模型树', async () => {
    const root = await tempRoot()
    const result = await runDocumentModelTool(
      DOCUMENT_MODEL,
      {
        action: 'create',
        path: '汇报.pptx',
        title: '汇报',
        blocks: [
          {
            type: 'slide',
            title: [{ type: 'text', text: '第一页' }],
            blocks: [{ type: 'paragraph', runs: [{ type: 'text', text: '要点一' }] }],
          },
        ],
      },
      host(root),
    )
    expect(result?.ok).toBe(true)
    const target = join(await realpath(root), '汇报.pptx')
    expect((await readFile(target)).byteLength).toBeGreaterThan(0)
    // 冷读：新开一次 parse 读伴随模型，看的还是刚写进去的那页
    const model = await readDocumentModel(sidecarModelPath(target))
    expect(JSON.stringify(model.blocks)).toContain('第一页')
    expect(JSON.stringify(model.blocks)).toContain('要点一')
    // 伴随模型的锚点指向刚写出的文件，预览与导出因此都走模型
    expect((await loadModelSource(target)).source).toBe('model')
  })

  it('create 目标已存在时拒绘，不覆盖别人已经在用的文件', async () => {
    const root = await tempRoot()
    await writeDocumentDocx(sample('旧的'), join(root, '已有.docx'))
    const before = await sha256(join(root, '已有.docx'))
    const result = await runDocumentModelTool(
      DOCUMENT_MODEL,
      {
        action: 'create',
        path: '已有.docx',
        blocks: [{ type: 'paragraph', runs: [{ type: 'text', text: '新的' }] }],
      },
      host(root),
    )
    expect(result?.ok).toBe(false)
    expect(result?.error).toContain('已经存在')
    expect(await sha256(join(root, '已有.docx'))).toBe(before)

    const empty = await runDocumentModelTool(
      DOCUMENT_MODEL,
      { action: 'create', path: '空白.docx', blocks: [] },
      host(root),
    )
    expect(empty?.ok).toBe(false)
    expect(empty?.error).toContain('blocks')
  })

  it('export 另存一份：新文件与它的伴随模型落盘，源文件与模型一个字节不动', async () => {
    const root = await tempRoot()
    const source = join(root, '报告.docx')
    await writeDocumentDocx(sample('原始标题'), source)
    await editDocumentModel({
      workspace: root,
      file: '报告.docx',
      changes: [
        {
          op: 'update',
          id: (await readIds(source)).heading,
          block: { id: (await readIds(source)).heading, type: 'heading', level: 1, runs: [{ type: 'text', text: '改过的标题' }] },
        },
      ],
    })
    const sourceBefore = await sha256(source)
    const modelBefore = await sha256(sidecarModelPath(join(await realpath(root), '报告.docx')))

    const result = await runDocumentModelTool(
      DOCUMENT_MODEL,
      { action: 'export', path: '报告.docx', output: '副本/报告-副本.docx' },
      host(root),
    )
    expect(result?.ok).toBe(true)
    const out = join(await realpath(root), '副本', '报告-副本.docx')
    expect((await readFile(out)).byteLength).toBeGreaterThan(0)
    // 导出的是改过的模型，不是原文件
    const exported = await loadModelSource(out)
    expect(exported.source).toBe('model')
    expect(JSON.stringify(exported.document)).toContain('改过的标题')
    expect(await sha256(source)).toBe(sourceBefore)
    expect(await sha256(sidecarModelPath(join(await realpath(root), '报告.docx')))).toBe(modelBefore)

    const extension = await runDocumentModelTool(
      DOCUMENT_MODEL,
      { action: 'export', path: '报告.docx', output: '副本.pptx' },
      host(root),
    )
    expect(extension?.ok).toBe(false)
    expect(extension?.error).toContain('.docx')
  })
})

/**
 * 对话里的完整一圈：智能体用 `document_model` 的 create 建模型 → 预览抽屉读到的
 * 就是这份模型并按它画整页 HTML → 「按模型导出」读同一棵树写出原生文件。
 * 任何一环退回「重新导入原文件」都会在这里露出来。
 */
describe('对话链路：create 新建 → 模型预览 → 按模型导出', () => {
  it('.docx：新建后预览按 Word 版式画整页，导出再读回的是同一棵模型', async () => {
    const root = await tempRoot()
    const created = await runDocumentModelTool(
      DOCUMENT_MODEL,
      {
        action: 'create',
        path: '合同.docx',
        title: '合同',
        blocks: [
          { type: 'heading', level: 1, runs: [{ type: 'text', text: '合同标题' }] },
          { type: 'paragraph', runs: [{ type: 'text', text: '正文一段' }] },
          {
            type: 'table',
            rows: [
              { header: true, cells: [{ runs: [{ type: 'text', text: '列' }] }] },
              { cells: [{ runs: [{ type: 'text', text: '值' }] }] },
            ],
          },
        ],
      },
      host(root),
    )
    expect(created?.ok).toBe(true)
    // 预览抽屉的入口：伴随模型锚点对得上才按模型画
    const model = await readSidecarModelForPreview(root, '合同.docx')
    expect(model).not.toBeNull()
    if (!model) throw new Error('新建后应当有可供预览的伴随模型')
    const page = renderModelPreviewHtml(model)
    expect(page.kind).toBe('word')
    if (page.kind !== 'word') throw new Error('应当按 Word 画')
    expect(page.html).toContain('class="paper"')
    expect(page.html).toContain('合同标题')
    expect(page.html).toContain('正文一段')
    // 表格也是导出的那套灰框，不是另一套样式
    expect(page.html).toContain('border: 0.5pt solid #D7DDE4;')

    const exported = await runDocumentModelTool(
      DOCUMENT_MODEL,
      { action: 'export', path: '合同.docx', output: '导出/合同.docx' },
      host(root),
    )
    expect(exported?.ok).toBe(true)
    const out = await loadModelSource(join(await realpath(root), '导出', '合同.docx'))
    expect(out.source).toBe('model')
    expect(JSON.stringify(out.document.blocks)).toContain('合同标题')
  })

  it('.pptx 与 .xlsx：新建后预览分别走幻灯片画布与工作簿网格', async () => {
    const root = await tempRoot()
    const slides = await runDocumentModelTool(
      DOCUMENT_MODEL,
      {
        action: 'create',
        path: '汇报.pptx',
        title: '汇报',
        blocks: [
          {
            type: 'slide',
            title: [{ type: 'text', text: '第一页' }],
            blocks: [{ type: 'paragraph', runs: [{ type: 'text', text: '要点一' }] }],
          },
        ],
      },
      host(root),
    )
    expect(slides?.ok).toBe(true)
    const deckModel = await readSidecarModelForPreview(root, '汇报.pptx')
    expect(deckModel).not.toBeNull()
    const deck = renderModelPreviewHtml(deckModel as DocDocument)
    expect(deck.kind).toBe('slides')
    if (deck.kind !== 'slides') throw new Error('应当按幻灯片画')
    expect(deck.html).toContain('第一页')
    expect(deck.html).toContain('要点一')

    const sheet = await runDocumentModelTool(
      DOCUMENT_MODEL,
      {
        action: 'create',
        path: '业绩.xlsx',
        title: '业绩',
        blocks: [
          {
            type: 'sheet',
            name: '一月',
            rows: [
              { cells: [{ runs: [{ type: 'text', text: '姓名' }] }] },
              { cells: [{ runs: [{ type: 'text', text: '张三' }] }] },
              { cells: [{ runs: [{ type: 'text', text: '25.60%' }], value: 0.256, numberFormat: '0.00%' }] },
            ],
          },
        ],
      },
      host(root),
    )
    expect(sheet?.ok).toBe(true)
    const bookModel = await readSidecarModelForPreview(root, '业绩.xlsx')
    expect(bookModel).not.toBeNull()
    const book = renderModelPreviewHtml(bookModel as DocDocument)
    expect(book.kind).toBe('workbook')
    if (book.kind !== 'workbook') throw new Error('应当按工作簿画')
    expect(book.html).toContain('张三')
    expect(book.html).toContain('25.60%')
    // 数值格靠右（与 Excel 默认对齐一致）
    expect(book.html).toContain('text-align:right')
  })
})
