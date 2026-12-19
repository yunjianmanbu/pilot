export function releaseStock({ book, orderId, sku } = {}) {
  if (!book) throw new RangeError('缺少预留账')
  if (typeof orderId !== 'string' || orderId === '') throw new RangeError('缺少 orderId')
  const rows = book.of(orderId)
  if (rows.length === 0) throw new RangeError('该订单没有预留：' + orderId)

  if (sku === undefined) {
    const merged = new Map()
    for (const row of rows) {
      for (const line of row.lines) merged.set(line.sku, (merged.get(line.sku) ?? 0) + line.qty)
    }
    const releasedLines = [...merged.entries()]
      .map(([key, qty]) => ({ sku: key, qty }))
      .sort((a, b) => (a.sku < b.sku ? -1 : a.sku > b.sku ? 1 : 0))
    for (const row of rows) book.remove(row.id)
    return {
      released: {
        orderId,
        lines: releasedLines,
        qty: releasedLines.reduce((acc, line) => acc + line.qty, 0),
      },
      book,
    }
  }

  let found = 0
  for (const row of rows) {
    const line = row.lines.find((item) => item.sku === sku)
    if (!line) continue
    found += line.qty
    const remaining = row.lines
      .filter((item) => item.sku !== sku)
      .map((item) => ({ sku: item.sku, qty: item.qty }))
    book.remove(row.id)
    if (remaining.length > 0) {
      book.add({
        id: row.id,
        orderId,
        lines: remaining,
        qty: remaining.reduce((acc, item) => acc + item.qty, 0),
      })
    }
  }
  if (found === 0) throw new RangeError('该订单没有该 sku 的预留：' + sku)
  return { released: { orderId, lines: [{ sku, qty: found }], qty: found }, book }
}

export function summarizeReserves(book) {
  if (!book) throw new RangeError('缺少预留账')
  const byOrder = {}
  const orderIds = new Set()
  let reservationCount = 0
  let qty = 0
  for (const row of book.list()) {
    orderIds.add(row.orderId)
    reservationCount += 1
    qty += row.qty
    const entry = byOrder[row.orderId] ?? { reservationCount: 0, qty: 0 }
    entry.reservationCount += 1
    entry.qty += row.qty
    byOrder[row.orderId] = entry
  }
  const sorted = {}
  for (const key of Object.keys(byOrder).sort()) sorted[key] = byOrder[key]
  return { orderCount: orderIds.size, reservationCount, qty, byOrder: sorted }
}
