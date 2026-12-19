import { computeTax } from './tax.js'
import { tierDiscount } from './pricing.js'
import { post } from './journal.js'
import { validateLines } from './validate.js'
import { append, makeEvent } from './events.js'

let nextOrderId = 1

/**
 * 下单编排：解析行 → 计算 → 扣库存 → 记凭证 → 追加事件。
 * 先算后扣，保证库存不足时不会留下半张凭证。
 */
export function placeOrder({
  catalog,
  inventory,
  journal = [],
  lines,
  region = 'none',
  eventLog,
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

  for (const line of resolved) inventory.take(line.sku, line.qty)

  const voucher = post([
    { account: 'receivable', cents: totalCents },
    { account: 'revenue', cents: -(grossCents - discountCents) },
    { account: 'tax_payable', cents: -taxCents },
  ])

  const order = {
    id: 'o' + nextOrderId++,
    region,
    lines: resolved,
    grossCents,
    discountCents,
    taxCents,
    totalCents,
    voucher,
  }

  // 不传 eventLog（undefined）表示不记录事件；传数组（含空数组）时才产出事件。
  const hasLog = Array.isArray(eventLog)
  let events = []
  if (hasLog) {
    events = eventLog.slice()
    for (const line of resolved) {
      events = append(events, makeEvent('stock.taken', { orderId: order.id, sku: line.sku, qty: line.qty }))
    }
    events = append(events, makeEvent('order.placed', { order }))
    events = append(events, makeEvent('entry.posted', { orderId: order.id, voucher }))
  }

  return { order, journal: [...journal, voucher], events }
}
