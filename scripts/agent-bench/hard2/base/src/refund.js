import { buildInvoice } from './invoice.js'

/**
 * 部分退货：返回 { refundCents, remainingCents, invoice }。
 * cart：购物车；sku：退货行；qty：退货数量；options：与 buildInvoice 相同。
 */
export function partialRefund(cart, sku, qty, options = {}) {
  const invoice = buildInvoice(cart, options)
  const line = cart.lines().find((item) => item.sku === sku)
  const refundCents = line ? line.priceCents * qty : 0
  return { refundCents, remainingCents: invoice.totalCents - refundCents, invoice }
}
