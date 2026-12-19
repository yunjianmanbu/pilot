import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createCatalog } from '../src/catalog.js'
import { createInventory } from '../src/inventory.js'
import { placeOrder } from '../src/order.js'
import { refundOrder } from '../src/refund.js'
import { reconcile } from '../src/reconcile.js'

const items = [
  { sku: 'apple', name: '苹果', cents: 120, category: 'food', stock: 100 },
  { sku: 'cable', name: '数据线', cents: 999, category: 'general', stock: 50 },
]

function makeOrder(lines, inventory) {
  return placeOrder({ catalog: createCatalog(items), inventory, lines, region: 'cn' })
}

function byAccount(voucher) {
  return Object.fromEntries(voucher.entries.map((entry) => [entry.account, entry.cents]))
}

test('整单退：退款额按行权重分摊，凭证三项恰好平衡', () => {
  const inventory = createInventory({ apple: 100, cable: 50 })
  const placed = makeOrder([{ sku: 'apple', qty: 2 }, { sku: 'cable', qty: 12 }], inventory)
  const out = refundOrder({ order: placed.order, inventory })

  assert.equal(out.refund.orderId, placed.order.id)
  assert.match(out.refund.id, /^r\d+$/)
  assert.deepEqual(out.refund.lines, [
    { sku: 'apple', qty: 2, cents: 259 },
    { sku: 'cable', qty: 12, cents: 12916 },
  ])
  assert.equal(out.refund.amountCents, 13175)

  const accounts = byAccount(out.refund.voucher)
  assert.equal(accounts.receivable, -13175)
  assert.equal(accounts.revenue, 11617)
  assert.equal(accounts.tax_payable, 1558)
  assert.equal(accounts.exchange_gain, undefined)
  assert.equal(out.refund.voucher.debit, 13175)
  assert.equal(out.refund.voucher.credit, 13175)
})

test('整单退把库存全部回补', () => {
  const inventory = createInventory({ apple: 100, cable: 50 })
  const placed = makeOrder([{ sku: 'apple', qty: 2 }, { sku: 'cable', qty: 12 }], inventory)
  assert.equal(inventory.level('apple'), 98)
  assert.equal(inventory.level('cable'), 38)
  refundOrder({ order: placed.order, inventory })
  assert.equal(inventory.level('apple'), 100)
  assert.equal(inventory.level('cable'), 50)
})

test('不改动入参，返回追加后的新数组', () => {
  const inventory = createInventory({ apple: 100, cable: 50 })
  const placed = makeOrder([{ sku: 'apple', qty: 2 }, { sku: 'cable', qty: 12 }], inventory)
  const journal = [{ id: placed.order.voucher.id }]
  const refunds = []
  const out = refundOrder({ order: placed.order, inventory, journal, refunds })
  assert.equal(journal.length, 1)
  assert.equal(refunds.length, 0)
  assert.equal(out.journal.length, 2)
  assert.equal(out.refunds.length, 1)
  assert.equal(out.journal[1], out.refund.voucher)
})

test('只退一行：分摊到该行，舍入差用 exchange_gain 补平', () => {
  const inventory = createInventory({ apple: 100, cable: 50 })
  const placed = makeOrder([{ sku: 'apple', qty: 10 }, { sku: 'cable', qty: 3 }], inventory)
  assert.equal(placed.order.totalCents, 4377)
  const out = refundOrder({ order: placed.order, inventory, lines: [{ sku: 'apple', qty: 10 }] })

  assert.equal(out.refund.amountCents, 1251)
  assert.deepEqual(out.refund.lines, [{ sku: 'apple', qty: 10, cents: 1251 }])
  const accounts = byAccount(out.refund.voucher)
  assert.equal(accounts.receivable, -1251)
  assert.equal(accounts.revenue, 1140)
  assert.equal(accounts.tax_payable, 112)
  assert.equal(accounts.exchange_gain, -1)
  assert.equal(
    out.refund.voucher.entries.reduce((acc, entry) => acc + entry.cents, 0),
    0,
  )
})

test('换一行再退：交换符号的汇兑差同样补平', () => {
  const inventory = createInventory({ apple: 100, cable: 50 })
  const placed = makeOrder([{ sku: 'apple', qty: 10 }, { sku: 'cable', qty: 3 }], inventory)
  const out = refundOrder({ order: placed.order, inventory, lines: [{ sku: 'cable', qty: 3 }] })

  assert.equal(out.refund.amountCents, 3126)
  const accounts = byAccount(out.refund.voucher)
  assert.equal(accounts.receivable, -3126)
  assert.equal(accounts.revenue, 2847)
  assert.equal(accounts.tax_payable, 278)
  assert.equal(accounts.exchange_gain, 1)
  assert.equal(out.refund.voucher.debit, out.refund.voucher.credit)
})

