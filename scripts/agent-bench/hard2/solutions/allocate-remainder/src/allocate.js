/**
 * 把一笔金额按权重分摊到多份，单位：分。
 * 用最大余数法保证「各行之和严格等于总额」。
 */
export function allocate(totalCents, weights) {
  if (!Array.isArray(weights) || weights.length === 0) throw new RangeError('weights 不能为空')
  for (const weight of weights) {
    if (typeof weight !== 'number' || !Number.isFinite(weight) || weight < 0) {
      throw new RangeError('权重必须是非负数：' + weight)
    }
  }
  const sum = weights.reduce((acc, weight) => acc + weight, 0)
  if (sum === 0) throw new RangeError('权重之和不能为 0')

  const sign = totalCents < 0 ? -1 : 1
  const magnitude = Math.abs(totalCents)
  const exact = weights.map((weight) => (magnitude * weight) / sum)
  const parts = exact.map((value) => Math.floor(value))
  let remainder = magnitude - parts.reduce((acc, value) => acc + value, 0)

  const order = exact
    .map((value, index) => ({ index, fraction: value - parts[index] }))
    .sort((a, b) => b.fraction - a.fraction || a.index - b.index)
  for (let i = 0; i < order.length && remainder > 0; i += 1) {
    const { index } = order[i]
    if (weights[index] === 0) continue
    parts[index] += 1
    remainder -= 1
  }

  return parts.map((value) => value * sign)
}
