import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

/**
 * 官网更新记录「版本号很多重复」的防回归。
 *
 * 根因不是数据重复，而是占位符重复：每条记录标题都带 data-version、18 条带
 * data-date / data-release-notes，而 site.js 用 querySelectorAll 一次性全写成
 * 最新版本号、当天日期和同一段说明，于是整份记录渲染出来像同一个版本。
 * 现在清单只接管最新那条（.release-item.is-latest 与下载区），历史条目只写
 * 自己那一版。这里把这四条边界钉住：版本号各自独立、占位符只在最新条、
 * is-latest 只有一条、英文页是中文页的前三条翻译。
 */
const here = dirname(fileURLToPath(import.meta.url))
const siteDir = [join(here, '..', '..', 'site'), join(here, '..', 'site')].find((path) => {
  try {
    readFileSync(join(path, 'zh.html'))
    return true
  } catch {
    return false
  }
}) as string

const read = (name: string) => readFileSync(join(siteDir, name), 'utf8')

/** 条目形如 `<li class="release-item is-latest">…`；早期条目 h3 无 `<b>`，后来的有。 */
type Item = { classes: string; body: string }

const releaseItems = (html: string): Item[] => {
  const start = html.indexOf('<ol class="release-list">')
  expect(start).toBeGreaterThan(-1)
  const end = html.indexOf('</ol>', html.lastIndexOf('class="release-item'))
  expect(end).toBeGreaterThan(start)
  return html
    .slice(start, end)
    .split('<li class="release-item')
    .slice(1)
    .map((chunk) => {
      const close = chunk.indexOf('>')
      return { classes: chunk.slice(0, close), body: chunk.slice(close + 1) }
    })
}

const isLatest = (item: Item) => /\bis-latest\b/.test(item.classes)

/** 标题既有 `v1.8.4`，也有 `手机端 1.0.23`、`Android App v1.0.17` 这类渠道前缀。 */
const headTitle = (item: Item) =>
  (item.body.match(/<h3>([\s\S]*?)<\/h3>/) ?? [])[1]?.replace(/<[^>]+>/g, '').trim() ?? ''

const headVersion = (item: Item) => (headTitle(item).match(/([\d.]+)$/) ?? [])[1] ?? ''

const count = (html: string, needle: string) => html.split(needle).length - 1

describe('官网更新记录：清单只接管最新一条', () => {
  it('每条标题都写着自己那一版的号，桌面端版本号不重复', () => {
    const items = releaseItems(read('zh.html'))
    expect(items.length).toBeGreaterThan(100)
    const titles = items.map(headTitle)
    expect(titles.filter((title) => !title)).toEqual([])
    expect(new Set(titles).size).toBe(titles.length)
    // 桌面条目形如 `v1.8.4`；手机端条目是另一个渠道，同号不算重复。
    const desktop = items.filter((item) => /^v\d/.test(headTitle(item))).map(headVersion)
    expect(desktop.length).toBeGreaterThan(50)
    expect([...new Set(desktop)].length).toBe(desktop.length)
  })

  it('is-latest 只标在第一条上，历史条目不再冒充最新', () => {
    const items = releaseItems(read('zh.html'))
    const marked = items.map((item, index) => (isLatest(item) ? index : -1)).filter((i) => i >= 0)
    expect(marked).toEqual([0])
    expect(headVersion(items[0] as Item)).toMatch(/^\d+\.\d+\.\d+$/)
  })

  it('data-version 这个属性名已经不再使用', () => {
    expect(read('zh.html')).not.toMatch(/data-version[=><]/)
    expect(read('index.html')).not.toMatch(/data-version[=><]/)
  })

  it('data-date、data-release-notes 与 data-latest-points 在列表里只挂在最新那条上', () => {
    const items = releaseItems(read('zh.html'))
    for (const name of ['data-date', 'data-release-notes', 'data-latest-points']) {
      const hit = items.filter((item) => item.body.includes(name))
      expect(hit, `${name} 不应被历史条目共用`).toHaveLength(1)
      expect(isLatest(hit[0] as Item), `${name} 应挂在最新那条上`).toBe(true)
      expect(hit[0]).toBe(items[0])
    }
  })

  it('页面上唯一的最新版占位符等于发布清单的版本', () => {
    const shown = (read('zh.html').match(/<b data-latest-version>([\d.]+)<\/b>/) ?? [])[1]
    const manifest = JSON.parse(read('latest.json')) as { version: string }
    expect(shown).toBe(manifest.version)
  })

  it('英文页是中文页最新三条的翻译，占位符数量与中文页一致', () => {
    const zh = read('zh.html')
    const en = read('index.html')
    const zhItems = releaseItems(zh)
    const enItems = releaseItems(en)
    // build-site-en.mjs 有意只保留最新三条（其余条目指向中文页）。
    expect(enItems).toHaveLength(3)
    expect(enItems.map(headVersion)).toEqual(zhItems.slice(0, 3).map(headVersion))
    for (const name of ['data-latest-version', 'data-release-notes', 'data-date', 'data-latest-points']) {
      expect(count(en, name), `${name} 在中英文页应一致`).toBe(count(zh, name))
    }
  })
})
