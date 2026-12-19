import { reserveStock } from './reserve.js'

export function planReservation({ inventory, book, order } = {}) {
  if (!inventory) throw new RangeError('缺少 inventory')
  if (!book) throw new RangeError('缺少预留账')
  if (!order || !Array.isArray(order.lines) || order.lines.length === 0) {
    throw new RangeError('订单缺少 lines')
  }
  const lines = []
  const shortages = []
  for (const line of order.lines) {
    const want = line.qty
    const available = inventory.level(line.sku) - book.reservedQty(line.sku)
    lines.push({ sku: line.sku, qty: want })
    if (available < want) shortages.push({ sku: line.sku, want, available })
  }
  shortages.sort((a, b) => (a.sku < b.sku ? -1 : a.sku > b.sku ? 1 : 0))
  return { ok: shortages.length === 0, lines, shortages }
}

export function applyPlan({ inventory, book, plan, order, at } = {}) {
  if (!plan || !Array.isArray(plan.lines) || typeof plan.ok !== 'boolean') {
    throw new RangeError('缺少 plan')
  }
  if (!plan.ok) {
    const skus = (plan.shortages ?? []).map((item) => item.sku).join(',')
    throw new Error('insufficient stock: ' + skus)
  }
  return reserveStock({ inventory, book, order, lines: plan.lines, at })
}
