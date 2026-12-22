import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { settingsNavTarget } from '../src/renderer/src/settings-nav-keys'

/**
 * 设置左侧索引的方向键落点（规范 §4）：
 * - 上下：整张索引当一条连续清单，跨组连续移动，到头停在原地；
 * - 左右：跳到相邻分组的第一个条目，该方向没有组时停在原地；
 * - 其它键返回 null，交给浏览器原生处理（Enter / Space 点开当前条目）。
 */
describe('设置索引方向键落点', () => {
  const groups = [3, 4, 5]

  it('上下跨组连续移动，到头停在原地', () => {
    expect(settingsNavTarget(groups, 0, 'ArrowDown')).toBe(1)
    expect(settingsNavTarget(groups, 2, 'ArrowDown')).toBe(3)
    expect(settingsNavTarget(groups, 11, 'ArrowDown')).toBe(11)
    expect(settingsNavTarget(groups, 3, 'ArrowUp')).toBe(2)
    expect(settingsNavTarget(groups, 0, 'ArrowUp')).toBe(0)
  })

  it('左右跳到相邻分组的第一条', () => {
    // 第 2 组（下标 3..6）向右 → 第 3 组第一条（下标 7）
    expect(settingsNavTarget(groups, 5, 'ArrowRight')).toBe(7)
    // 第 3 组向左 → 第 2 组第一条（下标 3），不是同组上一行
    expect(settingsNavTarget(groups, 9, 'ArrowLeft')).toBe(3)
    // 边界组再往外走停在原地
    expect(settingsNavTarget(groups, 0, 'ArrowLeft')).toBe(0)
    expect(settingsNavTarget(groups, 11, 'ArrowRight')).toBe(11)
  })

  it('空组被跳过，空索引与其他键不接管', () => {
    expect(settingsNavTarget([2, 0, 2], 1, 'ArrowRight')).toBe(2)
    expect(settingsNavTarget([], 0, 'ArrowDown')).toBeNull()
    expect(settingsNavTarget(groups, 0, 'Enter')).toBeNull()
    expect(settingsNavTarget(groups, 0, 'a')).toBeNull()
  })
})

describe('设置弹窗接入方向键导航', () => {
  const root = path.join(__dirname, '..')
  const dialog = readFileSync(
    path.join(root, 'src', 'renderer', 'src', 'components', 'SettingsDialog.tsx'),
    'utf8',
  )
  const spec = readFileSync(
    path.join(root, '..', 'docs', 'ui-unification-spec.md'),
    'utf8',
  )

  it('nav 绑定 onKeyDown，规则从纯函数取', () => {
    expect(dialog).toContain('onKeyDown={onNavKeyDown}')
    expect(dialog).toContain('settingsNavTarget(groupSizes, index, event.key)')
    // 移动只搬焦点，不顺手切页（切页由 Enter / Space 走原生点击）。
    expect(dialog).not.toMatch(/settingsNavTarget[\s\S]{0,200}setActiveSection/)
  })

  it('运行与权限组四个分节都走 unified-section 骨架', () => {
    expect(dialog).toMatch(
      /className="settings-section unified-section"\s+hidden=\{activeSection !== "runtime"\}/,
    )
    expect(dialog).toMatch(
      /className="settings-section unified-section"\s+hidden=\{activeSection !== "testing"\}/,
    )
    expect(dialog).toMatch(
      /className="settings-section unified-section"\s+hidden=\{activeSection !== "sandbox"\}/,
    )
    expect(dialog).toMatch(
      /className="settings-section settings-section-evolution unified-section"\s+hidden=\{activeSection !== "evolution"\}/,
    )
  })

  it('spec 审计表这四行标为已完成', () => {
    for (const name of ['runtime 运行参数', 'testing 测试与工具', 'sandbox 权限与沙箱', 'evolution 进化']) {
      const row = spec.split('\n').find((line) => line.includes(`| ${name}`))
      expect(row, `审计表缺 ${name}`).toBeTruthy()
      expect(row).toContain('已完成')
    }
  })
})
