/** 地区税率用基点表示：cn 1300 = 13%。 */
export const REGIONS = { none: 0, cn: 1300, jp: 1000 }

/** 食品与图书免税，但免税行仍参与折扣的数量判断。 */
export const EXEMPT_CATEGORIES = ['food', 'book']

export function computeTax(lines, region = 'none') {
  if (!(region in REGIONS)) throw new RangeError('未知地区：' + region)
  const rateBp = REGIONS[region]
  let total = 0
  for (const line of lines) {
    if (EXEMPT_CATEGORIES.includes(line.category)) continue
    total += Math.round((line.cents * line.qty * rateBp) / 10000)
  }
  return total
}
