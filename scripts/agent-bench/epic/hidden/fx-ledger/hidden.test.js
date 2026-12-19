import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createCatalog } from '../src/catalog.js'
import { createCustomers } from '../src/customer.js'
import { createInventory } from '../src/inventory.js'
import { balance } from '../src/journal.js'
import { placeOrder } from '../src/order.js'
import { fxLines, fxRatio, fxTotals } from '../src/fx.js'
import { settleOrder, settleOrders } from '../src/settle.js'
import { revalue } from '../src/revalue.js'
import { summarizeSettlements } from '../src/fxreport.js'
import { applySettlements, replaySettlements } from '../src/fxledger.js'

const items = [
  { sku: 'apple', name: '苹果', cents: 120, category: 'food', stock: 100 },
  { sku: 'cable', name: '数据线', cents: 999, category: 'general', stock: 50 },
]

/** 同一张订单：apple×2 + cable×12，region cn。见 base 可见测试的数值。 */
function makeOrder() {
  const catalog = createCatalog(items)
  const inventory = createInventory({ apple: 20, cable: 30 })
  return placeOrder({
    catalog,
    inventory,
    lines: [{ sku: 'apple', qty: 2 }, { sku: 'cable', qty: 12 }],
    region: 'cn',
  }).order
}

test('fxRatio：基点之比', () => {
  assert.equal(fxRatio('USD'), 7.15)
  assert.equal(fxRatio('JPY'), 0.047)
  assert.throws(() => fxRatio('XXX'), RangeError)
})

test('fxLines：逐行换算，长度与顺序保持', () => {
  const lines = fxLines(makeOrder(), { currency: 'USD' })
  assert.equal(lines.length, 2)
  assert.deepEqual(lines.map((l) => l.sku), ['apple', 'cable'])
  assert.deepEqual(lines.map((l) => l.qty), [2, 12])
  assert.deepEqual(lines.map((l) => l.cents), [1716, 85714])
})

test('fxLines：逐行四舍五入而非合并后换算', () => {
  const lines = fxLines(makeOrder(), { currency: 'JPY' })
  // 逐行 11 + 563 = 574；若先合并小计再乘比率会得到 575。
  assert.deepEqual(lines.map((l) => l.cents), [11, 563])
  assert.equal(lines.reduce((a, l) => a + l.cents, 0), 574)
})

test('fxTotals：USD 全字段与尾差', () => {
  const totals = fxTotals(makeOrder(), { currency: 'USD' })
  assert.equal(totals.grossCents, 87430)
  assert.equal(totals.discountedCents, 4369)
  assert.equal(totals.taxCents, 11140)
  assert.equal(totals.totalCents, 94201)
  assert.deepEqual(totals.lineCents, [1716, 85714])
})

test('fxTotals：JPY 与 EUR 的尾差正负都有', () => {
  const jpy = fxTotals(makeOrder(), { currency: 'JPY' })
  assert.equal(jpy.totalCents, 618)
  assert.equal(jpy.totalCents - Math.round(13175 * fxRatio('JPY')), -1)
  const eur = fxTotals(makeOrder(), { currency: 'EUR' })
  assert.equal(eur.grossCents, 95378)
  assert.equal(eur.totalCents, 102764)
  assert.equal(eur.totalCents - Math.round(13175 * fxRatio('EUR')), -1)
})

test('fxTotals：非法输入抛 RangeError', () => {
  const order = makeOrder()
  assert.throws(() => fxTotals({ lines: [] }, { currency: 'USD' }), RangeError)
  assert.throws(() => fxTotals(order, { currency: 'USD', to: 'USD' }), RangeError)
  assert.throws(() => fxTotals(order, { currency: 'USD', to: 'EUR' }), RangeError)
  assert.throws(() => fxTotals(order, { currency: 'CNY' }), RangeError)
  assert.throws(() => fxTotals(order, { currency: 'XXX' }), RangeError)
})

