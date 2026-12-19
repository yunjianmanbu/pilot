import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createInventory } from '../src/inventory.js'
import { createReserveBook, reserveStock } from '../src/reserve.js'
import { confirmShipment } from '../src/fulfill.js'
import { releaseStock, summarizeReserves } from '../src/release.js'
import { applyPlan, planReservation } from '../src/reserveplan.js'

const ORDER = {
  id: 'o1',
  lines: [
    { sku: 'apple', qty: 2, cents: 120 },
    { sku: 'cable', qty: 12, cents: 999 },
  ],
}

function setup() {
  return { inventory: createInventory({ apple: 20, cable: 30 }), book: createReserveBook() }
}

test('预留账：增删查与拷贝语义', () => {
  const book = createReserveBook()
  assert.deepEqual(book.list(), [])
  assert.equal(book.reservedQty('apple'), 0)
  book.add({ id: 'r1', orderId: 'o1', lines: [{ sku: 'apple', qty: 2 }], qty: 2 })
  assert.equal(book.reservedQty('apple'), 2)
  assert.equal(book.reservedQtyOf('o1', 'apple'), 2)
  assert.equal(book.reservedQtyOf('o2', 'apple'), 0)
  const rows = book.list()
  rows[0].qty = 99
  rows[0].lines[0].qty = 99
  assert.equal(book.reservedQty('apple'), 2)
  assert.equal(book.remove('r1').id, 'r1')
  assert.deepEqual(book.list(), [])
  assert.throws(() => book.remove('r1'), RangeError)
})

test('reserveStock：整单预留', () => {
  const { inventory, book } = setup()
  const out = reserveStock({ inventory, book, order: ORDER })
  assert.equal(out.book, book)
  assert.match(out.reservation.id, /^rsv\d+$/)
  assert.equal(out.reservation.orderId, 'o1')
  assert.equal(out.reservation.qty, 14)
  assert.deepEqual(out.reservation.lines, [
    { sku: 'apple', qty: 2 },
    { sku: 'cable', qty: 12 },
  ])
  assert.equal(book.reservedQty('apple'), 2)
  assert.equal(book.reservedQty('cable'), 12)
  // 预留不动物理库存
  assert.equal(inventory.level('apple'), 20)
  assert.equal(inventory.level('cable'), 30)
})

test('reserveStock：库存不足抛错且整单不记账', () => {
  const { inventory, book } = setup()
  inventory.take('cable', 25)
  assert.throws(() => reserveStock({ inventory, book, order: ORDER }), /insufficient stock/)
  assert.deepEqual(book.list(), [])
  assert.equal(book.reservedQty('apple'), 0)
})

test('reserveStock：多行里第二行不足时第一行也不留账', () => {
  const { inventory, book } = setup()
  inventory.take('cable', 25)
  assert.throws(
    () => reserveStock({ inventory, book, order: ORDER, lines: [{ sku: 'apple', qty: 2 }, { sku: 'cable', qty: 6 }] }),
    /insufficient stock/,
  )
  assert.deepEqual(book.list(), [])
})

test('reserveStock：非法行输入一律 RangeError', () => {
  const { inventory, book } = setup()
  assert.throws(() => reserveStock({ inventory, book, order: { id: 'o2', lines: [] } }), RangeError)
  assert.throws(() => reserveStock({ inventory, book, order: { lines: ORDER.lines } }), RangeError)
  assert.throws(() => reserveStock({ inventory, book, order: ORDER, lines: [] }), RangeError)
  assert.throws(() => reserveStock({ inventory, book, order: ORDER, lines: [{ sku: 'ghost', qty: 1 }] }), RangeError)
  assert.throws(() => reserveStock({ inventory, book, order: ORDER, lines: [{ sku: 'apple', qty: 0 }] }), RangeError)
  assert.throws(() => reserveStock({ inventory, book, order: ORDER, lines: [{ sku: 'apple', qty: 1.5 }] }), RangeError)
  assert.throws(
    () => reserveStock({ inventory, book, order: ORDER, lines: [{ sku: 'apple', qty: 1 }, { sku: 'apple', qty: 1 }] }),
    RangeError,
  )
  assert.deepEqual(book.list(), [])
})

