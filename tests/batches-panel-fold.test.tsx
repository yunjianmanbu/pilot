import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { setLocale } from '../src/renderer/src/i18n'
import { BatchesPanel } from '../src/renderer/src/components/BatchesPanel'

/**
 * 分批任务面板只在用户点开时展开。
 *
 * 用户报过三次「面板自己打开了」：计划清空后没收起、从有计划的会话切到没计划
 * 的会话（React 复用组件实例，展开状态被带过去）、以及跑过分批任务的老会话
 * 下次进来历史计划又被弹开。前两次靠折叠规则打补丁，第三次说明方向错了：
 * 「读到计划就自动展开」本身就不该存在，summary 那行已经写着进度。
 *
 * 所以这里不再测折叠规则，而是测「没有自动展开这条路」：组件源码里改 open 的
 * 只有一个用户点击回调，初次渲染（服务端渲染，effect 不执行）必然是收起。
 * 仓库没有 jsdom/@testing-library，交互路径用源码守卫 + 静态渲染表达。
 */

const SOURCE = readFileSync(
  join(__dirname, '../src/renderer/src/components/BatchesPanel.tsx'),
  'utf8',
)

setLocale('zh-CN')

afterAll(() => {
  setLocale('zh-CN')
})

describe('分批面板不许自动展开', () => {
  it('初始状态是收起', () => {
    expect(SOURCE).toContain('const [open, setOpen] = useState(false)')
  })

  it('没有任何「读到计划就展开」的残留', () => {
    // 旧的自动展开实现（foldBatchPanel / autoOpened / hadItems）整体删掉了：
    // 留着任何一个都会让历史计划重新弹开。
    for (const gone of ['foldBatchPanel', 'autoOpened', 'hadItems', 'BATCH_PANEL_FOLD']) {
      expect(SOURCE).not.toContain(gone)
    }
  })

  it('改 open 的地方只有换会话收起与用户点 summary', () => {
    const writes = SOURCE.match(/setOpen\(/g) ?? []
    expect(writes.length).toBe(2)
    // 一处换会话收起，一处 details 的 onToggle。
    const toggle = /onToggle=\{\(event\) => \{[\s\S]*?\}\}/.exec(SOURCE)?.[0] ?? ''
    expect(toggle).toContain('setOpen(')
    expect(toggle).toContain('event.currentTarget.open')
  })

  it('没有批次读进来时渲染成收起，并给出说明', () => {
    const html = renderToStaticMarkup(
      <BatchesPanel sessionId="s1" autoStartHint={false} onNotice={vi.fn()} />,
    )
    const details = /<details[^>]*>/.exec(html)?.[0] ?? ''
    expect(details).toContain('batches-panel')
    expect(details).not.toContain('open')
    expect(html).toContain('还没有分批计划')
  })
})
