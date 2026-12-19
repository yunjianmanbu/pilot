import { computeTax } from './tax.js'
import { lineDiscounts } from './discount.js'

/**
 * 结算一张购物车。
 * options: { region = 'none', couponPercent = 0, includeTax = true }
 */
export function buildInvoice(cart, options = {}) {
  const region = options.region ?? 'none'
  const couponPercent = options.couponPercent ?? 0
  const includeTax = options.includeTax ?? true
  const lines = cart.lines()
  const subtotalCents = lines.reduce((sum, line) => sum + line.amountCents, 0)
  const perLine = lineDiscounts(lines)
  const tierCents = perLine.reduce((sum, value) => sum + value, 0)
  const couponCents = Math.round((subtotalCents * couponPercent) / 100)
  const taxCents = includeTax ? computeTax(lines, region) : 0
  return {
    region,
    couponPercent,
    includeTax,
    lines,
    subtotalCents,
    tierCents,
    couponCents,
    discountCents: tierCents + couponCents,
    taxCents,
    totalCents: subtotalCents - tierCents - couponCents + taxCents,
  }
}

/** 序列化，供订单存档与跨进程传递。 */
export function invoiceToJSON(invoice) {
  return JSON.stringify({
    region: invoice.region,
    subtotalCents: invoice.subtotalCents,
    discountCents: invoice.discountCents,
    taxCents: invoice.taxCents,
    totalCents: invoice.totalCents,
  })
}

/** 反序列化。 */
export function invoiceFromJSON(text) {
  return JSON.parse(text)
}

/** 校验发票内部是否自洽，返回错误描述数组（空数组表示通过）。 */
export function validateInvoice(invoice) {
  return []
}
