import { post } from './journal.js'

export function revalue({ settlements, rates, journal = [], to = 'CNY' } = {}) {
  if (!Array.isArray(settlements)) throw new RangeError('settlements 必须是数组')
  if (!rates || typeof rates !== 'object') throw new RangeError('rates 必须是对象')
  if (!Number.isInteger(rates[to])) throw new RangeError('缺少目标币种汇率：' + to)
  let deltaCents = 0
  for (const settlement of settlements) {
    if (!Number.isInteger(rates[settlement.currency])) {
      throw new RangeError('缺少币种汇率：' + settlement.currency)
    }
    const newCents = Math.round((settlement.sourceTotalCents * rates[settlement.currency]) / rates[to])
    deltaCents += newCents - settlement.totalCents
  }
  const voucher =
    deltaCents === 0
      ? null
      : post([
          { account: 'receivable', cents: deltaCents },
          { account: 'exchange_gain', cents: -deltaCents },
        ])
  return { journal: voucher ? [...journal, voucher] : [...journal], deltaCents, voucher }
}