test('reserveStock：同一订单累计预留不得超过订购量', () => {
  const { inventory, book } = setup()
  reserveStock({ inventory, book, order: ORDER, lines: [{ sku: 'apple', qty: 1 }] })
  reserveStock({ inventory, book, order: ORDER, lines: [{ sku: 'apple', qty: 1 }] })
  assert.equal(book.reservedQtyOf('o1', 'apple'), 2)
  assert.throws(
    () => reserveStock({ inventory, book, order: ORDER, lines: [{ sku: 'apple', qty: 1 }] }),
    /over reserved/,
  )
  assert.equal(book.reservedQtyOf('o1', 'apple'), 2)
})

test('reserveStock：可用量要减掉别的订单已预留的量', () => {
  const { inventory, book } = setup()
  const other = { id: 'o2', lines: [{ sku: 'cable', qty: 20, cents: 999 }] }
  reserveStock({ inventory, book, order: other })
  assert.equal(inventory.level('cable'), 30)
  assert.throws(() => reserveStock({ inventory, book, order: ORDER }), /insufficient stock/)
  assert.equal(book.reservedQtyOf('o1', 'cable'), 0)
})

test('confirmShipment：默认发完全部预留并扣库存', () => {
  const { inventory, book } = setup()
  reserveStock({ inventory, book, order: ORDER })
  const before = []
  const out = confirmShipment({ inventory, book, order: ORDER, shipments: before })
  assert.equal(out.shipment.qty, 14)
  assert.equal(out.shipment.orderId, 'o1')
  assert.equal(inventory.level('apple'), 18)
  assert.equal(inventory.level('cable'), 18)
  assert.deepEqual(book.list(), [])
  assert.equal(before.length, 0)
  assert.equal(out.shipments.length, 1)
  assert.equal(out.shipments[0], out.shipment)
})

test('confirmShipment：部分发货后剩余预留仍可继续发', () => {
  const { inventory, book } = setup()
  reserveStock({ inventory, book, order: ORDER })
  const first = confirmShipment({ inventory, book, order: ORDER, lines: [{ sku: 'apple', qty: 2 }] })
  assert.equal(first.shipment.qty, 2)
  assert.equal(inventory.level('apple'), 18)
  assert.equal(inventory.level('cable'), 30)
  assert.equal(book.reservedQty('apple'), 0)
  assert.equal(book.reservedQty('cable'), 12)
  assert.equal(book.list()[0].qty, 12)
  const second = confirmShipment({ inventory, book, order: ORDER, shipments: first.shipments })
  assert.equal(second.shipment.qty, 12)
  assert.equal(inventory.level('cable'), 18)
  assert.deepEqual(book.list(), [])
  assert.equal(second.shipments.length, 2)
  assert.equal(first.shipments.length, 1)
})

test('confirmShipment：超发抛错且库存与预留都不变', () => {
  const { inventory, book } = setup()
  reserveStock({ inventory, book, order: ORDER })
  assert.throws(
    () => confirmShipment({ inventory, book, order: ORDER, lines: [{ sku: 'cable', qty: 13 }] }),
    RangeError,
  )
  assert.equal(inventory.level('cable'), 30)
  assert.equal(book.reservedQty('cable'), 12)
})

test('confirmShipment：没有预留的行与非本单 sku 都拒绝', () => {
  const { inventory, book } = setup()
  reserveStock({ inventory, book, order: ORDER, lines: [{ sku: 'apple', qty: 2 }] })
  assert.throws(
    () => confirmShipment({ inventory, book, order: ORDER, lines: [{ sku: 'cable', qty: 1 }] }),
    RangeError,
  )
  assert.throws(
    () => confirmShipment({ inventory, book, order: ORDER, lines: [{ sku: 'ghost', qty: 1 }] }),
    RangeError,
  )
  assert.equal(inventory.level('cable'), 30)
  assert.equal(book.reservedQty('apple'), 2)
})

test('confirmShipment：发完再发同样拒绝', () => {
  const { inventory, book } = setup()
  reserveStock({ inventory, book, order: ORDER, lines: [{ sku: 'apple', qty: 2 }] })
  confirmShipment({ inventory, book, order: ORDER })
  assert.throws(
    () => confirmShipment({ inventory, book, order: ORDER, lines: [{ sku: 'apple', qty: 1 }] }),
    RangeError,
  )
  assert.equal(inventory.level('apple'), 18)
})

test('releaseStock：整单释放只改预留账', () => {
  const { inventory, book } = setup()
  reserveStock({ inventory, book, order: ORDER })
  const levelsBefore = inventory.levels()
  const out = releaseStock({ book, orderId: 'o1' })
  assert.deepEqual(out.released.lines, [
    { sku: 'apple', qty: 2 },
    { sku: 'cable', qty: 12 },
  ])
  assert.equal(out.released.qty, 14)
  assert.deepEqual(book.list(), [])
  assert.deepEqual(inventory.levels(), levelsBefore)
})

