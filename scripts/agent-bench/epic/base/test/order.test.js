import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createCatalog } from '../src/catalog.js'
import { createInventory } from '../src/inventory.js'
import { placeOrder } from '../src/order.js'
import { summarizeOrders } from '../src/report.js'
import { validateLines } from '../src/validate.js'

const items = [
  { sku: 'apple', name: '苹果', cents: 120, category: 'food', stock: 100 },
  { sku: 'cable', name: '数据线', cents: 999, category: 'general', stock: 50 },
]

function setup() {
  return {
    catalog: createCatalog(items),
    inventory: createInventory({ apple: 20, cable: 30 }),
  }
}

test('下单：折扣、免税、凭证与库存一致', () => {
  const { catalog, inventory } = setup()
  const result = placeOrder({
    catalog,
    inventory,
    lines: [{ sku: 'apple', qty: 2 }, { sku: 'cable', qty: 12 }],
    region: 'cn',
  })
  const order = result.order
  assert.equal(order.grossCents, 12228)
  assert.equal(order.discountCents, 611)
  assert.equal(order.taxCents, 1558)
  assert.equal(order.totalCents, 13175)
  assert.equal(order.voucher.debit, 13175)
  assert.equal(order.voucher.credit, 13175)
  assert.equal(inventory.level('apple'), 18)
  assert.equal(inventory.level('cable'), 18)
  assert.equal(result.journal.length, 1)
})

test('下单失败不留副作用', () => {
  const { catalog, inventory } = setup()
  assert.throws(
    () => placeOrder({ catalog, inventory, lines: [{ sku: 'cable', qty: 99 }] }),
    /insufficient stock/,
  )
  assert.equal(inventory.level('cable'), 30)
})

test('下单校验与报表汇总', () => {
  const { catalog, inventory } = setup()
  assert.throws(() => placeOrder({ catalog, inventory, lines: [] }), RangeError)
  assert.throws(
    () => placeOrder({ catalog, inventory, lines: [{ sku: 'ghost', qty: 1 }] }),
    /unknown sku/,
  )
  assert.equal(validateLines([{ sku: 'apple', qty: 1 }]), true)
  assert.throws(() => validateLines([{ sku: 'apple', qty: 0 }]), RangeError)
  assert.throws(
    () => validateLines([{ sku: 'apple', qty: 1 }, { sku: 'apple', qty: 2 }]),
    /不能重复/,
  )

  const first = placeOrder({ catalog, inventory, lines: [{ sku: 'apple', qty: 4 }] })
  const second = placeOrder({ catalog, inventory, lines: [{ sku: 'cable', qty: 10 }], region: 'cn' })
  const summary = summarizeOrders([first, second])
  assert.equal(summary.count, 2)
  assert.equal(summary.grossCents, first.order.grossCents + second.order.grossCents)
  assert.equal(summary.totalCents, first.order.totalCents + second.order.totalCents)
})
