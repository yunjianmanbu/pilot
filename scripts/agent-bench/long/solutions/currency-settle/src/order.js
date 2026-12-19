import { computeTax } from './tax.js'
import { tierDiscount } from './pricing.js'
import { post } from './journal.js'
import { validateLines } from './validate.js'
import { toCny } from './currency.js'

let nextOrderId = 1

/**
 * 下单编排：解析行 → 计算 → 扣库存 → 记凭证。
 * 先算后扣，保证库存不足时不会留下半张凭证。
 */
export function placeOrder({
  catalog,
  inventory,
  journal = [],
  lines,
  region = 'none',
  currency = 'CNY',
}) {
  validateLines(lines)
  const resolved = lines.map((line) => {
    const item = catalog.get(line.sku)
    if (!item) throw new Error('unknown sku: ' + line.sku)
    return {
      sku: line.sku,
      name: item.name,
      cents: item.cents,
      category: item.category,
      qty: line.qty,
    }
  })

  const grossCents = resolved.reduce((acc, line) => acc + line.cents * line.qty, 0)
  const discountCents = tierDiscount(resolved)
  const taxCents = computeTax(resolved, region)
  const totalCents = grossCents - discountCents + taxCents

  // 未知币种要在扣库存之前爆掉，所以先换算再动库存。
  const cny = {
    grossCents: toCny(grossCents, currency),
    discountCents: toCny(discountCents, currency),
    taxCents: toCny(taxCents, currency),
    totalCents: toCny(totalCents, currency),
  }

  for (const line of resolved) inventory.take(line.sku, line.qty)

  const netCents = cny.grossCents - cny.discountCents
  const entries = [
    { account: 'receivable', cents: cny.totalCents },
    { account: 'revenue', cents: -netCents },
    { account: 'tax_payable', cents: -cny.taxCents },
  ]
  const exchange = netCents + cny.taxCents - cny.totalCents
  if (exchange !== 0) entries.push({ account: 'exchange_gain', cents: exchange })

  const voucher = post(entries)

  const order = {
    id: 'o' + nextOrderId++,
    currency,
    region,
    lines: resolved,
    grossCents,
    discountCents,
    taxCents,
    totalCents,
    cny,
    voucher,
  }

  return { order, journal: [...journal, voucher] }
}
