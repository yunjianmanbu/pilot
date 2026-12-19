/** 阶梯折扣：数量达到门槛后按百分比打折。 */
export const TIERS = [
  { minQty: 5, percent: 20 },
  { minQty: 3, percent: 10 },
]

/** 该数量命中的最高一档折扣百分比。 */
export function tierPercent(qty) {
  for (const tier of TIERS) {
    if (qty >= tier.minQty) return tier.percent
  }
  return 0
}

/**
 * 逐行计算阶梯折扣金额，单位：分。
 * 四舍五入到分，且不超过该行金额。
 * lines: [{ amountCents, qty }]
 */
export function lineDiscounts(lines) {
  return lines.map((line) => {
    const raw = Math.round((line.amountCents * tierPercent(line.qty)) / 100)
    return Math.min(raw, line.amountCents)
  })
}
