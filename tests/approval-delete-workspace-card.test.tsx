/**
 * 删除工作区的审批卡（`ApprovalDock`）：卡片上必须让用户一眼看到
 * 「删的是哪个工作区（名称 + 路径）」和「要不要连磁盘目录一起删」。
 */
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { setLocale } from '../src/renderer/src/i18n'
import { ApprovalDock } from '../src/renderer/src/components/chat/approval'
import type { ApprovalRequest } from '../src/shared/types'

setLocale('zh-CN')

const workspaces = [
  { path: 'E:\\projects\\health-tool-workspace', name: '健康工具' },
  { path: '/Users/dev/apps/web', name: 'web' },
]

function request(args: Record<string, unknown>): ApprovalRequest {
  return {
    callId: 'call-1',
    runId: 'run-1',
    sessionId: 'session-1',
    tool: 'pilot_app',
    risk: 'control',
    arguments: { action: 'delete-workspace', ...args },
    reason: '移除工作区的登记记录（不删磁盘文件），需要你确认。',
  }
}

describe('删除工作区的审批卡', () => {
  it('默认只移除登记：显示工作区名称与路径，写明不删磁盘文件', () => {
    const html = renderToStaticMarkup(
      <ApprovalDock
        approvals={[request({ workspacePath: 'E:\\projects\\health-tool-workspace' })]}
        approvalMode="auto"
        workspaces={workspaces}
        onDecide={() => {}}
      />,
    )
    expect(html).toContain('健康工具（E:\\projects\\health-tool-workspace）')
    expect(html).toContain('不会删除磁盘上的目录')
    expect(html).toContain('移除工作区的登记记录（不删磁盘文件），需要你确认。')
  })

  it('deleteFiles=true 时明确写明会删除磁盘目录且无法撤销', () => {
    const html = renderToStaticMarkup(
      <ApprovalDock
        approvals={[
          request({ workspacePath: '/Users/dev/apps/web', deleteFiles: true }),
        ]}
        approvalMode="auto"
        workspaces={workspaces}
        onDecide={() => {}}
      />,
    )
    expect(html).toContain('web（/Users/dev/apps/web）')
    expect(html).toContain('删除磁盘上的该目录，无法撤销')
  })

  it('全部自动档位下也不提供「改为全部自动并允许」的跳过按钮', () => {
    const html = renderToStaticMarkup(
      <ApprovalDock
        approvals={[request({ workspacePath: '/Users/dev/apps/web' })]}
        approvalMode="partner"
        onSwitchToAuto={() => {}}
        workspaces={workspaces}
        onDecide={() => {}}
      />,
    )
    expect(html).not.toContain('改为全部自动并允许')
    expect(html).toContain('允许一次')
  })

  it('未登记的工作区退回显示路径本身', () => {
    const html = renderToStaticMarkup(
      <ApprovalDock
        approvals={[request({ workspacePath: 'D:\\unknown' })]}
        approvalMode="auto"
        workspaces={workspaces}
        onDecide={() => {}}
      />,
    )
    expect(html).toContain('D:\\unknown')
  })
})
