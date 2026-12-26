import { describe, expect, it } from 'vitest'
import { matchOffsets } from '../src/renderer/src/preview/page-find'

// 页内查找（Markdown / 纯文本）里不碰 DOM 的那一半：把「命中落在哪个文本节点、
// 起止偏移多少」算出来。Range 与上色只是照着这份偏移建，所以偏移对了，标色就
// 一定落在屏幕上看到的那些字上。

describe('matchOffsets', () => {
  it('按节点给偏移，大小写不敏感、保留原文长度', () => {
    const hits = matchOffsets(['Hello world', 'say hello again'], 'hello')
    expect(hits).toEqual([
      { node: 0, start: 0, end: 5 },
      { node: 1, start: 4, end: 9 },
    ])
  })

  it('同一段里多处命中按顺序排、不重叠', () => {
    const hits = matchOffsets(['aaaa'], 'aa')
    expect(hits).toEqual([
      { node: 0, start: 0, end: 2 },
      { node: 0, start: 2, end: 4 },
    ])
  })

  it('不跨节点：句子被拆在两段里就不算命中', () => {
    const hits = matchOffsets(['这是一句很长的', '话'], '长的话')
    expect(hits).toEqual([])
  })

  it('偏移算的是原文位置（前面有别的命中也不漂）', () => {
    const text = 'foo bar foo baz foo'
    const hits = matchOffsets([text], 'foo')
    expect(hits.map((hit) => text.slice(hit.start, hit.end))).toEqual(['foo', 'foo', 'foo'])
  })

  it('空查询、只有空白的查询、空文本都给空结果', () => {
    expect(matchOffsets(['hello'], '')).toEqual([])
    expect(matchOffsets(['hello'], '   ')).toEqual([])
    expect(matchOffsets(['', 'hello'], 'hello')).toEqual([{ node: 1, start: 0, end: 5 }])
  })
})
