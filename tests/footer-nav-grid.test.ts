import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  FOOTER_NAV_COLUMNS,
  nextFooterNavIndex,
  soleFooterActive,
} from '../src/renderer/src/footer-nav-grid'

describe('footer nav: 方向键落点', () => {
  // 真实的 15 个入口排成 4 列：4 / 4 / 4 / 3，末行比上面三行少一格。
  const COUNT = 15

  it('左右各挪一格', () => {
    expect(nextFooterNavIndex(5, COUNT, 'ArrowLeft')).toBe(4)
    expect(nextFooterNavIndex(5, COUNT, 'ArrowRight')).toBe(6)
  })

  it('左右到边就不动，不绕回另一端', () => {
    expect(nextFooterNavIndex(0, COUNT, 'ArrowLeft')).toBeNull()
    expect(nextFooterNavIndex(COUNT - 1, COUNT, 'ArrowRight')).toBeNull()
  })

  it('上下按整行挪（4 列就是 4 格），不是挪一格', () => {
    expect(nextFooterNavIndex(1, COUNT, 'ArrowDown')).toBe(5)
    expect(nextFooterNavIndex(9, COUNT, 'ArrowUp')).toBe(5)
  })

  it('上下到边就不动', () => {
    expect(nextFooterNavIndex(2, COUNT, 'ArrowUp')).toBeNull()
    // 第 3 行（下标 8..11）下面还有第 4 行，所以能下去。
    expect(nextFooterNavIndex(8, COUNT, 'ArrowDown')).toBe(12)
    // 末行只有 3 格：第 3 行第 4 格（11）正下方没有入口，原地不动，
    // 而不是横着跳到 14——那会让「往下」看起来像「往右」。
    expect(nextFooterNavIndex(11, COUNT, 'ArrowDown')).toBeNull()
    expect(nextFooterNavIndex(12, COUNT, 'ArrowDown')).toBeNull()
    expect(nextFooterNavIndex(14, COUNT, 'ArrowDown')).toBeNull()
  })

  it('Home / End 直达首尾', () => {
    expect(nextFooterNavIndex(7, COUNT, 'Home')).toBe(0)
    expect(nextFooterNavIndex(7, COUNT, 'End')).toBe(COUNT - 1)
  })

  it('别的键一律放行', () => {
    for (const key of ['Tab', 'Enter', ' ', 'a', 'PageDown', 'Escape']) {
      expect(nextFooterNavIndex(3, COUNT, key)).toBeNull()
    }
  })

  it('没有入口时不动', () => {
    expect(nextFooterNavIndex(0, 0, 'ArrowRight')).toBeNull()
    expect(nextFooterNavIndex(0, 0, 'Home')).toBeNull()
  })

  it('入口数量变少后，越界的旧下标先钳回最后一格', () => {
    // 从 15 项缩到 9 项，旧下标 14 已不存在：右键应从第 9 格（8）往右下走无路，
    // 左键则落到 7（而不是从 14 减到 13 这种不存在的格子）。
    expect(nextFooterNavIndex(14, 9, 'ArrowLeft')).toBe(7)
    expect(nextFooterNavIndex(14, 9, 'ArrowRight')).toBeNull()
    expect(nextFooterNavIndex(14, 9, 'ArrowUp')).toBe(4)
  })

  it('列数可配置，换布局时落点跟着变', () => {
    // 3 列 6 项：0..5 排成两行，中间一行就是最后一格。
    expect(nextFooterNavIndex(1, 6, 'ArrowDown', 3)).toBe(4)
    expect(nextFooterNavIndex(1, 6, 'ArrowUp', 3)).toBeNull()
    expect(FOOTER_NAV_COLUMNS).toBe(4)
  })
})

describe('footer nav: 同一时刻只亮一格选中', () => {
  // 反馈是弹框：打开时 view 还停在上一个页面，页面那格与「反馈」都会标 active。
  const entries = [
    { key: 'models', active: true },
    { key: 'apps', active: false },
    { key: 'feedback', active: true },
  ]

  it('指定独占格后只剩那一格 active', () => {
    const out = soleFooterActive(entries, 'feedback')
    expect(out.filter((entry) => entry.active).map((entry) => entry.key)).toEqual(['feedback'])
  })

  it('不指定独占格时原样返回，不动页面自己的高亮', () => {
    expect(soleFooterActive(entries, null)).toBe(entries)
  })

  it('其余字段不被摸掉', () => {
    const out = soleFooterActive(entries, 'feedback')
    expect(out.map((entry) => entry.key)).toEqual(['models', 'apps', 'feedback'])
  })
})

describe('footer nav: 列数与样式表同步', () => {
  it('CSS 里仍然是 4 列，否则方向键会上下来回错位', () => {
    const css = readFileSync(
      fileURLToPath(new URL('../src/renderer/src/styles/01-tokens-base-shell.css', import.meta.url)),
      'utf8',
    )
    const block = css.slice(css.indexOf('.footer-nav {'))
    const grid = block.slice(0, block.indexOf('}'))
    expect(grid).toContain(`repeat(${FOOTER_NAV_COLUMNS},`)
  })
})
