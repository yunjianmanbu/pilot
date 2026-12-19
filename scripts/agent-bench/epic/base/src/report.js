import { sum } from './money.js'

/** 接受 placeOrder 的返回值，也接受裸 order 对象。 */
export function summarizeOrders(orders) {
  const rows = orders.map((entry) => (entry && entry.order ? entry.order : entry))
  return {
    count: rows.length,
    grossCents: sum(rows.map((order) => order.grossCents)),
    discountCents: sum(rows.map((order) => order.discountCents)),
    taxCents: sum(rows.map((order) => order.taxCents)),
    totalCents: sum(rows.map((order) => order.totalCents)),
  }
}
