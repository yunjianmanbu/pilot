/**
 * 模型上的增量修改：变更集（change set）与模型 diff。
 *
 * 为什么要有这一层：CDM 是权威事实源，人和 Agent 改文档都是「对模型下变更」，
 * 而不是重新生成整棵树。把「第 3 节的标题改成 X」表达成一条 `update`，未被
 * 触碰的块保持原对象、原内容，版式不会漂移。变更集也是模型 diff 的输出格式，
 * 于是「比较两份模型」和「把 A 改成 B」用同一种语言。
 *
 * 寻址只用块 id：导入器已经给每个块打了稳定 id（`doc-import-docx.ts` 的
 * `nextId`），Markdown 导入器同样会打；没有 id 的旧数据先用 `assignBlockIds`
 * 补一份确定性的 id。`update` / `remove` 能寻址整棵树里的块：先找顶层块，
 * 找不到再下钻到列表项里的子块（`list.items[].blocks`）与幻灯片里的块
 * （`slide.blocks`，层级同 `walkBlocks`）。`insert` / `move` 只作用于顶层块数组：
 * 嵌套内容的位置由所属顶层块决定，往嵌套里插删属于替换父块（整块 `update`）。
 * 表格单元格不是块节点，没有 id，同样随所属表格整体 `update`。
 *
 * 纯数据 + 纯函数：不碰 DOM、不碰磁盘，主进程、渲染进程与 node 测试共用。
 */

import { DocModelError, validateDocument, type DocBlockNode, type DocDocument } from './doc-model'

/**
 * 一条变更。`insert.at` 与 `move.at` 都是「顶层块数组里的下标」：
 * - `insert`：插到当前数组的第 `at` 个位置（`0` = 最前，`blocks.length` = 最后）；
 * - `move`：把该块挪到**结果数组**的第 `at` 个位置（长度按移除前的数组算）。
 *
 * 每条 `update` / `insert` 都必须带完整的新块；未触碰的字段由调用方自己保留。
 */
export type DocChange =
  | { op: 'insert'; at: number; block: DocBlockNode }
  | { op: 'update'; id: string; block: DocBlockNode }
  | { op: 'remove'; id: string }
  | { op: 'move'; id: string; at: number }

function cloneBlock(block: DocBlockNode): DocBlockNode {
  return JSON.parse(JSON.stringify(block)) as DocBlockNode
}

/** 顶层块里第一个用到的 `b<N>` 之外的编号；已有别的 id 也只管 `b<数字>` 这一族。 */
function idSequence(blocks: readonly DocBlockNode[]): number {
  let max = 0
  for (const block of blocks) {
    const id = blockId(block)
    if (!id || !/^b\d+$/.test(id)) continue
    max = Math.max(max, Number(id.slice(1)))
  }
  return max
}

function blockId(block: DocBlockNode): string | undefined {
  return typeof block.id === 'string' && block.id ? block.id : undefined
}

/**
 * 给缺 id 的顶层块补一份确定性 id（`b1`、`b2`…），已有 id 的块原样保留。
 *
 * 确定性指同一份模型两次调用得到同一份结果：按位置从前往后取下一个空号，
 * 不依赖时间或随机数，所以「导入一次 + 补 id」与「导入两次 + 补 id」结果可比。
 * 已经有 id 的块连引用都不换；没有缺 id 时直接返回原文档。
 */
export function assignBlockIds(doc: DocDocument): DocDocument {
  const used = new Set<string>()
  for (const block of doc.blocks) {
    const id = blockId(block)
    if (id) used.add(id)
  }
  let seq = idSequence(doc.blocks)
  let changed = false
  const blocks = doc.blocks.map((block) => {
    if (blockId(block)) return block
    let id: string
    do {
      seq += 1
      id = `b${seq}`
    } while (used.has(id))
    used.add(id)
    changed = true
    return { ...block, id } as DocBlockNode
  })
  return changed ? { ...doc, blocks } : doc
}

