/**
 * 主进程侧的文档模型 I/O：`.docx` / `.pptx` / `.xlsx` 字节 ↔ Canonical 文档模型。
 *
 * 为什么放主进程：解 zip（`JSZip` 已是运行时依赖）、算 sha256、写盘都需要 node
 * 能力；渲染层只该拿模型做渲染与交互。导入时把原始包的字节数与 sha256 记进
 * `provenance.anchor`，作为将来增量补丁确认「还是同一份原文件」的锚点，同时
 * 写进转换报告的 `source`。
 */

import { createHash } from 'node:crypto'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { dirname, extname, join } from 'node:path'
import JSZip from 'jszip'
import { defaultBackendRegistry } from '../shared/doc-backends'
import { collectDocxMedia, importDocxXml, type ImportedDocx } from '../shared/doc-import-docx'
import { importMarkdown } from '../shared/doc-import-markdown'
import { importPptxBytes as importPptxShared, type ImportedPptx } from '../shared/doc-import-pptx'
import { importXlsxBytes as importXlsxShared, type ImportedXlsx } from '../shared/doc-import-xlsx'
import type { ExportDocxOptions } from '../shared/doc-export-docx'
import {
  DOC_MODEL_VERSION,
  DocModelError,
  createDocument,
  parseDocument,
  stringifyDocument,
  validateDocument,
  type DocAnchor,
  type DocBlockNode,
  type DocDocument,
  type DocSlideSize,
  type DocThemeFonts,
} from '../shared/doc-model'
import type { ConversionReport } from '../shared/doc-report'
import { applyChanges, assignBlockIds, type DocChange } from '../shared/doc-edit'
import { resolveExisting, resolveForWrite } from './workspace'

/** 校验一份模型是不是本版本能读的；不是就抛，避免把坏数据交给渲染/导出。 */
export function assertModelVersion(doc: DocDocument): void {
  if (doc.version !== DOC_MODEL_VERSION) {
    throw new Error(`文档模型版本 ${String(doc.version)} 与本机支持版本 ${DOC_MODEL_VERSION} 不一致`)
  }
}

function baseNameOf(path: string): string {
  return path.split(/[\\/]/).pop() ?? path
}

/**
 * 解析一份 `.docx` 的字节：`word/document.xml` 与关系表、编号定义交给共享的
 * 导入器，其余部件名一并传进去，用于报告页眉页脚与媒体文件。
 */
export async function importDocxBytes(
  bytes: Uint8Array,
  options: { path?: string; title?: string } = {},
): Promise<ImportedDocx> {
  const zip = await JSZip.loadAsync(bytes)
  const entry = zip.file('word/document.xml')
  if (!entry) throw new Error('不是有效的 .docx：包里没有 word/document.xml')
  const text = async (name: string): Promise<string | undefined> => {
    const file = zip.file(name)
    return file ? file.async('string') : undefined
  }
  const extraParts = Object.keys(zip.files).filter((name) => !zip.files[name]?.dir)
  // 主题配色（`word/theme/theme1.xml`）交给导入器，把主题色算成绝对颜色
  const themeName = extraParts.find((name) => /^word\/theme\/theme\d+\.xml$/i.test(name))
  const [documentXml, rels, numbering, styles, theme] = await Promise.all([
    entry.async('string'),
    text('word/_rels/document.xml.rels'),
    text('word/numbering.xml'),
    text('word/styles.xml'),
    themeName ? text(themeName) : Promise.resolve(undefined),
  ])
  // 图片字节一并内嵌进模型：否则导入报告会记成「未带入」，导出/再渲染也拿不到图
  const media = await collectDocxMedia(extraParts, async (name) => {
    const file = zip.file(name)
    return file ? file.async('base64') : undefined
  })
  const result = importDocxXml(
    {
      document: documentXml,
      ...(rels ? { rels } : {}),
      ...(numbering ? { numbering } : {}),
      ...(styles ? { styles } : {}),
      ...(theme ? { theme } : {}),
      extraParts,
      ...(Object.keys(media).length > 0 ? { media } : {}),
    },
    options.title ? { title: options.title } : {},
  )
  const anchor: DocAnchor = {
    format: 'docx',
    bytes: bytes.byteLength,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  }
  result.document.provenance = {
    format: 'docx',
    ...(options.path ? { path: options.path } : {}),
    anchor,
  }
  result.report.source = anchor
  return result
}

