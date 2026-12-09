/**
 * 工作区弹窗里的「默认工作区」处理。
 *
 * 默认工作区是「新建任务」的落点，移掉之后用户下次开工只会落回 Pilot 自己的
 * 目录：所以那一行不给移除，只标注出来，并把入口指向设置里的「默认工作区位置」。
 * 主进程还会再拒一次（`store.removeWorkspace`），这里验的是界面不给错入口。
 */
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { setLocale } from '../src/renderer/src/i18n'
import { WorkspaceDialog } from '../src/renderer/src/components/WorkspaceDialog'
import type { WorkspaceSummary } from '../src/shared/types'

// 断言用的是中文源码文案；CI 的 navigator.language 是 en-US，先钉死语言。
setLocale('zh-CN')

function summary(path: string, name: string): WorkspaceSummary {
  const stamp = new Date(Date.now() - 60_000).toISOString()
  return { path, name, addedAt: stamp, lastOpenedAt: stamp, sessionCount: 0, hasMemory: false }
}

const DEMO = 'E:\\code\\demo'
const OTHER = 'E:\\code\\other'

function dialog(defaultWorkspacePath: string | null): string {
  return renderToStaticMarkup(
    <WorkspaceDialog
      workspaces={[summary(DEMO, 'demo'), summary(OTHER, 'other')]}
      activeWorkspace={DEMO}
      defaultWorkspacePath={defaultWorkspacePath}
      onOpen={async () => undefined}
      onPick={() => undefined}
      onRemove={async () => undefined}
      onReveal={() => undefined}
      onPackExport={() => undefined}
      onPackImport={() => undefined}
      onClose={() => undefined}
      onError={() => undefined}
    />,
  )
}

describe('工作区弹窗：默认工作区', () => {
  it('默认那一行的移除按钮是禁用的，并说明该去哪儿换', () => {
    const html = dialog(DEMO)
    expect(html).toContain(' · 默认工作区')
    // 禁用按钮的 title 就是那句「去设置里改」，且确实带上了 disabled。
    expect(html).toMatch(/title="默认工作区不能移除[^"]*"\s+disabled/)
  })

  it('非默认工作区照旧可以移除', () => {
    const html = dialog(DEMO)
    expect((html.match(/title="移除工作区"/g) ?? []).length).toBe(1)
  })

  it('路径写法不同（斜杠方向）也认得出是同一个默认工作区', () => {
    const html = dialog(DEMO.replace(/\\/g, '/'))
    expect(html).toMatch(/title="默认工作区不能移除[^"]*"\s+disabled/)
  })

  it('没设默认工作区时，两行都能移除', () => {
    const html = dialog(null)
    expect(html).not.toContain('默认工作区不能移除')
    expect(html).not.toContain(' · 默认工作区')
    expect((html.match(/title="移除工作区"/g) ?? []).length).toBe(2)
  })
})
