export function applySettlements({ settlements, customers } = {}) {
  if (!Array.isArray(settlements)) throw new RangeError('settlements 必须是数组')
  if (!customers) throw new RangeError('缺少 customers')
  const wanted = new Map()
  for (const settlement of settlements) {
    const id = settlement.customerId ?? 'default'
    wanted.set(id, (wanted.get(id) ?? 0) + settlement.totalCents)
  }
  // 先整体校验再占用：部分成功等于把客户额度记成了半笔。
  for (const [id, cents] of wanted) {
    if (customers.availableCents(id) < cents) throw new Error('credit limit exceeded: ' + id)
  }
  for (const [id, cents] of wanted) customers.charge(id, cents)
  return { charged: settlements.length }
}

export function replaySettlements({ settlements, journal = [] } = {}) {
  if (!Array.isArray(settlements)) throw new RangeError('settlements 必须是数组')
  const next = [...journal]
  let totalCents = 0
  for (const settlement of settlements) {
    if (!settlement || !settlement.voucher) throw new RangeError('结算缺少凭证：' + settlement?.orderId)
    next.push(settlement.voucher)
    totalCents += settlement.totalCents
  }
  return { journal: next, totalCents }
}