function findIndexById(blocks: readonly DocBlockNode[], id: string): number {
  return blocks.findIndex((block) => blockId(block) === id)
}

/**
 * 在嵌套块里找 id 并替换（`replacement = null` 表示删除），返回新的顶层块数组。
 *
 * 能下钻的两处与 `walkBlocks` 的嵌套层级一致：列表项里的子块与幻灯片里的块。
 * 没被改到的分支原样复用同一个对象，只有「被改块 → 顶层」这条路径是新对象；
 * id 不在嵌套内容里时返回 null，由调用方决定怎么报错。
 */
function replaceNestedBlock(
  blocks: readonly DocBlockNode[],
  id: string,
  replacement: DocBlockNode | null,
): DocBlockNode[] | null {
  let found = false
  function walkList(list: readonly DocBlockNode[]): readonly DocBlockNode[] {
    let changed = false
    const out: Array<DocBlockNode | null> = list.map((block) => {
      if (!found && blockId(block) === id) {
        found = true
        changed = true
        return replacement
      }
      const next = walkBlock(block)
      if (next !== block) changed = true
      return next
    })
    if (!changed) return list
    return out.filter((block): block is DocBlockNode => block !== null)
  }
  function walkBlock(block: DocBlockNode): DocBlockNode {
    if (block.type === 'list') {
      let changed = false
      const items = block.items.map((item) => {
        const next = walkList(item.blocks)
        if (next === item.blocks) return item
        changed = true
        return { ...item, blocks: next as DocBlockNode[] }
      })
      return changed ? { ...block, items } : block
    }
    if (block.type === 'slide') {
      const next = walkList(block.blocks)
      return next === block.blocks ? block : { ...block, blocks: next as DocBlockNode[] }
    }
    return block
  }
  const result = walkList(blocks)
  return found ? (result as DocBlockNode[]) : null
}

function asIndex(value: unknown, max: number, from: number, op: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < from || value > max) {
    throw new DocModelError(`${op} 的 at 必须是 ${from}–${max} 之间的整数，实际是 ${String(value)}`, [])
  }
  return value
}

/**
 * 在一个块上重放整份变更集，返回新模型。
 *
 * 三条约定，调用方（Agent 或编辑层）照着用就能拿到确定的反馈：
 * 1. 不改入参：`doc` 与 `changes` 都不动，没被改到的块与新文档共用同一个对象
 *    （嵌套块被改时，只有它到顶层的那条路径是新对象）；
 * 2. 出错就整份拒绝：未知 id、乱序下标、重复 id 都在这里抛 `DocModelError`，
 *    附带是哪一条变更；不会留下改了一半的模型；
 * 3. 结果一定过 `validateDocument`：变更集不能把坏数据写进模型。
 */
