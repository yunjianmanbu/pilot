/** 各地区税率表。 */
export const REGIONS = {
  none: 0,
  cn: 0.13,
  us: 0.0725,
  de: 0.19,
}

/** 免税类别：这些类别的商品行不计税。 */
export const EXEMPT_CATEGORIES = ['food', 'book']

/** 计算一行是否免税。 */
export function isExempt(line) {
  return EXEMPT_CATEGORIES.includes(line?.category ?? 'general')
}

/**
 * 计算一组合计行的税额，单位：分。
 * 逐行按「金额 × 税率、四舍五入到分」计算后求和；免税类别跳过。
 * lines: [{ amountCents, qty, category }]
 */
export function computeTax(lines, region = 'none') {
  if (!Object.prototype.hasOwnProperty.call(REGIONS, region)) {
    throw new RangeError('未知的税率地区：' + region)
  }
  const rate = REGIONS[region]
  let total = 0
  for (const line of lines) {
    if (isExempt(line)) continue
    total += Math.round(line.amountCents * rate)
  }
  return total
}
