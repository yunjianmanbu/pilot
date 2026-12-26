/**
 * 主进程侧的文档模型 I/O：`.docx` 字节 ↔ Canonical 文档模型。
 *
 * 为什么放主进程：解 zip（`JSZip` 已是运行时依赖）、算 sha256、写盘都需要 node
 * 能力；渲染层只该拿模型做渲染与交互。导入时把原始包的字节数与 sha256 记进
 * `provenance.anchor`，作为将来增量补丁确认「还是同一份原文件」的锚点，同时
 * 写进转换报告的 `source`。
 */

import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import JSZip from 'jszip'
import { importDocxXml, type ImportedDocx } from '../shared/doc-import-docx'
import { exportDocumentDocx, type ExportDocxOptions } from '../shared/doc-export-docx'
import { DOC_MODEL_VERSION, type DocAnchor, type DocDocument } from '../shared/doc-model'
import type { ConversionReport } from '../shared/doc-report'

/** 校验一份模型是不是本版本能读的；不是就抛，避免把坏数据交给渲染/导出。 */
export function assertModelVersion(doc: DocDocument): void {
  if (doc.version !== DOC_MODEL_VERSION) {
    throw new Error(`文档模型版本 ${String(doc.version)} 与本机支持版本 ${DOC_MODEL_VERSION} 不一致`)
  }
}

function baseName(path: string): string {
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
  const [documentXml, rels, numbering, styles] = await Promise.all([
    entry.async('string'),
    text('word/_rels/document.xml.rels'),
    text('word/numbering.xml'),
    text('word/styles.xml'),
  ])
  const extraParts = Object.keys(zip.files).filter((name) => !zip.files[name]?.dir)
  const result = importDocxXml(
    {
      document: documentXml,
      ...(rels ? { rels } : {}),
      ...(numbering ? { numbering } : {}),
      ...(styles ? { styles } : {}),
      extraParts,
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
  const name = baseName(path)
  return importDocxBytes(new Uint8Array(raw), {
    path: name,
    title: options.title ?? name.replace(/\.docx$/i, ''),
  })
}

/** 模型 → `.docx` 文件落盘，返回保存路径与导出报告。 */
export async function writeDocumentDocx(
  doc: DocDocument,
  outPath: string,
  options: ExportDocxOptions = {},
): Promise<{ path: string; report: ConversionReport }> {
  assertModelVersion(doc)
  const { parts, report } = exportDocumentDocx(doc, options)
  const zip = new JSZip()
  for (const part of parts) zip.file(part.name, part.xml)
  const data = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
  await writeFile(outPath, data)
  return { path: outPath, report }
}
