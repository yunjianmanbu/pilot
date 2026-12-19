import assert from 'node:assert/strict'
import { test } from 'node:test'
import { CURRENCIES, convert, convertEach, rateBp } from '../src/currency.js'
import { createCustomers } from '../src/customer.js'
import { makeShipment, shippedQty } from '../src/shipment.js'
import { createStore } from '../src/store.js'

test('币种：基点换算逐笔四舍五入', () => {
  assert.equal(rateBp('CNY'), 10000)
  assert.equal(rateBp('USD'), 71500)
  assert.throws(() => rateBp('XXX'), RangeError)
  assert.equal(convert(1000, 'USD', 'CNY'), 7150)
  assert.equal(convert(7150, 'CNY', 'USD'), 1000)
  assert.equal(convert(100, 'JPY', 'CNY'), 5)
  assert.throws(() => convert(1.5, 'USD'), RangeError)
  assert.deepEqual(convertEach([100, 101], 'JPY', 'CNY'), [5, 5])
  assert.equal(Object.keys(CURRENCIES).length, 4)
})

test('客户：额度占用与还款', () => {
  const customers = createCustomers([{ id: 'c1', creditLimitCents: 10000 }])
  assert.equal(customers.availableCents('c1'), 10000)
  customers.charge('c1', 4000)
  assert.equal(customers.get('c1').usedCents, 4000)
  assert.equal(customers.availableCents('c1'), 6000)
  assert.throws(() => customers.charge('c1', 7000), /credit limit exceeded/)
  assert.equal(customers.get('c1').usedCents, 4000)
  customers.pay('c1', 1500)
  assert.equal(customers.availableCents('c1'), 7500)
  assert.throws(() => customers.pay('c1', 99999), RangeError)
  assert.throws(() => customers.charge('nope', 1), RangeError)
})

test('发货单：行数与数量校验', () => {
  const order = { id: 'o1', lines: [{ sku: 'a', qty: 3, cents: 100 }] }
  const shipment = makeShipment({ order, lines: [{ sku: 'a', qty: 2 }] })
  assert.equal(shipment.qty, 2)
  assert.equal(shipment.lines[0].cents, 100)
  assert.throws(() => makeShipment({ order, lines: [{ sku: 'a', qty: 9 }] }), /超过订购数量/)
  assert.throws(() => makeShipment({ order, lines: [{ sku: 'z', qty: 1 }] }), RangeError)
  assert.throws(() => makeShipment({ order, lines: [] }), RangeError)
  assert.equal(shippedQty([shipment], 'a'), 2)
})

test('仓储：深拷贝与快照回滚', () => {
  const store = createStore({ a: { n: 1 } })
  const value = store.get('a')
  value.n = 99
  assert.equal(store.get('a').n, 1)
  store.set('b', [1, 2])
  assert.deepEqual(store.keys(), ['a', 'b'])
  const snap = store.snapshot()
  store.set('a', { n: 2 })
  assert.equal(store.get('a').n, 2)
  store.restore(snap)
  assert.equal(store.get('a').n, 1)
  assert.equal(store.has('b'), true)
  assert.throws(() => store.set('', 1), RangeError)
  assert.throws(() => store.restore([]), RangeError)
})
