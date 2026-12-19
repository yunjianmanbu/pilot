import { sum } from './money.js'

/** 阶梯折扣：按总件数选档，rate 为基点（1000 = 10%）。 */
export const TIERS = [
  { minQty: 0, rateBp: 0 },
  { minQty: 10, rateBp: 500 },
  { minQty: 30, rateBp: 1000 },
]

export function lineSubtotal(line) {
  return line.cents * line.qty
}

export function subtotal(lines) {
  return sum(lines.map(lineSubtotal))
}

export function totalQty(lines) {
  return sum(lines.map((line) => line.qty))
}

export function tierRateBp(qty) {
  let rateBp = 0
  for (const tier of TIERS) if (qty >= tier.minQty) rateBp = tier.rateBp
  return rateBp
}

export function tierDiscount(lines) {
  const gross = subtotal(lines)
  const rateBp = tierRateBp(totalQty(lines))
  return Math.round((gross * rateBp) / 10000)
}