export function applyChanges(
  doc: DocDocument,
  changes: readonly DocChange[],
): { document: DocDocument; applied: DocChange[] } {
  let blocks = [...doc.blocks]
  const applied: DocChange[] = []
  for (const [index, change] of changes.entries()) {
    const where = `第 ${index + 1} 条变更（${change.op}）`
    switch (change.op) {
      case 'insert': {
        const block = cloneBlock(change.block)
        const id = blockId(block)
        if (!id) throw new DocModelError(`${where}：新块必须带 id`, [])
        if (findIndexById(blocks, id) !== -1) throw new DocModelError(`${where}：块 id「${id}」已存在`, [])
        const at = asIndex(change.at, blocks.length, 0, where)
        blocks = [...blocks.slice(0, at), block, ...blocks.slice(at)]
        applied.push({ op: 'insert', at, block })
        break
      }
      case 'update': {
        const at = findIndexById(blocks, change.id)
        // id 以被改的块为准：变更集换不掉地址，否则后续变更会找不到它
        const block = { ...cloneBlock(change.block), id: change.id } as DocBlockNode
        if (at !== -1) {
          blocks = [...blocks.slice(0, at), block, ...blocks.slice(at + 1)]
        } else {
          const nested = replaceNestedBlock(blocks, change.id, block)
          if (!nested) throw new DocModelError(`${where}：找不到块 id「${change.id}」`, [])
          blocks = nested
        }
        applied.push({ op: 'update', id: change.id, block })
        break
      }
      case 'remove': {
        const at = findIndexById(blocks, change.id)
        if (at !== -1) {
          blocks = [...blocks.slice(0, at), ...blocks.slice(at + 1)]
        } else {
          const nested = replaceNestedBlock(blocks, change.id, null)
          if (!nested) throw new DocModelError(`${where}：找不到块 id「${change.id}」`, [])
          blocks = nested
        }
        applied.push({ op: 'remove', id: change.id })
        break
      }
      case 'move': {
        const from = findIndexById(blocks, change.id)
        if (from === -1) throw new DocModelError(`${where}：找不到块 id「${change.id}」`, [])
        const at = asIndex(change.at, blocks.length - 1, 0, where)
        const rest = [...blocks.slice(0, from), ...blocks.slice(from + 1)]
        blocks = [...rest.slice(0, at), blocks[from] as DocBlockNode, ...rest.slice(at)]
        applied.push({ op: 'move', id: change.id, at })
        break
      }
      default:
        throw new DocModelError(`${where}：不支持的变更类型`, [])
    }
  }
  const document: DocDocument = { ...doc, blocks }
  const problems = validateDocument(document)
  if (problems.length > 0) {
    throw new DocModelError(`变更集让模型变成不合法的数据（${problems.length} 项）：${problems.slice(0, 3).join('；')}`, problems)
  }
  return { document, applied }
}

/** 两个值深比较；只用于块内容，键顺序不同不算不同。 */
function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => sameValue(item, b[index]))
  }
  const left = a as Record<string, unknown>
  const right = b as Record<string, unknown>
  const keys = new Set([...Object.keys(left), ...Object.keys(right)])
  for (const key of keys) {
    if (left[key] === undefined && right[key] === undefined) continue
    if (!sameValue(left[key], right[key])) return false
  }
  return true
}

function sameBlock(a: DocBlockNode | undefined, b: DocBlockNode | undefined): boolean {
  return a !== undefined && b !== undefined && sameValue(a, b)
}

/**
 * 两份模型之间的最小变更集：按块 id 对齐，先删、再挪、再插、最后改内容。
 *
 * 用途有两个：把「B 相对 A 改了什么」讲清楚（版本差异、审阅），以及把变更集
 * 真正重放一遍——测试断言 `applyChanges(A, diffDocuments(A, B))` 得到的块与 B
 * 逐块相同。`at` 下标以结果数组为准，所以顺序是「逐位置对齐」而不是「先全删后全插」。
 */
export function diffDocuments(before: DocDocument, after: DocDocument): DocChange[] {
  const source = assignBlockIds(before)
  const target = assignBlockIds(after)
  const current = [...source.blocks]
  const changes: DocChange[] = []

  const targetIds = new Set(target.blocks.map((block) => blockId(block) as string))
  for (let index = current.length - 1; index >= 0; index -= 1) {
    const id = blockId(current[index] as DocBlockNode) as string
    if (targetIds.has(id)) continue
    changes.push({ op: 'remove', id })
    current.splice(index, 1)
  }

  for (const [at, wanted] of target.blocks.entries()) {
    const id = blockId(wanted) as string
    const found = current.findIndex((block) => blockId(block) === id)
    if (found === -1) {
      changes.push({ op: 'insert', at, block: wanted })
      current.splice(at, 0, wanted)
      continue
    }
    if (found !== at) {
      changes.push({ op: 'move', id, at })
      const [moved] = current.splice(found, 1)
      current.splice(at, 0, moved as DocBlockNode)
    }
    if (!sameBlock(current[at], wanted)) {
      changes.push({ op: 'update', id, block: wanted })
      current[at] = wanted
    }
  }
  return changes
}
