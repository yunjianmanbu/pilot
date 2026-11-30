import { describe, expect, it } from 'vitest'
import {
  excerptAround,
  matchRanges,
  splitHighlights,
} from '../src/renderer/src/search-highlight-core'
import { paletteKeywordHit } from '../src/renderer/src/components/command-palette-search'

/**
 * 高亮是「搜索能不能用」的最后一步：过滤对了、结果也出来了，命中处看不见等于
 * 没做。这里钉住四件容易出错的事——空查询不动原文、特殊字符不当正则、大小写
 * 不敏感、长文本按命中位置取窗口。
 */
describe('splitHighlights', () => {
  it('空查询把整段当未命中，不改动原文', () => {
    expect(splitHighlights('部署脚本', '')).toEqual([{ text: '部署脚本', hit: false }])
    expect(splitHighlights('部署脚本', '   ')).toEqual([{ text: '部署脚本', hit: false }])
  })

  it('切出命中段且拼回等于原文', () => {
    const segments = splitHighlights('部署脚本失败：重新执行部署脚本', '部署脚本')
    expect(segments.filter((segment) => segment.hit)).toHaveLength(2)
    expect(segments.map((segment) => segment.text).join('')).toBe('部署脚本失败：重新执行部署脚本')
  })

  it('正则特殊字符按普通字符处理，不抛异常', () => {
    const text = '调用 readFile(path) 与 readFile(x)'
    expect(() => splitHighlights(text, '(')).not.toThrow()
    expect(splitHighlights(text, '(').filter((segment) => segment.hit)).toHaveLength(2)
    // `.` `*` 只在字面上命中，不能当通配符把整段吃掉。
    expect(splitHighlights('a.b', '*')).toEqual([{ text: 'a.b', hit: false }])
  })

  it('大小写不敏感', () => {
    const segments = splitHighlights('Settings → Appearance', 'settings')
    expect(segments[0]).toEqual({ text: 'Settings', hit: true })
  })

  it('分词模式下每个词都高亮', () => {
    const segments = splitHighlights('打开设置 Settings', '设置 settings', { tokens: true })
    expect(segments.filter((segment) => segment.hit).map((segment) => segment.text)).toEqual([
      '设置',
      'Settings',
    ])
  })

  it('命中次数受上限约束，超出时不无限切段', () => {
    // 用不相接的命中（`ab ab ab`）：相接的会被 mergeRanges 合成一段，测不出上限。
    const text = 'ab '.repeat(300)
    const segments = splitHighlights(text, 'a', { limit: 3 })
    expect(segments.filter((segment) => segment.hit)).toHaveLength(3)
    expect(segments.map((segment) => segment.text).join('')).toBe(text)
    // 超出的命中退化成未命中文本，不会丢字符也不会消失。
    expect(segments[segments.length - 1]?.hit).toBe(false)
  })
})

describe('excerptAround', () => {
  it('短文本原样返回（折叠空白）', () => {
    expect(excerptAround('a\n  b', '', 90)).toBe('a b')
  })

  it('命中落在后半段时窗口跟着命中走', () => {
    const text = `${'前缀'.repeat(80)}关键错误${'后缀'.repeat(80)}`
    const piece = excerptAround(text, '关键错误', 40)
    expect(piece).toContain('关键错误')
    expect(piece.startsWith('…')).toBe(true)
    expect(piece.length).toBeLessThanOrEqual(42)
  })

  it('没有命中时退回首段', () => {
    const text = 'x'.repeat(120)
    expect(excerptAround(text, '不存在', 20)).toBe(`${'x'.repeat(20)}…`)
  })
})

describe('paletteKeywordHit', () => {
  const command = {
    id: 'settings',
    title: '打开设置',
    group: '操作',
    keywords: ['settings', 'preferences'],
  }

  it('只在别名命中时返回该别名，让命令行为什么被留下可见', () => {
    expect(paletteKeywordHit(command, 'settings')).toBe('settings')
    expect(paletteKeywordHit(command, 'open settings')).toBe('settings')
  })

  it('标题或分组已命中时不重复补别名', () => {
    expect(paletteKeywordHit(command, '设置')).toBeNull()
    expect(paletteKeywordHit(command, '操作')).toBeNull()
  })

  it('没有任何命中时不返回（含空查询）', () => {
    expect(paletteKeywordHit(command, '')).toBeNull()
    expect(paletteKeywordHit(command, 'zzz')).toBeNull()
  })
})

describe('matchRanges', () => {
  it('返回互不重叠的下标区间', () => {
    expect(matchRanges('aaaa', 'aa')).toEqual([
      [0, 2],
      [2, 4],
    ])
  })
})
