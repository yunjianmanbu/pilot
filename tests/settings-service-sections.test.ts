import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { settingSections } from '../src/renderer/src/settings-sections'

/**
 * 批次 4：「服务与记录」组五个分节（网页服务 / 通知 / 运行日志 / 提示词 /
 * 超级 Pilot）的统一骨架与弹窗整体验收。
 *
 * 这里只做源码级断言（不挂载 React）：五个 section 必须带 unified-section，
 * 且 17 号样式里必须有 [hidden] 兜底——两条 display 规则特异性相同、17 号样式
 * 晚于 04 号加载，缺了兜底会把 12 个分节同时摊开。
 */
const here = __dirname
const root = path.join(here, '..')
const read = (...parts: string[]) => readFileSync(path.join(root, ...parts), 'utf8')

const dialog = read('src', 'renderer', 'src', 'components', 'SettingsDialog.tsx')
const css17 = read('src', 'renderer', 'src', 'styles', '17-unified-pages.css')
const stylesEntry = read('src', 'renderer', 'src', 'styles.css')

const SERVICE_SECTIONS = ['server', 'notify', 'logs', 'prompts', 'super'] as const

/** 取某个分节的 `<section ...>` 开始标签（从 `<section` 到 `hidden=` 之前）。 */
function sectionOpenTag(id: string): string {
  const hiddenAt = dialog.indexOf(`hidden={activeSection !== "${id}"}`)
  expect(hiddenAt, `找不到分节 ${id} 的 hidden 条件`).toBeGreaterThan(-1)
  const start = dialog.lastIndexOf('<section', hiddenAt)
  expect(start).toBeGreaterThan(-1)
  return dialog.slice(start, hiddenAt)
}

describe('设置「服务与记录」组：五个分节沿用统一骨架', () => {
  it('五个 section 都带 unified-section，并保留各自的 hidden 条件', () => {
    for (const id of SERVICE_SECTIONS) {
      expect(sectionOpenTag(id), `${id} 分节缺少 unified-section`).toContain('unified-section')
      expect(sectionOpenTag(id), `${id} 分节应保留 settings-section`).toContain('settings-section')
    }
  })

  it('运行日志 / 提示词 / 超级 Pilot 仍走嵌入面板（settings-section-embedded）', () => {
    for (const id of ['logs', 'prompts', 'super'] as const) {
      expect(sectionOpenTag(id)).toContain('settings-section-embedded')
    }
  })

  it('通知分节的跳转高亮仍按 focusSection 切换', () => {
    expect(sectionOpenTag('notify')).toContain('focusSection === "notify" ? " settings-section-focus"')
  })
})

describe('设置弹窗：滚动区与底部保存条', () => {
  it('整个弹窗只有一个 modal-footer，保存按钮在 .modal-actions 里', () => {
    expect(dialog.match(/className="modal-footer"/g)).toHaveLength(1)
    const footer = dialog.slice(dialog.indexOf('className="modal-footer"'))
    expect(footer).toContain('className="settings-note"')
    expect(footer.indexOf('className="modal-actions"')).toBeGreaterThan(-1)
    expect(footer.indexOf('className="modal-actions"')).toBeLessThan(footer.indexOf('保存设置'))
    expect(footer).toContain('onClick={() => void save()}')
  })

  it('17 号样式把底部提示条收成 12px / --muted，并占满按钮左侧剩余宽度', () => {
    const rule = css17.slice(css17.indexOf('.settings-modal .modal-footer > .settings-note'))
    expect(rule).toContain('flex: 1 1 auto')
    expect(rule).toContain('min-width: 0')
    expect(rule).toContain('color: var(--muted)')
    expect(rule).toContain('calc(12px * var(--font-scale))')
  })
})

describe('批次 4 样式：面板间距与浅色卡片', () => {
  it('17 号样式晚于 04 号加载，且补了 [hidden] 兜底压过 display:flex', () => {
    expect(stylesEntry.indexOf('17-unified-pages.css')).toBeGreaterThan(
      stylesEntry.indexOf('04-plan-queue-approval.css'),
    )
    expect(css17).toContain('.settings-section.unified-section[hidden]')
    const rule = css17.slice(css17.indexOf('.settings-section.unified-section[hidden]'))
    expect(rule.slice(0, rule.indexOf('}'))).toContain('display: none')
  })

  it('嵌入面板根节点 gap 收到 --mk-gap，子块 margin 归零', () => {
    expect(css17).toMatch(
      /\.settings-section\.unified-section > \.runtime-log,\s*\.settings-section\.unified-section > \.prompt-library \{\s*gap: var\(--mk-gap, 14px\);/,
    )
    expect(css17).toContain('.settings-section.unified-section > .runtime-log > *')
    expect(css17).toContain('.settings-section.unified-section > .prompt-library > *')
  })

  it('网页服务 / 通知分节的直接子块（subhead、error、授权列表、反思提示）margin 归零', () => {
    for (const child of [
      '.settings-section.unified-section > .settings-subhead',
      '.settings-section.unified-section > .settings-error',
      '.settings-section.unified-section > .web-grant-list',
      '.settings-section.unified-section > .reflect-actions',
      '.settings-section.unified-section > .reflect-notice',
    ]) {
      expect(css17).toContain(child)
    }
  })

  it('浅色主题下分节卡改用 --panel-3 这档浅灰', () => {
    const rule = css17.slice(css17.indexOf(":root[data-theme='light'] .settings-section"))
    expect(rule.slice(0, rule.indexOf('}'))).toContain('background: var(--panel-3)')
  })
})

describe('日常 / 专业模式下「服务与记录」组的显隐', () => {
  it('日常模式只露出通知，网页服务 / 运行日志 / 提示词 / 超级 Pilot 收起', () => {
    const daily = settingSections(true, 'daily').map((entry) => entry.id)
    expect(daily).toContain('notify')
    for (const id of ['server', 'logs', 'prompts', 'super'] as const) {
      expect(daily).not.toContain(id)
    }
  })

  it('专业模式五节全量露出', () => {
    const pro = settingSections(true, 'pro').map((entry) => entry.id)
    for (const id of SERVICE_SECTIONS) expect(pro).toContain(id)
  })
})
