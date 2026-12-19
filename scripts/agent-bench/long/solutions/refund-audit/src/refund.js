import { allocate } from './allocate.js'
import { post } from './journal.js'

let nextRefundId = 1

/**
 * 按行退款：退款额按行权重分摊订单总额，凭证反冲原单的四个金额项，
 * 分摊舍入产生的差额用 exchange_gain 补平。先算凭证、后回补库存。
 */
export function refundOrder({ order, inventory, journal = [], refunds = [], lines } = {}) {
  if (!order || typeof order !== 'object' || !Array.isArray(order.lines)) {
    throw new RangeError('order 必填且必须带 lines')
  }
  if (refunds.some((refund) => refund && refund.orderId === order.id)) {
    throw new Error('order already refunded: ' + order.id)
  }

  const weights = order.lines.map((line) => line.cents * line.qty)
  const totalShares = allocate(order.totalCents, weights)
  const grossShares = allocate(order.grossCents, weights)
  const discountShares = allocate(order.discountCents, weights)
  const taxShares = allocate(order.taxCents, weights)

  const wanted =
    lines === undefined ? order.lines.map((line) => ({ sku: line.sku, qty: line.qty })) : lines
  if (!Array.isArray(wanted) || wanted.length === 0) throw new RangeError('退款行不能为空')

  const picked = []
  for (const want of wanted) {
    const sku = want && want.sku
    const index = order.lines.findIndex((line) => line.sku === sku)
    if (index < 0) throw new RangeError('订单里没有该 sku：' + String(sku))
    if (want.qty !== order.lines[index].qty) throw new RangeError('只能整行退款：' + String(sku))
    if (picked.some((line) => line.sku === sku)) throw new RangeError('同一行不能重复退款：' + String(sku))
    picked.push({
      sku,
      qty: want.qty,
      cents: totalShares[index],
      gross: grossShares[index],
      discount: discountShares[index],
      tax: taxShares[index],
    })
  }

  const amountCents = picked.reduce((acc, line) => acc + line.cents, 0)
  const revenueCents = picked.reduce((acc, line) => acc + line.gross - line.discount, 0)
  const taxCents = picked.reduce((acc, line) => acc + line.tax, 0)

  const entries = [
    { account: 'receivable', cents: -amountCents },
    { account: 'revenue', cents: revenueCents },
    { account: 'tax_payable', cents: taxCents },
  ]
  const sumEntries = entries.reduce((acc, entry) => acc + entry.cents, 0)
  if (sumEntries !== 0) entries.push({ account: 'exchange_gain', cents: -sumEntries })

  const voucher = post(entries)
  for (const line of picked) inventory.restore(line.sku, line.qty)

  const refund = {
    id: 'r' + nextRefundId++,
    orderId: order.id,
    lines: picked.map((line) => ({ sku: line.sku, qty: line.qty, cents: line.cents })),
    amountCents,
    voucher,
  }

  return { refund, journal: [...journal, voucher], refunds: [...refunds, refund] }
}