test('settleOrder：凭证三分录净额为零且金额正确', () => {
  const order = makeOrder()
  const { settlement } = settleOrder({ order, currency: 'USD' })
  assert.equal(settlement.orderId, order.id)
  assert.equal(settlement.currency, 'USD')
  assert.equal(settlement.to, 'CNY')
  assert.equal(settlement.sourceTotalCents, 13175)
  assert.equal(settlement.totalCents, 94201)
  // 这一张单的尾差恰好为 0：13175 × 7.15 = 94201.25，逐行四舍五入后合计仍是 94201。
  assert.equal(settlement.differenceCents, 0)
  assert.equal(settlement.voucher.debit, 94201)
  assert.equal(settlement.voucher.credit, 94201)
  const byAccount = balance([settlement.voucher])
  assert.equal(byAccount.receivable, 94201)
  assert.equal(byAccount.revenue, -83061)
  assert.equal(byAccount.tax_payable, -11140)
  assert.equal(byAccount.receivable + byAccount.revenue + byAccount.tax_payable, 0)
})

test('settleOrder：journal 是新数组，入参不变', () => {
  const order = makeOrder()
  const before = []
  const out = settleOrder({ order, currency: 'USD', journal: before })
  assert.equal(before.length, 0)
  assert.equal(out.journal.length, 1)
  assert.equal(out.journal[0], out.settlement.voucher)
  const again = settleOrder({ order, currency: 'USD', journal: out.journal })
  assert.equal(out.journal.length, 1)
  assert.equal(again.journal.length, 2)
})

test('settleOrders：批量顺序与合计', () => {
  const order = makeOrder()
  const { settlements } = settleOrders({ orders: [order, order, order], currency: 'JPY' })
  assert.equal(settlements.length, 3)
  assert.deepEqual(settlements.map((s) => s.totalCents), [618, 618, 618])
  assert.deepEqual(settlements.map((s) => s.differenceCents), [-1, -1, -1])
})

test('settleOrders：任一单失败整批不留凭证', () => {
  const order = makeOrder()
  const journal = []
  assert.throws(
    () => settleOrders({ orders: [order, { id: 'o-bad', lines: [] }], currency: 'USD', journal }),
    RangeError,
  )
  assert.equal(journal.length, 0)
})

test('revalue：单一币种重估差额', () => {
  const order = makeOrder()
  const { settlement } = settleOrder({ order, currency: 'USD' })
  const out = revalue({ settlements: [settlement], rates: { CNY: 10000, USD: 72000 } })
  assert.equal(out.deltaCents, 659)
  assert.equal(out.voucher.debit, 659)
  const byAccount = balance([out.voucher])
  assert.equal(byAccount.receivable, 659)
  assert.equal(byAccount.exchange_gain, -659)
})

test('revalue：多币种差额累加为一条凭证', () => {
  const order = makeOrder()
  const settlements = ['USD', 'JPY', 'EUR'].map((currency) => settleOrder({ order, currency }).settlement)
  const out = revalue({
    settlements,
    rates: { CNY: 10000, USD: 72000, JPY: 470, EUR: 78000 },
  })
  assert.equal(out.deltaCents, 661)
  assert.equal(out.journal.length, 1)
})

test('revalue：零差额不生成凭证', () => {
  const order = makeOrder()
  const { settlement } = settleOrder({ order, currency: 'USD' })
  const out = revalue({ settlements: [settlement], rates: { CNY: 10000, USD: 71500 } })
  assert.equal(out.deltaCents, 0)
  assert.equal(out.voucher, null)
  assert.equal(out.journal.length, 0)
})

test('revalue：缺汇率抛 RangeError 且不写日志', () => {
  const order = makeOrder()
  const { settlement } = settleOrder({ order, currency: 'EUR' })
  const journal = []
  assert.throws(() => revalue({ settlements: [settlement], rates: { CNY: 10000 }, journal }), RangeError)
  assert.equal(journal.length, 0)
  assert.throws(() => revalue({ settlements: [settlement], rates: { EUR: 78000 } }), RangeError)
})

