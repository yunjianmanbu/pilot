import assert from 'node:assert/strict'
import { test } from 'node:test'
import { replayEvents } from '../src/replay.js'
import { auditEvents } from '../src/audit.js'
import { rebuildFromSnapshot, restoreSnapshot, takeSnapshot } from '../src/snapshot.js'
import { reconcileStock, verifyReplay } from '../src/reconcile.js'

const at = '2026-01-01T00:00:00.000Z'
const ev = (seq, type, payload) => ({ seq, type, at, payload })
const voucher = (id, entries) => ev(0, 'entry.posted', { voucher: { id, entries } })

test('replayEvents：空批次返回空状态与固定 counts 键', () => {
  const out = replayEvents([])
  assert.deepEqual(out.orders, [])
  assert.deepEqual(out.journal, [])
  assert.deepEqual(out.stock, {})
  assert.deepEqual(out.counts, {
    'order.placed': 0,
    'stock.taken': 0,
    'stock.restored': 0,
    'entry.posted': 0,
  })
  assert.equal(out.applied, 0)
  assert.deepEqual(out.skipped, [])
  assert.throws(() => replayEvents(null), RangeError)
})

test('replayEvents：出库入库按顺序累计', () => {
  const out = replayEvents(
    [
      ev(1, 'stock.taken', { sku: 'apple', qty: 2 }),
      ev(2, 'stock.restored', { sku: 'apple', qty: 3 }),
      ev(3, 'stock.taken', { sku: 'cable', qty: 1 }),
    ],
    { stock: { apple: 20 } },
  )
  assert.deepEqual(out.stock, { apple: 21 })
  assert.deepEqual(out.skipped, [{ seq: 3, reason: 'insufficient stock' }])
  assert.equal(out.applied, 2)
})

test('replayEvents：初始库存参与判定，不足只跳该条', () => {
  const out = replayEvents(
    [
      ev(1, 'stock.taken', { sku: 'apple', qty: 30 }),
      ev(2, 'stock.taken', { sku: 'apple', qty: 5 }),
      ev(3, 'stock.restored', { sku: 'pear', qty: 4 }),
    ],
    { stock: { apple: 20 } },
  )
  assert.equal(out.stock.apple, 15)
  assert.equal(out.stock.pear, 4)
  assert.equal(out.applied, 2)
  assert.deepEqual(out.skipped, [{ seq: 1, reason: 'insufficient stock' }])
  assert.deepEqual(out.counts, {
    'order.placed': 0,
    'stock.taken': 1,
    'stock.restored': 1,
    'entry.posted': 0,
  })
})

test('replayEvents：坏数量与未知类型都只跳过', () => {
  const out = replayEvents(
    [
      ev(1, 'stock.taken', { sku: 'apple', qty: 0 }),
      ev(2, 'stock.taken', { sku: '', qty: 1 }),
      ev(3, 'order.refunded', { orderId: 'o1' }),
      ev(4, 'stock.restored', { sku: 'apple', qty: 2 }),
    ],
    { stock: { apple: 1 } },
  )
  assert.deepEqual(out.stock, { apple: 3 })
  assert.equal(out.applied, 1)
  assert.deepEqual(out.skipped.map((item) => item.reason), [
    'invalid qty',
    'invalid qty',
    'unknown type',
  ])
})

test('replayEvents：订单按出现顺序且不重复', () => {
  const order = { id: 'o1', lines: [{ sku: 'apple', qty: 2, cents: 120 }] }
  const out = replayEvents([
    ev(1, 'order.placed', { order }),
    ev(2, 'order.placed', { order: { ...order } }),
    ev(3, 'order.placed', { order: { id: 'o2', lines: [{ sku: 'cable', qty: 1, cents: 999 }] } }),
  ])
  assert.deepEqual(out.orders.map((item) => item.id), ['o1', 'o2'])
  assert.equal(out.applied, 2)
  assert.deepEqual(out.skipped, [{ seq: 2, reason: 'duplicate order' }])
})

test('replayEvents：订单结构非法被跳过', () => {
  const out = replayEvents([
    ev(1, 'order.placed', {}),
    ev(2, 'order.placed', { order: { id: '', lines: [] } }),
    ev(3, 'order.placed', { order: { id: 'o3', lines: [] } }),
    ev(4, 'order.placed', { order: { id: 'o4', lines: [{ sku: 'a', qty: 1 }] } }),
  ])
  assert.deepEqual(out.orders.map((item) => item.id), ['o4'])
  assert.equal(out.skipped.length, 3)
  assert.ok(out.skipped.every((item) => item.reason === 'invalid order'))
})

