import { describe, expect, it } from 'vitest'
import {
  hitPage,
  hitsBefore,
  normalizeFindQuery,
  normalizeFindText,
  pageHitCounts,
  splitMatches,
  stepHit,
  totalHits,
} from '../src/renderer/src/preview/pdf-find'

// 文档内查找的纯函数：定序、计数、翻页和片段切分。DOM 高亮只比这层多一步包装，
// 在这里测它等价于同时押着 PdfScroll 的计数条与翻页行为。

describe('normalizeFindQuery', () => {
  it('忽略大小写与首尾空白', () => {
    expect(normalizeFindQuery('  Hello World ')).toBe('hello world')
  })

  it('连续空白算一个空格', () => {
    expect(normalizeFindText('a\n  b\tc')).toBe('a b c')
  })

  it('只有空白时视为没有查找', () => {
    expect(normalizeFindQuery('   \n\t')).toBe('')
    expect(normalizeFindQuery('')).toBe('')
  })
})

describe('pageHitCounts', () => {
  it('按页计数，不重叠', () => {
    const counts = pageHitCounts(['alpha beta alpha', 'beta', 'nothing here'], 'alpha')
    expect(counts).toEqual([2, 0, 0])
  })

  it('大小写不敏感', () => {
    expect(pageHitCounts(['Apple apple APPLE'], 'aPpLe')).toEqual([3])
  })

  it('跨换行的空格仍能命中', () => {
    expect(pageHitCounts(['first line\nsecond line'], 'line second')).toEqual([1])
  })

  it('空查询每页都是 0', () => {
    expect(pageHitCounts(['a', 'b'], '')).toEqual([0, 0])
    expect(pageHitCounts(['a', 'b'], '   ')).toEqual([0, 0])
  })

  it('没有命中时是 0', () => {
    expect(pageHitCounts(['alpha'], 'omega')).toEqual([0])
  })
})

describe('totalHits / hitsBefore / hitPage', () => {
  const counts = [2, 0, 3, 1]

  it('总数', () => {
    expect(totalHits(counts)).toBe(6)
    expect(totalHits([])).toBe(0)
  })

  it('本页之前的命中数', () => {
    expect(hitsBefore(counts, 0)).toBe(0)
    expect(hitsBefore(counts, 1)).toBe(2)
    expect(hitsBefore(counts, 3)).toBe(5)
  })

  it('每个全局序号落在哪一页', () => {
    expect([0, 1, 2, 3, 4, 5].map((ordinal) => hitPage(counts, ordinal))).toEqual([0, 0, 2, 2, 2, 3])
  })

  it('越界返回 -1', () => {
    expect(hitPage(counts, -1)).toBe(-1)
    expect(hitPage(counts, 6)).toBe(-1)
    expect(hitPage([], 0)).toBe(-1)
  })
})

describe('stepHit', () => {
  const counts = [1, 2]

  it('从头往后落到第一处，往前落到最后一处', () => {
    expect(stepHit(counts, -1, 1)).toBe(0)
    expect(stepHit(counts, -1, -1)).toBe(2)
  })

  it('首尾循环', () => {
    expect(stepHit(counts, 2, 1)).toBe(0)
    expect(stepHit(counts, 0, -1)).toBe(2)
  })

  it('没有命中时始终是 -1', () => {
    expect(stepHit([0, 0], -1, 1)).toBe(-1)
    expect(stepHit([0, 0], 0, 1)).toBe(-1)
  })
})

describe('splitMatches', () => {
  it('保留原文大小写，片段拼回去等于原文', () => {
    const text = 'The Foo and the foo.'
    const segments = splitMatches(text, 'foo')
    expect(segments.map((segment) => segment.text).join('')).toBe(text)
    expect(segments.filter((segment) => segment.match >= 0).map((segment) => segment.text)).toEqual([
      'Foo',
      'foo',
    ])
  })

  it('命中序号从 startOrdinal 接着排', () => {
    const segments = splitMatches('ab ab ab', 'ab', 3)
    expect(segments.map((segment) => segment.match)).toEqual([3, -1, 4, -1, 5])
  })

  it('不重叠', () => {
    const segments = splitMatches('aaaa', 'aa')
    expect(segments.filter((segment) => segment.match >= 0)).toHaveLength(2)
  })

  it('没有命中或空查询时整段普通文字', () => {
    expect(splitMatches('hello', 'xyz')).toEqual([{ text: 'hello', match: -1 }])
    expect(splitMatches('hello', '')).toEqual([{ text: 'hello', match: -1 }])
    expect(splitMatches('', 'x')).toEqual([])
  })
})
