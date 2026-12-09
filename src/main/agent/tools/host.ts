// 工具执行侧的共享 helper：根目录别名解析、复盘根目录注入、drive 提示词、定时任务文案。
import type { AgentToolDefinition, ReviewRoot, ScheduledTask, ScheduledTaskInput } from '../../../shared/types'
import { describeCron } from '../../../shared/cron'
import { join } from 'node:path'
import type { DriveHints } from '../drive'
import type { LearningSummary } from '../learning'
import type { ToolHost } from './spec'
import { REVIEW_READ_TOOLS } from './spec'

export function formatLearningSummary(summary: LearningSummary): string {
  const percent = (value: number): string => `${Math.round(value * 100)}%`
  const lines = [
    `来源 ${summary.sources} 条｜任务 ${summary.tasks} 个｜阶段成果 ${summary.outcomes} 次`,
    `裁决：通过 ${summary.approved}｜驳回 ${summary.rejected}｜待批 ${summary.pending}｜通过率 ${percent(summary.approvalRate)}`,
    `质量均值 ${summary.averageQuality.toFixed(2)}｜未收尾任务 ${summary.openTasks}`,
  ]
  if (summary.hosts.length > 0) {
    lines.push(
      `来源分布：${summary.hosts.map((entry) => `${entry.host}(${entry.sources})`).join('、')}`,
    )
  }
  if (summary.focus.length > 0) {
    lines.push('', '焦点建议：', ...summary.focus.map((item) => `- ${item}`))
  }
  return lines.join('\n')
}

export function rootKey(value: string): string {
  return process.platform === 'win32' ? value.toLowerCase() : value
}

export async function rootFor(host: ToolHost, args: Record<string, unknown>): Promise<string> {
  const roots = [...(host.roots ?? []), ...(host.referenceRoots ?? [])]
  if (roots.length === 0) return host.root
  const alias = typeof args['root'] === 'string' ? args['root'].trim() : ''
  if (!alias) return host.root
  const match = roots.find(
    (entry) => entry.name === alias || rootKey(entry.path) === rootKey(alias),
  )
  if (!match) {
    throw new Error(
      `Unknown root "${alias}". Allowed roots: ${roots.map((entry) => entry.name).join(', ')}`,
    )
  }
  return match.path
}

export function withReferenceRoots(
  tools: AgentToolDefinition[],
  roots: ReviewRoot[],
): AgentToolDefinition[] {
  if (roots.length === 0) return tools
  const names = roots.map((root) => root.name)
  return tools.map((tool) => {
    if (!REVIEW_READ_TOOLS.has(tool.name)) return tool
    const properties = (tool.inputSchema['properties'] ?? {}) as Record<string, unknown>
    return {
      ...tool,
      description: `${tool.description} The user also referenced other workspaces: pass root to read one of them (${names.join(', ')}); omit root for the current workspace.`,
      inputSchema: {
        ...tool.inputSchema,
        properties: {
          ...properties,
          root: {
            type: 'string',
            enum: names,
            description: 'Referenced workspace alias. Omit to use the current workspace.',
          },
        },
      },
    }
  })
}

export function driveHints(root: string, args: Record<string, unknown>): DriveHints {
  const text = (key: string): string | undefined => {
    const value = args[key]
    if (typeof value !== 'string' || !value.trim()) return undefined
    return value.trim()
  }
  return {
    root,
    ...(text('url') ? { url: text('url') } : {}),
    ...(typeof args['port'] === 'number' ? { port: args['port'] } : {}),
    ...(text('processName') ? { processName: text('processName') } : {}),
    ...(text('windowTitle') ? { windowTitle: text('windowTitle') } : {}),
    ...(text('command') ? { command: text('command') } : {}),
    ...(text('targetId') ? { targetId: text('targetId') } : {}),
    ...(text('targetTitle') ? { targetTitle: text('targetTitle') } : {}),
    ...(text('targetUrl') ? { targetUrl: text('targetUrl') } : {}),
    ...(typeof args['kind'] === 'string' && args['kind'] !== 'unknown'
      ? { kind: args['kind'] as NonNullable<DriveHints['kind']> }
      : {}),
  }
}

export function scheduleWhen(task: ScheduledTask): string {
  if (task.kind === 'cron' && task.cron) return describeCron(task.cron)
  if (task.kind === 'interval') return `每 ${task.intervalMinutes ?? 0} 分钟`
  if (task.kind === 'daily') {
    const time = `每天 ${task.timeOfDay ?? ''}`
    return task.startDate ? `${time}（从 ${task.startDate} 起）` : time
  }
  return '一次性'
}

export function formatScheduleTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return date.toLocaleString('zh-CN', { hour12: false })
}

export function formatScheduleLine(task: ScheduledTask): string {
  const parts = [scheduleWhen(task), `下次 ${formatScheduleTime(task.nextRunAt)}`]
  parts.push(task.enabled ? '启用' : '已暂停')
  if (task.lastStatus === 'failed') {
    parts.push(task.lastError ? `上次失败：${task.lastError}` : '上次失败')
  } else if (task.lastStatus === 'queued') {
    parts.push('上次已触发')
  } else if (task.lastStatus === 'skipped') {
    parts.push('上次到点未执行，已跳过')
  }
  return `${parts.join(' · ')} · id ${task.id.slice(0, 8)}\n  ${task.content}`
}

export function formatScheduleList(tasks: ScheduledTask[]): string {
  if (tasks.length === 0) return '本会话没有定时任务。'
  return tasks.map((task, index) => `${index + 1}. ${formatScheduleLine(task)}`).join('\n')
}

/** 只认五个合法 kind；没传或写错（如 "weekly"）时返回 null，交给调用方按字段推断。 */
export function explicitKindArg(value: unknown): ScheduledTaskInput['kind'] | null {
  return value === 'once' ||
    value === 'interval' ||
    value === 'daily' ||
    value === 'cron' ||
    value === 'watch'
    ? value
    : null
}

export function scheduleKindArg(value: unknown): ScheduledTaskInput['kind'] {
  return explicitKindArg(value) ?? 'once'
}

/**
 * 模型经常只给时间字段而不给 kind：带 cron 表达式就是周期任务，带 runAt / delayMinutes
 * 就是一次性，带 timeOfDay 就是每天。什么都没给时退回旧行为（10 分钟后执行一次），
 * 再由工具输出提示可以改成 cron——不能把「20 分钟后」当成缺表达式的周期任务拒掉。
 */
export function inferScheduleKind(args: Record<string, unknown>): ScheduledTaskInput['kind'] {
  const explicit = explicitKindArg(args['kind'])
  if (explicit) return explicit
  // 只给监听路径：意图就是「文件变了就跑」，不能再拿「10 分钟后一次」兜底。
  const watchPath = typeof args['watchPath'] === 'string' ? args['watchPath'].trim() : ''
  if (watchPath) return 'watch'
  const cron = typeof args['cron'] === 'string' ? args['cron'].trim() : ''
  if (cron) return 'cron'
  const runAt = typeof args['runAt'] === 'string' ? args['runAt'].trim() : ''
  if (runAt) return 'once'
  if (typeof args['delayMinutes'] === 'number') return 'once'
  const timeOfDay = typeof args['timeOfDay'] === 'string' ? args['timeOfDay'].trim() : ''
  if (timeOfDay) return 'daily'
  if (typeof args['intervalMinutes'] === 'number') return 'interval'
  return 'once'
}

export function minutesArg(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return fallback
  return Math.round(value)
}
