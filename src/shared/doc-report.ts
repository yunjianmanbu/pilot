/**
 * 转换报告：每次导入/导出都产出一份「哪些语义无损、哪些降级、哪些丢了」。
 *
 * 这不是工程日志，而是产品能力的一部分——用户看到「导出后样式变了」，报告
 * 要能回答变了哪一项、原始数据还在不在；将来增量补丁靠原始 OOXML 锚点回写
 * 时，也要靠它说清哪些改动落不回原文件。所以这里只定义数据结构与一段人类可读
 * 的文本渲染，不碰 I/O。
 */

import type { DocAnchor } from './doc-model'

/** 一项内容在转换后的命运。 */
export type ReportFidelity = 'preserved' | 'degraded' | 'dropped'

export interface ReportEntry {
  /** 用户能看懂的内容名，例如「标题」「合并单元格」「批注」。 */
  feature: string
  fidelity: ReportFidelity
  count: number
  /** 降级/丢失时说明发生了什么，例如「合并范围按普通单元格拆开，文字保留在起始格」。 */
  detail?: string
}

export interface ConversionReport {
  direction: 'import' | 'export'
  sourceFormat: string
  targetFormat: string
  entries: ReportEntry[]
  /** 原始文件的锚点（导入时才有）：字节数与 sha256。 */
  source?: DocAnchor
}

export function createReport(input: {
  direction: ConversionReport['direction']
  sourceFormat: string
  targetFormat: string
}): ConversionReport {
  return { direction: input.direction, sourceFormat: input.sourceFormat, targetFormat: input.targetFormat, entries: [] }
}

const ORDER: Record<ReportFidelity, number> = { preserved: 0, degraded: 1, dropped: 2 }

/**
 * 记一笔。同名 + 同命运的条目累加计数，详情保留第一次写入的那句 —— 这样
 * 导入器可以在每个节点上放心地调用，不必自己聚合。
 */
export function recordReport(
  report: ConversionReport,
  feature: string,
  fidelity: ReportFidelity,
  count = 1,
  detail?: string,
): void {
  if (count <= 0) return
  const existing = report.entries.find((entry) => entry.feature === feature && entry.fidelity === fidelity)
  if (existing) {
    existing.count += count
    if (!existing.detail && detail) existing.detail = detail
    return
  }
  report.entries.push({ feature, fidelity, count, ...(detail ? { detail } : {}) })
}

/** 三种命运各有多少项（不是条目数，是 count 之和）。 */
export function reportTotals(report: ConversionReport): Record<ReportFidelity, number> {
  const totals: Record<ReportFidelity, number> = { preserved: 0, degraded: 0, dropped: 0 }
  for (const entry of report.entries) totals[entry.fidelity] += entry.count
  return totals
}

const FIDELITY_LABELS: Record<ReportFidelity, string> = {
  preserved: '无损保留',
  degraded: '降级',
  dropped: '未带入',
}

const FORMAT_LABELS: Record<string, string> = {
  docx: 'Word（.docx）',
  html: 'HTML',
  pdf: 'PDF',
  markdown: 'Markdown',
  pptx: 'PowerPoint（.pptx）',
  xlsx: 'Excel（.xlsx）',
  model: '文档模型',
}

function formatLabel(format: string): string {
  return FORMAT_LABELS[format] ?? format
}

/** 人类可读的报告文本：三段固定顺序，每项一行，降级/丢失写明原因。 */
export function renderReport(report: ConversionReport): string {
  const heading = `${report.direction === 'import' ? '导入' : '导出'}报告：${formatLabel(report.sourceFormat)} → ${formatLabel(report.targetFormat)}`
  const lines = [heading]
  if (report.source) {
    lines.push(`原始文件：${report.source.bytes} 字节，sha256 ${report.source.sha256.slice(0, 12)}…（保留为增量补丁锚点）`)
  }
  for (const fidelity of ['preserved', 'degraded', 'dropped'] as const) {
    const entries = report.entries.filter((entry) => entry.fidelity === fidelity).sort((a, b) => ORDER[a.fidelity] - ORDER[b.fidelity])
    if (entries.length === 0) continue
    lines.push(`${FIDELITY_LABELS[fidelity]}：`)
    for (const entry of entries) {
      lines.push(`  - ${entry.feature}（${entry.count}）${entry.detail ? `：${entry.detail}` : ''}`)
    }
  }
  if (report.entries.length === 0) lines.push('（本次转换没有需要说明的项目）')
  return lines.join('\n')
}
