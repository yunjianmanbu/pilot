import { computeTax } from './tax.js'
import { lineDiscounts } from './discount.js'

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

/** 序列化，供订单存档与跨进程传递。 */
export function invoiceToJSON(invoice) {
  return JSON.stringify({
    region: invoice.region,
    couponPercent: invoice.couponPercent,
    lines: (invoice.lines ?? []).map((line) => ({
      sku: line.sku,
      qty: line.qty,
      priceCents: line.priceCents,
      amountCents: line.amountCents,
    })),
    subtotalCents: invoice.subtotalCents,
    tierCents: invoice.tierCents,
    couponCents: invoice.couponCents,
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
  const errors = []
  const lines = invoice.lines ?? []
  const lineSum = lines.reduce((sum, line) => sum + line.amountCents, 0)
  if (lineSum !== invoice.subtotalCents) {
    errors.push('subtotalCents 与逐行金额之和不一致：' + invoice.subtotalCents + ' !== ' + lineSum)
  }
  const expectedTotal = invoice.subtotalCents - invoice.discountCents + invoice.taxCents
  if (expectedTotal !== invoice.totalCents) {
    errors.push('totalCents 不自洽：期望 ' + expectedTotal + '，实际 ' + invoice.totalCents)
  }
  return errors
}
