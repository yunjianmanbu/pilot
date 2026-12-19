import { sum } from './money.js'
import { allocate } from './allocate.js'

function asOrder(entry) {
  return entry && entry.order ? entry.order : entry
}

/** 接受 placeOrder 的返回值，也接受裸 order 对象。 */
export function summarizeOrders(orders) {
  const rows = orders.map(asOrder)
  return {
    count: rows.length,
    grossCents: sum(rows.map((order) => order.grossCents)),
    discountCents: sum(rows.map((order) => order.discountCents)),
    taxCents: sum(rows.map((order) => order.taxCents)),
    totalCents: sum(rows.map((order) => order.totalCents)),
    cnyTotalCents: sum(rows.map((order) => (order.cny ? order.cny.totalCents : order.totalCents))),
  }
}

/** 把订单总额按行权重分摊，和恒等于总额。 */
export function allocateByLine(order) {
  const target = asOrder(order)
  const weights = target.lines.map((line) => line.cents * line.qty)
  const shares = allocate(target.totalCents, weights)
  return target.lines.map((line, i) => ({ sku: line.sku, cents: shares[i] }))
}