/** 从磁盘读一份 `.docx` 转成模型；标题沿用文件名（去掉扩展名）。 */
export async function importDocxFile(path: string, options: { title?: string } = {}): Promise<ImportedDocx> {
  const raw = await readFile(path)
  const name = baseNameOf(path)
  return importDocxBytes(new Uint8Array(raw), {
    path: name,
    title: options.title ?? name.replace(/\.docx$/i, ''),
  })
}

/** 模型可以写回哪些 Office 格式（= 注册表里有的后端）。 */
export type ModelOutputFormat = 'docx' | 'pptx' | 'xlsx'

/** 锚点：原包的字节数与 sha256，导入器把它写进 `provenance.anchor`。 */
function anchorOf(bytes: Uint8Array, format: ModelOutputFormat): DocAnchor {
  return { format, bytes: bytes.byteLength, sha256: createHash('sha256').update(bytes).digest('hex') }
}

/** 解析一份 `.pptx` 的字节成模型；锚点在这里补上。 */
export async function importPptxBytes(
  bytes: Uint8Array,
  options: { path?: string; title?: string } = {},
): Promise<ImportedPptx> {
  const anchor = anchorOf(bytes, 'pptx')
  const result = await importPptxShared(bytes, { ...options, anchor })
  result.report.source = anchor
  return result
}

/** 解析一份 `.xlsx` 的字节成模型；锚点在这里补上。 */
export async function importXlsxBytes(
  bytes: Uint8Array,
  options: { path?: string; title?: string } = {},
): Promise<ImportedXlsx> {
  const anchor = anchorOf(bytes, 'xlsx')
  const result = await importXlsxShared(bytes, { ...options, anchor })
  result.report.source = anchor
  return result
}

/** 模型 → `.docx` / `.pptx` / `.xlsx` 文件落盘，返回保存路径与导出报告。 */
export async function writeDocumentOutput(
  doc: DocDocument,
  outPath: string,
  format: ModelOutputFormat,
  options: { language?: string } = {},
): Promise<{ path: string; report: ConversionReport }> {
  assertModelVersion(doc)
  // 走注册表：换后端（比如以后用别的 PPTX 写入库）不该动调用方
  const { bytes, report } = await defaultBackendRegistry().render(doc, {
    format,
    ...(options.language ? { language: options.language } : {}),
  })
  await writeFile(outPath, bytes)
  return { path: outPath, report }
}

/** 模型 → `.docx` 文件落盘（DOCX 专用入口，老调用方仍用它）。 */
export async function writeDocumentDocx(
  doc: DocDocument,
  outPath: string,
  options: ExportDocxOptions = {},
): Promise<{ path: string; report: ConversionReport }> {
  return writeDocumentOutput(doc, outPath, 'docx', options.language ? { language: options.language } : {})
}

/* ------------------------------------------------------------------ */
/* 模型持久化：伴随文件与导出取值                                        */
/* ------------------------------------------------------------------ */

/** 模型伴随文件的后缀：`合同.docx` 旁边的 `合同.cdm.json` 就是它的模型。 */
export const MODEL_SIDECAR_SUFFIX = '.cdm.json'

/** 一份 `.docx` / `.pptx` / `.xlsx` 对应的模型伴随文件路径（同目录、同名、换后缀）。 */
export function sidecarModelPath(officePath: string): string {
  const name = baseNameOf(officePath).replace(/\.(docx|pptx|xlsx)$/i, '')
  return join(dirname(officePath), `${name}${MODEL_SIDECAR_SUFFIX}`)
}

/** 把一份模型写成伴随文件；先校验再落盘，坏模型不写。 */
export async function writeDocumentModel(doc: DocDocument, path: string): Promise<string> {
  assertModelVersion(doc)
  const problems = validateDocument(doc)
  if (problems.length > 0) {
    throw new DocModelError(`模型校验失败，拒绝落盘（${problems.length} 项）：${problems.slice(0, 3).join('；')}`, problems)
  }
  await writeFile(path, stringifyDocument(doc), 'utf8')
  return path
}

/** 读一份伴随文件成模型；版本不符或结构不合法时抛 `DocModelError`。 */
export async function readDocumentModel(path: string): Promise<DocDocument> {
  const doc = parseDocument(await readFile(path, 'utf8'))
  assertModelVersion(doc)
  return doc
}

/** 这份模型的来源：伴随文件（被改过的模型）、Office 原文件、或 Markdown。 */
export type ModelSourceKind = 'model' | 'docx' | 'pptx' | 'xlsx' | 'markdown'

/** 伴随文件存在却没用上的原因：原文件被换过（锚点对不上）或伴随文件读不出来。 */
export type StaleSidecarReason = 'anchor-mismatch' | 'sidecar-broken'

