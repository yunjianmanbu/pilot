/** 各地区税率表。 */
export const REGIONS = {
  none: 0,
  cn: 0.13,
  us: 0.0725,
  de: 0.19,
}

/**
 * 计算一组合计行的税额，单位：分。
 * 逐行「金额 × 税率」四舍五入到分后求和，保证逐行税额之和 === 总税额。
 * lines: [{ amountCents, qty }]
 */
export function computeTax(lines, region = 'none') {
  if (!Object.prototype.hasOwnProperty.call(REGIONS, region)) {
    throw new RangeError('未知的税率地区：' + region)
  }
  const rate = REGIONS[region]
  let total = 0
  for (const line of lines) {
    total += Math.round(line.amountCents * rate)
  }
  return total
}