test('replayEvents：凭证借贷平衡校验', () => {
  const out = replayEvents([
    ev(1, 'entry.posted', { voucher: { id: 'v1', entries: [{ account: 'receivable', cents: 500 }, { account: 'revenue', cents: -500 }] } }),
    ev(2, 'entry.posted', { voucher: { id: 'v2', entries: [{ account: 'receivable', cents: 500 }, { account: 'revenue', cents: -400 }] } }),
    ev(3, 'entry.posted', { voucher: { id: '', entries: [{ account: 'cash', cents: 1 }] } }),
    ev(4, 'entry.posted', { voucher: { id: 'v4', entries: [] } }),
    ev(5, 'entry.posted', { voucher: { id: 'v5', entries: [{ account: 'cash', cents: 1.5 }] } }),
  ])
  assert.equal(out.journal.length, 1)
  assert.deepEqual(out.journal[0], {
    id: 'v1',
    entries: [
      { account: 'receivable', cents: 500 },
      { account: 'revenue', cents: -500 },
    ],
    debit: 500,
    credit: 500,
  })
  assert.deepEqual(out.skipped.map((item) => item.reason), [
    'unbalanced voucher',
    'invalid voucher',
    'unbalanced voucher',
    'unbalanced voucher',
  ])
})

test('replayEvents：不改动入参且返回的是拷贝', () => {
  const stock = { apple: 5 }
  const order = { id: 'o1', lines: [{ sku: 'apple', qty: 1, cents: 120 }] }
  const events = [ev(1, 'order.placed', { order }), ev(2, 'stock.taken', { sku: 'apple', qty: 2 })]
  const out = replayEvents(events, { stock })
  assert.deepEqual(stock, { apple: 5 })
  out.orders[0].lines[0].qty = 99
  out.stock.apple = 99
  assert.equal(events[0].payload.order.lines[0].qty, 1)
  assert.deepEqual(replayEvents(events, { stock }).stock, { apple: 3 })
})

test('replayEvents：同一批重放两次结果一致', () => {
  const events = [
    ev(1, 'order.placed', { order: { id: 'o1', lines: [{ sku: 'apple', qty: 2, cents: 120 }] } }),
    ev(2, 'stock.taken', { sku: 'apple', qty: 2 }),
  ]
  const first = replayEvents(events, { stock: { apple: 10 } })
  const second = replayEvents(events, { stock: { apple: 10 } })
  assert.deepEqual(first.stock, second.stock)
  assert.equal(first.journal.length, second.journal.length)
  assert.equal(first.applied, second.applied)
  assert.equal(first.stock.apple, 8)
})

test('replayEvents：从快照接续，counts 只统计本批', () => {
  const snapshot = {
    stock: { apple: 10 },
    orders: [{ id: 'o0', lines: [{ sku: 'apple', qty: 1, cents: 120 }] }],
    journal: [{ id: 'v0', entries: [], debit: 0, credit: 0 }],
  }
  const out = replayEvents([ev(9, 'stock.taken', { sku: 'apple', qty: 4 })], { snapshot })
  assert.deepEqual(out.orders.map((item) => item.id), ['o0'])
  assert.equal(out.journal.length, 1)
  assert.equal(out.stock.apple, 6)
  assert.equal(out.applied, 1)
  assert.equal(out.counts['stock.taken'], 1)
  assert.equal(out.counts['order.placed'], 0)
})

test('auditEvents：重复、缺口、乱序', () => {
  const report = auditEvents([
    ev(1, 'stock.taken', { sku: 'a', qty: 1 }),
    ev(2, 'stock.taken', { sku: 'a', qty: 1 }),
    ev(2, 'stock.taken', { sku: 'a', qty: 1 }),
    ev(5, 'stock.taken', { sku: 'a', qty: 1 }),
  ])
  assert.equal(report.total, 4)
  assert.deepEqual(report.duplicates, [2])
  assert.deepEqual(report.gaps, [3, 4])
  assert.equal(report.outOfOrder, true)
  assert.equal(report.lastSeq, 5)
})

test('auditEvents：缺口最多报 10 个', () => {
  const report = auditEvents([ev(1, 'stock.taken', { sku: 'a', qty: 1 }), ev(30, 'stock.taken', { sku: 'a', qty: 1 })])
  assert.equal(report.gaps.length, 10)
  assert.equal(report.gaps[0], 2)
  assert.equal(report.gaps[9], 11)
})

test('auditEvents：未知类型去重与坏 seq', () => {
  const report = auditEvents([
    ev(1, 'order.refunded', {}),
    ev(2, 'order.refunded', {}),
    { seq: 'x', type: 'stock.taken', at, payload: { sku: 'a', qty: 1 } },
    ev(4, 'stock.taken', { sku: 'a', qty: 1 }),
  ])
  assert.deepEqual(report.unknownTypes, ['order.refunded', '<bad seq>'])
  assert.equal(report.total, 4)
  // 有效 seq 为 1、2、4（坏 seq 那条不参与），缺口是 3。
  assert.deepEqual(report.gaps, [3])
  assert.equal(report.outOfOrder, false)
})

test('auditEvents：空数组', () => {
  const report = auditEvents([])
  assert.deepEqual(report, {
    total: 0,
    duplicates: [],
    gaps: [],
    unknownTypes: [],
    outOfOrder: false,
    lastSeq: 0,
  })
  assert.throws(() => auditEvents('x'), RangeError)
})