export interface LoadedModelSource {
  document: DocDocument
  source: ModelSourceKind
  /** 用了伴随文件时它在磁盘上的路径。 */
  sidecar?: string
  /**
   * 旁边确实有一份伴随文件、但本次没采用它：锚点对不上（原文件被换过）或
   * 文件坏了。
   *
   * 这两种情况以前是静默退回导入，用户看不见自己改过的模型被跳过；导出时
   * `exportDocumentModel` 会把它写进转换报告，工具也会提醒。
   */
  stale?: StaleSidecarReason
}

/**
 * 导出前取模型，按「模型为真相源」的顺序：
 *
 * 1. Office 文件（`.docx` / `.pptx` / `.xlsx`）旁边有 `同名.cdm.json` 且它的
 *    `provenance.anchor.sha256` 与磁盘上原文件一致 —— 说明模型是这份文件的、
 *    且确实被改过，用模型而不是重新导入；
 * 2. 否则按原文件导入一份新模型（扩展名决定用哪个导入器）；
 * 3. `.md` / `.markdown` 走 Markdown 边界导入器（`importMarkdown`）。
 *
 * 锚点不一致（原文件被换掉了）或伴随文件读不出来时一律退回导入：宁可丢掉
 * 上一次的模型改动，也不能把 A 文档的模型导成 B 文档的内容。
 */
export async function loadModelSource(source: string): Promise<LoadedModelSource> {
  const ext = extname(source).toLowerCase()
  if (ext === '.docx' || ext === '.pptx' || ext === '.xlsx') {
    const raw = await readFile(source)
    const bytes = new Uint8Array(raw)
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    const sidecar = sidecarModelPath(source)
    const stored = await readFile(sidecar, 'utf8').catch(() => null)
    let stale: StaleSidecarReason | undefined
    if (stored !== null) {
      try {
        const doc = parseDocument(stored)
        if (doc.provenance?.anchor?.sha256 === sha256) return { document: doc, source: 'model', sidecar }
        stale = 'anchor-mismatch'
      } catch {
        // 坏掉的伴随文件不该挡住导出：当作没有，按原文件重新导入
        stale = 'sidecar-broken'
      }
    }
    const name = baseNameOf(source)
    const options = { path: name, title: name.replace(/\.(docx|pptx|xlsx)$/i, '') }
    const staleField = stale ? { stale } : {}
    if (ext === '.pptx') {
      const imported = await importPptxBytes(bytes, options)
      return { document: imported.document, source: 'pptx', ...staleField }
    }
    if (ext === '.xlsx') {
      const imported = await importXlsxBytes(bytes, options)
      return { document: imported.document, source: 'xlsx', ...staleField }
    }
    const imported = await importDocxBytes(bytes, options)
    return { document: imported.document, source: 'docx', ...staleField }
  }
  if (ext === '.md' || ext === '.markdown') {
    const name = baseNameOf(source)
    const imported = importMarkdown(await readFile(source, 'utf8'), {
      path: name,
      title: name.replace(/\.(md|markdown)$/i, ''),
    })
    return { document: imported.document, source: 'markdown' }
  }
  throw new Error(`文档模型导出只认 .docx、.pptx、.xlsx 与 .md 文件，收到「${ext || '无扩展名'}」`)
}

/* ------------------------------------------------------------------ */
/* 在模型上编辑：Agent 与编辑层对模型下变更集的落盘入口                  */
/* ------------------------------------------------------------------ */

/** 能被模型编辑的文件：只有带伴随文件的 Office 格式；`.md` 直接改原文件。 */
const EDITABLE_MODEL_EXTENSIONS = ['.docx', '.pptx', '.xlsx'] as const

export interface EditDocumentModelOptions {
  /** 工作区根。路径解析与越界检查都在它里面做。 */
  workspace: string
  /** 工作区内的相对路径，必须是 `.docx` / `.pptx` / `.xlsx`。 */
  file: string
  /** 重放到模型上的变更集（`doc-edit.ts` 的 `DocChange`）。 */
  changes: readonly DocChange[]
}

export interface EditedDocumentModel {
  document: DocDocument
  applied: DocChange[]
  /** 写回去的伴随文件路径（<同名>.cdm.json）。 */
  sidecar: string
  /** 这次取的是伴随文件还是重新导入；`stale` 说明旁边有旧模型却没用上。 */
  source: ModelSourceKind
  stale?: StaleSidecarReason
}

