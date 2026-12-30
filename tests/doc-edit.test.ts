import { describe, expect, it } from 'vitest'
import { DocModelError, createDocument, type DocBlockNode, type DocDocument } from '../src/shared/doc-model'
import { applyChanges, assignBlockIds, diffDocuments } from '../src/shared/doc-edit'

function para(text: string, id?: string): DocBlockNode {
  return { ...(id ? { id } : {}), type: 'paragraph', runs: [{ type: 'text', text }] }
}

function heading(text: string, id?: string, level: 1 | 2 | 3 = 2): DocBlockNode {
  return { ...(id ? { id } : {}), type: 'heading', level, runs: [{ type: 'text', text }] }
}

function doc(blocks: DocBlockNode[]): DocDocument {
  return { ...createDocument({ format: 'model' }, '变更集测试'), blocks }
}

function ids(document: DocDocument): Array<string | undefined> {
  return document.blocks.map((block) => block.id)
}

function texts(document: DocDocument): string[] {
  return document.blocks.map((block) => {
    if (block.type === 'paragraph' || block.type === 'heading') {
      return block.runs.map((run) => (run.type === 'text' ? run.text : '')).join('')
    }
    return block.type
  })
}

describe('给顶层块补 id', () => {
  it('缺 id 的块补 b1、b2…，已有 id 的块连引用都不换，两次调用结果一致', () => {
    const before = doc([para('甲', 'p1'), para('乙'), para('丙')])
    const once = assignBlockIds(before)

    expect(ids(once)).toEqual(['p1', 'b1', 'b2'])
    expect(once.blocks[0]).toBe(before.blocks[0])
    expect(assignBlockIds(before)).toEqual(once)
  })

  it('没有缺 id 的块时原样返回同一个对象', () => {
    const before = doc([para('甲', 'p1'), para('乙', 'p2')])
    expect(assignBlockIds(before)).toBe(before)
  })
})

describe('重放变更集', () => {
  it('update 只换被点的那个块，其余块保持同一个对象，入参文档不被改', () => {
    const before = doc([para('甲', 'p1'), para('乙', 'p2'), para('丙', 'p3')])
    const snapshot = JSON.stringify(before)

    const { document: after, applied } = applyChanges(before, [
      { op: 'update', id: 'p2', block: para('乙（改）', 'p2') },
    ])

    expect(texts(after)).toEqual(['甲', '乙（改）', '丙'])
    expect(after.blocks[0]).toBe(before.blocks[0])
    expect(after.blocks[2]).toBe(before.blocks[2])
    expect(after.blocks[1]).not.toBe(before.blocks[1])
    expect(JSON.stringify(before)).toBe(snapshot)
    expect(applied).toHaveLength(1)
  })

  it('update 不能改地址：新块写了别的 id 也按被改的 id 落回去', () => {
    const before = doc([para('甲', 'p1')])
    const { document: after } = applyChanges(before, [{ op: 'update', id: 'p1', block: para('甲（改）', '别的id') }])
    expect(ids(after)).toEqual(['p1'])
  })

  it('insert、remove、move 按顺序生效，下标指的是当前数组里的位置', () => {
    const before = doc([para('一', 'p1'), para('二', 'p2'), para('三', 'p3')])
    const { document: after } = applyChanges(before, [
      { op: 'insert', at: 0, block: para('新', 'p0') },
      { op: 'remove', id: 'p3' },
      { op: 'move', id: 'p2', at: 0 },
    ])
    expect(ids(after)).toEqual(['p2', 'p0', 'p1'])
    expect(texts(after)).toEqual(['二', '新', '一'])
  })

  it('未知 id、重复 id、越界下标都整份拒绝，不留改了一半的模型', () => {
    const before = doc([para('甲', 'p1')])
    expect(() => applyChanges(before, [{ op: 'update', id: '没有', block: para('x', '没有') }])).toThrow(DocModelError)
    expect(() => applyChanges(before, [{ op: 'remove', id: '没有' }])).toThrow(/找不到块 id/)
    expect(() => applyChanges(before, [{ op: 'insert', at: 0, block: para('重复', 'p1') }])).toThrow(/已存在/)
    expect(() => applyChanges(before, [{ op: 'insert', at: 5, block: para('越界', 'p9') }])).toThrow(/at 必须是/)
    expect(() => applyChanges(before, [{ op: 'move', id: 'p1', at: 9 }])).toThrow(/at 必须是/)
    expect(() => applyChanges(before, [{ op: 'insert', at: 0, block: para('没 id') }])).toThrow(/必须带 id/)
  })

  it('变更集不能让模型变成不合法数据：标题级别超范围直接抛出', () => {
    const before = doc([para('甲', 'p1')])
    const bad = { id: 'h1', type: 'heading', level: 9, runs: [{ type: 'text', text: '坏标题' }] } as unknown as DocBlockNode
    expect(() => applyChanges(before, [{ op: 'insert', at: 0, block: bad }])).toThrow(DocModelError)
  })
})

