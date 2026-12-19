import { post } from './journal.js'
import { fxRatio, fxTotals } from './fx.js'

export function settleOrder({ order, currency, journal = [], to = 'CNY' } = {}) {
  if (!order || typeof order.id !== 'string' || order.id === '') throw new RangeError('缺少订单 id')
  const totals = fxTotals(order, { currency, to })
  const ratio = fxRatio(currency, to)
  const voucher = post([
    { account: 'receivable', cents: totals.totalCents },
    { account: 'revenue', cents: -(totals.grossCents - totals.discountedCents) },
    { account: 'tax_payable', cents: -totals.taxCents },
  ])
  const settlement = {
    orderId: order.id,
    currency,
    to,
    sourceTotalCents: order.totalCents,
    ...totals,
    differenceCents: totals.totalCents - Math.round(order.totalCents * ratio),
    voucher,
  }
  return { settlement, journal: [...journal, voucher] }
}

export function settleOrders({ orders, currency, journal = [], to = 'CNY' } = {}) {
  if (!Array.isArray(orders)) throw new RangeError('orders 必须是数组')
  // 先把每一单都算完并累计到本地变量，任一单抛错时入参与返回值都不留半成品。
  const settlements = []
  let next = [...journal]
  for (const order of orders) {
    const out = settleOrder({ order, currency, journal: next, to })
    next = out.journal
    settlements.push(out.settlement)
  }
  return { settlements, journal: next }
}
