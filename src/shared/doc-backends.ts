/**
 * 导出后端的注册表：模型进，字节 + 转换报告出。
 *
 * 边界产物（DOCX / PDF / PPTX / XLSX）不写死在某个函数里，而是挂在可替换的
 * `RenderBackend` 上。哪个后端在某类文档上质量高、成本低就换哪个；后端只读
 * 模型、不读屏幕上渲染出来的 DOM（那条路会把语义丢掉，见
 * `pilot/docs/document-model-loop.md` §2 第 2 条），并且必须带报告出来——
 * 没有降级也要返回一份空 `entries` 的报告，不能悄悄丢。
 *
 * 现在注册了三个后端：DOCX（`ooxml-docx`，纯 OOXML 拼装）、PPTX（`ooxml-pptx`，
 * 手写 PresentationML，做法同 DOCX）与 XLSX（`exceljs-xlsx`，ExcelJS 写包）。三者都是
 * 纯逻辑，主进程与渲染进程共用。
 *
 * PDF 还没有后端：`resolve` 会抛 `DocBackendError` 并列出已注册的格式，而不是悄悄
 * 退回 HTML 导出。带 Electron 依赖的后端（例如模型的 `printToPDF`）由主进程注册
 * 进来，接口不变。
 */

import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import { exportDocumentDocx } from './doc-export-docx'
import { exportDocumentPptx } from './doc-export-pptx'
import { exportDocumentXlsx } from './doc-export-xlsx'
import { DOC_MODEL_VERSION, type DocDocument } from './doc-model'
import { createReport, type ConversionReport } from './doc-report'

export interface RenderRequest {
  /** 目标格式，小写扩展名：`docx` / `pdf` / `pptx` / `xlsx`。 */
  format: string
  language?: string
}

export interface RenderResult {
  bytes: Uint8Array
  report: ConversionReport
}

/** 一个导出后端。实现可以是本地库、LibreOfficeKit，或模型直写 OOXML。 */
export interface RenderBackend {
  /** 后端标识，写进日志与将来的质量/成本对比。 */
  id: string
  /** 支持的目标格式。注册表按格式挑后端，同一格式只认第一个注册的。 */
  targets: readonly string[]
  render(doc: DocDocument, request: RenderRequest): Promise<RenderResult>
}

export class DocBackendError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'DocBackendError'
  }
}

export interface BackendRegistry {
  /** 已注册的后端一览，供诊断与「为什么这个格式导不出来」的提示。 */
  list(): Array<{ id: string; targets: string[] }>
  /** 按格式取后端；没有就抛 `DocBackendError`。 */
  resolve(format: string): RenderBackend
  /** 按格式导出；格式名大小写与前面的点都容错（`.DOCX` 也认）。 */
  render(doc: DocDocument, request: RenderRequest): Promise<RenderResult>
}

function normalizeFormat(format: string): string {
  return format.trim().toLowerCase().replace(/^\./, '')
}

/** 建一份注册表。重复注册同一格式时保留先注册的那个，后到的忽略。 */
export function createBackendRegistry(backends: readonly RenderBackend[]): BackendRegistry {
  const byFormat = new Map<string, RenderBackend>()
  const ordered: RenderBackend[] = []
  for (const backend of backends) {
    ordered.push(backend)
    for (const raw of backend.targets) {
      const format = normalizeFormat(raw)
      if (format && !byFormat.has(format)) byFormat.set(format, backend)
    }
  }
  const resolve = (format: string): RenderBackend => {
    const backend = byFormat.get(normalizeFormat(format))
    if (backend) return backend
    const known = [...byFormat.keys()].sort().join(' / ') || '（一个都没有注册）'
    throw new DocBackendError(`没有能写出「${format}」的导出后端；已注册的格式：${known}`)
  }
  return {
    list: () => ordered.map((backend) => ({ id: backend.id, targets: [...backend.targets] })),
    resolve,
    render: async (doc, request) => {
      if (doc.version !== DOC_MODEL_VERSION) {
        throw new DocBackendError(
          `文档模型版本 ${String(doc.version)} 与本机支持版本 ${DOC_MODEL_VERSION} 不一致，不能交给导出后端`,
        )
      }
      const backend = resolve(request.format)
      return backend.render(doc, { ...request, format: normalizeFormat(request.format) })
    },
  }
}

/**
 * DOCX 后端：模型 → OOXML 部件 → zip。
 *
 * 报告原样来自 `exportDocumentDocx`（哪些无损、哪些降级、哪些没带入），这里
 * 只负责压包，不添也不删报告里的条目。
 */
export function docxRenderBackend(): RenderBackend {
  return {
    id: 'ooxml-docx',
    targets: ['docx'],
    render: async (doc, request) => {
      const { parts, report } = exportDocumentDocx(doc, request.language ? { language: request.language } : {})
      const zip = new JSZip()
      for (const part of parts) {
        if (part.base64 !== undefined) zip.file(part.name, part.base64, { base64: true })
        else zip.file(part.name, part.xml ?? '')
      }
      const bytes = await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' })
      return { bytes, report }
    },
  }
}

/**
 * XLSX 后端：模型 → ExcelJS 工作簿 → 字节。
 *
 * ExcelJS 自己会压包，所以这里不需要再过 JSZip；报告原样来自 `exportDocumentXlsx`。
 */
export function xlsxRenderBackend(): RenderBackend {
  return {
    id: 'exceljs-xlsx',
    targets: ['xlsx'],
    render: async (doc, request) => {
      // ExcelJS 没有版面语言的概念，工作表里的文字就是模型里的文字
      const { bytes, report } = await exportDocumentXlsx(doc)
      return { bytes, report }
    },
  }
}

/**
 * PPTX 后端：模型 → PresentationML 部件 → zip。
 *
 * 同 DOCX 后端：部件由 `exportDocumentPptx` 拼好，这里只负责压包，报告不添不删。
 */
export function pptxRenderBackend(): RenderBackend {
  return {
    id: 'ooxml-pptx',
    targets: ['pptx'],
    render: async (doc, request) => {
      const { parts, report } = exportDocumentPptx(
        doc,
        request.language ? { language: request.language } : {},
      )
      const zip = new JSZip()
      for (const part of parts) {
        if (part.base64 !== undefined) zip.file(part.name, part.base64, { base64: true })
        else zip.file(part.name, part.xml ?? '')
      }
      const bytes = await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' })
      return { bytes, report }
    },
  }
}

/** 产品里实际用的那套注册表：DOCX / PPTX / XLSX。 */
export function defaultBackendRegistry(): BackendRegistry {
  return createBackendRegistry([docxRenderBackend(), pptxRenderBackend(), xlsxRenderBackend()])
}

/** 一份空报告：后端或调用方需要说明「目标格式没有可记的降级」时用它。 */
export function emptyReport(format: string): ConversionReport {
  return createReport({ direction: 'export', sourceFormat: 'model', targetFormat: format })
}
