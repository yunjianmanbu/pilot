import { convert, rateBp } from './currency.js'

export function fxRatio(currency, to = 'CNY') {
  return rateBp(currency) / rateBp(to)
}

function assertOrder(order, { currency, to }) {
  if (!order || !Array.isArray(order.lines) || order.lines.length === 0) {
    throw new RangeError('订单缺少 lines')
  }
  if (to !== 'CNY') throw new RangeError('只支持结转本位币 CNY：' + to)
  if (!currency) throw new RangeError('缺少订单币种')
  if (currency === to) throw new RangeError('同币种无需换算：' + currency)
}

export function fxLines(order, { currency, to = 'CNY' } = {}) {
  assertOrder(order, { currency, to })
  return order.lines.map((line) => ({
    sku: line.sku,
    qty: line.qty,
    cents: convert(line.cents * line.qty, currency, to),
  }))
}

export function fxTotals(order, { currency, to = 'CNY' } = {}) {
  const lines = fxLines(order, { currency, to })
  const grossCents = lines.reduce((acc, line) => acc + line.cents, 0)
  const ratio = fxRatio(currency, to)
  const discountedCents = Math.round(order.discountCents * ratio)
  const taxCents = Math.round(order.taxCents * ratio)
  return {
    lineCents: lines.map((line) => line.cents),
    grossCents,
    discountedCents,
    taxCents,
    totalCents: grossCents - discountedCents + taxCents,
  }
}
