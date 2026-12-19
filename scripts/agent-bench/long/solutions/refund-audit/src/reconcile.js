function asOrder(entry) {
  return entry && entry.order ? entry.order : entry
}

function receivableOf(voucher) {
  if (!voucher || !Array.isArray(voucher.entries)) return 0
  return voucher.entries
    .filter((entry) => entry.account === 'receivable')
    .reduce((acc, entry) => acc + entry.cents, 0)
}

/** 对账：应收净额应等于「订单总额 - 退款总额」。 */
export function reconcile({ orders = [], refunds = [] } = {}) {
  const orderRows = orders.map(asOrder)
  const grossCents = orderRows.reduce((acc, order) => acc + order.totalCents, 0)
  const refundedCents = refunds.reduce((acc, refund) => acc + refund.amountCents, 0)
  const netCents = grossCents - refundedCents
  const receivableCents =
    orderRows.reduce((acc, order) => acc + receivableOf(order.voucher), 0) +
    refunds.reduce((acc, refund) => acc + receivableOf(refund.voucher), 0)

  return {
    orderCount: orderRows.length,
    refundCount: refunds.length,
    grossCents,
    refundedCents,
    netCents,
    receivableCents,
    balanced: receivableCents === netCents,
  }
}