describe('嵌套块寻址', () => {
  function listDoc(): DocDocument {
    return doc([
      {
        id: 'l1',
        type: 'list',
        ordered: false,
        items: [
          { id: 'li1', blocks: [para('第一项', 'p1')] },
          { id: 'li2', blocks: [para('第二项', 'p2')] },
        ],
      },
      para('顶部段落', 'top'),
    ])
  }

  it('update 能改到列表项里的子块，列表里其他项与顶层其他块保持同一个对象', () => {
    const before = listDoc()
    const { document: after, applied } = applyChanges(before, [
      { op: 'update', id: 'p1', block: para('第一项（改）', 'p1') },
    ])

    const list = after.blocks[0]
    if (!list || list.type !== 'list') throw new Error('第一个块应该是列表')
    expect(list.items[0]?.blocks[0]).toMatchObject({ runs: [{ type: 'text', text: '第一项（改）' }] })
    // 同一列表里没改的项、顶层没改的块都还是原对象
    expect(list.items[1]).toBe((before.blocks[0] as typeof list).items[1])
    expect(after.blocks[1]).toBe(before.blocks[1])
    expect(applied).toEqual([{ op: 'update', id: 'p1', block: expect.anything() }])
  })

  it('remove 能删掉列表项里的子块，也能改到嵌套列表与幻灯片里的块', () => {
    const before = listDoc()
    const removed = applyChanges(before, [{ op: 'remove', id: 'p2' }]).document
    const list = removed.blocks[0]
    if (!list || list.type !== 'list') throw new Error('第一个块应该是列表')
    expect(list.items[1]?.blocks).toEqual([])
    expect(list.items[0]?.blocks).toHaveLength(1)
    // 删完仍是合法模型
    expect(removed.blocks[1]).toBe(before.blocks[1])

    const deck = doc([
      {
        id: 'sl1',
        type: 'slide',
        title: [{ type: 'text', text: '第一页' }],
        blocks: [para('页内正文', 'sp1')],
      },
      para('备注段', 'top'),
    ])
    const edited = applyChanges(deck, [
      { op: 'update', id: 'sp1', block: para('页内正文（改）', 'sp1') },
    ]).document
    const slide = edited.blocks[0]
    if (!slide || slide.type !== 'slide') throw new Error('第一个块应该是幻灯片')
    expect(slide.blocks[0]).toMatchObject({ runs: [{ type: 'text', text: '页内正文（改）' }] })
    expect(slide.id).toBe('sl1')
    expect(edited.blocks[1]).toBe(deck.blocks[1])
  })

  it('insert / move 仍只认顶层下标；嵌套里不存在的 id 同样整份拒绝', () => {
    const before = listDoc()
    expect(() => applyChanges(before, [{ op: 'update', id: '没有这个', block: para('x', '没有这个') }])).toThrow(DocModelError)
    expect(() => applyChanges(before, [{ op: 'remove', id: '没有这个' }])).toThrow(/找不到块 id/)
    // 顶层下标照旧生效
    const moved = applyChanges(before, [{ op: 'move', id: 'top', at: 0 }]).document
    expect(moved.blocks[0]?.id).toBe('top')
  })
})

describe('模型 diff', () => {
  it('删一块、改一块、末尾插一块：重放 diff 得到的模型与目标逐块相同', () => {
    const before = assignBlockIds(doc([para('一'), para('二'), para('三')]))
    const [b1, , b3] = before.blocks as [DocBlockNode, DocBlockNode, DocBlockNode]
    const after = doc([
      { ...b1, runs: [{ type: 'text', text: '一（改）' }] } as DocBlockNode,
      b3,
      para('新块', 'n1'),
    ])

    const changes = diffDocuments(before, after)
    expect(changes.map((change) => change.op)).toEqual(['remove', 'update', 'insert'])
    expect(changes.find((change) => change.op === 'update' && change.id === 'b1')).toBeDefined()

    const { document: replayed } = applyChanges(before, changes)
    expect(replayed.blocks).toEqual(assignBlockIds(after).blocks)
  })

  it('只调顺序时 diff 只给 move，没有 update', () => {
    const before = assignBlockIds(doc([para('一'), para('二'), para('三')]))
    const [b1, b2, b3] = before.blocks as [DocBlockNode, DocBlockNode, DocBlockNode]
    const after = doc([b3, b1, b2])

    const changes = diffDocuments(before, after)
    expect(changes.every((change) => change.op === 'move')).toBe(true)
    const { document: replayed } = applyChanges(before, changes)
    expect(ids(replayed)).toEqual(ids(after))
  })

  it('两份相同的模型 diff 为空；heading 换成 paragraph 记成 update', () => {
    const before = doc([heading('标题', 'h1'), para('正文', 'p1')])
    expect(diffDocuments(before, before)).toEqual([])

    const after = doc([para('标题', 'h1'), para('正文', 'p1')])
    const changes = diffDocuments(before, after)
    expect(changes).toHaveLength(1)
    expect(changes[0]).toMatchObject({ op: 'update', id: 'h1' })
    const { document: replayed } = applyChanges(before, changes)
    expect(replayed.blocks[0]?.type).toBe('paragraph')
    expect(replayed.blocks[1]).toBe(before.blocks[1])
  })
})