test('只退一行时不动另一行的库存', () => {
  const inventory = createInventory({ apple: 100, cable: 50 })
  const placed = makeOrder([{ sku: 'apple', qty: 10 }, { sku: 'cable', qty: 3 }], inventory)
  refundOrder({ order: placed.order, inventory, lines: [{ sku: 'apple', qty: 10 }] })
  assert.equal(inventory.level('apple'), 100)
  assert.equal(inventory.level('cable'), 47)
})

test('同一单重复退款抛 already refunded 且不动库存', () => {
  const inventory = createInventory({ apple: 100, cable: 50 })
  const placed = makeOrder([{ sku: 'apple', qty: 2 }, { sku: 'cable', qty: 12 }], inventory)
  const first = refundOrder({ order: placed.order, inventory })
  const before = inventory.levels()
  assert.throws(
    () => refundOrder({ order: placed.order, inventory, refunds: first.refunds }),
    /already refunded/,
  )
  assert.deepEqual(inventory.levels(), before)
})

test('非整行退款、未知 sku、空数组都是 RangeError 且不改库存', () => {
  const inventory = createInventory({ apple: 100, cable: 50 })
  const placed = makeOrder([{ sku: 'apple', qty: 2 }, { sku: 'cable', qty: 12 }], inventory)
  const before = inventory.levels()
  assert.throws(() => refundOrder({ order: placed.order, inventory, lines: [{ sku: 'apple', qty: 1 }] }), RangeError)
  assert.throws(() => refundOrder({ order: placed.order, inventory, lines: [{ sku: 'pear', qty: 1 }] }), RangeError)
  assert.throws(() => refundOrder({ order: placed.order, inventory, lines: [] }), RangeError)
  assert.throws(
    () =>
      refundOrder({
        order: placed.order,
        inventory,
        lines: [{ sku: 'apple', qty: 2 }, { sku: 'apple', qty: 2 }],
      }),
    RangeError,
  )
  assert.deepEqual(inventory.levels(), before)
})

test('对账：整单退后应收净额为 0 且平衡', () => {
  const inventory = createInventory({ apple: 100, cable: 50 })
  const placed = makeOrder([{ sku: 'apple', qty: 2 }, { sku: 'cable', qty: 12 }], inventory)
  const out = refundOrder({ order: placed.order, inventory })
  const report = reconcile({ orders: [placed], refunds: out.refunds })
  assert.equal(report.orderCount, 1)
  assert.equal(report.refundCount, 1)
  assert.equal(report.grossCents, 13175)
  assert.equal(report.refundedCents, 13175)
  assert.equal(report.netCents, 0)
  assert.equal(report.receivableCents, 0)
  assert.equal(report.balanced, true)
})

test('对账：裸 order 与 placeOrder 返回值混用，部分退款仍平衡', () => {
  const inventory = createInventory({ apple: 100, cable: 50 })
  const placed = makeOrder([{ sku: 'apple', qty: 10 }, { sku: 'cable', qty: 3 }], inventory)
  const out = refundOrder({ order: placed.order, inventory, lines: [{ sku: 'apple', qty: 10 }] })
  const report = reconcile({ orders: [placed.order], refunds: out.refunds })
  assert.equal(report.grossCents, 4377)
  assert.equal(report.refundedCents, 1251)
  assert.equal(report.netCents, 3126)
  assert.equal(report.receivableCents, 3126)
  assert.equal(report.balanced, true)
})

test('对账发现凭证被改动：balanced 为 false', () => {
  const inventory = createInventory({ apple: 100, cable: 50 })
  const placed = makeOrder([{ sku: 'apple', qty: 2 }, { sku: 'cable', qty: 12 }], inventory)
  const out = refundOrder({ order: placed.order, inventory })
  const tampered = {
    ...out.refunds[0],
    voucher: {
      ...out.refunds[0].voucher,
      entries: out.refunds[0].voucher.entries.map((entry) =>
        entry.account === 'receivable' ? { ...entry, cents: entry.cents - 5 } : entry,
      ),
    },
  }
  const report = reconcile({ orders: [placed], refunds: [tampered] })
  assert.equal(report.balanced, false)
  assert.equal(report.receivableCents, report.netCents - 5)
})

test('空入参对账：全为 0 且平衡', () => {
  const report = reconcile({})
  assert.deepEqual(report, {
    orderCount: 0,
    refundCount: 0,
    grossCents: 0,
    refundedCents: 0,
    netCents: 0,
    receivableCents: 0,
    balanced: true,
  })
})
