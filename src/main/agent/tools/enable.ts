import type { AgentToolDefinition, ToolResult } from '../../../shared/types'
import type { ToolHost } from './spec'
import { ENABLE_TOOLS } from './spec'
import { TOOL_GROUPS, toolGroup } from './groups'

/**
 * 按需解锁一组工具。
 *
 * 存在理由只有一条：每一步都携带全部工具定义太贵。实测 51 个定义约 22,324
 * token（占单步 prompt 78%），其中 App 驱动与专员调度两组在普通编码任务里
 * 从不触发。收进这个元工具后，普通任务每一步省下约一万 token，代价是模型
 * 要在真正用到时先解锁一次——所以描述里必须写清「什么活属于哪一组」，
 * 否则模型只会在失败后才发现工具缺失。
 */
export const enableTools: AgentToolDefinition[] = [
  {
    name: ENABLE_TOOLS,
    description: [
      'Unlock a group of builtin tools that are not sent by default, to keep every step of this run small.',
      'Unlocking is additive and lasts for the rest of this run: the tools become callable from your next step on. Calling it twice is harmless.',
      'Groups:',
      ...TOOL_GROUPS.map((group) => `- ${group.id}: ${group.hint}`),
      'Unlock before you need the group, in the same step where you decide the work needs it — do not try an unavailable tool first.',
      'Groups not listed here are already available.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        group: {
          type: 'string',
          enum: TOOL_GROUPS.map((group) => group.id),
          description: 'Group id to unlock.',
        },
      },
      required: ['group'],
      additionalProperties: false,
    },
    risk: 'read',
    source: 'builtin',
  },
]

export async function runEnableTool(
  name: string,
  args: Record<string, unknown>,
  host: ToolHost,
  _signal: AbortSignal,
): Promise<ToolResult | null> {
  if (name !== ENABLE_TOOLS) return null
  const groupId = typeof args['group'] === 'string' ? args['group'].trim() : ''
  const group = toolGroup(groupId)
  if (!group) {
    return {
      ok: false,
      output: '',
      error: `Unknown tool group: ${groupId || '(empty)'}. Available groups: ${TOOL_GROUPS.map((entry) => entry.id).join(', ')}`,
    }
  }
  if (!host.enableToolGroup) {
    return {
      ok: false,
      output: '',
      error: 'Tool groups are not available in this session; every tool it may use is already offered.',
    }
  }
  const result = host.enableToolGroup(group.id)
  if (!result.ok) return { ok: false, output: '', error: result.error }
  return {
    ok: true,
    output: `Unlocked group ${group.id}: ${result.tools.join(', ')}. They are callable from the next step on.`,
  }
}
