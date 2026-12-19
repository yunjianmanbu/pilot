function netStock(events) {
  const stock = {}
  for (const event of events) {
    if (!event) continue
    const type = event.type
    if (type !== 'stock.taken' && type !== 'stock.restored') continue
    const payload = event.payload ?? {}
    if (
      typeof payload.sku !== 'string' ||
      payload.sku === '' ||
      !Number.isInteger(payload.qty) ||
      payload.qty <= 0
    ) {
      continue
    }
    const current = stock[payload.sku] ?? 0
    stock[payload.sku] = type === 'stock.taken' ? current - payload.qty : current + payload.qty
  }
  const sorted = {}
  for (const key of Object.keys(stock).sort()) sorted[key] = stock[key]
  return sorted
}

export function reconcileStock({ events, state } = {}) {
  if (!Array.isArray(events)) throw new RangeError('events 必须是数组')
  if (!state || !state.stock || typeof state.stock !== 'object') throw new RangeError('缺少状态')
  const expected = netStock(events)
  const actual = { ...state.stock }
  const skus = new Set([...Object.keys(expected), ...Object.keys(actual)])
  const differences = []
  for (const sku of [...skus].sort()) {
    const want = expected[sku] ?? 0
    const have = actual[sku] ?? 0
    if (want !== have) differences.push({ sku, expected: want, actual: have })
  }
  return { balanced: differences.length === 0, expected, actual, differences }
}

export function verifyReplay({ events, state } = {}) {
  const report = reconcileStock({ events, state })
  return { ok: report.balanced, problems: report.differences.map((item) => item.sku) }
}
