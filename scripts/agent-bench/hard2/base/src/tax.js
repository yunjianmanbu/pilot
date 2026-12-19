/** 各地区税率表。 */
export const REGIONS = {
  none: 0,
  cn: 0.13,
  us: 0.0725,
  de: 0.19,
}

/**
 * 计算一组合计行的税额，单位：分。
 * lines: [{ amountCents, qty }]
 */
export function computeTax(lines, region = 'none') {
  const rate = REGIONS[region] ?? 0
  const subtotal = lines.reduce((sum, line) => sum + line.amountCents, 0)
  return Math.round(subtotal * rate)
}
