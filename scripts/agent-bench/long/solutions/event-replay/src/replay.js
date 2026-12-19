import { EVENT_TYPES } from './events.js'

function clone(value) {
  if (typeof structuredClone === 'function') return structuredClone(value)
  return JSON.parse(JSON.stringify(value))
}

function isInt(value) {
  return typeof value === 'number' && Number.isInteger(value)
}

function validOrder(order) {
  if (!order || typeof order !== 'object') return false
  if (typeof order.id !== 'string' || order.id === '') return false
  if (!Array.isArray(order.lines)) return false
  for (const key of ['grossCents', 'discountCents', 'taxCents', 'totalCents']) {
    if (!isInt(order[key])) return false
  }
  return true
}

/** 只按 order.placed 快照重建订单，不读 catalog / inventory。 */
export function replay(events) {
  const list = Array.isArray(events) ? events : []
  const byId = new Map()
  const orderIds = []
  let skipped = 0
  for (const event of list) {
    if (!event || typeof event !== 'object' || Array.isArray(event)) {
      skipped += 1
      continue
    }
    if (!isInt(event.seq) || event.seq <= 0) {
      skipped += 1
      continue
    }
    if (typeof event.type !== 'string' || !EVENT_TYPES.includes(event.type)) {
      skipped += 1
      continue
    }
    if (!event.payload || typeof event.payload !== 'object') {
      skipped += 1
      continue
    }
    if (event.type !== 'order.placed') continue
    const order = event.payload.order
    if (!validOrder(order)) {
      skipped += 1
      continue
    }
    if (!byId.has(order.id)) orderIds.push(order.id)
    byId.set(order.id, clone(order))
  }
  return { orders: orderIds.map((id) => byId.get(id)), skipped }
}
