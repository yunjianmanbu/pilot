import type { AgentToolDefinition, ToolResult } from '../../../shared/types'
import type { ToolHost } from './spec'
import { ENABLE_TOOLS } from './spec'
import { PLUGIN_GROUP_HINT, PLUGIN_GROUP_ID, TOOL_GROUPS, toolGroup } from './groups'

/**
 * 按需解锁一组工具。
 *
 * 存在理由只有一条：每一步都携带全部工具定义太贵。实测 51 个定义约 22,324
 * token（占单步 prompt 78%），其中 App 驱动等几组在普通编码任务里从不触发。收进这个元工具后，普通任务每一步省下约一万 token，代价是模型
 * 要在真正用到时先解锁一次——所以描述里必须写清「什么活属于哪一组」，
 * 否则模型只会在失败后才发现工具缺失。
 */
export const enableTools: AgentToolDefinition[] = [
  {
    name: ENABLE_TOOLS,
    description: [
      'Unlock a group of builtin tools that are not sent by default. Unlocking is additive and lasts for the rest of this run; calling it twice is harmless.',
      'Groups:',
      ...TOOL_GROUPS.map((group) => `- ${group.id}: ${group.hint}`),
      `- ${PLUGIN_GROUP_ID}: ${PLUGIN_GROUP_HINT}`,
      'Unlock in the same step where you decide the work needs the group — do not try an unavailable tool first. Groups not listed here are already available.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        group: {
          type: 'string',
          enum: [...TOOL_GROUPS.map((group) => group.id), PLUGIN_GROUP_ID],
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
  // plugins 组不来自静态名单：它的工具是用户装的插件，运行时才知道名字。
  const pluginGroup = groupId === PLUGIN_GROUP_ID
  const group = pluginGroup ? undefined : toolGroup(groupId)
  if (!pluginGroup && !group) {
    return {
      ok: false,
      output: '',
      error: `Unknown tool group: ${groupId || '(empty)'}. Available groups: ${[...TOOL_GROUPS.map((entry) => entry.id), PLUGIN_GROUP_ID].join(', ')}`,
    }
  }
  if (!host.enableToolGroup) {
    return {
      ok: false,
      output: '',
      error: 'Tool groups are not available in this session; every tool it may use is already offered.',
    }
  }
  const resolvedId = pluginGroup ? PLUGIN_GROUP_ID : group!.id
  const result = host.enableToolGroup(resolvedId)
  if (!result.ok) return { ok: false, output: '', error: result.error }
  return {
    ok: true,
    output: `Unlocked group ${resolvedId}: ${result.tools.join(', ')}. They are callable from the next step on.`,
  }
}
