let nextId = 1

function assertOrder(order) {
  if (!order || typeof order.id !== 'string' || order.id === '') throw new RangeError('订单缺少 id')
  if (!Array.isArray(order.lines) || order.lines.length === 0) throw new RangeError('订单缺少 lines')
}

function normalizeLines(order, lines) {
  assertOrder(order)
  const wanted = lines === undefined ? order.lines.map((line) => ({ sku: line.sku, qty: line.qty })) : lines
  if (!Array.isArray(wanted) || wanted.length === 0) throw new RangeError('预留行不能为空')
  const bySku = new Map(order.lines.map((line) => [line.sku, line]))
  const seen = new Set()
  return wanted.map((line) => {
    if (!line || typeof line.sku !== 'string' || line.sku === '') throw new RangeError('预留行缺少 sku')
    if (!bySku.has(line.sku)) throw new RangeError('订单里没有该行：' + line.sku)
    if (seen.has(line.sku)) throw new RangeError('同一 sku 不能重复：' + line.sku)
    seen.add(line.sku)
    if (!Number.isInteger(line.qty) || line.qty <= 0) throw new RangeError('数量必须是正整数：' + line.sku)
    return { sku: line.sku, qty: line.qty }
  })
}

export function createReserveBook() {
  const rows = []
  const copy = (row) => ({
    id: row.id,
    orderId: row.orderId,
    lines: row.lines.map((line) => ({ sku: line.sku, qty: line.qty })),
    qty: row.qty,
  })
  return {
    list: () => rows.map(copy),
    of: (orderId) =>
      rows
        .filter((row) => row.orderId === orderId)
        .map(copy)
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    add(reservation) {
      if (!reservation || typeof reservation.id !== 'string' || reservation.id === '') {
        throw new RangeError('预留缺少 id')
      }
      if (!Array.isArray(reservation.lines) || reservation.lines.length === 0) {
        throw new RangeError('预留缺少 lines')
      }
      rows.push(copy(reservation))
      return reservation
    },
    remove(reservationId) {
      const index = rows.findIndex((row) => row.id === reservationId)
      if (index < 0) throw new RangeError('预留不存在：' + reservationId)
      const [removed] = rows.splice(index, 1)
      return copy(removed)
    },
    reservedQty(sku) {
      let total = 0
      for (const row of rows) for (const line of row.lines) if (line.sku === sku) total += line.qty
      return total
    },
    reservedQtyOf(orderId, sku) {
      let total = 0
      for (const row of rows) {
        if (row.orderId !== orderId) continue
        for (const line of row.lines) if (line.sku === sku) total += line.qty
      }
      return total
    },
  }
}

export function reserveStock({ inventory, book, order, lines, at } = {}) {
  if (!inventory) throw new RangeError('缺少 inventory')
  if (!book) throw new RangeError('缺少预留账')
  const wanted = normalizeLines(order, lines)
  const bySku = new Map(order.lines.map((line) => [line.sku, line]))
  for (const line of wanted) {
    const source = bySku.get(line.sku)
    if (book.reservedQtyOf(order.id, line.sku) + line.qty > source.qty) {
      throw new Error('over reserved: ' + line.sku)
    }
    if (inventory.level(line.sku) - book.reservedQty(line.sku) < line.qty) {
      throw new Error('insufficient stock: ' + line.sku)
    }
  }
  const reservation = {
    id: 'rsv' + nextId++,
    orderId: order.id,
    lines: wanted.map((line) => ({ sku: line.sku, qty: line.qty })),
    qty: wanted.reduce((acc, line) => acc + line.qty, 0),
    at: at ?? null,
  }
  book.add(reservation)
  return { reservation, book }
}
