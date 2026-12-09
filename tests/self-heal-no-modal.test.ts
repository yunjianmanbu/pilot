import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * 自愈提案不弹模态框。
 *
 * 失败收尾时主进程已经做完诊断并把提案落盘，渲染层要做的只是「让人知道，
 * 但不打断」：投一条可跳转的铃铛通知，提案留在进化 →「自愈记录」里，
 * 确认或忽略都由人在那一页决定。这组断言盯住「弹框悄悄回来」这件事，
 * 包括组件、状态、事件分支和专用样式四道口子。
 */
const here = __dirname
const root = path.join(here, '..')
const read = (...parts: string[]) =>
  readFileSync(path.join(root, ...parts), 'utf8')

const appTsx = read('src', 'renderer', 'src', 'App.tsx')
const selfHealPanel = read(
  'src',
  'renderer',
  'src',
  'components',
  'SelfHealPanel.tsx',
)
const styles = read(
  'src',
  'renderer',
  'src',
  'styles',
  '06-evolution-memory.css',
)
const noticeCenter = read(
  'src',
  'renderer',
  'src',
  'components',
  'NotificationCenter.tsx',
)
const settingsDialog = read(
  'src',
  'renderer',
  'src',
  'components',
  'SettingsDialog.tsx',
)
const evolutionHub = read(
  'src',
  'renderer',
  'src',
  'components',
  'EvolutionHub.tsx',
)

describe('自愈提案只走通知，不再弹框', () => {
  it('渲染层不再引用确认弹框组件或它的状态', () => {
    expect(appTsx).not.toContain('SelfHealDialog')
    expect(appTsx).not.toContain('healProposal')
    expect(
      existsSync(
        path.join(root, 'src', 'renderer', 'src', 'components', 'SelfHealDialog.tsx'),
      ),
    ).toBe(false)
  })

  it('self-heal.proposed 只投一条能跳到自愈记录的通知', () => {
    const start = appTsx.indexOf('case "self-heal.proposed"')
    expect(start).toBeGreaterThan(-1)
    const block = appTsx.slice(start, start + 1200)
    // 产品版仍然第一条就返回：不投通知、不留入口。
    expect(block).toContain('if (!evolutionEnabled) return')
    expect(block).toContain('notify(')
    // 通知自带目的地：点它就落到「进化 → 自愈记录」页签，而不是设置首页。
    expect(block).toContain('{ kind: "self-heal" }')
    expect(block).toContain('自愈记录')
  })

  it('自愈通知在 App 里能直达进化页的自愈记录页签', () => {
    // 目标标签与跳转都要存在，否则点通知只会打开设置首页。
    expect(noticeCenter).toContain("case 'self-heal'")
    expect(appTsx).toContain('case "self-heal":')
    expect(appTsx).toContain('openSettings("selfHeal")')
    // 设置弹窗把 focus 翻译成「进化」节 + self-heal 页签。
    expect(settingsDialog).toContain('focusSection === "selfHeal" ? "self-heal" : undefined')
    expect(evolutionHub).toContain('initialTab')
  })

  it('确认与忽略的入口留在自愈记录页签里', () => {
    expect(selfHealPanel).toContain('window.pilot.confirmSelfHeal')
    expect(selfHealPanel).toContain('window.pilot.declineSelfHeal')
    expect(selfHealPanel).toContain('开始修复')
  })

  it('页签顶部给闭环统计，而不只是待确认条数', () => {
    // 原来只能逐条看，「提了 8 条、修好 0 条」得自己数。
    expect(selfHealPanel).toContain('healOutcomeStats')
    expect(selfHealPanel).toContain('修复成功率')
    // 没有已收卷记录时不能写 0%，所以成功率先判 null。
    expect(selfHealPanel).toContain('stats.successRate === null')
  })

  it('弹框专用的样式块已经删掉', () => {
    expect(styles).not.toContain('.self-heal-modal')
    expect(styles).not.toContain('.self-heal-facts')
    expect(styles).not.toContain('.self-heal-code')
  })
})