test('releaseStock：只释放指定 sku，其余保留', () => {
  const { inventory, book } = setup()
  reserveStock({ inventory, book, order: ORDER })
  const out = releaseStock({ book, orderId: 'o1', sku: 'cable' })
  assert.deepEqual(out.released.lines, [{ sku: 'cable', qty: 12 }])
  assert.equal(out.released.qty, 12)
  assert.equal(book.reservedQty('apple'), 2)
  assert.equal(book.reservedQty('cable'), 0)
  assert.equal(inventory.level('cable'), 30)
})

test('releaseStock：无预留时抛 RangeError', () => {
  const { book } = setup()
  assert.throws(() => releaseStock({ book, orderId: 'o9' }), RangeError)
  const { inventory } = setup()
  reserveStock({ inventory, book, order: ORDER, lines: [{ sku: 'apple', qty: 1 }] })
  assert.throws(() => releaseStock({ book, orderId: 'o1', sku: 'cable' }), RangeError)
  assert.equal(book.reservedQty('apple'), 1)
})

test('summarizeReserves：按订单汇总且键升序', () => {
  const { inventory, book } = setup()
  reserveStock({ inventory, book, order: ORDER })
  reserveStock({ inventory, book, order: { id: 'o2', lines: [{ sku: 'apple', qty: 3, cents: 120 }] } })
  reserveStock({ inventory, book, order: { id: 'o2', lines: [{ sku: 'cable', qty: 4, cents: 999 }] } })
  const summary = summarizeReserves(book)
  assert.equal(summary.orderCount, 2)
  assert.equal(summary.reservationCount, 3)
  assert.equal(summary.qty, 21)
  assert.deepEqual(Object.keys(summary.byOrder), ['o1', 'o2'])
  assert.deepEqual(summary.byOrder.o1, { reservationCount: 1, qty: 14 })
  assert.deepEqual(summary.byOrder.o2, { reservationCount: 2, qty: 7 })
})

test('planReservation：够与不够两种结果', () => {
  const { inventory, book } = setup()
  const okPlan = planReservation({ inventory, book, order: ORDER })
  assert.equal(okPlan.ok, true)
  assert.deepEqual(okPlan.shortages, [])
  assert.deepEqual(okPlan.lines, [
    { sku: 'apple', qty: 2 },
    { sku: 'cable', qty: 12 },
  ])
  reserveStock({ inventory, book, order: { id: 'o2', lines: [{ sku: 'cable', qty: 20, cents: 999 }] } })
  const badPlan = planReservation({ inventory, book, order: ORDER })
  assert.equal(badPlan.ok, false)
  assert.deepEqual(badPlan.shortages, [{ sku: 'cable', want: 12, available: 10 }])
})

test('applyPlan：不足时报错且不记账', () => {
  const { inventory, book } = setup()
  reserveStock({ inventory, book, order: { id: 'o2', lines: [{ sku: 'cable', qty: 20, cents: 999 }] } })
  const plan = planReservation({ inventory, book, order: ORDER })
  assert.throws(() => applyPlan({ inventory, book, plan, order: ORDER }), /insufficient stock/)
  assert.deepEqual(book.of('o1'), [])
})

test('applyPlan：足够时按计划记账', () => {
  const { inventory, book } = setup()
  const plan = planReservation({ inventory, book, order: ORDER })
  const out = applyPlan({ inventory, book, plan, order: ORDER })
  assert.equal(out.reservation.qty, 14)
  assert.equal(book.reservedQtyOf('o1', 'cable'), 12)
  assert.equal(book.list().length, 1)
})

test('端到端：预留 → 部分发货 → 释放剩余', () => {
  const { inventory, book } = setup()
  reserveStock({ inventory, book, order: ORDER })
  const shipped = confirmShipment({ inventory, book, order: ORDER, lines: [{ sku: 'cable', qty: 5 }] })
  assert.equal(shipped.shipment.qty, 5)
  assert.equal(inventory.level('cable'), 25)
  const released = releaseStock({ book, orderId: 'o1' })
  assert.equal(released.released.qty, 9)
  assert.deepEqual(book.list(), [])
  assert.equal(inventory.level('apple'), 20)
  assert.equal(inventory.level('cable'), 25)
})
