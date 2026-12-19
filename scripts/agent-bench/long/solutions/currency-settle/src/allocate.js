/**
 * 最大余数法分摊：各部分之和恒等于 totalCents。
 * 余数大的先补；余数相同按原下标升序。权重全为 0 或 totalCents 为负时抛 RangeError。
 */
export function allocate(totalCents, weights) {
  if (!Number.isInteger(totalCents) || totalCents < 0) {
    throw new RangeError('总额必须是非负整数分：' + String(totalCents))
  }
  if (!Array.isArray(weights) || weights.length === 0) throw new RangeError('权重不能为空')
  let weightSum = 0
  for (const weight of weights) {
    if (!Number.isInteger(weight) || weight < 0) {
      throw new RangeError('权重必须是非负整数：' + String(weight))
    }
    weightSum += weight
  }
  if (weightSum === 0) throw new RangeError('权重之和不能为 0')

  const shares = []
  const remainders = []
  let assigned = 0
  for (let i = 0; i < weights.length; i += 1) {
    const scaled = totalCents * weights[i]
    const base = Math.floor(scaled / weightSum)
    shares.push(base)
    remainders.push({ index: i, rem: scaled - base * weightSum })
    assigned += base
  }

  let left = totalCents - assigned
  const order = remainders
    .slice()
    .sort((a, b) => (b.rem - a.rem) || (a.index - b.index))
  for (let i = 0; i < order.length && left > 0; i += 1) {
    shares[order[i].index] += 1
    left -= 1
  }
  return shares
}
