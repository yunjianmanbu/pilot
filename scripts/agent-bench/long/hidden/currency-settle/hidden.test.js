import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createCatalog } from '../src/catalog.js'
import { createInventory } from '../src/inventory.js'
import { placeOrder } from '../src/order.js'
import { allocateByLine, summarizeOrders } from '../src/report.js'
import { RATES_BP, toCny } from '../src/currency.js'
import { allocate } from '../src/allocate.js'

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

test('RATES_BP 与 toCny 换算到分', () => {
  assert.deepEqual(RATES_BP, { CNY: 10000, USD: 72000, JPY: 480 })
  assert.equal(toCny(13175, 'CNY'), 13175)
  assert.equal(toCny(13175, 'USD'), 94860)
  assert.equal(toCny(13175, 'JPY'), 632)
  assert.throws(() => toCny(100, 'EUR'), RangeError)
  assert.throws(() => toCny(1.5, 'CNY'), RangeError)
})

test('allocate 之和恒等于总额且按最大余数分配', () => {
  assert.deepEqual(allocate(1000, [1, 1, 1]), [334, 333, 333])
  assert.deepEqual(allocate(100, [1, 1, 1]), [34, 33, 33])
  assert.deepEqual(allocate(7, [1, 2, 4]), [1, 2, 4])
  assert.deepEqual(allocate(5, [1, 2]), [2, 3])
  assert.deepEqual(allocate(0, [3, 5]), [0, 0])
  for (const total of [1, 2, 97, 13175, 999999]) {
    for (const weights of [[1, 1], [3, 7], [1, 2, 3, 4], [0, 5], [240, 11988]]) {
      const shares = allocate(total, weights)
      assert.equal(shares.reduce((a, b) => a + b, 0), total)
      assert.equal(shares.length, weights.length)
    }
  }
})

test('allocate 拒绝非法输入', () => {
  assert.throws(() => allocate(-1, [1]), RangeError)
  assert.throws(() => allocate(1.5, [1]), RangeError)
  assert.throws(() => allocate(10, []), RangeError)
  assert.throws(() => allocate(10, [0, 0]), RangeError)
  assert.throws(() => allocate(10, [1, -1]), RangeError)
})

test('CNY 不缺省币种时金额与凭证不变，且无汇兑分录', () => {
  const order = place().order
  assert.equal(order.currency, 'CNY')
  assert.deepEqual(order.cny, {
    grossCents: 12228,
    discountCents: 611,
    taxCents: 1558,
    totalCents: 13175,
  })
  assert.equal(order.voucher.entries.length, 3)
  assert.equal(order.voucher.entries.some((e) => e.account === 'exchange_gain'), false)
  assert.equal(order.voucher.debit, 13175)
  assert.equal(order.voucher.credit, 13175)
})

test('USD 订单：外币金额不变，cny 四项独立换算，汇兑差补平凭证', () => {
  const order = place({ currency: 'USD' }).order
  assert.equal(order.currency, 'USD')
  assert.equal(order.grossCents, 12228)
  assert.equal(order.totalCents, 13175)
  assert.deepEqual(order.cny, {
    grossCents: 88042,
    discountCents: 4399,
    taxCents: 11218,
    totalCents: 94860,
  })
  const byAccount = Object.fromEntries(order.voucher.entries.map((e) => [e.account, e.cents]))
  assert.equal(byAccount.receivable, 94860)
  assert.equal(byAccount.revenue, -83643)
  assert.equal(byAccount.tax_payable, -11218)
  assert.equal(byAccount.exchange_gain, 1)
  assert.equal(order.voucher.debit, order.voucher.credit)
})

test('JPY 小额换算仍保持凭证平衡', () => {
  const order = place({ currency: 'JPY' }).order
  assert.equal(order.cny.totalCents, 632)
  assert.equal(order.cny.grossCents, 587)
  assert.equal(order.cny.taxCents, 75)
  assert.equal(order.voucher.debit, order.voucher.credit)
  const sum = order.voucher.entries.reduce((acc, e) => acc + e.cents, 0)
  assert.equal(sum, 0)
})

test('未知币种在扣库存之前抛错，库存不变', () => {
  const inventory = createInventory({ apple: 100, cable: 50 })
  assert.throws(
    () =>
      placeOrder({
        catalog: createCatalog(items),
        inventory,
        lines: [{ sku: 'apple', qty: 2 }, { sku: 'cable', qty: 12 }],
        region: 'cn',
        currency: 'EUR',
      }),
    RangeError,
  )
  assert.equal(inventory.level('apple'), 100)
  assert.equal(inventory.level('cable'), 50)
})

test('allocateByLine 各行之和恒等于订单总额', () => {
  const order = place().order
  const rows = allocateByLine(order)
  assert.deepEqual(rows.map((r) => r.sku), ['apple', 'cable'])
  assert.equal(rows.reduce((a, r) => a + r.cents, 0), order.totalCents)
  const direct = allocateByLine(place({ currency: 'USD' }).order)
  const cnyOrder = place({ currency: 'USD' }).order
  assert.equal(direct.reduce((a, r) => a + r.cents, 0), cnyOrder.totalCents)
})

test('报表 cny 汇总：裸订单与 placeOrder 返回值都支持', () => {
  const first = place()
  const second = place({ currency: 'USD' })
  const mixed = summarizeOrders([first.order, second])
  assert.equal(mixed.count, 2)
  assert.equal(mixed.cnyTotalCents, 13175 + 94860)
  assert.equal(mixed.totalCents, 13175 + 13175)
  assert.equal(mixed.grossCents, 12228 * 2)
})