/**
 * 对一份工作区 Office 文件的模型重放变更集，并把结果写回它的伴随文件。
 *
 * 这是「Agent 写模型变更集」的落盘层：先按「模型为真相源」取模型（伴随文件
 * 优先，否则从原文件导入），再 `applyChanges`（未知 id / 非法块整份拒绝，不会
 * 留下改了一半的模型），校验通过才写 `同名.cdm.json`。原文件本身不动：下一次
 * `exportDocumentModel` 会读到改过的模型并导出。
 *
 * 取模型时如果旁边有旧伴随文件却因为锚点对不上或文件损坏没用上，`stale` 会带
 * 回来（旧改动没参与本次编辑），调用方要把它告诉用户，而不是静默覆盖。
 */
export async function editDocumentModel(
  options: EditDocumentModelOptions,
): Promise<EditedDocumentModel> {
  const source = await resolveExisting(options.workspace, options.file)
  const ext = extname(source).toLowerCase()
  if (!(EDITABLE_MODEL_EXTENSIONS as readonly string[]).includes(ext)) {
    throw new Error(`文档模型只能编辑 .docx、.pptx 与 .xlsx 文件，收到「${ext || '无扩展名'}」；.md 直接改原文件`)
  }
  const loaded = await loadModelSource(source)
  // 旧数据可能没给每个块 id：先补确定性 id，变更集才有地址可用
  const { document, applied } = applyChanges(assignBlockIds(loaded.document), options.changes)
  const sidecar = sidecarModelPath(source)
  await writeDocumentModel(document, sidecar)
  return {
    document,
    applied,
    sidecar,
    source: loaded.source,
    ...(loaded.stale ? { stale: loaded.stale } : {}),
  }
}

/* ------------------------------------------------------------------ */
/* 从模型新建 / 导出原生文件：Agent 的 create 与 export 入口              */
/* ------------------------------------------------------------------ */

/**
 * 预览用的模型读取：只有原文件旁边确实有一份锚点对得上的伴随模型
 * （`loadModelSource` 回 `source === 'model'`）才返回它；否则返回 `null`，
 * 让预览抽屉照原样（LibreOffice / OOXML 解析）渲染。
 *
 * 只在有模型时切到「模型 → HTML」视图：没被模型动过的原生文件保留原来的
 * 高保真预览，模型（以及按它导出的文件）才用模型映射的画法。
 */
export async function readSidecarModelForPreview(
  workspace: string,
  file: string,
): Promise<DocDocument | null> {
  const source = await resolveExisting(workspace, file)
  const ext = extname(source).toLowerCase()
  if (!(EDITABLE_MODEL_EXTENSIONS as readonly string[]).includes(ext)) return null
  const loaded = await loadModelSource(source)
  return loaded.source === 'model' ? loaded.document : null
}

/** 新建入口的参数：目标文件（工作区相对）、模型块树与可选元信息。 */
export interface CreateDocumentModelOptions {
  workspace: string
  /** 工作区内的相对路径，扩展名决定格式：`.docx` / `.pptx` / `.xlsx`。 */
  file: string
  blocks: DocBlockNode[]
  title?: string
  slideSize?: DocSlideSize
  themeFonts?: DocThemeFonts
  language?: string
}

export interface CreatedDocumentModel {
  /** 写出的原生文件（绝对路径）。 */
  path: string
  /** 它的伴随模型（绝对路径）。 */
  sidecar: string
  document: DocDocument
  report: ConversionReport
}

/**
 * 从一份块树新建原生文件，并把它自己的伴随模型写好（锚点指向刚写出的文件）。
 *
 * 与「先有原文件、再改模型」的 `edit` 不同：这里模型是源头，原生文件是它的第一份
 * 投影；之后对模型的改动走 `edit`，再导出走 `exportModelToFile` 或界面的「按模型导出」。
 * 目标已经存在时拒绝，避免把别人的文件盖掉。
 */
