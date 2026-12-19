/** 汇率用基点表示：1 单位外币 = rateBp/10000 元人民币。 */
export const RATES_BP = { CNY: 10000, USD: 72000, JPY: 480 }

export function rateBpOf(currency) {
  if (typeof currency !== 'string' || !(currency in RATES_BP)) {
    throw new RangeError('未知币种：' + String(currency))
  }
  return RATES_BP[currency]
}

/** 把外币最小单位换算成人民币分，四舍五入到分。 */
export function toCny(foreignCents, currency) {
  if (!Number.isInteger(foreignCents)) throw new RangeError('金额必须是整数：' + String(foreignCents))
  return Math.round((foreignCents * rateBpOf(currency)) / 10000)
}
