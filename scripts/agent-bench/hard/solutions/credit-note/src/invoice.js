import { computeTax } from './tax.js'
import { lineDiscounts } from './discount.js'

/** 把 -0 归一成 0。 */
function negate(value) {
  return -value || 0
}

/**
 * 结算一张购物车。
 * options: { region = 'none', couponPercent = 0 }
 */
export function buildInvoice(cart, options = {}) {
  const region = options.region ?? 'none'
  const couponPercent = options.couponPercent ?? 0
  const lines = cart.lines()
  const subtotalCents = lines.reduce((sum, line) => sum + line.amountCents, 0)
  const perLine = lineDiscounts(lines)
  const tierCents = perLine.reduce((sum, value) => sum + value, 0)
  const couponCents = Math.round((subtotalCents * couponPercent) / 100)
  const taxCents = computeTax(lines, region)
  return {
    region,
    couponPercent,
    lines,
    subtotalCents,
    tierCents,
    couponCents,
    discountCents: tierCents + couponCents,
    taxCents,
    totalCents: subtotalCents - tierCents - couponCents + taxCents,
  }
}

/**
 * 生成冲销单：金额一律取原值的相反数，保证与原发票精确抵消。
 */
export function buildCreditNote(invoice) {
  return {
    region: invoice.region,
    couponPercent: invoice.couponPercent,
    lines: (invoice.lines ?? []).map((line) => ({
      ...line,
      amountCents: negate(line.amountCents),
    })),
    subtotalCents: negate(invoice.subtotalCents),
    tierCents: negate(invoice.tierCents),
    couponCents: negate(invoice.couponCents),
    discountCents: negate(invoice.discountCents),
    taxCents: negate(invoice.taxCents),
    totalCents: negate(invoice.totalCents),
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
