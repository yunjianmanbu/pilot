import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createCatalog } from '../src/catalog.js'
import { createInventory } from '../src/inventory.js'
import { placeOrder } from '../src/order.js'
import { replay } from '../src/replay.js'
import { count } from '../src/events.js'

const items = [
  { sku: 'apple', name: '苹果', cents: 120, category: 'food', stock: 100 },
  { sku: 'cable', name: '数据线', cents: 999, category: 'general', stock: 50 },
]

function place(extra = {}) {
  return placeOrder({
    catalog: createCatalog(items),
    inventory: createInventory({ apple: 100, cable: 50 }),
    lines: [{ sku: 'apple', qty: 2 }, { sku: 'cable', qty: 12 }],
    region: 'cn',
    ...extra,
  })
}

test('本次追加四个事件，顺序为 stock.taken × 2、order.placed、entry.posted', () => {
  const events = place({ eventLog: [] }).events
  assert.equal(events.length, 4)
  assert.equal(count(events, 'stock.taken'), 2)
  assert.deepEqual(events.map((event) => event.type), [
    'stock.taken',
    'stock.taken',
    'order.placed',
    'entry.posted',
  ])
})

test('stock.taken 的 payload 带 orderId / sku / qty', () => {
  const result = place({ eventLog: [] })
  const taken = result.events.filter((event) => event.type === 'stock.taken')
  assert.deepEqual(taken.map((event) => event.payload.sku), ['apple', 'cable'])
  assert.deepEqual(taken.map((event) => event.payload.qty), [2, 12])
  for (const event of taken) assert.equal(event.payload.orderId, result.order.id)
})

test('order.placed 与 entry.posted 携带订单快照和凭证', () => {
  const result = place({ eventLog: [] })
  const placed = result.events.find((event) => event.type === 'order.placed')
  const posted = result.events.find((event) => event.type === 'entry.posted')
  assert.deepEqual(placed.payload.order, result.order)
  assert.equal(posted.payload.orderId, result.order.id)
  assert.deepEqual(posted.payload.voucher, result.order.voucher)
})

test('重放出的订单与下单结果深相等', () => {
  const result = place({ eventLog: [] })
  const out = replay(result.events)
  assert.equal(out.skipped, 0)
  assert.equal(out.orders.length, 1)
  assert.deepEqual(out.orders[0], result.order)
})

test('重放结果不与入参共享引用', () => {
  const result = place({ eventLog: [] })
  const out = replay(result.events)
  out.orders[0].totalCents = -1
  out.orders[0].lines[0].qty = 999
  assert.notEqual(result.order.totalCents, -1)
  assert.equal(result.order.lines[0].qty, 2)
})

test('历史日志累积：第二次下单的事件接在第一次之后', () => {
  const first = place({ eventLog: [] })
  const second = place({ eventLog: first.events })
  assert.equal(second.events.length, 8)
  const out = replay(second.events)
  assert.equal(out.orders.length, 2)
  assert.deepEqual(out.orders.map((order) => order.id), [first.order.id, second.order.id])
})

test('坏事件计入 skipped，好事件照常重建', () => {
  const result = place({ eventLog: [] })
  const broken = [
    null,
    42,
    { seq: 0, type: 'order.placed', payload: {} },
    { seq: 'x', type: 'order.placed', payload: {} },
    { seq: 7, type: 'nope', payload: {} },
    { seq: 8, type: 'order.placed' },
    { seq: 9, type: 'order.placed', payload: { order: { id: '', lines: [], grossCents: 0, discountCents: 0, taxCents: 0, totalCents: 0 } } },
    { seq: 10, type: 'order.placed', payload: { order: { id: 'oX', lines: [], grossCents: 0, discountCents: 0, taxCents: 0, totalCents: 'x' } } },
  ]
  const out = replay([...result.events, ...broken])
  assert.equal(out.skipped, 8)
  assert.equal(out.orders.length, 1)
  assert.deepEqual(out.orders[0], result.order)
})

test('非 order.placed 的事件不进入 orders 也不计入 skipped', () => {
  const result = place({ eventLog: [] })
  const out = replay(result.events.filter((event) => event.type !== 'order.placed'))
  assert.equal(out.orders.length, 0)
  assert.equal(out.skipped, 0)
  assert.equal(result.events.length > 0, true)
})

test('同一 order.id 多次出现：内容取最后一次，位置取首次', () => {
  const first = place({ eventLog: [] })
  const base = first.events.filter((event) => event.type === 'order.placed')[0]
  const later = { ...base, payload: { order: { ...base.payload.order, totalCents: 123456 } } }
  const other = { ...base, seq: base.seq + 1, payload: { order: { ...base.payload.order, id: 'oZ' } } }
  const out = replay([base, other, later])
  assert.deepEqual(out.orders.map((order) => order.id), [first.order.id, 'oZ'])
  assert.equal(out.orders[0].totalCents, 123456)
})

test('没传 eventLog 时行为不变且 events 为空数组', () => {
  const result = place()
  assert.deepEqual(result.events, [])
  assert.equal(result.order.totalCents, 13175)
  assert.equal(result.order.voucher.debit, 13175)
  assert.equal(result.journal.length, 1)
})