test('summarizeSettlements：按币种升序汇总', () => {
  const order = makeOrder()
  const settlements = ['USD', 'EUR', 'JPY'].map((currency) => settleOrder({ order, currency }).settlement)
  const report = summarizeSettlements(settlements)
  assert.equal(report.orderCount, 3)
  assert.equal(report.baseTotalCents, 197583)
  assert.equal(report.differenceCents, -2)
  assert.deepEqual(Object.keys(report.byCurrency), ['EUR', 'JPY', 'USD'])
  assert.deepEqual(report.byCurrency.USD, { count: 1, sourceCents: 13175, baseCents: 94201 })
  assert.deepEqual(report.byCurrency.JPY, { count: 1, sourceCents: 13175, baseCents: 618 })
})

test('summarizeSettlements：同币种累加计数', () => {
  const order = makeOrder()
  const a = settleOrder({ order, currency: 'USD' }).settlement
  const b = settleOrder({ order, currency: 'USD' }).settlement
  const report = summarizeSettlements([a, b])
  assert.equal(report.byCurrency.USD.count, 2)
  assert.equal(report.byCurrency.USD.baseCents, 188402)
  assert.equal(report.baseTotalCents, 188402)
})

test('applySettlements：额度足够时按客户聚合占用', () => {
  const order = makeOrder()
  const one = settleOrder({ order, currency: 'USD' }).settlement
  const two = { ...one, customerId: 'c2' }
  const customers = createCustomers([
    { id: 'default', creditLimitCents: 100000 },
    { id: 'c2', creditLimitCents: 100000 },
  ])
  const out = applySettlements({ settlements: [one, two], customers })
  assert.equal(out.charged, 2)
  assert.equal(customers.get('default').usedCents, 94201)
  assert.equal(customers.get('c2').usedCents, 94201)
})

test('applySettlements：额度不足整体回滚', () => {
  const order = makeOrder()
  const one = settleOrder({ order, currency: 'USD' }).settlement
  const customers = createCustomers([{ id: 'default', creditLimitCents: 150000 }])
  assert.throws(() => applySettlements({ settlements: [one, one], customers }), /credit limit exceeded/)
  assert.equal(customers.get('default').usedCents, 0)
  assert.equal(customers.availableCents('default'), 150000)
})

test('replaySettlements：重放幂等且总额一致', () => {
  const order = makeOrder()
  const settlements = ['USD', 'EUR'].map((currency) => settleOrder({ order, currency }).settlement)
  const first = replaySettlements({ settlements })
  const second = replaySettlements({ settlements })
  assert.equal(first.journal.length, 2)
  assert.equal(second.journal.length, 2)
  assert.equal(first.totalCents, 196965)
  assert.equal(second.totalCents, 196965)
  assert.equal(first.journal.length, settlements.length)
})

test('replaySettlements：缺凭证抛 RangeError', () => {
  assert.throws(() => replaySettlements({ settlements: [{ orderId: 'x', totalCents: 1 }] }), RangeError)
})

test('端到端：下单 → 结算 → 重估 → 汇总 → 占用额度', () => {
  const order = makeOrder()
  const settled = settleOrders({ orders: [order], currency: 'USD' })
  const report = summarizeSettlements(settled.settlements)
  const revalued = revalue({
    settlements: settled.settlements,
    rates: { CNY: 10000, USD: 72000 },
    journal: settled.journal,
  })
  const customers = createCustomers([{ id: 'default', creditLimitCents: 500000 }])
  applySettlements({ settlements: settled.settlements, customers })
  assert.equal(settled.journal.length, 1)
  assert.equal(report.baseTotalCents, 94201)
  assert.equal(revalued.journal.length, 2)
  assert.equal(revalued.deltaCents, 659)
  assert.equal(customers.get('default').usedCents, 94201)
})
