import { EVENT_TYPES } from './events.js'

function clone(value) {
  return value && typeof value === 'object' ? JSON.parse(JSON.stringify(value)) : value
}

function sortStock(stock) {
  const sorted = {}
  for (const key of Object.keys(stock).sort()) sorted[key] = stock[key]
  return sorted
}

export function replayEvents(events, { snapshot, stock = {} } = {}) {
  if (!Array.isArray(events)) throw new RangeError('events 必须是数组')
  const state = snapshot
    ? {
        orders: clone(snapshot.orders ?? []),
        journal: clone(snapshot.journal ?? []),
        stock: { ...(snapshot.stock ?? {}) },
      }
    : { orders: [], journal: [], stock: { ...stock } }

  const counts = { 'order.placed': 0, 'stock.taken': 0, 'stock.restored': 0, 'entry.posted': 0 }
  const skipped = []
  let applied = 0
  const seenOrders = new Set(state.orders.map((order) => order && order.id))

  for (const event of events) {
    const seq = event && Number.isInteger(event.seq) ? event.seq : (event?.seq ?? null)
    const type = event && event.type
    if (!EVENT_TYPES.includes(type)) {
      skipped.push({ seq, reason: 'unknown type' })
      continue
    }
    if (type === 'order.placed') {
      const order = event.payload && event.payload.order
      if (
        !order ||
        typeof order.id !== 'string' ||
        order.id === '' ||
        !Array.isArray(order.lines) ||
        order.lines.length === 0
      ) {
        skipped.push({ seq, reason: 'invalid order' })
        continue
      }
      if (seenOrders.has(order.id)) {
        skipped.push({ seq, reason: 'duplicate order' })
        continue
      }
      seenOrders.add(order.id)
      state.orders.push(clone(order))
      counts[type] += 1
      applied += 1
      continue
    }
    if (type === 'stock.taken' || type === 'stock.restored') {
      const payload = event.payload ?? {}
      const sku = payload.sku
      const qty = payload.qty
      if (typeof sku !== 'string' || sku === '' || !Number.isInteger(qty) || qty <= 0) {
        skipped.push({ seq, reason: 'invalid qty' })
        continue
      }
      const current = state.stock[sku] ?? 0
      const next = type === 'stock.taken' ? current - qty : current + qty
      if (next < 0) {
        skipped.push({ seq, reason: 'insufficient stock' })
        continue
      }
      state.stock[sku] = next
      counts[type] += 1
      applied += 1
      continue
    }
    const voucher = event.payload && event.payload.voucher
    if (!voucher || typeof voucher.id !== 'string' || voucher.id === '') {
      skipped.push({ seq, reason: 'invalid voucher' })
      continue
    }
    const entries = Array.isArray(voucher.entries) ? voucher.entries : null
    let debit = 0
    let credit = 0
    let usable = entries !== null && entries.length > 0
    if (usable) {
      for (const entry of entries) {
        if (!entry || typeof entry.account !== 'string' || entry.account === '' || !Number.isInteger(entry.cents)) {
          usable = false
          break
        }
        if (entry.cents >= 0) debit += entry.cents
        else credit += -entry.cents
      }
    }
    if (!usable || debit !== credit) {
      skipped.push({ seq, reason: 'unbalanced voucher' })
      continue
    }
    state.journal.push({ id: voucher.id, entries: clone(entries), debit, credit })
    counts[type] += 1
    applied += 1
  }

  return {
    orders: state.orders,
    journal: state.journal,
    stock: sortStock(state.stock),
    counts,
    applied,
    skipped,
  }
}
