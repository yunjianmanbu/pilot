import { Cart } from './cart.js'
import { buildInvoice } from './invoice.js'

function cloneCart(cart) {
  const copy = new Cart()
  for (const item of cart.items) copy.addItem({ sku: item.sku, price: item.price, qty: item.qty })
  return copy
}

/**
 * 部分退货：退款额用差额法（原发票总额 - 剩余购物车重算总额）算出，
 * 保证退款后账目自洽。
 * 返回 { refundCents, remainingCents, invoice, remainingInvoice }。
 */
export function partialRefund(cart, sku, qty, options = {}) {
  if (!Number.isInteger(qty) || qty <= 0) throw new RangeError('退货数量必须是正整数：' + qty)
  const line = cart.lines().find((item) => item.sku === sku)
  if (!line) throw new RangeError('购物车里没有这个 SKU：' + sku)
  if (qty > line.qty) throw new RangeError('退货数量超过该行数量：' + qty + ' > ' + line.qty)

  const invoice = buildInvoice(cart, options)
  const remaining = cloneCart(cart)
  const target = remaining.items.find((item) => item.sku === sku)
  if (target.qty === qty) remaining.removeItem(sku)
  else target.qty -= qty
  const remainingInvoice = buildInvoice(remaining, options)

  return {
    refundCents: invoice.totalCents - remainingInvoice.totalCents,
    remainingCents: remainingInvoice.totalCents,
    invoice,
    remainingInvoice,
  }
}