export async function createDocumentFromModel(
  options: CreateDocumentModelOptions,
): Promise<CreatedDocumentModel> {
  const workspace = options.workspace
  const target = await resolveForWrite(workspace, options.file)
  const ext = extname(target).toLowerCase()
  if (!(EDITABLE_MODEL_EXTENSIONS as readonly string[]).includes(ext)) {
    throw new Error(`新建只支持 .docx、.pptx 与 .xlsx，收到「${ext || '无扩展名'}」`)
  }
  const format = ext.slice(1) as ModelOutputFormat
  const exists = await stat(target).then(
    () => true,
    () => false,
  )
  if (exists) {
    throw new Error(`「${options.file}」已经存在：改现有文件请用 edit，新建请换一个路径`)
  }
  const base = createDocument({ format, path: options.file }, options.title)
  const assembled: DocDocument = {
    ...base,
    ...(options.slideSize ? { slideSize: options.slideSize } : {}),
    ...(options.themeFonts ? { themeFonts: options.themeFonts } : {}),
    blocks: options.blocks,
  }
  // 先补确定性块 id：后续 edit 的变更集才有地址可用
  const document = assignBlockIds(assembled)
  const problems = validateDocument(document)
  if (problems.length > 0) {
    throw new DocModelError(
      `模型校验失败，没有写出任何文件（${problems.length} 项）：${problems.slice(0, 3).join('；')}`,
      problems,
    )
  }
  await mkdir(dirname(target), { recursive: true })
  const { report } = await writeDocumentOutput(document, target, format, {
    language: options.language ?? 'zh-CN',
  })
  const bytes = await readFile(target)
  const anchored: DocDocument = {
    ...document,
    provenance: { ...document.provenance, anchor: anchorOf(bytes, format) },
  }
  const sidecar = sidecarModelPath(target)
  await writeDocumentModel(anchored, sidecar)
  return { path: target, sidecar, document: anchored, report }
}

/** `export` 入口的参数：源文件（工作区相对）与可选落点。 */
export interface ExportModelFileOptions {
  workspace: string
  /** 工作区内的相对路径，必须是 `.docx` / `.pptx` / `.xlsx`。 */
  file: string
  /** 导出落点（工作区相对）；缺省用同目录的「<同名>（模型导出）.<扩展名>」。 */
  output?: string
  language?: string
}

export interface ExportedModelFile {
  path: string
  /** 新文件旁边的伴随模型（预览它时按模型渲染）。 */
  sidecar: string
  source: ModelSourceKind
  stale?: StaleSidecarReason
  report: ConversionReport
}

/** 默认导出落点：同目录的「<同名>（模型导出）.<扩展名>」，已被占用时顺延编号。 */
async function defaultExportPath(source: string): Promise<string> {
  const dir = dirname(source)
  const name = baseNameOf(source)
  const ext = extname(name)
  const stem = name.slice(0, name.length - ext.length)
  for (let index = 1; index < 1000; index += 1) {
    const suffix = index === 1 ? '（模型导出）' : `（模型导出 ${index}）`
    const candidate = join(dir, `${stem}${suffix}${ext}`)
    const taken = await stat(candidate).then(
      () => true,
      () => false,
    )
    if (!taken) return candidate
  }
  throw new Error('同目录下的导出文件名已经用尽，请显式指定 output')
}

/**
 * 按模型写出一份原生文件（不弹保存对话框）：Agent 的 `export` 入口。
 *
 * 目标格式跟着源文件走（`.docx`→Word、`.pptx`→PowerPoint、`.xlsx`→Excel）；给 `output`
 * 时格式必须与源文件一致。写完顺带给新文件写一份锚点匹配的伴随模型，预览它时也走
 * 模型视图，用户看到的与导出的同源。源文件与它的模型不被改动。
 */
export async function exportModelToFile(
  options: ExportModelFileOptions,
): Promise<ExportedModelFile> {
  const source = await resolveExisting(options.workspace, options.file)
  const ext = extname(source).toLowerCase()
  if (!(EDITABLE_MODEL_EXTENSIONS as readonly string[]).includes(ext)) {
    throw new Error(`文档模型只能导出 .docx、.pptx 与 .xlsx，收到「${ext || '无扩展名'}」`)
  }
  const format = ext.slice(1) as ModelOutputFormat
  let outPath: string
  if (options.output && options.output.trim() !== '') {
    outPath = await resolveForWrite(options.workspace, options.output)
    if (extname(outPath).toLowerCase() !== ext) {
      throw new Error(`导出落点的扩展名要和源文件一致（${ext}），收到「${outPath}」`)
    }
    await mkdir(dirname(outPath), { recursive: true })
  } else {
    outPath = await defaultExportPath(source)
  }
  const loaded = await loadModelSource(source)
  const { report } = await writeDocumentOutput(loaded.document, outPath, format, {
    language: options.language ?? 'zh-CN',
  })
  const bytes = await readFile(outPath)
  const anchored: DocDocument = {
    ...loaded.document,
    provenance: { ...loaded.document.provenance, anchor: anchorOf(bytes, format) },
  }
  const sidecar = sidecarModelPath(outPath)
  await writeDocumentModel(anchored, sidecar)
  return {
    path: outPath,
    sidecar,
    source: loaded.source,
    ...(loaded.stale ? { stale: loaded.stale } : {}),
    report,
  }
}