test('快照：深拷贝与版本校验', () => {
  const state = {
    stock: { apple: 5 },
    orders: [{ id: 'o1', lines: [] }],
    journal: [{ id: 'v1', entries: [{ account: 'cash', cents: 1 }] }],
  }
  const snapshot = takeSnapshot(state)
  assert.equal(snapshot.version, 1)
  snapshot.stock.apple = 99
  snapshot.orders[0].id = 'zzz'
  snapshot.journal[0].entries[0].cents = 88
  assert.equal(state.stock.apple, 5)
  assert.equal(state.orders[0].id, 'o1')
  assert.equal(state.journal[0].entries[0].cents, 1)
  const restored = restoreSnapshot(takeSnapshot(state))
  assert.deepEqual(restored.stock, { apple: 5 })
  assert.equal(restored.orders[0].id, 'o1')
  assert.throws(() => restoreSnapshot(null), RangeError)
  assert.throws(() => restoreSnapshot({ ...takeSnapshot(state), version: 2 }), RangeError)
  assert.throws(() => takeSnapshot({ stock: {} }), RangeError)
})

test('rebuildFromSnapshot：快照 + 增量事件', () => {
  const base = replayEvents(
    [
      ev(1, 'order.placed', { order: { id: 'o1', lines: [{ sku: 'apple', qty: 2, cents: 120 }] } }),
      ev(2, 'stock.taken', { sku: 'apple', qty: 2 }),
    ],
    { stock: { apple: 10 } },
  )
  const snapshot = takeSnapshot(base)
  const out = rebuildFromSnapshot({
    snapshot,
    events: [
      ev(3, 'stock.restored', { sku: 'apple', qty: 4 }),
      ev(4, 'stock.taken', { sku: 'apple', qty: 99 }),
    ],
  })
  assert.equal(out.stock.apple, 12)
  assert.equal(out.orders.length, 1)
  assert.equal(out.applied, 1)
  assert.deepEqual(out.skipped, [{ seq: 4, reason: 'insufficient stock' }])
})

test('reconcileStock：净额一致与不一致', () => {
  const events = [
    ev(1, 'stock.restored', { sku: 'apple', qty: 5 }),
    ev(2, 'stock.taken', { sku: 'apple', qty: 2 }),
    ev(3, 'stock.taken', { sku: 'apple', qty: 0 }),
  ]
  const good = reconcileStock({ events, state: { stock: { apple: 3 } } })
  assert.equal(good.balanced, true)
  assert.equal(good.expected.apple, 3)
  assert.deepEqual(good.differences, [])
  const bad = reconcileStock({ events, state: { stock: { apple: 4 } } })
  assert.equal(bad.balanced, false)
  assert.deepEqual(bad.differences, [{ sku: 'apple', expected: 3, actual: 4 }])
})

test('reconcileStock：多出来的键与零值都处理正确', () => {
  const events = [ev(1, 'stock.taken', { sku: 'apple', qty: 2 })]
  const extra = reconcileStock({ events, state: { stock: { apple: -2, pear: 5 } } })
  assert.equal(extra.balanced, false)
  assert.deepEqual(extra.differences, [{ sku: 'pear', expected: 0, actual: 5 }])
  const zero = reconcileStock({ events, state: { stock: { apple: -2, pear: 0 } } })
  assert.equal(zero.balanced, true)
  assert.deepEqual(zero.differences, [])
})

test('verifyReplay：问题清单', () => {
  const events = [ev(1, 'stock.restored', { sku: 'apple', qty: 2 })]
  assert.deepEqual(verifyReplay({ events, state: { stock: { apple: 2 } } }), { ok: true, problems: [] })
  const bad = verifyReplay({ events, state: { stock: { apple: 5 } } })
  assert.equal(bad.ok, false)
  assert.deepEqual(bad.problems, ['apple'])
})

test('端到端：重放 → 快照 → 重建 → 核对', () => {
  const events = [
    ev(1, 'order.placed', { order: { id: 'o1', lines: [{ sku: 'apple', qty: 3, cents: 120 }] } }),
    ev(2, 'stock.taken', { sku: 'apple', qty: 3 }),
    ev(3, 'entry.posted', { voucher: { id: 'v1', entries: [{ account: 'receivable', cents: 360 }, { account: 'revenue', cents: -360 }] } }),
  ]
  const state = replayEvents(events, { stock: { apple: 10 } })
  const snapshot = takeSnapshot(state)
  const rebuilt = rebuildFromSnapshot({ snapshot, events: [ev(4, 'stock.restored', { sku: 'apple', qty: 1 })] })
  assert.equal(rebuilt.stock.apple, 8)
  assert.equal(rebuilt.journal.length, 1)
  assert.equal(rebuilt.orders.length, 1)
  const check = reconcileStock({
    events: [ev(1, 'stock.restored', { sku: 'pear', qty: 4 })],
    state: { stock: { pear: 4 } },
  })
  assert.equal(check.balanced, true)
})
