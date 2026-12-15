/**
 * 专员相关的展示文案。
 *
 * 抽出来是因为同一句话现在有两个消费者：专员面板（详情/编辑表单）与工作台
 * （资源区的能力清单）。两处各写一份，改一处就会有一处说错。
 */
import type { SpecialistCapability, SpecialistKind } from '../../../shared/types'
import { t } from '../i18n'

/**
 * 能力门的中文说明。每项一句话说清「开了这一路它能干什么」，用户不必读代码。
 * 这里是 switch 而不是查表：文案必须作为字面量交给 `t()`，英文词表才扫得到。
 */
export function capabilityLabel(capability: SpecialistCapability): string {
  switch (capability) {
    case 'tools':
      return t('工具：读写文件、跑命令')
    case 'skills':
      return t('技能：加载工作区与全局技能')
    case 'mcp':
      return t('MCP：调用已连接的 MCP 服务器')
    case 'schedule':
      return t('定时：给自己排定时任务')
    case 'spawn':
      return t('派生：派生下级专员')
    case 'self-improve':
      return t('自省：提出自身行为改进（草稿，等你启用）')
    case 'workspace':
      return t('工作区：打开别的工作区，在那里开新会话执行')
    case 'remote':
      return t('远程：把任务派给受控的远程 Pilot')
    case 'batch':
      return t('批量：把一大摊活拆成多批并行推进')
    case 'delegate':
      return t('派活：把任务交给其他专员（路由与派单）')
    case 'memory':
      return t('记忆：写跨会话的长期记忆与用户偏好')
    default:
      // 新增能力但忘了加分支时，至少把原始 id 显示出来，而不是静默少一项。
      return capability
  }
}

export function kindLabel(kind: SpecialistKind): string {
  if (kind === 'scenario') return t('场景')
  if (kind === 'product') return t('产品')
  return t('全能')
}
